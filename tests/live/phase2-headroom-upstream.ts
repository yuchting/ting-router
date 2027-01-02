// Loopback-only provider for the manual Phase 2 gate. It never edits a recorded request.
import { createHash } from "node:crypto";
import type { Protocol } from "../../shared/provider-types.ts";
import { data, json, named, sse, startUpstream, type FakeUpstream, type RecordedRequest } from "../support/fake-upstream.ts";
import { messagesAnswer, type MismatchMode } from "../support/referees.ts";
import type { Json } from "./plan.ts";

const RETRIEVE = "ting_router_retrieve_context";
const SCENARIO_ID = /^[a-zA-Z0-9_-]{1,32}$/;
const SCENARIO_MARKER = /^\[TING_PHASE2_GATE:([a-zA-Z0-9_-]{1,32})\](?:\s|$)/m;
const HASH = /^[A-Za-z0-9._-]{1,128}$/;
const INPUT_TOKENS = 15;
const OUTPUT_TOKENS = 7;

type Reply = FakeUpstream["reply"];
type ToolKind = "bash" | "retrieve";
export type GateRole = "prompt" | "bash-result" | "recall-prompt" | "recall-result" | "continue" | "title" | "summary" | "compaction" | "token-count" | "model-list" | "probe" | "subagent" | "auxiliary";

export type GateScenario = {
  id: string;
  /** "compress" expects a marker and recalls it; "bash" does not expect or require one. */
  action: "compress" | "bash" | "finish";
  /** Emit one synthetic thinking block before the Bash tool; true means reject mismatches. */
  prefixBinding?: boolean | MismatchMode;
  logFile?: string;
} | {
  id: string;
  action: "retrieve";
  hash: string;
  prefixBinding?: boolean | MismatchMode;
};

export interface GateToolResult {
  callId: string;
  text: string;
  isError: boolean;
}

export interface GateReplyTool {
  kind: ToolKind;
  name: string;
  callId: string;
  args: Json;
}

export interface GateBindingFinding {
  path: string;
  state: "matches" | "differs" | "unknown";
}

export interface GateCall extends RecordedRequest {
  path: string;
  protocol: Protocol | null;
  body: Json | null;
  role: GateRole;
  scenario: string | null;
  toolResults: GateToolResult[];
  result: GateToolResult | null;
  ccrHash: string | null;
  replyTool: GateReplyTool | null;
  issuedThinking: boolean;
  prefixBinding: GateBindingFinding[];
  /** If a positive script cannot run, record why instead of silently substituting an answer. */
  error: "missing_bash" | "missing_retrieval" | "missing_ccr_hash" | "ambiguous_ccr_hash" | "unknown_scenario" | "prefix_binding_mismatch" | null;
  status: number;
  reportedModel: string | null;
}

export interface GateUpstream {
  origin: string;
  calls: GateCall[];
  setScenario(scenario: GateScenario): void;
  close(): Promise<unknown>;
}

export function gatePrompt(id: string): string {
  if (!SCENARIO_ID.test(id)) throw new Error("Invalid Phase 2 fixture scenario ID.");
  return `[TING_PHASE2_GATE:${id}]`;
}

export function gateFinish(id: string): string {
  return `PHASE2_GATE_${id}_OK`;
}

const record = (value: unknown): Json | null => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : null;
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const string = (value: unknown): string | null => typeof value === "string" ? value : null;

export function gateProtocol(path: string): Protocol | null {
  if (/\/messages(?:\/count_tokens)?\/?$/.test(path)) return "anthropic-messages";
  if (/\/chat\/completions\/?$/.test(path)) return "openai-chat";
  if (/\/responses(?:\/compact)?\/?$/.test(path)) return "openai-responses";
  return null;
}

export function gateContentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(gateContentText).filter(Boolean).join("\n");
  const obj = record(value);
  return string(obj?.text) ?? (obj?.type === "tool_result" ? "" : obj ? gateContentText(obj.content) : "");
}

interface TurnItem {
  userText?: string;
  result?: GateToolResult;
}

function toolResult(callId: unknown, content: unknown, isError = false): TurnItem[] {
  return typeof callId === "string" ? [{ result: { callId, text: gateContentText(content), isError } }] : [];
}

function turnItems(protocol: Protocol, body: Json): TurnItem[] {
  const items = protocol === "openai-responses" ? body.input : body.messages;
  if (typeof items === "string") return [{ userText: items }];
  return list(items).flatMap((raw): TurnItem[] => {
    const item = record(raw);
    if (!item) return [];
    if (protocol === "openai-chat" && item.role === "tool") return toolResult(item.tool_call_id, item.content);
    if (protocol === "openai-responses" && item.type === "function_call_output") return toolResult(item.call_id, item.output);
    if (item.role !== "user") return [];
    if (protocol === "anthropic-messages" && Array.isArray(item.content)) {
      return item.content.flatMap((rawBlock: unknown): TurnItem[] => {
        const block = record(rawBlock);
        return block?.type === "tool_result"
          ? toolResult(block.tool_use_id, block.content, block.is_error === true)
          : block?.type === "text" ? [{ userText: gateContentText(block) }] : [];
      });
    }
    return [{ userText: gateContentText(item.content) }];
  });
}

export function gateToolResults(protocol: Protocol, body: Json): GateToolResult[] {
  return turnItems(protocol, body).flatMap(({ result }) => result ? [result] : []);
}

export function gateLatestToolResult(protocol: Protocol, body: Json, callId?: string): GateToolResult | null {
  return gateToolResults(protocol, body).findLast((result) => callId === undefined || result.callId === callId) ?? null;
}

function latestTurn(items: TurnItem[]): TurnItem | undefined {
  // Ignore reminder-only Claude blocks (including deferred MCP listings) around tool results.
  return items.findLast(({ userText, result }) => result || userText?.replace(/<system-reminder>[\s\S]*?<\/system-reminder>|<available-deferred-tools>[\s\S]*?<\/available-deferred-tools>/g, "").trim());
}

function promptRole(userText: string): "prompt" | "recall-prompt" | "continue" | null {
  const prompt = userText.replace(/^\s*\[TING_PHASE2_GATE:[a-zA-Z0-9_-]{1,32}\]\s*/, "").trimStart();
  if (/^phase2 inspect logs\b/i.test(prompt)) return "prompt";
  if (/^phase2 recall previous\b/i.test(prompt)) return "recall-prompt";
  if (/^phase2 continue\b/i.test(prompt)) return "continue";
  return null;
}

function scenarioRole(scenario: GateScenario): "prompt" | "recall-prompt" | "continue" {
  return scenario.action === "retrieve" ? "recall-prompt" : scenario.action === "finish" ? "continue" : "prompt";
}

/** Only recognise actual CCR marker syntax, not an arbitrary mention of a hash. */
export function gateCcrHashes(text: string): string[] {
  const patterns = [
    /Retrieve (?:more|original):\s*hash=([A-Za-z0-9._-]{1,128})(?![A-Za-z0-9._-])/g,
    /<<ccr:([A-Za-z0-9._-]{1,128})(?=[,>\s]|$)/g,
    /\[[^\[\]\n]{0,200}?compressed[^\[\]\n]{0,200}?hash=([a-fA-F0-9]{12,64})\]/gi,
  ];
  return [...new Set(patterns.flatMap((pattern) => [...text.matchAll(pattern)].map((match) => match[1]!)).filter(validHash))];
}

function validHash(value: string): boolean {
  return HASH.test(value) && value !== "." && value !== "..";
}

function toolNames(body: Json): string[] {
  return list(body.tools).flatMap((raw) => {
    const tool = record(raw);
    if (!tool) return [];
    const name = (value: Json) => [string(value.name), string(record(value.function)?.name)].filter((x): x is string => x !== null);
    if (tool.type === "namespace") return list(tool.tools).flatMap((inner) => { const obj = record(inner); return obj ? name(obj) : []; });
    if (tool.type === "mcp_toolset") return Object.entries(record(tool.configs) ?? {}).filter(([, cfg]) => record(cfg)?.enabled !== false).map(([key]) => key);
    return name(tool);
  });
}

function retrievalName(name: string): boolean {
  if (name === RETRIEVE) return true;
  const alias = name.startsWith("mcp__") && name.endsWith(`__${RETRIEVE}`)
    ? name.slice(5, -(RETRIEVE.length + 2))
    : !name.startsWith("mcp__") && name.endsWith(`_${RETRIEVE}`) ? name.slice(0, -(RETRIEVE.length + 1)) : "";
  return /^[A-Za-z0-9](?:[A-Za-z0-9.-]|_(?!_))*[A-Za-z0-9.-]$|^[A-Za-z0-9]$/.test(alias);
}

function auxiliaryRole(path: string, body: Json, items: TurnItem[]): GateRole | null {
  if (path.endsWith("/count_tokens")) return "token-count";
  if (path.endsWith("/models")) return "model-list";
  if (path.endsWith("/compact")) return "compaction";
  const latestUser = items.findLast(({ userText }) => userText !== undefined)?.userText ?? "";
  const messageInstructions = list(body.messages ?? body.input).flatMap((value) => {
    const item = record(value);
    return item?.role === "system" || item?.role === "developer" ? [gateContentText(item.content)] : [];
  });
  const purpose = [gateContentText(body.system), gateContentText(body.instructions), ...messageInstructions, latestUser.split(/\n/).slice(0, 4).join("\n")].join("\n");
  if (/\b(?:generate|create|write|provide)\s+(?:(?:a|the|short|concise|brief|descriptive)\s+){0,6}(?:title|session title)\b|\b(?:title generation|title generator)\b/i.test(purpose) ||
    /the title should read naturally as a short phrase/i.test(`${purpose}\n${latestUser}`)) return "title";
  if (/^\s*\/compact\b/i.test(latestUser) || /\b(?:compact this conversation|compact conversation history|conversation compaction)\b/i.test(purpose)) return "compaction";
  if (/\b(?:create a detailed summary of the conversation|summarize the conversation so far|summarize the conversation above|summarize what we did so far|conversation summary generator)\b/i.test(`${purpose}\n${latestUser}`)) return "summary";
  if (/\b(?:you are (?:an?|the) subagent|subagent task:)\b/i.test(purpose)) return "subagent";
  if (/^(?:\s*(?:ping|probe|hello)[.!?]?\s*)$/i.test(latestUser)) return "probe";
  return null;
}

/** Classify requests at ingress too, including requests that never reach the fixture. */
export function gateRequestRole(path: string, body: Json | null): GateRole {
  const protocol = gateProtocol(path);
  const items = protocol && body ? turnItems(protocol, body) : [];
  const aux = auxiliaryRole(path, body ?? {}, items);
  if (aux) return aux;
  const tail = latestTurn(items);
  const tool = /^toolu_phase2_[a-zA-Z0-9_-]+_(bash|retrieve)$/.exec(tail?.result?.callId ?? "")?.[1];
  if (tool) return tool === "bash" ? "bash-result" : "recall-result";
  const userText = tail?.userText ?? "";
  return promptRole(userText) ?? (SCENARIO_MARKER.test(userText) ? "prompt" : "auxiliary");
}

function supplementalText(role: GateRole): string {
  if (role === "title") return "Phase 2 Headroom gate";
  if (role === "summary" || role === "compaction") return "The preceding conversation exercised a synthetic local Headroom fixture.";
  return "PHASE2_GATE_AUXILIARY_OK";
}

function unmarkWire(value: unknown): unknown {
  const obj = record(value);
  if (!obj) return value;
  const result = { ...obj };
  delete result.cache_control;
  if (Array.isArray(result.content)) result.content = result.content.map(unmarkWire);
  return result;
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  const obj = record(value);
  return obj ? Object.fromEntries(Object.keys(obj).sort().map((key) => [key, sorted(obj[key])])) : value;
}

/** A local referee, not a model of provider signing or cryptographic validation. */
class ThinkingReferee {
  // These strings are synthetic labels, never provider signatures. Store the block and the
  // parsed-JSON prefix digest separately: both the exact block and its position must match.
  private readonly issued = new Map<string, { block: string; prefix: string }>();

  private prefix(body: Json, messages: unknown[], at: number, index: number): string {
    const message = record(messages[at])!;
    const prior = [...messages.slice(0, at), { ...message, content: list(message.content).slice(0, index) }];
    const snapshot = [Array.isArray(body.system) ? body.system.map(unmarkWire) : body.system ?? null, list(body.tools).map(unmarkWire), prior.map(unmarkWire)];
    return createHash("sha256").update(JSON.stringify(sorted(snapshot))).digest("hex");
  }

  issue(body: Json, content: Json[], index: number): void {
    const block = content[index]!;
    const key = String(block.signature);
    if (this.issued.has(key)) return;
    const messages = list(body.messages);
    this.issued.set(key, {
      block: JSON.stringify(sorted(unmarkWire(block))),
      prefix: this.prefix(body, [...messages, { role: "assistant", content }], messages.length, index),
    });
  }

  inspect(body: Json): GateBindingFinding[] {
    const messages = list(body.messages);
    return messages.flatMap((raw, at) => {
      const message = record(raw);
      if (!message) return [];
      return list(message.content).flatMap((value, index): GateBindingFinding[] => {
        const block = record(value);
        if (block?.type !== "thinking" && block?.type !== "redacted_thinking") return [];
        const known = this.issued.get(String(block.signature));
        const matches = known?.block === JSON.stringify(sorted(unmarkWire(block))) && known.prefix === this.prefix(body, messages, at, index);
        return [{ path: `messages.${at}.content.${index}`, state: !known ? "unknown" : matches ? "matches" : "differs" }];
      });
    });
  }
}

function answer(call: GateCall, text: string, sequence: number, referee: ThinkingReferee, options: { think?: boolean; drops?: GateBindingFinding[] } = {}): Reply {
  const { body, protocol, replyTool: tool } = call;
  const streamed = body?.stream === true;
  const id = `phase2_${sequence}`;
  const model = `${string(body?.model) ?? "phase2-fake-model"}-${id}`;
  call.reportedModel = model;
  if (protocol === "anthropic-messages") {
    const content: Json[] = tool ? [{ type: "tool_use", id: tool.callId, name: tool.name, input: tool.args }] : [{ type: "text", text }];
    if (options.think && body) {
      const signature = Buffer.from(`phase2-fixture-label:${call.scenario}`).toString("base64");
      content.unshift({ type: "thinking", thinking: "Synthetic thinking for the local prefix fixture.", signature });
      referee.issue(body, content, 0);
      call.issuedThinking = true;
    }
    const drops = options.drops?.map(({ path }) => ({ type: "thinking_dropped", path, reason: "prefix_binding_mismatch" })) ?? [];
    return messagesAnswer(content, streamed, { model, ...(drops.length > 0 ? { input_transformations: drops } : {}) });
  }
  const args = tool ? JSON.stringify(tool.args) : "";
  if (protocol === "openai-chat") {
    const fields = { id: `chatcmpl_${id}`, created: 1, model };
    const usage = { prompt_tokens: INPUT_TOKENS, completion_tokens: OUTPUT_TOKENS, total_tokens: INPUT_TOKENS + OUTPUT_TOKENS };
    const toolCall = tool ? { id: tool.callId, type: "function", function: { name: tool.name, arguments: args } } : null;
    const finish = tool ? "tool_calls" : "stop";
    if (!streamed) return json({ ...fields, object: "chat.completion", choices: [{ index: 0, finish_reason: finish, message: { role: "assistant", content: tool ? null : text, ...(toolCall ? { tool_calls: [toolCall] } : {}) } }], usage });
    const chunk = (delta: Json, finishReason: string | null) => data({ ...fields, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finishReason }] });
    return sse([
      chunk({ role: "assistant", content: tool ? null : text, ...(toolCall ? { tool_calls: [{ index: 0, ...toolCall }] } : {}) }, null),
      chunk({}, finish),
      data({ ...fields, object: "chat.completion.chunk", choices: [], usage }),
      data("[DONE]"),
    ]);
  }
  const part = { type: "output_text", text, annotations: [], logprobs: [] };
  const itemId = `${tool ? "fc" : "msg"}_${id}`;
  const item = tool
    ? { type: "function_call", id: itemId, call_id: tool.callId, name: tool.name, arguments: args, status: "completed" }
    : { type: "message", id: itemId, role: "assistant", content: [part], status: "completed" };
  const usage = { input_tokens: INPUT_TOKENS, input_tokens_details: { cached_tokens: 0 }, output_tokens: OUTPUT_TOKENS, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: INPUT_TOKENS + OUTPUT_TOKENS };
  const response = (status: "completed" | "in_progress", output: Json[]) => ({
    id: `resp_${id}`, object: "response", created_at: 1, status, model, output, error: null, incomplete_details: null, usage: status === "completed" ? usage : null,
  });
  if (!streamed) return json(response("completed", [item]));
  const itemFields = { item_id: itemId, output_index: 0 };
  const partFields = { ...itemFields, content_index: 0 };
  const events = [
    { type: "response.created", response: response("in_progress", []) },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", ...(tool ? { arguments: "" } : { content: [] }) } },
    ...(tool ? [
      { type: "response.function_call_arguments.delta", ...itemFields, delta: args },
      { type: "response.function_call_arguments.done", ...itemFields, arguments: args },
    ] : [
      { type: "response.content_part.added", ...partFields, part: { ...part, text: "" } },
      { type: "response.output_text.delta", ...partFields, delta: text, logprobs: [] },
      { type: "response.output_text.done", ...partFields, text, logprobs: [] },
      { type: "response.content_part.done", ...partFields, part },
    ]),
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: response("completed", [item]) },
  ];
  return sse(events.map((event, sequence_number) => {
    const sequenced = { ...event, sequence_number };
    return named(sequenced);
  }));
}

export async function startGateUpstream(): Promise<GateUpstream> {
  const upstream = await startUpstream();
  const calls: GateCall[] = [];
  const scenarios = new Map<string, GateScenario>();
  const latestScenarios = new Map<GateRole, GateScenario>();
  const issuedTools = new Map<string, { scenario: GateScenario; kind: ToolKind }>();
  const thinking = new ThinkingReferee();

  upstream.reply = (res, req) => {
    const path = new URL(req.url, upstream.origin).pathname;
    const protocol = gateProtocol(path);
    const body = record(req.body);
    const items = protocol && body ? turnItems(protocol, body) : [];
    const aux = auxiliaryRole(path, body ?? {}, items);
    const tail = latestTurn(items);
    const result = tail?.result ?? null;
    const issued = result ? issuedTools.get(result.callId) : undefined;
    const userText = tail?.userText ?? "";
    const marker = SCENARIO_MARKER.exec(userText)?.[1];
    const labelledRole = promptRole(userText);
    const scenario = aux ? undefined : issued?.scenario ?? (marker ? scenarios.get(marker) : labelledRole ? latestScenarios.get(labelledRole) : undefined);
    const role = aux ?? (issued ? (issued.kind === "bash" ? "bash-result" : "recall-result") : scenario ? scenarioRole(scenario) : labelledRole ?? (marker ? "prompt" : "auxiliary"));
    const call: GateCall = {
      ...req, body, path, protocol, role,
      scenario: aux ? null : scenario?.id ?? marker ?? null, toolResults: items.flatMap((item) => item.result ? [item.result] : []), result,
      ccrHash: null, replyTool: null, issuedThinking: false, prefixBinding: [], error: null, status: 200, reportedModel: null,
    };
    calls.push(call);
    const send = (reply: Reply) => reply(res, req);
    const fail = (status: number, error: NonNullable<GateCall["error"]>) => {
      call.status = status;
      call.error = error;
      return send(json({ type: "error", error: { type: status === 400 ? "invalid_request_error" : "api_error", message: `Phase 2 fixture: ${error}` } }, status));
    };
    if (call.role === "token-count") return send(json({ input_tokens: INPUT_TOKENS }));
    if (call.role === "model-list") return send(json({ object: "list", data: [] }));
    if (!protocol || !body || req.method !== "POST" || path.endsWith("/compact")) {
      call.status = 404;
      return send(json({ type: "error", error: { type: "not_found_error", message: "No fixture endpoint." } }, 404));
    }
    if (!aux && (marker || labelledRole) && !scenario) return fail(400, "unknown_scenario");

    let drops: GateBindingFinding[] = [];
    if (protocol === "anthropic-messages") {
      call.prefixBinding = thinking.inspect(body);
      const mismatched = call.prefixBinding.filter(({ state }) => state !== "matches");
      const mode = scenario?.prefixBinding;
      if (mismatched.length > 0 && mode !== "accept_mismatched") {
        if (mode === "drop_block") drops = mismatched;
        else return fail(400, "prefix_binding_mismatch");
      }
    }
    if (!scenario) return send(answer(call, supplementalText(call.role), calls.length, thinking, { drops }));

    const names = toolNames(body);
    const select = (kind: ToolKind, name: string, args: Json) => {
      const callId = `toolu_phase2_${scenario.id}_${kind}`;
      call.replyTool = { kind, name, callId, args };
      issuedTools.set(callId, { kind, scenario });
    };
    if (call.role === "bash-result" && result) {
      const hashes = gateCcrHashes(result.text);
      call.ccrHash = hashes[0] ?? null;
      if (scenario.action === "compress") {
        if (!call.ccrHash) return fail(400, "missing_ccr_hash");
        if (hashes.length !== 1) return fail(400, "ambiguous_ccr_hash");
        const name = names.find(retrievalName);
        if (!name) return fail(400, "missing_retrieval");
        select("retrieve", name, { hash: call.ccrHash });
      }
    } else if (call.role === "prompt" || call.role === "recall-prompt") {
      if (scenario.action === "compress" || scenario.action === "bash") {
        const name = names.find((value) => value === "Bash" || value === "bash" || value === "shell");
        if (!name) return fail(400, "missing_bash");
        select("bash", name, { command: `cat ${scenario.logFile ?? "noisy.log"}`, description: "Read the synthetic Phase 2 fixture log" });
      } else if (scenario.action === "retrieve") {
        const name = names.find(retrievalName);
        if (!name) return fail(400, "missing_retrieval");
        select("retrieve", name, { hash: scenario.hash });
      }
    }
    return send(answer(call, gateFinish(scenario.id), calls.length, thinking, { think: !!scenario.prefixBinding && call.replyTool?.kind === "bash", drops }));
  };
  return {
    origin: upstream.origin,
    calls,
    setScenario(scenario) {
      gatePrompt(scenario.id);
      if (scenarios.has(scenario.id)) throw new Error("Phase 2 fixture scenario IDs must be unique per upstream.");
      if (scenario.action === "retrieve" && !validHash(scenario.hash)) throw new Error("Invalid Phase 2 CCR hash.");
      if ("logFile" in scenario && scenario.logFile !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]*\.log$/.test(scenario.logFile)) {
        throw new Error("The Phase 2 fixture can only read a local .log basename.");
      }
      const registered = { ...scenario };
      scenarios.set(registered.id, registered);
      latestScenarios.set(scenarioRole(registered), registered);
    },
    close: () => upstream.close(),
  };
}
