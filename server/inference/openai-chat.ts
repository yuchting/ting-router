import { randomUUID } from "node:crypto";
import {
  assertReadable, checkContent, checkFunction, checkToolChoice, compactTexts, count, DEFAULT_FILE_NAME, DEFAULT_FORMAT_NAME, encodeNative, errorIn, finishCalls, isReasoningLevel, isSlot, onlyTexts, portable, readTexts, reasoningToEffort, refuseFields, RequestReader, sseMessage, textBlocks, ToolSequence, urlOf, usageOf, withSlots,
  type CoreEvent, type CoreFinish, type CoreReasoning, type CoreRequest, type CoreResult, type CoreTool, type CoreToolChoice, type CoreTurn, type CoreUsage, type Dialect, type EncodeOptions, type Ending, type MediaBlock, type OpaqueSlot, type OutputFormat, type StreamDecoder, type StreamMonitor, type TextBlock, type ToolCall,
} from "./core.ts";
import type { JsonWork, Reservation, StreamState } from "./budget.ts";
import { incompleteStream, invalidForProvider, invalidParameter, invalidResponse, unsupportedOutput, unsupportedParameter, type GatewayError } from "./errors.ts";
import { Fields, isEmpty, isObject, type JsonObject } from "./json.ts";
import { providerFailure } from "../provider-client.ts";

const DONE = sseMessage("[DONE]");
const MAX_TOKENS = { min: 1, max: 100_000_000, integer: true };

const FINISH: Record<string, CoreFinish> = { stop: "stop", length: "length", tool_calls: "tool_calls", content_filter: "refusal" };
const FINISH_OUT: Record<CoreFinish, string> = { stop: "stop", length: "length", tool_calls: "tool_calls", refusal: "content_filter" };

export const openaiChat: Dialect = {
  protocol: "openai-chat",
  endpoint: "/chat/completions",
  modelsEndpoint: "/models",

  checkNative: (body) => refuseFields(body),
  checkInput,
  isResult: (body) => Array.isArray(body.choices),
  createMonitor,
  decodeRequest,
  encodeRequest,
  decodeResult,

  encodeResult({ blocks, finish, usage }, model) {
    const reasoning = blocks.map((block) => (block.type === "thinking" ? block.text : "")).join("");
    const calls = blocks.flatMap((block) => (block.type === "tool_call" ? [toolCall(block.id, block.name, block.arguments)] : []));
    const text = blocks.map((block) => (block.type === "text" ? block.text : "")).join("");
    return {
      id: completionId(),
      object: "chat.completion",
      created: now(),
      model,
      choices: [{
        index: 0,
        message: { role: "assistant", content: text || null, refusal: null, ...(reasoning ? { reasoning_content: reasoning } : {}), ...(calls.length > 0 ? { tool_calls: calls } : {}) },
        logprobs: null,
        finish_reason: FINISH_OUT[finish],
      }],
      ...(usage ? { usage: encodeUsage(usage) } : {}),
    };
  },

  createDecoder: (state) => new ChatDecoder(state),

  createEncoder(model, clientBody) {
    const base = { id: completionId(), object: "chat.completion.chunk", created: now(), model };
    const includeUsage = isObject(clientBody.stream_options) && clientBody.stream_options.include_usage === true;
    let started = false;
    const chunk = (delta: JsonObject, finish: string | null = null) => {
      const role = started ? {} : { role: "assistant" };
      started = true;
      return sseMessage({ ...base, choices: [{ index: 0, delta: { ...role, ...delta }, logprobs: null, finish_reason: finish }], ...(includeUsage ? { usage: null } : {}) });
    };
    return (event) => {
      switch (event.type) {
        case "thinking":
          return chunk({ reasoning_content: event.text });
        case "text":
          return chunk({ content: event.text });
        case "tool_start":
          return chunk({ tool_calls: [{ index: event.index, ...toolCall(event.id, event.name, "") }] });
        case "tool_arguments":
          return chunk({ tool_calls: [{ index: event.index, function: { arguments: event.text } }] });
        case "finish": {
          const last = includeUsage && event.usage ? sseMessage({ ...base, choices: [], usage: encodeUsage(event.usage) }) : "";
          return chunk({}, FINISH_OUT[event.finish]) + last + DONE;
        }
      }
    };
  },

  endingOf(body) {
    const choices = body.choices as unknown[];
    if (errorIn(body) !== null || choices.some(hasFailed)) return "failed";
    const isFinished = (choice: unknown) => isObject(choice) && isObject(choice.message) && isReason(choice.finish_reason);
    return choices.length > 0 && choices.every(isFinished) ? endingFor(choices.map((choice) => (choice as JsonObject).finish_reason)) : "missing";
  },

  assess(body) {
    if (body.error !== undefined && body.error !== null) throw providerFailure(null, body.error);
    const [choice] = body.choices as unknown[];
    if (isObject(choice) && choice.error !== undefined && choice.error !== null) throw providerFailure(null, choice.error);
    if (!isObject(choice) || !isObject(choice.message)) throw invalidResponse();
    if (choice.finish_reason === "length" || choice.finish_reason === "content_filter") return "incomplete";
    if (choice.finish_reason !== "stop" && choice.finish_reason !== "tool_calls") throw invalidResponse();
    return "complete";
  },

  errorBody: openaiError,
  streamError: (error) => sseMessage(openaiError(error)),
  // No output limit: newer and older servers disagree on the name of that field.
  testBody: (model) => ({ model, messages: [{ role: "user", content: "Reply with the word OK." }] }),
};

export function openaiError({ status, code, message, param }: GatewayError): JsonObject {
  const type = status === 429 ? "rate_limit_error" : status >= 500 ? "server_error" : "invalid_request_error";
  return { error: { message, type, param, code } };
}

function completionId(): string {
  return `chatcmpl-${randomUUID().replaceAll("-", "")}`;
}

function now(): number {
  return Math.floor(Date.now() / 1000);
}

function toolCall(id: string, name: string, args: string): JsonObject {
  return { id, type: "function", function: { name, arguments: args } };
}

function encodeUsage({ input, output, cacheRead, reasoning }: CoreUsage): JsonObject {
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: input + output,
    ...(cacheRead === undefined ? {} : { prompt_tokens_details: { cached_tokens: cacheRead } }),
    ...(reasoning === undefined ? {} : { completion_tokens_details: { reasoning_tokens: reasoning } }),
  };
}

function decodeUsage(value: unknown): CoreUsage | null {
  if (!isObject(value)) return null;
  const input = isObject(value.prompt_tokens_details) ? value.prompt_tokens_details : {};
  const output = isObject(value.completion_tokens_details) ? value.completion_tokens_details : {};
  return usageOf(count(value.prompt_tokens), count(value.completion_tokens), { cacheRead: count(input.cached_tokens), reasoning: count(output.reasoning_tokens) });
}

const COMPLETE_REASONS: ReadonlySet<unknown> = new Set(["stop", "tool_calls", "function_call"]);
const CUT_REASONS: ReadonlySet<unknown> = new Set(["length", "content_filter"]);

/** Some servers send an empty reason until the last chunk. */
function isReason(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/** Some servers report the failure of a choice in place of its content. */
function hasFailed(choice: unknown): boolean {
  return isObject(choice) && (errorIn(choice) !== null || choice.finish_reason === "error");
}

function endingFor(reasons: Iterable<unknown>): Ending {
  const all = [...reasons];
  if (all.some((reason) => CUT_REASONS.has(reason))) return "incomplete";
  return all.every((reason) => COMPLETE_REASONS.has(reason)) ? "completed" : "unknown";
}

function createMonitor(state: StreamState): StreamMonitor {
  /** Every choice that has begun, and its finish reason. */
  const choices = new Map<unknown, string | null>();
  let unfinished = 0;
  const isFinished = () => choices.size > 0 && unfinished === 0;
  return {
    step({ data }, value) {
      if (data === "[DONE]") {
        if (!isFinished()) throw incompleteStream();
        return "done";
      }
      if (!value) throw invalidResponse();
      if (value.error !== undefined && value.error !== null) throw providerFailure(null, value.error);
      for (const choice of Array.isArray(value.choices) ? (value.choices as unknown[]) : []) {
        if (!isObject(choice)) throw invalidResponse();
        if (hasFailed(choice)) throw providerFailure(null, choice.error);
        const index = choice.index ?? 0;
        const reason = choice.finish_reason ?? null;
        if (reason !== null && typeof reason !== "string") throw invalidResponse();
        // Without either, it carries only an extension, such as a filter result.
        if (!isObject(choice.delta) && !isReason(reason)) continue;
        if (!choices.has(index)) {
          state.entry();
          choices.set(index, null);
          unfinished += 1;
        }
        if (!isReason(reason) || choices.get(index) !== null) continue;
        choices.set(index, reason);
        unfinished -= 1;
      }
      return choices.size > 0 ? "open" : "waiting";
    },
    ending: () => endingFor(choices.values()),
    end() {
      if (!isFinished()) throw incompleteStream();
      return DONE;
    },
  };
}

function checkInput(body: JsonObject): void {
  const fields = new Fields(body, "");
  const messages = fields.sections("messages");
  if (messages.length === 0) throw invalidParameter("messages", "must be a non-empty list");
  for (const message of messages) {
    const role = message.string("role");
    const content = checkContent(message, "content", ["text"]);
    if (content === undefined && ["system", "developer", "user"].includes(role)) throw message.invalid("content", "is required");
    if (role === "tool") message.string("tool_call_id");
    for (const call of message.sections("tool_calls")) {
      call.string("id");
      if ((call.optionalString("type") ?? "function") !== "function") continue;
      const target = new Fields(call.take("function"), call.at("function"));
      target.string("name");
      target.string("arguments");
    }
  }
  for (const tool of fields.sections("tools")) {
    if (tool.optionalString("type") === "function") checkFunction(new Fields(tool.take("function"), tool.at("function")), "parameters");
  }
  checkToolChoice(fields);
  decodeStop(fields);
  for (const name of ["max_completion_tokens", "max_tokens"]) fields.number(name, MAX_TOKENS);
  fields.number("temperature", { min: 0, max: 2 });
  fields.number("top_p", { min: 0, max: 1 });
  for (const name of ["frequency_penalty", "presence_penalty"]) fields.number(name, { min: -2, max: 2 });
  fields.number("n", { min: 1, max: 1_000, integer: true });
  for (const name of ["parallel_tool_calls", "logprobs", "store"]) fields.boolean(name);
  fields.optionalString("reasoning_effort");
  fields.section("response_format");
  fields.section("stream_options")?.boolean("include_usage");
}

function readReasoningField(owner: Fields): string {
  const primary = owner.optionalString("reasoning_content");
  const alias = owner.take("reasoning");
  if (alias !== undefined && typeof alias !== "string") throw owner.unsupported("reasoning");
  return primary || alias || "";
}

function decodeRequest(body: JsonObject, memory?: Reservation): CoreRequest {
  const reader = new RequestReader("openai-chat", body, memory);
  const stream = reader.setting("stream", (fields) => fields.boolean("stream")) ?? false;
  reader.setting("stream_options", (fields) => {
    if (fields.take("stream_options") === undefined) return;
    const options = fields.nested("stream_options");
    options.boolean("include_usage");
    options.neutral("include_obfuscation", (value) => value === false);
    options.finish();
  });
  const newLimit = reader.setting("max_completion_tokens", (fields) => fields.number("max_completion_tokens", MAX_TOKENS));
  const oldLimit = reader.setting("max_tokens", (fields) => {
    const limit = fields.number("max_tokens", MAX_TOKENS);
    if (newLimit !== undefined && limit !== undefined && newLimit !== limit) throw invalidParameter("max_tokens", "contradicts max_completion_tokens");
    return limit;
  });
  const reasoning = reader.setting("reasoning_effort", (fields): CoreReasoning | undefined => {
    const effort = fields.optionalString("reasoning_effort");
    if (effort === undefined) return undefined;
    if (effort === "none") return { mode: "none" };
    if (!isReasoningLevel(effort)) throw fields.invalid("reasoning_effort", 'must be "none", "minimal", "low", "medium", "high", "xhigh", or "max"');
    return { mode: "level", level: effort };
  });
  const request: CoreRequest = {
    stream,
    ...decodeMessages(reader),
    tools: reader.list("tools").map((tool, index) => reader.entry(tool, () => decodeTool(reader, tool, `tools[${index}]`))),
    toolChoice: reader.setting("tool_choice", decodeToolChoice),
    parallelTools: reader.setting("parallel_tool_calls", (fields) => fields.boolean("parallel_tool_calls")),
    maxTokens: newLimit ?? oldLimit,
    temperature: reader.setting("temperature", (fields) => fields.number("temperature", { min: 0, max: 2 })),
    topP: reader.setting("top_p", (fields) => fields.number("top_p", { min: 0, max: 1 })),
    stop: reader.setting("stop", decodeStop),
    ...(reasoning ? { reasoning } : {}),
  };
  const { fields } = reader;
  fields.neutral("n", (value) => value === 1);
  fields.neutral("store", (value) => value === false);
  fields.neutral("logprobs", (value) => value === false);
  for (const name of ["frequency_penalty", "presence_penalty", "top_logprobs"]) fields.neutral(name, (value) => value === 0);
  fields.neutral("response_format", (value) => isObject(value) && value.type === "text");
  for (const name of ["modalities", "logit_bias", "metadata"]) {
    fields.neutral(name, (value) => (name === "modalities" ? JSON.stringify(value) === '["text"]' : isEmpty(value)));
  }
  return reader.finish(request);
}

function decodeMessages(reader: RequestReader): Pick<CoreRequest, "system" | "turns"> {
  const system: CoreRequest["system"] = [];
  const turns: CoreTurn[] = [];
  for (const [index, entry] of reader.list("messages").entries()) {
    const turn = reader.entry(entry, () => decodeMessage(reader, entry, `messages[${index}]`, turns.length > 0));
    const last = turns.at(-1);
    if (isSlot(turn)) turns.push({ role: "opaque", blocks: [turn] });
    else if (turn.role === "system") system.push(...turn.texts);
    else if (turn.role === "tool" && last?.role === "tool") last.blocks.push(...turn.blocks);
    else turns.push(turn);
  }
  reader.setting("messages", () => {
    if (turns.length === 0) throw invalidParameter("messages", "must contain a user or assistant message");
  });
  return { system, turns };
}

function decodeMessage(reader: RequestReader, entry: unknown, path: string, hasTurns: boolean): Exclude<CoreTurn, { role: "system" }> | { role: "system"; texts: CoreRequest["system"] } {
  const opaque: OpaqueSlot[] = [];
  const message = reader.open(entry, path, opaque);
  const role = message.take("role");
  switch (role) {
    case "system":
    case "developer": {
      // Other protocols have one place for instructions, before the conversation.
      if (hasTurns) throw message.unsupported("role");
      const texts = reader.texts(message, "content", ["text"]);
      message.finish();
      // A text has no room for other fields.
      return { role: "system", texts: opaque.length > 0 ? [reader.slot(role, entry)] : texts };
    }
    case "user": {
      const blocks = reader.blocks(message, "content", ["text"]);
      assertReadable(blocks, message);
      message.finish();
      return { role, blocks, ...withSlots(opaque) };
    }
    case "assistant": {
      const calls = message.list("tool_calls").map((call, position) => reader.entry(call, () => decodeCall(reader, call, `${path}.tool_calls[${position}]`)));
      const reasoning = readReasoningField(message);
      const blocks = [...(reasoning ? [{ type: "thinking" as const, text: reasoning }] : []), ...reader.blocks(message, "content", ["text"]), ...calls];
      assertReadable(blocks, message);
      for (const name of ["annotations", "refusal"]) message.neutral(name, isEmpty);
      message.finish();
      return { role, blocks, ...withSlots(opaque) };
    }
    case "tool": {
      const result = { type: "tool_result" as const, id: message.string("tool_call_id"), texts: reader.texts(message, "content", ["text"]) };
      message.finish();
      return { role, blocks: [{ ...result, ...withSlots(opaque) }] };
    }
    default:
      throw message.unsupported("role");
  }
}

function decodeCall(reader: RequestReader, entry: unknown, path: string): ToolCall {
  const opaque: OpaqueSlot[] = [];
  const call = reader.open(entry, path, opaque);
  if (call.take("type") !== "function") throw call.unsupported("type");
  call.skip("index");
  const target = call.nested("function");
  const block = { type: "tool_call" as const, id: call.string("id"), name: target.string("name"), arguments: target.string("arguments") };
  target.finish();
  call.finish();
  return { ...block, ...withSlots(opaque) };
}

function decodeTool(reader: RequestReader, entry: unknown, path: string): CoreTool {
  const opaque: OpaqueSlot[] = [];
  const tool = reader.open(entry, path, opaque);
  if (tool.take("type") !== "function") throw tool.unsupported("type");
  const target = tool.nested("function");
  const description = target.take("description");
  if (description !== undefined && typeof description !== "string") throw target.invalid("description", "must be a string");
  const parameters = target.take("parameters") ?? { type: "object", properties: {} };
  if (!isObject(parameters)) throw target.invalid("parameters", "must be an object");
  const strict = target.boolean("strict");
  const result: CoreTool = { name: target.string("name"), parameters, ...(description === undefined ? {} : { description }), ...(strict === undefined ? {} : { strict }) };
  target.finish();
  tool.finish();
  return { ...result, ...withSlots(opaque) };
}

function decodeToolChoice(fields: Fields): CoreToolChoice | undefined {
  const value = fields.take("tool_choice");
  if (value === undefined || value === "auto" || value === "none" || value === "required") return value;
  if (!isObject(value) || value.type !== "function") throw fields.unsupported("tool_choice");
  const choice = fields.nested("tool_choice");
  choice.skip("type");
  const target = choice.nested("function");
  const name = target.string("name");
  target.finish();
  choice.finish();
  return { name };
}

function decodeStop(fields: Fields): string[] | undefined {
  const value = fields.take("stop");
  if (value === undefined) return undefined;
  const stop = typeof value === "string" ? [value] : value;
  if (!Array.isArray(stop) || !stop.every((entry): entry is string => typeof entry === "string")) throw fields.invalid("stop", "must be a string or a list of strings");
  return stop.length > 0 ? stop : undefined;
}

function nativeThinkingVendor(model?: string, baseUrl?: string): "deepseek" | "glm-kimi" | "generic" {
  let host = "";
  if (baseUrl) {
    try {
      host = new URL(baseUrl).hostname.toLowerCase();
    } catch {
      host = "";
    }
  }
  const leaf = (model ?? "").trim().toLowerCase().split("/").pop() ?? "";
  if (/(?:^|\.)deepseek\.com$/.test(host) || /^deepseek(?:$|-)/.test(leaf)) return "deepseek";
  if (/(?:^|\.)(?:bigmodel\.cn|z\.ai|moonshot\.cn|moonshot\.ai|kimi\.com)$/.test(host) || /^(?:glm|kimi|moonshot)(?:$|-)/.test(leaf)) {
    return "glm-kimi";
  }
  return "generic";
}

function isNativeThinkingDisabled(body: JsonObject, model?: string, baseUrl?: string): boolean {
  const vendor = nativeThinkingVendor(model, baseUrl);
  const thinkingType = isObject(body.thinking) && typeof body.thinking.type === "string" ? body.thinking.type : undefined;
  const reasoningEffort = typeof body.reasoning_effort === "string" ? body.reasoning_effort : undefined;
  const enableThinking = typeof body.enable_thinking === "boolean" ? body.enable_thinking : undefined;
  const templateEnableThinking =
    isObject(body.chat_template_kwargs) && typeof body.chat_template_kwargs.enable_thinking === "boolean"
      ? body.chat_template_kwargs.enable_thinking
      : undefined;
  if (vendor === "deepseek" || vendor === "glm-kimi") {
    if (thinkingType !== undefined) return thinkingType === "disabled";
    if (reasoningEffort !== undefined) return reasoningEffort === "none";
    return false;
  }
  if (thinkingType !== undefined && thinkingType !== "disabled") return false;
  if ((reasoningEffort !== undefined && reasoningEffort !== "none") || enableThinking === true || templateEnableThinking === true) {
    return false;
  }
  return thinkingType === "disabled" || reasoningEffort === "none" || enableThinking === false || templateEnableThinking === false;
}

/**
 * Validates native OpenAI Chat requests sent through a Combo to a
 * thinking-compatible provider (for example DeepSeek, Kimi, GLM, or MiniMax).
 * When tools are present and thinking is not disabled under the target's
 * toggle precedence, every assistant message must carry real non-empty
 * reasoning_content history so Combo can skip incompatible candidates
 * pre-outbound instead of hitting 400.
 */
export function checkNativeThinkingCompat(body: JsonObject, model?: string, baseUrl?: string): void {
  if (!Array.isArray(body.tools) || body.tools.length === 0) return;
  if (isNativeThinkingDisabled(body, model, baseUrl)) return;
  if (!Array.isArray(body.messages)) return;
  for (const entry of body.messages as unknown[]) {
    if (!isObject(entry) || entry.role !== "assistant") continue;
    if (typeof entry.reasoning_content !== "string" || entry.reasoning_content.trim() === "") {
      throw invalidForProvider(
        "messages",
        "thinking-compatible OpenAI Chat provider requires assistant reasoning_content history when tools are present and thinking is not disabled",
      );
    }
  }
}

function encodeRequest(core: CoreRequest, model: string, _json: JsonWork, options?: EncodeOptions): JsonObject {
  if (core.native?.protocol === "openai-chat") return encodeNative(core.native, model);
  const request = portable(core);
  const thinkingCompat = options?.thinkingCompat === true;
  const thinkingMayBeActive = request.reasoning?.mode !== "none";
  const hasTools = request.tools.length > 0;
  const messages: JsonObject[] = [];
  if (request.system.length > 0) messages.push({ role: "system", content: compactTexts(request.system, "text") });
  for (const turn of request.turns) {
    if (turn.role === "tool") {
      for (const { id, texts } of turn.blocks) messages.push({ role: "tool", tool_call_id: id, content: compactTexts(onlyTexts(texts), "text") });
      continue;
    }
    if (turn.role === "user" && turn.blocks.some((block) => block.type !== "text")) {
      messages.push({ role: "user", content: turn.blocks.map(encodePart) });
      continue;
    }
    const texts: string[] = [];
    const calls: JsonObject[] = [];
    const thinkingParts: string[] = [];
    for (const block of turn.blocks) {
      if (block.type === "thinking") {
        if (thinkingCompat && turn.role === "assistant" && block.text.trim() !== "") thinkingParts.push(block.text);
        continue;
      }
      if (block.type === "media") continue;
      if (block.type === "tool_call") calls.push(toolCall(block.id, block.name, block.arguments || "{}"));
      else if (calls.length > 0) throw unsupportedParameter("assistant text after a tool call");
      else texts.push(block.text);
    }
    const reasoningContent = thinkingParts.join("\n\n");
    if (thinkingCompat && turn.role === "assistant" && thinkingMayBeActive && hasTools && reasoningContent === "") {
      throw invalidForProvider(
        "messages",
        "thinking-compatible OpenAI Chat provider requires assistant reasoning_content history when tools are present and thinking is not disabled",
      );
    }
    if (texts.length === 0 && calls.length === 0) {
      if (thinkingCompat && turn.role === "assistant" && thinkingMayBeActive && reasoningContent !== "") {
        messages.push({ role: "assistant", content: "", reasoning_content: reasoningContent });
      }
      continue;
    }
    const reasoningField =
      thinkingCompat && turn.role === "assistant" && thinkingMayBeActive && reasoningContent !== ""
        ? { reasoning_content: reasoningContent }
        : {};
    messages.push({
      role: turn.role,
      content: texts.length > 0 ? compactTexts(texts, "text") : null,
      ...reasoningField,
      ...(calls.length > 0 ? { tool_calls: calls } : {}),
    });
  }
  const { toolChoice } = request;
  return {
    model,
    messages,
    ...(request.tools.length > 0 ? { tools: request.tools.map((tool) => ({ type: "function", function: tool })) } : {}),
    ...(toolChoice === undefined ? {} : { tool_choice: typeof toolChoice === "string" ? toolChoice : { type: "function", function: toolChoice } }),
    ...(request.parallelTools === undefined ? {} : { parallel_tool_calls: request.parallelTools }),
    ...(request.reasoning === undefined ? {} : { reasoning_effort: reasoningToEffort(request.reasoning) }),
    // The older name: servers that do not know it are rare, and those that dropped it refuse it openly.
    ...(request.maxTokens === undefined ? {} : { max_tokens: request.maxTokens }),
    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    ...(request.topP === undefined ? {} : { top_p: request.topP }),
    ...(request.stop === undefined ? {} : { stop: request.stop }),
    ...(request.format === undefined ? {} : { response_format: encodeFormat(request.format) }),
    ...(request.stream ? { stream: true, stream_options: { include_usage: true } } : {}),
  };
}

function encodePart(block: TextBlock | MediaBlock): JsonObject {
  if (block.type === "text") return { type: "text", text: block.text };
  if (block.kind === "image") return { type: "image_url", image_url: { url: urlOf(block), ...(block.detail === undefined ? {} : { detail: block.detail }) } };
  return { type: "file", file: { filename: block.name ?? DEFAULT_FILE_NAME, file_data: urlOf(block) } };
}

function encodeFormat({ type, ...format }: OutputFormat): JsonObject {
  return type === "json_object" ? { type } : { type, json_schema: { name: DEFAULT_FORMAT_NAME, ...format } };
}

function decodeFinish(value: unknown): CoreFinish {
  const finish = typeof value === "string" && Object.hasOwn(FINISH, value) ? FINISH[value] : undefined;
  if (!finish) throw unsupportedOutput(`finish_reason ${String(value).slice(0, 40)}`);
  return finish;
}

function decodeResult(body: JsonObject, json: JsonWork): CoreResult {
  const choices = body.choices as unknown[];
  if (choices.length !== 1) throw unsupportedOutput(`${choices.length} choices`);
  const choice = new Fields(choices[0], "choices[0]", "output");
  const message = new Fields(choice.take("message"), "message", "output");
  message.skip("role");
  const reasoning = readReasoningField(message);
  const refusal = readTexts(message, "refusal", [], "output");
  const blocks: CoreResult["blocks"] = [...(reasoning ? [{ type: "thinking" as const, text: reasoning }] : []), ...textBlocks([...readTexts(message, "content", ["text"], "output"), ...refusal])];
  for (const [index, entry] of message.list("tool_calls").entries()) {
    const call = isObject(entry) && isObject(entry.function) ? entry.function : {};
    const id = isObject(entry) ? entry.id : undefined;
    if (typeof id !== "string" || typeof call.name !== "string" || typeof (call.arguments ?? "") !== "string") throw unsupportedOutput(`tool_calls[${index}]`);
    blocks.push({ type: "tool_call", id, name: call.name, arguments: (call.arguments as string | undefined) ?? "" });
  }
  message.finish();
  const finish = refusal.length > 0 ? "refusal" : decodeFinish(choice.take("finish_reason"));
  return { ...finishCalls(blocks, finish, json), usage: decodeUsage(body.usage) };
}

class ChatDecoder implements StreamDecoder {
  private readonly tools: ToolSequence;
  /** Latest call of each provider index. */
  private readonly calls = new Map<unknown, { position: number; id: unknown }>();
  private lastId: unknown = null;
  private finish: CoreFinish | null = null;
  private refused = false;
  private usage: CoreUsage | null = null;

  constructor(state: StreamState) {
    this.tools = new ToolSequence(state);
  }

  step({ data }: { data: string }, chunk: JsonObject | null): CoreEvent[] {
    if (data === "[DONE]") return this.end();
    if (!chunk) throw invalidResponse();
    if (chunk.error !== undefined && chunk.error !== null) throw providerFailure(null, chunk.error);
    // Usage can come with the last choice or in a chunk of its own.
    this.usage = decodeUsage(chunk.usage) ?? this.usage;
    const events: CoreEvent[] = [];
    for (const entry of Array.isArray(chunk.choices) ? (chunk.choices as unknown[]) : []) {
      if (!isObject(entry) || (entry.index ?? 0) !== 0) throw unsupportedOutput("more than one choice");
      if (hasFailed(entry)) throw providerFailure(null, entry.error);
      if (entry.delta !== undefined && entry.delta !== null) events.push(...this.delta(new Fields(entry.delta, "delta", "output")));
      if (entry.finish_reason !== undefined && entry.finish_reason !== null && entry.finish_reason !== "") this.finish = decodeFinish(entry.finish_reason);
    }
    return events;
  }

  end(): CoreEvent[] {
    if (!this.finish) throw incompleteStream();
    return this.tools.finish(this.refused ? "refusal" : this.finish, this.usage);
  }

  private delta(delta: Fields): CoreEvent[] {
    delta.skip("role");
    const reasoning = readReasoningField(delta);
    const refusal = readTexts(delta, "refusal", [], "output");
    this.refused ||= refusal.length > 0;
    const events = [...this.tools.thinking(reasoning), ...[...readTexts(delta, "content", ["text"], "output"), ...refusal].flatMap((text) => this.tools.text(text))];
    for (const entry of delta.list("tool_calls")) {
      if (!isObject(entry)) throw unsupportedOutput("tool_calls");
      const call = isObject(entry.function) ? entry.function : {};
      // Some servers omit the index or use one index for all calls, others repeat ID and name in every chunk.
      const known = this.calls.get(entry.index);
      const otherId = Boolean(entry.id) && entry.id !== (entry.index === undefined ? this.lastId : known?.id);
      const isNew = entry.index === undefined ? !this.tools.started || otherId : !known || (otherId && Boolean(call.name));
      if (isNew) {
        events.push(...this.tools.start(entry.id, call.name));
        if (entry.index !== undefined) this.calls.set(entry.index, { position: this.tools.current, id: entry.id });
        this.lastId = entry.id;
      }
      const position = entry.index === undefined ? this.tools.current : this.calls.get(entry.index)!.position;
      if (call.arguments !== undefined && call.arguments !== null) {
        if (typeof call.arguments !== "string") throw unsupportedOutput("tool call arguments");
        events.push(...this.tools.arguments(position, call.arguments));
      }
    }
    delta.finish();
    return events;
  }
}
