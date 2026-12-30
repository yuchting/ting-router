import { randomUUID } from "node:crypto";
import {
  assertReadable, checkContent, checkFunction, compactTexts, count, encodeNative, errorIn, finishCalls, isReasoningLevel, isSlot, onlyTexts, portable, readText, reasoningToBudget, reasoningToEffort, refuseFields, RequestReader, shouldOmitThinking, sseMessage, textBlocks, ToolSequence, usageOf, withSlots,
  type CoreEvent, type CoreFinish, type CoreReasoning, type CoreRequest, type CoreResult, type CoreTool, type CoreTurn, type CoreUsage, type Dialect, type Ending, type MediaBlock, type OpaqueSlot, type PortableRequest, type ReasoningDisplay, type ReasoningLevel, type StreamDecoder, type StreamMonitor, type TextBlock, type ThinkingBlock, type ToolCall, type ToolResult,
} from "./core.ts";
import type { JsonWork, Reservation, StreamState } from "./budget.ts";
import { incompleteStream, invalidForProvider, invalidParameter, invalidResponse, unsupportedOutput, type GatewayError } from "./errors.ts";
import { Fields, isEmpty, isObject, type JsonObject } from "./json.ts";
import { providerFailure } from "../provider-client.ts";
import type { ProviderTarget } from "../providers.ts";

/** This protocol requires an output limit; clients of the others may leave it out. */
export const DEFAULT_MAX_TOKENS = 8_192;
const CACHE_EPHEMERAL = { type: "ephemeral" };

const FINISH: Record<string, CoreFinish> = { end_turn: "stop", stop_sequence: "stop", max_tokens: "length", model_context_window_exceeded: "length", tool_use: "tool_calls", refusal: "refusal" };
const FINISH_OUT: Record<CoreFinish, string> = { stop: "end_turn", length: "max_tokens", tool_calls: "tool_use", refusal: "refusal" };

const ERROR_TYPES: Record<number, string> = {
  401: "authentication_error", 402: "billing_error", 403: "permission_error", 404: "not_found_error", 409: "conflict_error", 413: "request_too_large", 429: "rate_limit_error", 504: "timeout_error", 529: "overloaded_error",
};

export const anthropicMessages: Dialect = {
  protocol: "anthropic-messages",
  endpoint: "/v1/messages",
  modelsEndpoint: "/v1/models",

  checkNative: (body) => refuseFields(body),
  checkInput,
  isResult: (body) => Array.isArray(body.content),
  createMonitor,
  decodeRequest,
  encodeRequest,
  decodeResult,

  encodeResult({ blocks, finish, truncated, usage }, model, clientBody, json) {
    const omitThinking = shouldOmitThinking(clientBody);
    const visible = omitThinking ? blocks.filter((block) => block.type !== "thinking") : blocks;
    // A call that was cut off has no valid input. The stop reason tells the client.
    const content = (truncated ? visible.slice(0, -1) : visible).map((block) => {
      if (block.type === "thinking") return { type: "thinking", thinking: block.text, signature: "" };
      if (block.type === "text") return { type: "text", text: block.text, citations: null };
      const input = json.parse(block.arguments);
      if (!input) throw invalidResponse("The provider returned tool arguments that are not a JSON object.");
      return { type: "tool_use", id: block.id, name: block.name, input };
    });
    return { ...messageStart(model), content, stop_reason: FINISH_OUT[finish], usage: encodeUsage(usage) };
  },

  createDecoder: (state) => new MessagesDecoder(state),
  createEncoder: (model, clientBody) => createEncoder(model, clientBody),

  endingOf(body) {
    if (errorIn(body) !== null) return "failed";
    return isReason(body.stop_reason) ? endingFor(body.stop_reason) : "missing";
  },

  assess(body) {
    if (body.error !== undefined && body.error !== null) throw providerFailure(null, body.error);
    if (typeof body.stop_reason !== "string") throw invalidResponse();
    return ["end_turn", "stop_sequence", "tool_use"].includes(body.stop_reason) ? "complete" : "incomplete";
  },

  errorBody,
  streamError: (error) => sseMessage(errorBody(error), "error"),
  testBody: (model) => ({ model, max_tokens: 16, messages: [{ role: "user", content: "Reply with the word OK." }] }),
};

function errorBody({ status, message, details }: GatewayError): JsonObject {
  const type = ERROR_TYPES[status] ?? (status >= 500 ? "api_error" : "invalid_request_error");
  return { type: "error", error: { type, message, ...(details ? { details } : {}) } };
}

function messageStart(model: string): JsonObject {
  return { id: `msg_${randomUUID().replaceAll("-", "")}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, stop_details: null };
}

/** Input tokens exclude cached ones here. Unknown counts are null. */
function encodeUsage(usage: CoreUsage | null): JsonObject {
  if (!usage) return { input_tokens: null, output_tokens: null, cache_read_input_tokens: null, cache_creation_input_tokens: null };
  const { input, output, cacheRead, cacheWrite } = usage;
  return {
    input_tokens: Math.max(0, input - (cacheRead ?? 0) - (cacheWrite ?? 0)),
    output_tokens: output,
    cache_read_input_tokens: cacheRead ?? null,
    cache_creation_input_tokens: cacheWrite ?? null,
  };
}

function decodeUsage(value: JsonObject): CoreUsage | null {
  const [input, cacheRead, cacheWrite] = [count(value.input_tokens), count(value.cache_read_input_tokens), count(value.cache_creation_input_tokens)];
  const reasoning = isObject(value.output_tokens_details) ? count(value.output_tokens_details.thinking_tokens) : undefined;
  return usageOf(input === undefined ? undefined : input + (cacheRead ?? 0) + (cacheWrite ?? 0), count(value.output_tokens), { cacheRead, cacheWrite, reasoning });
}

const CONTENT_EVENTS = new Set<unknown>(["content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);

const COMPLETE_REASONS: ReadonlySet<string> = new Set(["end_turn", "stop_sequence", "tool_use"]);
const CUT_REASONS: ReadonlySet<string> = new Set(["max_tokens", "model_context_window_exceeded", "refusal", "pause_turn", "schema_enforcement_failed"]);

function isReason(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function endingFor(reason: string): Ending {
  return COMPLETE_REASONS.has(reason) ? "completed" : CUT_REASONS.has(reason) ? "incomplete" : "unknown";
}

function createMonitor(state: StreamState): StreamMonitor {
  let started = false;
  let stopReason = "";
  const openBlocks = new Set<unknown>();
  return {
    step(_message, value) {
      if (!value) throw invalidResponse();
      const { type, index } = value;
      if (type === "error") throw providerFailure(null, value.error);
      if (type === "message_start") {
        if (started || !isObject(value.message)) throw invalidResponse();
        started = true;
      } else if (CONTENT_EVENTS.has(type) && !started) {
        throw invalidResponse();
      } else if (type === "content_block_start") {
        if (openBlocks.has(index)) throw invalidResponse();
        state.entry();
        openBlocks.add(index);
      } else if (type === "content_block_stop") {
        openBlocks.delete(index);
      } else if (type === "message_delta") {
        if (isObject(value.delta) && isReason(value.delta.stop_reason)) stopReason = value.delta.stop_reason;
      } else if (type === "message_stop") {
        if (stopReason === "" || openBlocks.size > 0) throw incompleteStream();
        return "done";
      }
      return started ? "open" : "waiting";
    },
    ending: () => endingFor(stopReason),
    end() {
      throw incompleteStream();
    },
  };
}

function checkInput(body: JsonObject): void {
  const fields = new Fields(body, "");
  // Zero is valid: it fills the prompt cache without an answer.
  if (fields.number("max_tokens", { min: 0, max: 100_000_000, integer: true }) === undefined) throw invalidParameter("max_tokens", "is required");
  checkContent(fields, "system", ["text"]);
  const messages = fields.sections("messages");
  if (messages.length === 0) throw invalidParameter("messages", "must be a non-empty list");
  for (const message of messages) {
    message.string("role");
    const content = checkContent(message, "content", ["text"]);
    if (content === undefined) throw message.invalid("content", "is required");
    for (const block of content === "list" ? message.sections("content") : []) {
      const type = block.string("type");
      if (type === "tool_use") {
        block.string("id");
        block.string("name");
        block.section("input");
      } else if (type === "tool_result") {
        block.string("tool_use_id");
        checkContent(block, "content", ["text"]);
      }
    }
  }
  for (const tool of fields.sections("tools")) {
    if ((tool.optionalString("type") ?? "custom") !== "custom") continue;
    checkFunction(tool, "input_schema");
    if (tool.take("input_schema") === undefined) throw tool.invalid("input_schema", "is required");
  }
  const choice = fields.section("tool_choice");
  if (choice?.string("type") === "tool") choice.string("name");
  if (!fields.list("stop_sequences").every((entry) => typeof entry === "string")) throw fields.invalid("stop_sequences", "must contain strings");
  fields.number("temperature", { min: 0, max: 1 });
  fields.number("top_p", { min: 0, max: 1 });
  for (const name of ["thinking", "metadata", "output_config"]) fields.section(name);
}

function decodeRequest(body: JsonObject, memory?: Reservation): CoreRequest {
  const reader = new RequestReader("anthropic-messages", body, memory);
  const maxTokens = reader.setting("max_tokens", (fields) => {
    const limit = fields.number("max_tokens", { min: 1, max: 100_000_000, integer: true });
    if (limit === undefined) throw invalidParameter("max_tokens", "is required");
    return limit;
  });
  const stop = reader.setting("stop_sequences", (fields) => {
    const list = fields.list("stop_sequences");
    if (!list.every((entry): entry is string => typeof entry === "string")) throw fields.invalid("stop_sequences", "must contain strings");
    return list;
  }) ?? [];
  const request: CoreRequest = {
    stream: reader.setting("stream", (fields) => fields.boolean("stream")) ?? false,
    system: reader.setting("system", (fields) => reader.texts(fields, "system", ["text"])) ?? [],
    turns: reader.list("messages").flatMap((message, index) => {
      const turns = reader.entry(message, () => decodeMessage(reader, message, `messages[${index}]`));
      return isSlot(turns) ? [{ role: "opaque" as const, blocks: [turns] }] : turns;
    }),
    tools: reader.list("tools").map((tool, index) => reader.entry(tool, () => decodeTool(reader, tool, `tools[${index}]`))),
    maxTokens,
    temperature: reader.setting("temperature", (fields) => fields.number("temperature", { min: 0, max: 1 })),
    topP: reader.setting("top_p", (fields) => fields.number("top_p", { min: 0, max: 1 })),
    ...(stop.length > 0 ? { stop } : {}),
  };
  reader.setting("messages", () => {
    if (request.turns.length === 0) throw invalidParameter("messages", "must not be empty");
  });
  reader.setting("tool_choice", (fields) => {
    if (fields.take("tool_choice") === undefined) return;
    const choice = fields.nested("tool_choice");
    const type = choice.take("type");
    if (type === "tool") request.toolChoice = { name: choice.string("name") };
    else if (type === "auto" || type === "none") request.toolChoice = type;
    else if (type === "any") request.toolChoice = "required";
    else throw choice.unsupported("type");
    const single = choice.boolean("disable_parallel_tool_use");
    if (single !== undefined) request.parallelTools = !single;
    choice.finish();
  });
  const thinking = reader.setting("thinking", (fields) => decodeThinking(fields.section("thinking")));
  const outputReasoning = reader.setting("output_config", (fields): CoreReasoning | undefined => {
    const outputConfig = fields.section("output_config");
    const effort = outputConfig?.take("effort");
    if (effort !== undefined && effort !== "none" && !isReasoningLevel(effort)) outputConfig!.reject("effort");
    outputConfig?.finish();
    return effort === "none" ? { mode: "none" } : isReasoningLevel(effort) ? { mode: "level", level: effort } : undefined;
  });
  const reasoning: CoreReasoning | undefined =
    thinking?.reasoning.mode === "none"
      ? thinking.reasoning
      : outputReasoning ?? thinking?.reasoning;
  if (reasoning) request.reasoning = reasoning;
  if (thinking?.display && reasoning?.mode !== "none") request.reasoningDisplay = thinking.display;
  reader.fields.neutral("metadata", isEmpty);
  return reader.finish(request);
}

function decodeThinking(thinking: Fields | undefined): { reasoning: CoreReasoning; display?: ReasoningDisplay | undefined } | undefined {
  if (!thinking) return undefined;
  const type = thinking.take("type");
  if (type === "disabled") {
    thinking.finish();
    return { reasoning: { mode: "none" } };
  }
  if (type !== "enabled" && type !== "adaptive") throw thinking.unsupported("type");
  const budgetTokens = type === "enabled" ? thinking.number("budget_tokens", { min: 1024, max: 100_000_000, integer: true }) : undefined;
  const display = thinking.optionalString("display");
  const isKnown = display === "summarized" || display === "omitted";
  // How thinking is shown says nothing about how much of it there is.
  if (display !== undefined && !isKnown) thinking.reject("display");
  thinking.finish();
  return { reasoning: budgetTokens === undefined ? { mode: "auto" } : { mode: "budget", budgetTokens }, display: isKnown ? display : undefined };
}

function decodeMessage(reader: RequestReader, entry: unknown, at: string): CoreTurn[] {
  const opaque: OpaqueSlot[] = [];
  const message = reader.open(entry, at, opaque);
  const role = message.take("role");
  if (role !== "user" && role !== "assistant") throw message.unsupported("role");
  const content = message.take("content");
  message.finish();
  const path = message.at("content");
  if (typeof content === "string") {
    if (content === "") throw invalidParameter(path, "must not be empty");
    return [{ role, blocks: textBlocks([content]), ...withSlots(opaque) }];
  }
  if (!Array.isArray(content) || content.length === 0) throw invalidParameter(path, "must be a non-empty string or list");

  const results: (ToolResult<OpaqueSlot> | OpaqueSlot)[] = [];
  const texts: (TextBlock | OpaqueSlot)[] = [];
  const assistant: (ThinkingBlock | TextBlock | ToolCall | OpaqueSlot)[] = [];
  const others = role === "user" ? texts : assistant;
  for (const [index, raw] of (content as unknown[]).entries()) {
    const at = `${path}[${index}]`;
    const block = reader.entry(raw, () => decodeBlock(reader, raw, at, role, texts.length > 0));
    if (isSlot(block)) (block.tag === "tool_result" && role === "user" && texts.length === 0 ? results : others).push(block);
    else if (block.type === "tool_result") results.push(block);
    else if (block.type !== "text") assistant.push(block);
    else if (block.text !== "" || block.opaque) others.push(block);
  }
  if (role === "assistant") {
    assertReadable(assistant, message);
    return [{ role, blocks: assistant, ...withSlots(opaque) }];
  }
  assertReadable([...results, ...texts], message);
  return [
    ...(results.length > 0 ? [{ role: "tool" as const, blocks: results, ...withSlots(opaque) }] : []),
    ...(texts.length > 0 ? [{ role: "user" as const, blocks: texts, ...withSlots(results.length > 0 ? [] : opaque) }] : []),
  ];
}

function decodeBlock(reader: RequestReader, raw: unknown, path: string, role: "user" | "assistant", hasText: boolean): ThinkingBlock | TextBlock | ToolCall | ToolResult<OpaqueSlot> | OpaqueSlot {
  const type = isObject(raw) ? raw.type : undefined;
  if (type === "text") return reader.text(raw, path, ["text"]);
  const opaque: OpaqueSlot[] = [];
  const block = reader.open(raw, path, opaque);
  block.skip("type");
  if (type === "tool_use" && role === "assistant") {
    const input = block.take("input") ?? {};
    if (!isObject(input)) throw block.invalid("input", "must be an object");
    block.neutral("caller", (value) => isObject(value) && value.type === "direct");
    const call = { type: "tool_call" as const, id: block.string("id"), name: block.string("name"), arguments: JSON.stringify(input) };
    block.finish();
    return { ...call, ...withSlots(opaque) };
  }
  if (type === "thinking" && role === "assistant") {
    const text = block.optionalString("thinking") ?? "";
    // Kept, but no reason to refuse the block: it means nothing to another provider.
    const signature = block.optionalString("signature");
    if (signature) opaque.push(reader.slot("signature", signature));
    block.finish();
    return { type: "thinking", text, ...withSlots(opaque) };
  }
  if (type === "redacted_thinking" && role === "assistant") {
    block.optionalString("data");
    block.finish();
    return reader.slot(type, raw);
  }
  if (type === "tool_result" && role === "user") {
    if (hasText) throw invalidParameter(block.path, "must come before the text of its message");
    block.neutral("is_error", (value) => value === false);
    const result = { type: "tool_result" as const, id: block.string("tool_use_id"), texts: reader.texts(block, "content", ["text"]) };
    block.finish();
    return { ...result, ...withSlots(opaque) };
  }
  throw block.unsupported("type");
}

function decodeTool(reader: RequestReader, raw: unknown, path: string): CoreTool {
  const opaque: OpaqueSlot[] = [];
  const tool = reader.open(raw, path, opaque);
  // The definition of a server tool is not that of a function with more fields.
  if ((tool.take("type") ?? "custom") !== "custom") throw tool.unsupported("type");
  const description = tool.take("description");
  if (description !== undefined && typeof description !== "string") throw tool.invalid("description", "must be a string");
  const parameters = tool.take("input_schema");
  if (!isObject(parameters)) throw tool.invalid("input_schema", "must be an object");
  const strict = tool.boolean("strict");
  const result: CoreTool = { name: tool.string("name"), parameters, ...(description === undefined ? {} : { description }), ...(strict === undefined ? {} : { strict }) };
  tool.finish();
  return { ...result, ...withSlots(opaque) };
}

function encodeRequest(core: CoreRequest, model: string, json: JsonWork): JsonObject {
  if (core.native?.protocol === "anthropic-messages") return encodeNative(core.native, model);
  const request = portable(core);
  if ((request.temperature ?? 0) > 1) throw invalidForProvider("temperature", "must be at most 1 for the provider of this model");
  const messages: { role: string; content: JsonObject[] }[] = [];
  for (const turn of request.turns) {
    const role = turn.role === "assistant" ? "assistant" : "user";
    const content = turn.blocks.filter((block): block is TextBlock | MediaBlock | ToolCall | ToolResult => block.type !== "thinking").map((block) => encodeBlock(block, json));
    if (content.length === 0) continue;
    const last = messages.at(-1);
    // Tool results and the text after them belong to one user message here.
    if (last?.role === role) last.content.push(...content);
    else messages.push({ role, content });
  }
  // Attach deterministic 5-minute prompt-cache breakpoints on stable boundaries (at most 3).
  const system = request.system.map((text, index) => ({
    type: "text",
    text,
    ...(index === request.system.length - 1 && text.length > 0 ? { cache_control: CACHE_EPHEMERAL } : {}),
  }));
  const tools = request.tools.map(({ parameters, ...tool }, index) => ({
    ...tool,
    input_schema: parameters,
    ...(index === request.tools.length - 1 ? { cache_control: CACHE_EPHEMERAL } : {}),
  }));
  if (messages.length >= 2) {
    const prefix = messages[messages.length - 2]!.content;
    for (let index = prefix.length - 1; index >= 0; index--) {
      const block = prefix[index]!;
      if (block.type !== "text" || (typeof block.text === "string" && block.text.length > 0)) {
        prefix[index] = { ...block, cache_control: CACHE_EPHEMERAL };
        break;
      }
    }
  }
  const reasoningFields = encodeReasoningFields(request.reasoning, request.reasoningDisplay, request.maxTokens, model);
  const outputConfig = { ...reasoningFields.outputConfig, ...(request.format?.type === "json_schema" ? { format: { type: "json_schema", schema: request.format.schema } } : {}) };
  return {
    model,
    max_tokens: reasoningFields.maxTokens,
    messages,
    ...(system.length > 0 ? { system } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...encodeToolChoice(request),
    ...(reasoningFields.thinking ? { thinking: reasoningFields.thinking } : {}),
    ...(isEmpty(outputConfig) ? {} : { output_config: outputConfig }),
    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    ...(request.topP === undefined ? {} : { top_p: request.topP }),
    ...(request.stop === undefined ? {} : { stop_sequences: request.stop }),
    ...(request.stream ? { stream: true } : {}),
  };
}

function isToolResultMessage(entry: unknown): boolean {
  return isObject(entry) && entry.role === "user" && Array.isArray(entry.content) && (entry.content as unknown[]).some((block) => isObject(block) && block.type === "tool_result");
}

function hasToolUseBlock(entry: unknown): boolean {
  return isObject(entry) && entry.role === "assistant" && Array.isArray(entry.content) && (entry.content as unknown[]).some((block) => isObject(block) && block.type === "tool_use");
}

function startsWithSignedThinking(blocks: readonly unknown[]): boolean {
  return (
    blocks.length > 0 &&
    isObject(blocks[0]) &&
    ((blocks[0].type === "thinking" && typeof blocks[0].signature === "string" && blocks[0].signature !== "") || blocks[0].type === "redacted_thinking")
  );
}

/**
 * Whether a translated request asks for thinking with a budget in the middle of
 * a tool loop. That needs the signed thinking before the call, which no other
 * protocol has; see stripUnsignedThinkingBlocks().
 */
export function lacksSignedThinking({ thinking, messages }: JsonObject): boolean {
  return isObject(thinking) && thinking.budget_tokens !== undefined && Array.isArray(messages) && isToolResultMessage(messages.at(-1));
}

interface MergedRawTurn {
  role: string;
  entries: unknown[];
  hasToolResult: boolean;
  hasToolUse: boolean;
}

/**
 * Strips unsigned or empty-signature thinking blocks from assistant history
 * without mutating the request body. Used on Combo native Anthropic passthrough
 * after a cross-protocol fallback turn. Adjacent same-role messages are merged
 * into logical turns first to match Anthropic semantics. In manual thinking
 * mode, refuses an active tool-use continuation whose assistant turn lacks a
 * leading signed thinking block so Combo skips the candidate instead of sending 400.
 */
export function stripUnsignedThinkingBlocks(body: JsonObject): JsonObject {
  if (!Array.isArray(body.messages)) return body;
  const rawMessages = body.messages as unknown[];
  const turns: MergedRawTurn[] = [];
  for (const entry of rawMessages) {
    const role = isObject(entry) && typeof entry.role === "string" ? entry.role : "";
    const toolResult = isToolResultMessage(entry);
    const toolUse = hasToolUseBlock(entry);
    const prev = turns.at(-1);
    if (role !== "" && prev && prev.role === role) {
      prev.entries.push(entry);
      prev.hasToolResult ||= toolResult;
      prev.hasToolUse ||= toolUse;
    } else {
      turns.push({ role, entries: [entry], hasToolResult: toolResult, hasToolUse: toolUse });
    }
  }
  const manualThinking = isObject(body.thinking) && body.thinking.type === "enabled";
  let activeToolLoopStart = -1;
  if (manualThinking && turns.length > 0 && (turns.at(-1)!.hasToolResult || turns.at(-1)!.hasToolUse)) {
    activeToolLoopStart = turns.length - 1;
    while (activeToolLoopStart > 0) {
      const prev = turns[activeToolLoopStart - 1]!;
      if (prev.role === "assistant" || prev.hasToolResult) {
        activeToolLoopStart -= 1;
      } else {
        break;
      }
    }
  }
  let changed = false;
  const outputMessages: unknown[] = [];
  for (let turnIdx = 0; turnIdx < turns.length; turnIdx++) {
    const turn = turns[turnIdx]!;
    if (turn.role !== "assistant") {
      outputMessages.push(...turn.entries);
      continue;
    }
    const inActiveToolLoop = manualThinking && activeToolLoopStart !== -1 && turnIdx >= activeToolLoopStart;
    const turnSurvivingBlocks: unknown[] = [];
    for (const entry of turn.entries) {
      if (!isObject(entry) || !Array.isArray(entry.content)) {
        outputMessages.push(entry);
        turnSurvivingBlocks.push({ type: "non_thinking" });
        continue;
      }
      const filtered = (entry.content as unknown[]).filter(
        (block) => !(isObject(block) && block.type === "thinking" && (typeof block.signature !== "string" || block.signature === "")),
      );
      if (filtered.length !== entry.content.length) changed = true;
      if (filtered.length === 0) {
        changed = true;
        continue;
      }
      turnSurvivingBlocks.push(...filtered);
      outputMessages.push(filtered.length === entry.content.length ? entry : { ...entry, content: filtered });
    }
    if (turnSurvivingBlocks.length === 0) {
      throw invalidForProvider("messages", "assistant turn contains only unsigned thinking blocks");
    }
    if (inActiveToolLoop && !startsWithSignedThinking(turnSurvivingBlocks)) {
      throw invalidForProvider("messages", "manual thinking requires a signed thinking block on the active tool-use assistant turn");
    }
  }
  return changed ? { ...body, messages: outputMessages } : body;
}

const MAX_BREAKPOINTS = 4;
const CLAUDE_API_ORIGIN = "https://api.anthropic.com";

/**
 * Whether the provider is known to follow the documented rules for cache
 * markers: a Claude account, or the Claude API itself. The name of a model
 * proves nothing, and any other server with this protocol can have its own rules.
 */
export function hasClaudeCache({ route, baseUrl }: Pick<ProviderTarget, "route" | "baseUrl">): boolean {
  return route === "claude-oauth" || baseUrl.origin === CLAUDE_API_ORIGIN;
}

/** The lifetime that a tool, a block or the request itself asks for, or null without a marker. */
function cacheLifetime(holder: JsonObject): unknown {
  const { cache_control: marker } = holder;
  return isObject(marker) && marker.type === "ephemeral" ? (marker.ttl ?? "5m") : null;
}

/** Thinking and empty texts. The automatic breakpoint goes to the block before them. */
function isUncacheable(block: JsonObject): boolean {
  return block.type === "thinking" || block.type === "redacted_thinking" || (block.type === "text" && block.text === "");
}

/**
 * Refuses cache markers that the Claude API is documented to refuse: more than
 * four breakpoints, 1h after 5m, and one on a tool that is loaded later. It
 * changes nothing, since only the client knows which marker it can do without.
 *
 * Left to the provider: markers inside a block, lifetimes that are not known
 * here, the settings of toolsets, and an automatic breakpoint for a block that
 * has one already. The documentation does not settle all of these.
 */
export function checkCacheMarkers(body: JsonObject): void {
  let count = 0;
  let hasShort = false;
  /** Of the last block that can have a breakpoint. */
  let last: unknown = null;
  const add = (path: string, lifetime: unknown) => {
    count += 1;
    if (count > MAX_BREAKPOINTS) throw invalidForProvider(path, `is one cache breakpoint too many: the provider of this model accepts at most ${MAX_BREAKPOINTS}`);
    if (lifetime === "1h" && hasShort) throw invalidForProvider(path, 'must not have the ttl "1h" after a cache breakpoint of 5 minutes');
    hasShort ||= lifetime === "5m";
  };
  const visit = (blocks: unknown, path: string) => {
    if (typeof blocks === "string" && blocks !== "") last = null;
    if (!Array.isArray(blocks)) return;
    for (const [index, block] of (blocks as unknown[]).entries()) {
      if (!isObject(block)) continue;
      const lifetime = cacheLifetime(block);
      if (lifetime !== null) add(`${path}[${index}].cache_control`, lifetime);
      if (!isUncacheable(block)) last = lifetime;
    }
  };
  if (Array.isArray(body.tools)) {
    const deferred = (body.tools as unknown[]).findIndex((tool) => isObject(tool) && tool.defer_loading === true && cacheLifetime(tool) !== null);
    if (deferred !== -1) throw invalidForProvider(`tools[${deferred}].cache_control`, 'must not be set on a tool with "defer_loading"');
  }
  // The order in which the provider puts the prompt together.
  visit(body.tools, "tools");
  visit(body.system, "system");
  if (Array.isArray(body.messages)) for (const [index, message] of (body.messages as unknown[]).entries()) if (isObject(message)) visit(message.content, `messages[${index}].content`);
  const automatic = cacheLifetime(body);
  if (automatic !== null && automatic !== last) add("cache_control", automatic);
}

type AnthropicThinkingModel =
  | { kind: "adaptive-only"; canDisable: boolean }
  | { kind: "effort-compat" }
  | { kind: "budget" };

function classifyAnthropicThinkingModel(model: string): AnthropicThinkingModel {
  const leaf = model.trim().toLowerCase().split("/").pop() ?? "";
  if (/^claude-(?:opus|sonnet|haiku|fable|mythos)-(?:4[.-](?:[7-9]|\d{2,})|[5-9](?:[.-]\d+)?)(?:$|-|\.)/.test(leaf)) {
    const cannotDisable =
      /^claude-(?:fable|mythos)-/.test(leaf) ||
      /^claude-(?:opus|sonnet)-5[.-](?:[5-9]|\d{2,})(?:$|-|\.)/.test(leaf);
    return { kind: "adaptive-only", canDisable: !cannotDisable };
  }
  if (/^deepseek(?:$|-)/.test(leaf)) return { kind: "effort-compat" };
  return { kind: "budget" };
}

function toAnthropicAdaptiveEffort(level: ReasoningLevel): "low" | "medium" | "high" | "xhigh" | "max" {
  return level === "minimal" ? "low" : level;
}

function toAnthropicEffort(level: ReasoningLevel): "low" | "medium" | "high" | "max" {
  if (level === "minimal") return "low";
  if (level === "xhigh") return "max";
  return level;
}

function encodeReasoningFields(
  reasoning: CoreReasoning | undefined,
  reasoningDisplay: ReasoningDisplay | undefined,
  explicitMaxTokens: number | undefined,
  model: string,
): { maxTokens: number; thinking?: JsonObject; outputConfig?: JsonObject } {
  const defaultMax = explicitMaxTokens ?? DEFAULT_MAX_TOKENS;
  if (reasoning === undefined) {
    if (reasoningDisplay === undefined) return { maxTokens: defaultMax };
    const modelInfo = classifyAnthropicThinkingModel(model);
    if (modelInfo.kind === "adaptive-only" && !modelInfo.canDisable) {
      // Always-on adaptive Claude models (Fable, Mythos, 5.5+) can set display without altering effort.
      return { maxTokens: defaultMax, thinking: { type: "adaptive", display: reasoningDisplay } };
    }
    if (reasoningDisplay === "omitted") {
      // Off-by-default Claude models emit no upstream summaries without thinking; DeepSeek Messages
      // has no upstream display knob, and downstream Responses still suppresses thinking summaries.
      return { maxTokens: defaultMax };
    }
    throw invalidForProvider(
      "reasoning.summary",
      `requesting reasoning summaries without reasoning effort is not supported by ${model}`,
    );
  }
  const modelInfo = classifyAnthropicThinkingModel(model);
  if (reasoning.mode === "none") {
    if (modelInfo.kind === "adaptive-only" && !modelInfo.canDisable) {
      throw invalidForProvider("thinking", `disabling thinking is not supported by ${model}`);
    }
    return { maxTokens: defaultMax, thinking: { type: "disabled" } };
  }
  const displayField = reasoningDisplay ? { display: reasoningDisplay } : {};
  if (modelInfo.kind === "adaptive-only") {
    if (reasoning.mode === "budget") throw invalidForProvider("thinking.budget_tokens", "is not supported by adaptive-only Claude models");
    return {
      maxTokens: defaultMax,
      thinking: { type: "adaptive", ...displayField },
      ...(reasoning.mode === "level" ? { outputConfig: { effort: toAnthropicAdaptiveEffort(reasoning.level) } } : {}),
    };
  }
  if (modelInfo.kind === "effort-compat") {
    const effort =
      reasoning.mode === "level"
        ? toAnthropicEffort(reasoning.level)
        : reasoning.mode === "budget"
          ? toAnthropicEffort(reasoningToEffort(reasoning) as ReasoningLevel)
          : undefined;
    return {
      maxTokens: defaultMax,
      thinking: { type: "enabled" },
      ...(effort ? { outputConfig: { effort } } : {}),
    };
  }
  const requestedBudget = reasoningToBudget(reasoning)!;
  let maxTokens: number;
  let budgetTokens: number;
  if (explicitMaxTokens === undefined) {
    maxTokens = Math.max(DEFAULT_MAX_TOKENS, requestedBudget + 1024);
    budgetTokens = requestedBudget;
  } else {
    maxTokens = explicitMaxTokens;
    if (explicitMaxTokens <= 1024) throw invalidForProvider("max_tokens", "must be greater than 1024 when extended thinking is enabled");
    if (requestedBudget >= explicitMaxTokens) {
      if (reasoning.mode === "budget") throw invalidForProvider("max_tokens", "must be greater than thinking.budget_tokens");
      budgetTokens = explicitMaxTokens - 1;
    } else {
      budgetTokens = requestedBudget;
    }
  }
  return { maxTokens, thinking: { type: "enabled", budget_tokens: budgetTokens, ...displayField } };
}

function encodeToolChoice({ toolChoice, parallelTools, tools }: PortableRequest): JsonObject {
  if (toolChoice === undefined && (parallelTools !== false || tools.length === 0)) return {};
  if (toolChoice === "none") return { tool_choice: { type: "none" } };
  const choice = toolChoice === undefined || toolChoice === "auto" ? { type: "auto" } : toolChoice === "required" ? { type: "any" } : { type: "tool", ...toolChoice };
  return { tool_choice: { ...choice, ...(parallelTools === false ? { disable_parallel_tool_use: true } : {}) } };
}

function encodeBlock(block: TextBlock | MediaBlock | ToolCall | ToolResult, json: JsonWork): JsonObject {
  if (block.type === "text") return block;
  if (block.type === "media") {
    const { kind: type, source, name } = block;
    return { type, source: "url" in source ? { type: "url", url: source.url } : { type: "base64", media_type: source.mimeType, data: source.data }, ...(type === "document" && name !== undefined ? { title: name } : {}) };
  }
  if (!/^[A-Za-z0-9_-]+$/.test(block.id)) throw invalidForProvider("tool call ID", "may contain only letters, digits, '_' and '-' for the provider of this model");
  if (block.type === "tool_result") {
    const texts = onlyTexts(block.texts);
    const content = texts.length === block.texts.length ? compactTexts(texts, "text") : block.texts.map((part) => (typeof part === "string" ? { type: "text", text: part } : encodeBlock(part, json)));
    return { type: "tool_result", tool_use_id: block.id, content };
  }
  const input = block.arguments.trim() === "" ? {} : json.parse(block.arguments);
  if (!input) throw invalidForProvider("tool call arguments", "must be a JSON object");
  return { type: "tool_use", id: block.id, name: block.name, input };
}

function decodeFinish(value: unknown): CoreFinish {
  const finish = typeof value === "string" && Object.hasOwn(FINISH, value) ? FINISH[value] : undefined;
  if (!finish) throw unsupportedOutput(`stop_reason ${String(value).slice(0, 40)}`);
  return finish;
}

/**
 * Current models return thinking blocks without readable text unless asked
 * otherwise. Only blocks with text would be a visible loss.
 */
function isBlankThinking(block: JsonObject): boolean {
  return block.type === "redacted_thinking" || (block.type === "thinking" && isEmpty(block.thinking ?? ""));
}

function decodeResult(body: JsonObject, json: JsonWork): CoreResult {
  const content = (body.content as unknown[]).filter((entry) => !isObject(entry) || !isBlankThinking(entry));
  const blocks = content.map((entry, index): ThinkingBlock | TextBlock | ToolCall => {
    const block = new Fields(entry, `content[${index}]`, "output");
    if (isObject(entry) && entry.type === "text") return { type: "text", text: readText(block, ["text"]) };
    if (isObject(entry) && entry.type === "thinking") {
      block.skip("type");
      const text = block.string("thinking");
      block.optionalString("signature");
      block.finish();
      return { type: "thinking", text };
    }
    if (block.take("type") !== "tool_use") throw block.unsupported("type");
    return { type: "tool_call", id: block.string("id"), name: block.string("name"), arguments: JSON.stringify(block.take("input") ?? {}) };
  });
  return { ...finishCalls(blocks, decodeFinish(body.stop_reason), json), usage: isObject(body.usage) ? decodeUsage(body.usage) : null };
}

class MessagesDecoder implements StreamDecoder {
  private readonly tools: ToolSequence;
  private started = false;
  /** Block index of the open tool call, or null inside a text/thinking block. */
  private toolBlock: unknown = null;
  private thinkingBlock: unknown = null;
  private usage: JsonObject = {};
  private finish: CoreFinish | null = null;

  constructor(state: StreamState) {
    this.tools = new ToolSequence(state);
  }

  step(_message: unknown, value: JsonObject | null): CoreEvent[] {
    if (!value) throw invalidResponse();
    switch (value.type) {
      case "error":
        throw providerFailure(null, value.error);
      case "ping":
        return [];
      case "message_start":
        if (this.started || !isObject(value.message)) throw invalidResponse();
        this.started = true;
        this.addUsage(value.message.usage);
        return [];
      case "content_block_start":
        return this.startBlock(value.index, isObject(value.content_block) ? value.content_block : {});
      case "content_block_delta": {
        const delta = isObject(value.delta) ? value.delta : {};
        if (delta.type === "text_delta" && typeof delta.text === "string") return this.tools.text(delta.text);
        if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
          return delta.thinking === "" ? [] : this.tools.thinking(delta.thinking);
        }
        if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          return this.tools.arguments(value.index === this.toolBlock ? this.tools.current : -1, delta.partial_json);
        }
        if (delta.type === "signature_delta") return [];
        throw unsupportedOutput(String(delta.type));
      }
      case "content_block_stop":
        if (value.index === this.thinkingBlock) {
          this.thinkingBlock = null;
          return [];
        }
        if (value.index !== this.toolBlock) return [];
        this.toolBlock = null;
        this.tools.close();
        return [];
      case "message_delta":
        this.addUsage(value.usage);
        if (isObject(value.delta) && value.delta.stop_reason) this.finish = decodeFinish(value.delta.stop_reason);
        return [];
      case "message_stop":
        // An open tool call at the end of a regular answer means that events are missing.
        if (!this.started || !this.finish || (this.toolBlock !== null && this.finish !== "length" && this.finish !== "refusal")) throw incompleteStream();
        return this.tools.finish(this.finish, decodeUsage(this.usage));
      default:
        // The protocol asks clients to tolerate new event types. Content only arrives in the ones above.
        return [];
    }
  }

  end(): CoreEvent[] {
    throw incompleteStream();
  }

  private startBlock(index: unknown, block: JsonObject): CoreEvent[] {
    if (this.toolBlock !== null) throw unsupportedOutput("interleaved content blocks");
    if (!isEmpty(block.citations ?? [])) throw unsupportedOutput("citations");
    if (block.type === "text") return typeof block.text === "string" ? this.tools.text(block.text) : [];
    if (block.type === "thinking") {
      this.thinkingBlock = index;
      return typeof block.thinking === "string" && block.thinking !== "" ? this.tools.thinking(block.thinking) : [];
    }
    if (block.type === "redacted_thinking") return [];
    if (block.type !== "tool_use") throw unsupportedOutput(String(block.type));
    this.toolBlock = index;
    const events = this.tools.start(block.id, block.name);
    // Some servers send the complete input here instead of in deltas.
    if (block.input && !isEmpty(block.input)) events.push(...this.tools.arguments(this.tools.current, JSON.stringify(block.input)));
    return events;
  }

  /** Later counts are cumulative and replace earlier ones. */
  private addUsage(usage: unknown): void {
    if (!isObject(usage)) return;
    for (const name of ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "output_tokens"]) this.usage[name] = usage[name] ?? this.usage[name];
    if (usage.output_tokens_details !== undefined) this.usage.output_tokens_details = usage.output_tokens_details;
  }
}

function createEncoder(model: string, clientBody: JsonObject): (event: CoreEvent) => string {
  const omitThinking = shouldOmitThinking(clientBody);
  let started = false;
  let index = -1;
  let open: "thinking" | "text" | "tool" | null = null;
  const send = (value: JsonObject & { type: string }) => sseMessage(value, value.type);
  const start = () => {
    if (started) return "";
    started = true;
    // Counts so far; the final ones follow in message_delta.
    return send({ type: "message_start", message: { ...messageStart(model), usage: { input_tokens: 0, output_tokens: 0 } } });
  };
  const close = () => {
    if (!open) return "";
    open = null;
    return send({ type: "content_block_stop", index });
  };
  const openBlock = (kind: "thinking" | "text" | "tool", block: JsonObject) => {
    const before = start() + close();
    open = kind;
    index += 1;
    return before + send({ type: "content_block_start", index, content_block: block });
  };
  return (event) => {
    switch (event.type) {
      case "thinking":
        if (omitThinking) return "";
        return (open === "thinking" ? "" : openBlock("thinking", { type: "thinking", thinking: "", signature: "" })) + send({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: event.text } });
      case "text":
        return (open === "text" ? "" : openBlock("text", { type: "text", text: "", citations: null })) + send({ type: "content_block_delta", index, delta: { type: "text_delta", text: event.text } });
      case "tool_start":
        return openBlock("tool", { type: "tool_use", id: event.id, name: event.name, input: {} });
      case "tool_arguments":
        return send({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: event.text } });
      case "finish":
        return (
          start() + close() +
          send({ type: "message_delta", delta: { stop_reason: FINISH_OUT[event.finish], stop_sequence: null, stop_details: null }, usage: encodeUsage(event.usage) }) +
          send({ type: "message_stop" })
        );
    }
  };
}
