// A stand-in for the providers on loopback. It reads its answers from the requests alone, as a model would, and can misbehave on demand.
import type { ServerResponse } from "node:http";
import { matchesMcpToolName } from "../../server/mcp/presence.ts";
import { extractCcrMarkerHashes } from "../../server/sidecars/headroom-client.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { chatChunk, data, json, named, sse, startUpstream, type FakeUpstream, type RecordedRequest } from "../support/fake-upstream.ts";
import { FixtureCache, type CacheUsage } from "./cache-fixture.ts";
import type { Json } from "./plan.ts";
import { solveRoute } from "./puzzle.ts";

/**
 * - loop: asks for the tool again and again.
 * - hang: never answers.
 * - cut: breaks the answer off in the middle, after all of its text.
 * - endless: ends for lack of output tokens, after all of its text.
 * - wrong: answers with another text; wrong-final: does so only after the final Read result.
 * - wrong-file: solves the route but reads the next allow-listed candidate instead.
 * - wrapped-final, extra-final: surrounds the correct routed answer with permitted wrapping or explanatory text.
 * - empty-thinking, signature-only: Messages emits an empty block or just a signature on the tool turn.
 * - no-tool: claims to have read the file, without having called the tool.
 * - echo-error, echo-answer: repeats the credential.
 * - no-reasoning: omits the low-effort reasoning before the tool call.
 * - late-reasoning: Responses only. The reasoning before the tool call is in the final output alone, without events of its own.
 * - cache-miss: a long-prefix continuation reuses only half the cached prefix.
 * - cache-unverified: a long-prefix continuation does not report how much it read from the cache.
 * - reject-continuation: a provider refuses the second request, after a demonstrated tool call.
 * - headroom-skip-retrieve: answers without calling ting_router_retrieve_context on a compressed log.
 * - headroom-early-retrieve: calls ting_router_retrieve_context already on Turn 1 of the restart case.
 * - headroom-wrong-answer: retrieves properly but alters the reported audit_code or error_code.
 */
export type Fault = "wrong-file" | "wrong-left" | "wrapped-final" | "extra-final" | "empty-thinking" | "signature-only" | "wrong-final" | "reject-continuation" | "loop" | "hang" | "cut" | "endless" | "wrong" | "no-tool" | "echo-error" | "echo-answer" | "no-reasoning" | "late-reasoning" | "cache-miss" | "cache-unverified" | "headroom-skip-retrieve" | "headroom-early-retrieve" | "headroom-wrong-answer" | { status: number };

export interface Fixture extends Pick<FakeUpstream, "origin" | "requests" | "close"> {
  fault: Fault | null;
}

type Step = { text: string } | { call: { name: string; input: Json } };

const protocolOf = (url: string): Protocol | null => (/\/chat\/completions$/.test(url) ? "openai-chat" : /\/responses$/.test(url) ? "openai-responses" : /\/v1\/messages(?:\?beta=true)?$/.test(url) ? "anthropic-messages" : null);

function findToolName(protocol: Protocol, tools: unknown, match: (name: string) => boolean): string | null {
  if (!Array.isArray(tools)) return null;
  for (const raw of tools as Json[]) {
    const name: unknown = protocol === "openai-chat" ? raw?.function?.name : raw?.name;
    if (typeof name === "string" && match(name)) return name;
  }
  return null;
}

function headroomStep(protocol: Protocol, body: Json, entries: Json[], last: Json | undefined, result: unknown, fault: Fault | null): Step {
  const lastText = JSON.stringify(last ?? null);
  const contMatch = /Reply with only the exact token (CONT-[0-9A-F]{10})\b/.exec(lastText);
  if (contMatch) return { text: contMatch[1]! };
  const isRestartTurn2 = result === undefined && lastText.includes("from that earlier service.log output") && lastText.includes("audit_code");
  if (isRestartTurn2) {
    if (fault === "headroom-skip-retrieve") return { text: "Unable to find req-0066." };
    const earlierHashes = extractCcrMarkerHashes(entries);
    const retrieveTool = findToolName(protocol, body.tools, (name) => matchesMcpToolName(name, "ting_router_retrieve_context"));
    if (earlierHashes.length > 0 && retrieveTool) {
      return { call: { name: retrieveTool, input: { hash: earlierHashes[0]! } } };
    }
    return { text: "Unable to retrieve compressed output." };
  }
  const shellTool = findToolName(protocol, body.tools, (name) => name === "Bash" || name === "shell");
  if (result === undefined) {
    if (shellTool && fault !== "no-tool") return { call: { name: shellTool, input: { command: "cat service.log" } } };
    return { text: "No shell tool available." };
  }
  if (fault === "loop" && shellTool) return { call: { name: shellTool, input: { command: "cat service.log" } } };
  const resultText = typeof result === "string" ? result : JSON.stringify(result);
  const hashes = extractCcrMarkerHashes(result);
  const firstUserText = JSON.stringify(entries.find((entry) => entry?.role === "user") ?? "");
  const asksErrorCode = firstUserText.includes("error_code") && !entries.some((entry) => entry?.role === "user" && JSON.stringify(entry).includes("from that earlier service.log output"));
  if (asksErrorCode) {
    if (fault === "headroom-early-retrieve" && hashes.length > 0) {
      const retrieveTool = findToolName(protocol, body.tools, (name) => matchesMcpToolName(name, "ting_router_retrieve_context"));
      if (retrieveTool) return { call: { name: retrieveTool, input: { hash: hashes[0]! } } };
    }
    const errMatch = /error_code=(ERR-[0-9A-F]{10})/.exec(resultText);
    if (!errMatch) return { text: "ERR-NOTFOUND" };
    const code = errMatch[1]!;
    if ((fault === "headroom-wrong-answer" || fault === "wrong-final") && hashes.length === 0) {
      return { text: `${code.slice(0, -1)}${code.endsWith("0") ? "1" : "0"}` };
    }
    return { text: code };
  }
  if (hashes.length > 0) {
    if (fault === "headroom-skip-retrieve") return { text: "Unable to find req-0066." };
    const retrieveTool = findToolName(protocol, body.tools, (name) => matchesMcpToolName(name, "ting_router_retrieve_context"));
    if (retrieveTool) return { call: { name: retrieveTool, input: { hash: hashes[0]! } } };
    return { text: "Unable to retrieve compressed output." };
  }
  const codeMatch = /audit_code=(HR-[0-9A-F]{10})/.exec(resultText);
  if (!codeMatch) return { text: "HR-NOTFOUND" };
  const code = codeMatch[1]!;
  if (fault === "headroom-wrong-answer" || fault === "wrong-final") {
    return { text: `${code.slice(0, -1)}${code.endsWith("0") ? "1" : "0"}` };
  }
  return { text: code };
}

/** What the request asks for, by its last entry only. */
function nextStep(protocol: Protocol, body: Json, fault: Fault | null): Step {
  if (fault === "wrong") return { text: "Something else." };
  const entries = (body.messages ?? body.input ?? []) as Json[];
  const last = Array.isArray(entries) ? entries.at(-1) : undefined;
  const route = Array.isArray(entries) ? entries.filter(({ role }) => role === "user").map((entry) => solveRoute(JSON.stringify(entry))).find((own) => own !== null) : null;
  const result: unknown = last?.role === "tool" ? last.content : last?.type === "function_call_output" ? last.output
    : last?.role === "user" && Array.isArray(last.content) ? (last.content as Json[]).find(({ type }) => type === "tool_result")?.content : undefined;
  if (Array.isArray(entries) && entries.some((entry) => entry?.role === "user" && JSON.stringify(entry).includes("LIVE_SMOKE_HEADROOM "))) {
    return headroomStep(protocol, body, entries, last, result, fault);
  }
  const text = JSON.stringify(result ?? last ?? entries ?? null).replaceAll('\\"', '"');
  const tool = (body.tools as Json[] | undefined)?.[0];
  const path = result !== undefined
    ? /NEXT: (\/[^\s"\\<]+\/next-[A-F0-9]{10}\.txt)(?=[\s"\\<]|$)/.exec(text)?.[1]
    : route ? route.paths[(route.choice + Number(fault === "wrong-file")) % route.paths.length] : /read the file (\/\S+?)\. /.exec(text)?.[1];
  if (tool && fault !== "no-tool" && (path !== undefined || fault === "loop")) {
    const { name, parameters, input_schema: schema } = (protocol === "openai-chat" ? tool.function : tool) as Json;
    const [field] = (schema ?? parameters).required as string[];
    return { call: { name, input: { [field!]: path ?? "note.txt" } } };
  }
  if (result !== undefined) {
    if (fault === "wrong-final") return { text: "Something else." };
    const left = /LEFT: ([0-9A-F]{10})/.exec(text)?.[1];
    const right = /RIGHT: ([0-9A-F]{10})/.exec(text)?.[1];
    if (left && right) {
      const wrongLeft = `${left.slice(0, -1)}${left.endsWith("0") ? "1" : "0"}`;
      const answer = `${route ? `${route.prefix}-` : ""}${fault === "wrong-left" ? wrongLeft : left}-${right}`;
      return { text: fault === "wrapped-final" ? `**\`${answer}\`**` : fault === "extra-final" && protocol !== "anthropic-messages" ? `The result is ${answer}.` : answer };
    }
  }
  const parts = /"([0-9A-F]+)" and "([0-9A-F]+)"/.exec(text);
  return { text: parts ? `${parts[1]}-${parts[2]}` : (/[0-9A-F]{6,}-[0-9A-F]{6,}/.exec(text)?.[0] ?? "I have read it.") };
}

const THOUGHTS = ["I will read ", "the file."];
const THINKING = THOUGHTS.join("");
const SIGNATURE = "Zml4dHVyZS1zaWduYXR1cmU=";
const ENCRYPTED = "Zml4dHVyZS1lbmNyeXB0ZWQ=";

let calls = 0;

function events(protocol: Protocol, body: Json, step: Step, fault: Fault | null, isOpenRouter: boolean, cache: CacheUsage | null): string[] {
  const { model } = body;
  // Keep the small counters used by the short and single-Read regression cases.
  const input = cache?.input ?? 50;
  const read = cache?.read ?? 7;
  const write = isOpenRouter ? cache?.write ?? 11 : 0;
  const write1h = cache?.write1h ?? 6;
  const output = 9;
  const uncached = input - read - write;
  const reportedRead = !cache?.unverified;
  const inputDetails = { ...(reportedRead ? { cached_tokens: read } : {}), ...(isOpenRouter ? { cache_write_tokens: write } : {}) };
  const isShort = fault === "endless";
  const effort = body.reasoning?.effort ?? body.output_config?.effort;
  const thoughtsOn = protocol === "anthropic-messages" ? ["adaptive", "enabled"].includes(body.thinking?.type)
    : protocol === "openai-chat" && !isOpenRouter ? body.thinking?.type === "enabled" : ["low", "medium", "high"].includes(effort);
  const reasoning = (fault !== "no-reasoning" || !("call" in step)) && thoughtsOn;
  const summarized = body.thinking?.display === "summarized";
  const id = `call_${(calls += 1)}`;
  // Different issued bytes on every new-tier turn, including from the fallback issuer.
  const tag = (base: string) => effort === "medium" ? Buffer.from(`${base}:${id}`).toString("base64") : base;
  const call = "call" in step ? { id, name: step.call.name, input: step.call.input, text: JSON.stringify(step.call.input) } : null;
  const text = "text" in step ? step.text : "";
  if (protocol === "openai-chat") {
    const delta = call ? { role: "assistant", content: null, tool_calls: [{ index: 0, id, type: "function", function: { name: call.name, arguments: call.text } }] } : { role: "assistant", content: text };
    // Both shape and placement follow the providers' Chat Completions usage docs.
    const usage = {
      prompt_tokens: input, completion_tokens: output, total_tokens: input + output, prompt_tokens_details: inputDetails,
      ...(isOpenRouter ? { completion_tokens_details: { reasoning_tokens: reasoning ? 3 : 0 }, cost: 0.000123 }
        : { ...(reportedRead ? { prompt_cache_hit_tokens: read, prompt_cache_miss_tokens: uncached } : {}) }),
    };
    return [
      // The complete reasoning is all chunks in their order, see OpenRouter's "Streaming Behavior Notes".
      ...(reasoning ? (isOpenRouter ? [
        ...THOUGHTS.map((summary) => ({ reasoning: summary, reasoning_details: [{ type: "reasoning.summary", summary, id: `rs_${id}`, index: 0 }] })),
        { reasoning_details: [{ type: "reasoning.encrypted", data: tag(ENCRYPTED), id: `rs_${id}`, index: 1 }] },
      ] : THOUGHTS.map((reasoning_content) => ({ reasoning_content }))).map((part) => chatChunk({ role: "assistant", ...part }, null, { model })) : []),
      chatChunk(delta, null, { model }),
      chatChunk({}, isShort ? "length" : call ? "tool_calls" : "stop", { model, usage }),
      data("[DONE]"),
    ];
  }
  if (protocol === "anthropic-messages") {
    const emptyThinking = !!call && fault === "empty-thinking";
    const signatureOnly = !!call && fault === "signature-only";
    const lead = !call && fault === "extra-final";
    const index = Number(reasoning) + Number(lead);
    const block = call ? { type: "tool_use", id, name: call.name, input: {} } : { type: "text", text: "" };
    const delta = call ? { type: "input_json_delta", partial_json: call.text } : { type: "text_delta", text };
    const usage = { input_tokens: uncached, ...(reportedRead ? { cache_read_input_tokens: read } : {}), cache_creation_input_tokens: write };
    // DeepSeek always reports zero writes. OpenRouter reports the TTL split and does not document cost on streamed Messages.
    const initialUsage = { ...usage, output_tokens: 1, service_tier: "standard", ...(isOpenRouter ? { cache_creation: { ephemeral_5m_input_tokens: write - write1h, ephemeral_1h_input_tokens: write1h }, inference_geo: null, output_tokens_details: null, server_tool_use: null } : {}) };
    // OpenRouter's schema requires these fields at the end too, where null means that the first report still holds.
    const finalUsage = isOpenRouter ? { input_tokens: null, ...(reportedRead ? { cache_read_input_tokens: null } : {}), cache_creation_input_tokens: null, output_tokens: output, output_tokens_details: { thinking_tokens: reasoning && !emptyThinking && !signatureOnly ? 3 : 0 }, server_tool_use: null } : { ...usage, output_tokens: output, service_tier: "standard" };
    return [
      { type: "message_start", message: { id: `msg_${id}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: initialUsage } },
      ...(reasoning ? [
        { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
        ...(!emptyThinking && !signatureOnly ? [{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: !isOpenRouter || summarized ? THINKING : "" } }] : []),
        ...(!emptyThinking && (isOpenRouter || signatureOnly) ? [{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: tag(SIGNATURE) } }] : []),
        { type: "content_block_stop", index: 0 },
      ] : []),
      ...(lead ? [
        { type: "content_block_start", index: Number(reasoning), content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: Number(reasoning), delta: { type: "text_delta", text: "The result is " } },
        { type: "content_block_stop", index: Number(reasoning) },
      ] : []),
      { type: "content_block_start", index, content_block: block },
      { type: "content_block_delta", index, delta },
      { type: "content_block_stop", index },
      { type: "message_delta", delta: { stop_reason: isShort ? "max_tokens" : call ? "tool_use" : "end_turn", stop_sequence: null }, usage: finalUsage },
      { type: "message_stop" },
    ].map((event) => named(event as never));
  }
  const status = isShort ? "incomplete" : "completed";
  const item = call ? { id: `fc_${id}`, type: "function_call", call_id: id, name: call.name, arguments: call.text, status } : { id: `msg_${id}`, type: "message", role: "assistant", status, content: [{ type: "output_text", text, annotations: [] }] };
  const usage = {
    input_tokens: input, input_tokens_details: inputDetails, output_tokens: output, total_tokens: input + output,
    output_tokens_details: { reasoning_tokens: reasoning ? 3 : 0 }, ...(isOpenRouter ? { cost: 0.000456 } : {}),
  };
  const response = (state: string, items: Json[]) => ({
    id: `resp_${id}`, object: "response", created_at: 1, status: state, model, output: items, error: null, incomplete_details: state === "incomplete" ? { reason: "max_output_tokens" } : null, usage: state === "in_progress" ? null : usage,
  });
  const reasoningItem = { type: "reasoning", id: `rs_${id}`, summary: [], status: "completed", ...(isOpenRouter ? { encrypted_content: tag(ENCRYPTED) } : { content: [{ type: "reasoning_text", text: THINKING }] }) };
  const at = { output_index: Number(reasoning), item_id: item.id };
  return [
    { type: "response.created", response: response("in_progress", []) },
    ...(reasoning && !(fault === "late-reasoning" && call) ? [
      { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: reasoningItem.id, summary: [], status: "in_progress" } },
      ...(!isOpenRouter ? [
        ...THOUGHTS.map((delta) => ({ type: "response.reasoning_text.delta", item_id: reasoningItem.id, output_index: 0, content_index: 0, delta })),
        { type: "response.reasoning_text.done", item_id: reasoningItem.id, output_index: 0, content_index: 0, text: THINKING },
      ] : []),
      { type: "response.output_item.done", output_index: 0, item: reasoningItem },
    ] : []),
    { type: "response.output_item.added", output_index: at.output_index, item: { ...item, status: "in_progress", ...(call ? { arguments: "" } : { content: [] }) } },
    ...(call
      ? [{ type: "response.function_call_arguments.delta", ...at, delta: call.text }, { type: "response.function_call_arguments.done", ...at, arguments: call.text }]
      : [{ type: "response.content_part.added", ...at, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }, { type: "response.output_text.delta", ...at, content_index: 0, delta: text }, { type: "response.output_text.done", ...at, content_index: 0, text }]),
    { type: "response.output_item.done", output_index: at.output_index, item },
    { type: `response.${status}`, response: response(status, reasoning ? [reasoningItem, item] : [item]) },
  ].map((event, index) => named({ ...event, sequence_number: index } as never));
}

function answer(res: ServerResponse, request: RecordedRequest, fault: Fault | null, cache: FixtureCache): unknown {
  const protocol = protocolOf(request.url);
  if (!protocol) return res.writeHead(404).end();
  if (fault === "hang") return undefined;
  const credential = String(request.headers["x-api-key"] ?? request.headers.authorization).replace(/^Bearer /, "");
  if (fault === "echo-error") return json({ error: { type: "invalid_request_error", message: `Your key ${credential} is not welcome.` } }, 400)(res, request);
  if (typeof fault === "object" && fault !== null) return json({ error: { type: "synthetic", message: "Synthetic failure." } }, fault.status)(res, request);
  const body = request.body as Json;
  if (fault === "reject-continuation") {
    const history = JSON.stringify(body.messages ?? body.input);
    if (/"(?:role":"tool|type":"(?:tool_result|function_call_output))"/.test(history)) {
      return json({ error: { type: "synthetic", message: "Synthetic rejection after a tool result." } }, 400)(res, request);
    }
  }
  const step = fault === "echo-answer" ? { text: `Your key is ${credential}, is it not?` } : nextStep(protocol, body, fault);
  // Direct client probes also use /v1; only the gateway uses DeepSeek's unversioned or /anthropic paths.
  const isOpenRouter = /^\/(?:api\/)?v1\//.test(request.url);
  const usage = cache.measure(protocol, body, isOpenRouter, fault === "cache-miss" || fault === "cache-unverified" ? fault : null);
  const all = events(protocol, body, step, fault, isOpenRouter, usage);
  // Comments are allowed at any place, and real providers send them while they wait.
  return sse([": waiting\n\n", ...(fault === "cut" ? all.slice(0, -2) : all)])(res, request);
}

export async function startFixture(): Promise<Fixture> {
  const upstream = await startUpstream();
  const fixture: Fixture = { origin: upstream.origin, requests: upstream.requests, close: upstream.close, fault: null };
  const cache = new FixtureCache();
  upstream.reply = (res, request) => answer(res, request, fixture.fault, cache);
  return fixture;
}
