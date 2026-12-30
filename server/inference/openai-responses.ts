import { createHash, randomUUID, type Hash } from "node:crypto";
import {
  assertReadable, checkContent, checkFunction, checkToolChoice, compactTexts, count, DEFAULT_FILE_NAME, DEFAULT_FORMAT_NAME, encodeNative, errorIn, finishCalls, isReasoningLevel, isSlot, portable, readText, readTexts, reasoningToEffort, refuseFields, RequestReader, sseMessage, textBlocks, ToolSequence, urlOf, usageOf, withSlots,
  type CoreEvent, type CoreFinish, type CoreRequest, type CoreResult, type CoreTool, type CoreTurn, type CoreUsage, type Dialect, type Ending, type MediaBlock, type OpaqueSlot, type StreamDecoder, type StreamMonitor, type ThinkingBlock,
} from "./core.ts";
import type { JsonWork, Reservation, StreamState } from "./budget.ts";
import { incompleteStream, invalidParameter, invalidResponse, unsupportedOutput, unsupportedParameter } from "./errors.ts";
import { Fields, isEmpty, isObject, type JsonObject } from "./json.ts";
import { openaiError } from "./openai-chat.ts";
import { providerFailure } from "../provider-client.ts";

/** Each needs a stored response, a stored prompt or later retrieval, which belong to one provider account. */
const STATEFUL_FIELDS = ["previous_response_id", "conversation", "prompt", "background_options"];
const SUMMARY_VALUES = new Set<unknown>(["auto", "concise", "detailed"]);

function wantsResponsesSummary(clientBody: JsonObject): boolean {
  if (!isObject(clientBody.reasoning)) return false;
  const raw = clientBody.reasoning.summary !== undefined ? clientBody.reasoning.summary : clientBody.reasoning.generate_summary;
  return SUMMARY_VALUES.has(raw);
}

export const openaiResponses: Dialect = {
  protocol: "openai-responses",
  endpoint: "/responses",
  modelsEndpoint: "/models",

  checkNative(body) {
    refuseFields(body, STATEFUL_FIELDS);
    if (body.background) throw unsupportedParameter("background");
    if (Array.isArray(body.input)) {
      const index = body.input.findIndex((item: unknown) => isObject(item) && item.type === "item_reference");
      if (index !== -1) throw unsupportedParameter(`input[${index}].type`);
    }
  },
  checkInput,
  isResult: (body) => Array.isArray(body.output),
  createMonitor,
  decodeRequest,
  encodeRequest,
  decodeResult,

  encodeResult({ blocks, finish, truncated, usage }, model, clientBody) {
    const includeSummary = wantsResponsesSummary(clientBody);
    const visible = includeSummary ? blocks : blocks.filter((block) => block.type !== "thinking");
    const output = visible.map((block, index) =>
      block.type === "thinking"
        ? reasoningItem(block.text)
        : block.type === "text"
          ? messageItem(block.text)
          : callItem(block.id, block.name, block.arguments, { status: truncated && index === visible.length - 1 ? "incomplete" : "completed" }),
    );
    return finishResponse(responseBase(model, clientBody), output, finish, usage);
  },

  createDecoder: (state) => new ResponsesDecoder(state),
  createEncoder,

  endingOf(body) {
    const { status, output } = body as { status?: unknown; output: unknown[] };
    if (status === "failed" || errorIn(body) !== null) return "failed";
    if (status === "cancelled") return "canceled";
    if (status === "incomplete") return "incomplete";
    if (status === "completed") return output.some((item) => isObject(item) && (item.status === "in_progress" || item.status === "incomplete")) ? "incomplete" : "completed";
    // Some servers leave the status out. Any other one means that the answer is not finished.
    if (status !== undefined && status !== null) return "invalid";
    return output.length > 0 ? "unknown" : "missing";
  },

  assess(body) {
    assertNoError(body);
    const output = body.output as unknown[];
    if (body.status === "incomplete") return "incomplete";
    if (body.status !== "completed" || !output.some((item) => isObject(item) && (item.type === "message" || item.type === "function_call"))) throw invalidResponse("The provider did not finish its answer.");
    return output.some((item) => isObject(item) && item.status !== undefined && item.status !== null && item.status !== "completed") ? "incomplete" : "complete";
  },

  errorBody: openaiError,
  streamError: ({ code, message, param }) => sseMessage({ type: "error", code, message, param, sequence_number: 0 }, "error"),
  testBody: (model) => ({ model, input: "Reply with the word OK.", max_output_tokens: 16, store: false }),
};

function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

function textPart(text: string): JsonObject {
  return { type: "output_text", text, annotations: [], logprobs: [] };
}

function messageItem(text: string, id = newId("msg")): JsonObject {
  return { id, type: "message", role: "assistant", status: "completed", content: [textPart(text)] };
}

function callItem(callId: string, name: string, args: string, { id = newId("fc"), status = "completed" } = {}): JsonObject {
  return { id, type: "function_call", call_id: callId, name, arguments: args, status };
}

function summaryPart(text: string): JsonObject {
  return { type: "summary_text", text };
}

function reasoningItem(text: string, id = newId("rs")): JsonObject {
  return { id, type: "reasoning", status: "completed", summary: [summaryPart(text)] };
}

/** Repeats the client's own settings. Nothing is stored, whatever the client left unsaid. */
function responseBase(model: string, body: JsonObject): JsonObject {
  return {
    id: newId("resp"),
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "in_progress",
    error: null,
    incomplete_details: null,
    instructions: body.instructions ?? null,
    max_output_tokens: body.max_output_tokens ?? null,
    metadata: {},
    model,
    output: [],
    parallel_tool_calls: body.parallel_tool_calls ?? true,
    previous_response_id: null,
    store: false,
    temperature: body.temperature ?? null,
    text: { format: { type: "text" } },
    tool_choice: body.tool_choice ?? "auto",
    tools: body.tools ?? [],
    top_p: body.top_p ?? null,
    truncation: "disabled",
    usage: null,
  };
}

function finishResponse(base: JsonObject, output: JsonObject[], finish: CoreFinish, usage: CoreUsage | null): JsonObject {
  const reason = finish === "length" ? "max_output_tokens" : finish === "refusal" ? "content_filter" : null;
  return { ...base, status: reason ? "incomplete" : "completed", incomplete_details: reason && { reason }, output, usage: usage && encodeUsage(usage) };
}

function encodeUsage({ input, output, cacheRead, reasoning }: CoreUsage): JsonObject {
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: cacheRead ?? 0 },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: reasoning ?? 0 },
    total_tokens: input + output,
  };
}

function decodeUsage(value: unknown): CoreUsage | null {
  if (!isObject(value)) return null;
  const input = isObject(value.input_tokens_details) ? value.input_tokens_details : {};
  const output = isObject(value.output_tokens_details) ? value.output_tokens_details : {};
  return usageOf(count(value.input_tokens), count(value.output_tokens), { cacheRead: count(input.cached_tokens), reasoning: count(output.reasoning_tokens) });
}

const START_EVENTS = new Set<unknown>(["response.created", "response.queued", "response.in_progress"]);
const START_STATUS = new Set<unknown>(["queued", "in_progress"]);
const END_EVENTS = new Set<unknown>(["response.completed", "response.incomplete", "response.failed"]);
const CONTENT_EVENT = /^response\.(?:output_|content_part|function_call|refusal|reasoning)/;

function createMonitor(state: StreamState): StreamMonitor {
  let started = false;
  let ending: Ending = "unknown";
  const openCalls = new Set<unknown>();
  return {
    step(_message, value) {
      if (!value) throw invalidResponse();
      if (value.type === "error") throw providerFailure(null, value.error ?? value);
      const { type, response, item } = value;
      if (type === "response.failed" && !started) throw providerFailure(null, isObject(response) ? response.error : null);
      if (START_EVENTS.has(type)) {
        if (!isObject(response)) throw invalidResponse();
        assertNoError(response);
        if (!START_STATUS.has(response.status ?? "in_progress")) throw invalidResponse();
        started = true;
      } else if (END_EVENTS.has(type)) {
        // The event and the status inside it have to agree, and a finished answer has no open calls.
        if (!started || !isObject(response) || (response.status !== undefined && type !== `response.${String(response.status)}`)) throw invalidResponse();
        if (type !== "response.failed") assertNoError(response);
        if (type === "response.completed" && openCalls.size > 0) throw incompleteStream();
        ending = type === "response.completed" ? "completed" : type === "response.incomplete" ? "incomplete" : "failed";
        return "done";
      } else if (!started && CONTENT_EVENT.test(String(type))) {
        throw invalidResponse();
      } else if (type === "response.output_item.added" && isObject(item) && item.type === "function_call") {
        state.entry();
        openCalls.add(value.output_index);
      } else if (type === "response.output_item.done") {
        openCalls.delete(value.output_index);
      }
      return started ? "open" : "waiting";
    },
    ending: () => ending,
    end() {
      throw incompleteStream();
    },
  };
}

function checkInput(body: JsonObject): void {
  const fields = new Fields(body, "");
  fields.optionalString("instructions");
  const input = fields.take("input");
  if (!(typeof input === "string" || Array.isArray(input)) || input.length === 0) throw invalidParameter("input", "must be a non-empty string or list");
  for (const item of typeof input === "string" ? [] : fields.sections("input")) {
    const type = item.optionalString("type") ?? "message";
    if (type === "message") {
      item.string("role");
      if (checkContent(item, "content", ["input_text", "output_text"]) === undefined) throw item.invalid("content", "is required");
    } else if (type === "function_call") {
      for (const name of ["call_id", "name", "arguments"]) item.string(name);
    } else if (type === "function_call_output") {
      item.optionalString("call_id");
      const output = item.take("output");
      if (typeof output !== "string" && !Array.isArray(output) && !isObject(output)) throw item.invalid("output", "must be a string, a list or an object");
      if (Array.isArray(output)) checkContent(item, "output", ["input_text"]);
    }
  }
  for (const tool of fields.sections("tools")) if (tool.string("type") === "function") checkFunction(tool, "parameters");
  checkToolChoice(fields);
  fields.number("max_output_tokens", { min: 1, max: 100_000_000, integer: true });
  fields.number("temperature", { min: 0, max: 2 });
  fields.number("top_p", { min: 0, max: 1 });
  for (const name of ["parallel_tool_calls", "store"]) fields.boolean(name);
  for (const name of ["text", "reasoning", "stream_options"]) fields.section(name);
  fields.list("include");
}

function decodeRequest(body: JsonObject, memory?: Reservation): CoreRequest {
  const reader = new RequestReader("openai-responses", body, memory);
  const instructions = reader.setting("instructions", (fields) => readTexts(fields, "instructions", [])) ?? [];
  const { system, turns } = decodeInput(reader);
  const request: CoreRequest = {
    stream: reader.setting("stream", (fields) => fields.boolean("stream")) ?? false,
    system: [...instructions, ...system],
    turns,
    tools: reader.list("tools").map((tool, index) => reader.entry(tool, () => decodeTool(reader, tool, `tools[${index}]`))),
    parallelTools: reader.setting("parallel_tool_calls", (fields) => fields.boolean("parallel_tool_calls")),
    maxTokens: reader.setting("max_output_tokens", (fields) => fields.number("max_output_tokens", { min: 1, max: 100_000_000, integer: true })),
    temperature: reader.setting("temperature", (fields) => fields.number("temperature", { min: 0, max: 2 })),
    topP: reader.setting("top_p", (fields) => fields.number("top_p", { min: 0, max: 1 })),
  };
  reader.setting("tool_choice", (fields) => {
    const choice = fields.take("tool_choice");
    if (choice === "auto" || choice === "none" || choice === "required") request.toolChoice = choice;
    else if (isObject(choice) && choice.type === "function" && typeof choice.name === "string") request.toolChoice = { name: choice.name };
    else if (choice !== undefined) throw fields.unsupported("tool_choice");
  });
  reader.setting("text", (fields) => {
    const options = fields.section("text");
    const format = options?.take("format");
    if (format !== undefined && (!isObject(format) || format.type !== "text")) options!.reject("format", unsupportedParameter("text.format.type"));
    options?.finish();
  });
  reader.setting("reasoning", (fields) => {
    const reasoningSection = fields.section("reasoning");
    if (!reasoningSection) return;
    const effort = reasoningSection.optionalString("effort");
    const rawSummary = reasoningSection.takeRaw("summary");
    const rawGenerateSummary = reasoningSection.takeRaw("generate_summary");
    reasoningSection.finish();
    if (rawSummary !== undefined && rawSummary !== null && !SUMMARY_VALUES.has(rawSummary)) {
      throw invalidParameter("reasoning.summary", 'must be "auto", "concise", "detailed", or null');
    }
    if (rawGenerateSummary !== undefined && rawGenerateSummary !== null && !SUMMARY_VALUES.has(rawGenerateSummary)) {
      throw invalidParameter("reasoning.generate_summary", 'must be "auto", "concise", "detailed", or null');
    }
    const summaryValue = rawSummary !== undefined ? rawSummary : rawGenerateSummary;
    if (effort === "none") request.reasoning = { mode: "none" };
    else if (effort !== undefined) {
      if (!isReasoningLevel(effort)) throw invalidParameter("reasoning.effort", 'must be "none", "minimal", "low", "medium", "high", "xhigh", or "max"');
      request.reasoning = { mode: "level", level: effort };
    }
    if (summaryValue === null) request.reasoningDisplay = "omitted";
    else if (SUMMARY_VALUES.has(summaryValue)) request.reasoningDisplay = "summarized";
    else if (effort !== undefined && effort !== "none") request.reasoningDisplay = "omitted";
  });
  const { fields } = reader;
  fields.neutral("store", (value) => value === false);
  fields.neutral("background", (value) => value === false);
  fields.neutral("truncation", (value) => value === "disabled");
  fields.neutral("top_logprobs", (value) => value === 0);
  for (const name of ["include", "metadata", "stream_options"]) fields.neutral(name, isEmpty);
  return reader.finish(request);
}

function decodeInput(reader: RequestReader): Pick<CoreRequest, "system" | "turns"> {
  const system: CoreRequest["system"] = [];
  const turns: CoreTurn[] = [];
  const input = reader.setting("input", (fields) => {
    const value = fields.take("input");
    if (!(typeof value === "string" || Array.isArray(value)) || value.length === 0) throw invalidParameter("input", "must be a non-empty string or list");
    return value as string | unknown[];
  });
  if (typeof input === "string") return { system, turns: [{ role: "user", blocks: textBlocks([input]) }] };
  for (const [index, entry] of (input ?? []).entries()) {
    const turn = reader.entry(entry, () => decodeItem(reader, entry, `input[${index}]`, turns.length > 0));
    const last = turns.at(-1);
    // Calls and reasoning join the message before them, and results the other results. A message is a turn of its own.
    const joins = isObject(entry) && (entry.type ?? "message") !== "message";
    if (turn === null) continue;
    if (isSlot(turn)) turns.push({ role: "opaque", blocks: [turn] });
    else if (turn.role === "system") system.push(...turn.texts);
    else if (joins && turn.role === "assistant" && last?.role === "assistant") last.blocks.push(...turn.blocks);
    else if (joins && turn.role === "tool" && last?.role === "tool") last.blocks.push(...turn.blocks);
    else turns.push(turn);
  }
  reader.setting("input", () => {
    if (turns.length === 0) throw invalidParameter("input", "must contain a user or assistant message");
  });
  return { system, turns };
}

/** Null for reasoning without readable text, which no other provider needs. */
function decodeItem(reader: RequestReader, entry: unknown, path: string, hasTurns: boolean): Exclude<CoreTurn, { role: "system" }> | { role: "system"; texts: CoreRequest["system"] } | null {
  const opaque: OpaqueSlot[] = [];
  const item = reader.open(entry, path, opaque);
  const type = item.take("type") ?? "message";
  // The identity of an earlier answer does not change its content. An unfinished item
  // would look complete to the provider, since no other protocol has this status.
  item.skip("id");
  item.neutral("status", (value) => value === "completed");
  if (type === "message") {
    const role = item.take("role");
    if (role === "system" || role === "developer") {
      if (hasTurns) throw item.unsupported("role");
      const texts = reader.texts(item, "content", ["input_text"]);
      item.finish();
      // A text has no room for other fields.
      return { role: "system", texts: opaque.length > 0 ? [reader.slot(type, entry)] : texts };
    }
    if (role !== "user" && role !== "assistant") throw item.unsupported("role");
    const blocks = reader.blocks(item, "content", [role === "user" ? "input_text" : "output_text"]);
    assertReadable(blocks, item);
    item.finish();
    return { role, blocks, ...withSlots(opaque) };
  }
  if (type === "reasoning") {
    if (item.take("encrypted_content") !== undefined) throw item.unsupported("encrypted_content");
    const summaryTexts = readTexts(item, "summary", ["summary_text"]);
    const contentTexts = readTexts(item, "content", ["reasoning_text"]);
    item.finish();
    if (opaque.length > 0) return { role: "opaque", blocks: [reader.slot(type, entry)] };
    const blocks: ThinkingBlock[] = (contentTexts.length > 0 ? contentTexts : summaryTexts).map((text) => ({ type: "thinking", text }));
    return blocks.length > 0 ? { role: "assistant", blocks } : null;
  }
  if (type === "function_call") {
    const call = { type: "tool_call" as const, id: item.string("call_id"), name: item.string("name"), arguments: item.string("arguments") };
    item.finish();
    return { role: "assistant", blocks: [{ ...call, ...withSlots(opaque) }] };
  }
  if (type === "function_call_output") {
    const result = { type: "tool_result" as const, id: item.string("call_id"), texts: reader.texts(item, "output", ["input_text"]) };
    item.finish();
    return { role: "tool", blocks: [{ ...result, ...withSlots(opaque) }] };
  }
  throw item.unsupported("type");
}

function decodeTool(reader: RequestReader, entry: unknown, path: string): CoreTool {
  const opaque: OpaqueSlot[] = [];
  const tool = reader.open(entry, path, opaque);
  if (tool.take("type") !== "function") throw tool.unsupported("type");
  const description = tool.take("description");
  if (description !== undefined && typeof description !== "string") throw tool.invalid("description", "must be a string");
  const parameters = tool.take("parameters") ?? { type: "object", properties: {} };
  if (!isObject(parameters)) throw tool.invalid("parameters", "must be an object");
  const strict = tool.boolean("strict");
  const result: CoreTool = { name: tool.string("name"), parameters, ...(description === undefined ? {} : { description }), ...(strict === undefined ? {} : { strict }) };
  tool.finish();
  return { ...result, ...withSlots(opaque) };
}

function encodeRequest(core: CoreRequest, model: string): JsonObject {
  if (core.native?.protocol === "openai-responses") return encodeNative(core.native, model);
  const request = portable(core);
  if (request.stop) throw unsupportedParameter("stop");
  const message = (role: string, content: unknown) => ({ type: "message", role, content });
  const input = request.turns.flatMap((turn): JsonObject[] => {
    if (turn.role === "tool") return turn.blocks.map(({ id, texts }) => ({ type: "function_call_output", call_id: id, output: encodeParts(texts) }));
    if (turn.role === "user" || turn.role === "system") return [message(turn.role, encodeParts(turn.blocks.map((block) => (block.type === "text" ? block.text : block))))];
    return turn.blocks.flatMap((block): JsonObject[] =>
      block.type === "thinking"
        ? []
        : block.type === "text"
          ? [message("assistant", block.text)]
          : [{ type: "function_call", call_id: block.id, name: block.name, arguments: block.arguments || "{}" }],
    );
  });
  const { toolChoice } = request;
  const reasoningPayload =
    request.reasoning === undefined
      ? request.reasoningDisplay === "summarized"
        ? { reasoning: { summary: "auto" } }
        : {}
      : request.reasoning.mode === "none"
        ? { reasoning: { effort: "none" } }
        : request.reasoningDisplay === "omitted"
          ? { reasoning: { effort: reasoningToEffort(request.reasoning) } }
          : { reasoning: { effort: reasoningToEffort(request.reasoning), summary: "auto" } };
  return {
    model,
    input: [...(request.system.length > 0 ? [message("system", compactTexts(request.system, "input_text"))] : []), ...input],
    // The client's protocol has no stored responses, so none are created.
    store: false,
    // This protocol enforces schemas unless told otherwise; the others do not.
    ...(request.tools.length > 0 ? { tools: request.tools.map((tool) => ({ type: "function", ...tool, strict: tool.strict ?? false })) } : {}),
    ...(toolChoice === undefined ? {} : { tool_choice: typeof toolChoice === "string" ? toolChoice : { type: "function", ...toolChoice } }),
    ...(request.parallelTools === undefined ? {} : { parallel_tool_calls: request.parallelTools }),
    ...reasoningPayload,
    ...(request.maxTokens === undefined ? {} : { max_output_tokens: request.maxTokens }),
    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    ...(request.topP === undefined ? {} : { top_p: request.topP }),
    ...(request.format === undefined ? {} : { text: { format: request.format.type === "json_object" ? request.format : { name: DEFAULT_FORMAT_NAME, ...request.format } } }),
    ...(request.stream ? { stream: true } : {}),
  };
}

function encodeParts(parts: readonly (string | MediaBlock)[]): string | JsonObject[] {
  const texts = parts.filter((part) => typeof part === "string");
  if (texts.length === parts.length) return compactTexts(texts, "input_text");
  return parts.map((part) => {
    if (typeof part === "string") return { type: "input_text", text: part };
    if (part.kind === "image") return { type: "input_image", image_url: urlOf(part), detail: part.detail ?? "auto" };
    return { type: "input_file", ...("url" in part.source ? { file_url: part.source.url } : { filename: part.name ?? DEFAULT_FILE_NAME, file_data: urlOf(part) }) };
  });
}

function decodeFinish(response: JsonObject): CoreFinish {
  if (response.status === "completed") return "stop";
  const reason = isObject(response.incomplete_details) ? response.incomplete_details.reason : undefined;
  if (response.status === "incomplete" && reason === "max_output_tokens") return "length";
  if (response.status === "incomplete" && reason === "content_filter") return "refusal";
  throw unsupportedOutput(`status ${String(response.status)}`);
}

/** Reasoning without any readable content is only visible in the usage counts. */
function isBlankReasoning(item: JsonObject): boolean {
  return item.type === "reasoning" && isEmpty(item.summary ?? []) && isEmpty(item.content ?? []);
}

interface Part {
  kind: "text" | "refusal";
  text: string;
}

/** An output item in the form that both a finished answer and a stream contain. Missing content is null. */
type OutputItem =
  | { type: "message"; parts: Part[] | null; unfinished: boolean }
  | { type: "reasoning"; summary: string[] | null; content: string[] | null; unfinished: boolean }
  | { type: "function_call"; id: string; name: string; arguments: string | null; unfinished: boolean };

/** Refuses whatever has no equivalent, such as annotations. Returns null for an item without content. */
function readItem(entry: unknown, path: string): OutputItem | null {
  if (isObject(entry) && isBlankReasoning(entry)) return null;
  const item = new Fields(entry, path, "output");
  const type = item.take("type");
  const status = item.take("status");
  const unfinished = status !== undefined && status !== "completed";
  if (type === "message") {
    const content = item.take("content");
    if (content !== undefined && !Array.isArray(content)) throw item.invalid("content", "must be a list");
    return { type, parts: content?.map((part, index) => readPart(part, `${path}.content[${index}]`)) ?? null, unfinished };
  }
  if (type === "reasoning") {
    item.take("encrypted_content");
    item.skip("id");
    const summary = item.take("summary");
    const content = item.take("content");
    if (summary !== undefined && !Array.isArray(summary)) throw item.invalid("summary", "must be a list");
    if (content !== undefined && !Array.isArray(content)) throw item.invalid("content", "must be a list");
    return {
      type,
      summary: summary?.map((part, index) => readText(new Fields(part, `${path}.summary[${index}]`, "output"), ["summary_text"])) ?? null,
      content: content?.map((part, index) => readText(new Fields(part, `${path}.content[${index}]`, "output"), ["reasoning_text"])) ?? null,
      unfinished,
    };
  }
  if (type !== "function_call") throw unsupportedOutput(String(type));
  const args = item.take("arguments");
  if (args !== undefined && typeof args !== "string") throw item.invalid("arguments", "must be a string");
  return { type, id: item.string("call_id"), name: item.string("name"), arguments: args ?? null, unfinished };
}

function readPart(part: unknown, path: string): Part {
  if (isObject(part) && part.type === "refusal" && typeof part.refusal === "string") return { kind: "refusal", text: part.refusal };
  return { kind: "text", text: readText(new Fields(part, path, "output"), ["output_text"]) };
}

function assertNoError(response: JsonObject): void {
  if (response.status === "failed" || (response.error !== undefined && response.error !== null)) throw providerFailure(null, response.error);
}

function decodeResult(body: JsonObject, json: JsonWork): CoreResult {
  assertNoError(body);
  const blocks: CoreResult["blocks"] = [];
  let refused = false;
  for (const [index, entry] of (body.output as unknown[]).entries()) {
    const item = readItem(entry, `output[${index}]`);
    if (!item) continue;
    if (item.unfinished && body.status === "completed") throw invalidResponse(CONTRADICTION);
    if (item.type === "function_call") {
      if (item.arguments === null) throw unsupportedOutput(`output[${index}].arguments`);
      blocks.push({ type: "tool_call", id: item.id, name: item.name, arguments: item.arguments });
    } else if (item.type === "reasoning") {
      for (const text of [...(item.summary ?? []), ...(item.content ?? [])]) {
        if (text !== "") blocks.push({ type: "thinking", text });
      }
    } else {
      refused ||= item.parts?.some((part) => part.kind === "refusal") ?? false;
      blocks.push(...textBlocks((item.parts ?? []).map((part) => part.text).filter((text) => text !== "")));
    }
  }
  return { ...finishCalls(blocks, refused ? "refusal" : decodeFinish(body), json), usage: decodeUsage(body.usage) };
}

const CONTRADICTION = "The provider's final answer contradicts what it sent before.";

/** Remembers a streamed text by length and digest, so that it can be compared without keeping it. */
class StreamedText {
  length = 0;
  /** No more text can follow. */
  closed = false;
  private hash: Hash | null = createHash("sha256");
  private digest: Buffer | null = null;

  append(text: string): void {
    // UTF-16, because a character can be split between two events.
    this.hash!.update(text, "utf16le");
    this.length += text.length;
  }

  close(): void {
    this.closed = true;
    this.digest ??= this.hash!.digest();
    this.hash = null;
  }

  /** What the final text adds to the streamed one. */
  missingFrom(final: string): string {
    const digest = this.digest ?? this.hash!.copy().digest();
    if (!createHash("sha256").update(final.slice(0, this.length), "utf16le").digest().equals(digest)) throw invalidResponse(CONTRADICTION);
    return final.slice(this.length);
  }
}

interface StreamedItem {
  type: OutputItem["type"];
  id: string;
  name: string;
  /** Text parts by content index (or `s:i`/`c:i` for reasoning). A call has its arguments at 0. */
  parts: Map<unknown, { kind: Part["kind"] | "thinking" | "arguments"; text: StreamedText }>;
  /** The only part that can still grow. */
  last: StreamedText | null;
  done: boolean;
  /** Content came with the opening event, where it is not read. A later event has to repeat it. */
  announced: boolean;
}

/**
 * Content can arrive as deltas, in several closing events, and in the final
 * response. Each text is passed on once: later copies must continue or repeat
 * it, and a contradiction ends the stream with an error.
 */
class ResponsesDecoder implements StreamDecoder {
  private readonly state: StreamState;
  private readonly tools: ToolSequence;
  private readonly items = new Map<unknown, StreamedItem>();
  /** In order of appearance. Only the last one can still grow. */
  private readonly order: StreamedItem[] = [];
  private lastIndex = -1;
  private refused = false;
  private unfinished = false;

  constructor(state: StreamState) {
    this.state = state;
    this.tools = new ToolSequence(state);
  }

  step(_message: unknown, value: JsonObject | null): CoreEvent[] {
    if (!value) throw invalidResponse();
    const type = String(value.type);
    const { output_index: index, content_index: position = 0 } = value;
    switch (type) {
      case "error":
        throw providerFailure(null, value.error ?? value);
      case "response.failed":
        throw providerFailure(null, isObject(value.response) ? value.response.error : null);
      case "response.output_item.added":
        return this.addItem(index, value.item);
      case "response.content_part.added":
        return this.addPart(index, position, value.part);
      case "response.output_text.delta":
      case "response.refusal.delta":
        if (typeof value.delta !== "string") throw invalidResponse();
        assertNoLogprobs(value);
        return this.append(this.message(index), position, type === "response.refusal.delta" ? "refusal" : "text", value.delta);
      case "response.output_text.done":
        assertNoLogprobs(value);
        return this.finishPart(this.message(index), position, "text", value.text);
      case "response.refusal.done":
        return this.finishPart(this.message(index), position, "refusal", value.refusal);
      case "response.content_part.done": {
        if (isReasoningTextPart(value.part)) {
          if (value.part.text === "" && !this.items.has(index)) return [];
          return this.finishPart(this.reasoning(index), `c:${String(position ?? 0)}`, "thinking", value.part.text);
        }
        const { kind, text } = readPart(value.part, "part");
        return this.finishPart(this.message(index), position, kind, text);
      }
      case "response.output_text.annotation.added":
        throw unsupportedOutput("annotations");
      case "response.reasoning_summary_part.added": {
        const part = value.part;
        if (isObject(part) && part.type === "summary_text" && typeof part.text === "string" && part.text !== "") {
          const item = this.reasoning(index);
          this.part(item, `s:${String(value.summary_index ?? 0)}`, "thinking");
          item.announced = true;
        }
        return [];
      }
      case "response.reasoning_summary_text.delta":
        if (typeof value.delta !== "string") throw invalidResponse();
        if (value.delta === "") return [];
        return this.append(this.reasoning(index), `s:${String(value.summary_index ?? 0)}`, "thinking", value.delta);
      case "response.reasoning_summary_text.done":
        if (value.text === "" && !this.items.has(index)) return [];
        return this.finishPart(this.reasoning(index), `s:${String(value.summary_index ?? 0)}`, "thinking", value.text);
      case "response.reasoning_summary_part.done": {
        const part = value.part;
        if (!isObject(part) || part.type !== "summary_text" || typeof part.text !== "string") return [];
        if (part.text === "" && !this.items.has(index)) return [];
        return this.finishPart(this.reasoning(index), `s:${String(value.summary_index ?? 0)}`, "thinking", part.text);
      }
      case "response.reasoning_text.delta":
        if (typeof value.delta !== "string") throw invalidResponse();
        if (value.delta === "") return [];
        return this.append(this.reasoning(index), `c:${String(value.content_index ?? 0)}`, "thinking", value.delta);
      case "response.reasoning_text.done":
        if (value.text === "" && !this.items.has(index)) return [];
        return this.finishPart(this.reasoning(index), `c:${String(value.content_index ?? 0)}`, "thinking", value.text);
      case "response.function_call_arguments.delta":
        if (typeof value.delta !== "string") throw invalidResponse();
        return this.append(this.call(index), 0, "arguments", value.delta);
      case "response.function_call_arguments.done":
        return this.finishPart(this.call(index), 0, "arguments", value.arguments);
      case "response.output_item.done":
        return this.finishItem(index, readItem(value.item, "item"));
      case "response.completed":
      case "response.incomplete":
        return this.finish(type, value.response);
      default:
        // Every other delta is content without an equivalent. The remaining events report
        // progress or repeat content; unknown items are refused when they are added.
        if (type.endsWith(".delta")) throw unsupportedOutput(`event ${type}`);
        return [];
    }
  }

  end(): CoreEvent[] {
    throw incompleteStream();
  }

  private addItem(index: unknown, entry: unknown): CoreEvent[] {
    const item = readItem(entry, "item");
    if (!item) return [];
    if (index !== undefined && this.items.has(index)) throw invalidResponse();
    const events = this.open(index, item);
    this.order.at(-1)!.announced =
      item.type === "message"
        ? (item.parts ?? []).some((part) => part.text !== "")
        : item.type === "reasoning"
          ? [...(item.summary ?? []), ...(item.content ?? [])].some((text) => text !== "")
          : Boolean(item.arguments);
    return events;
  }

  private addPart(index: unknown, position: unknown, entry: unknown): CoreEvent[] {
    if (isReasoningTextPart(entry)) {
      if (entry.text === "" && !this.items.has(index)) return [];
      const item = this.reasoning(index);
      const slot = `c:${String(position ?? 0)}`;
      if (!item.parts.has(slot)) this.part(item, slot, "thinking");
      item.announced ||= entry.text !== "";
      return [];
    }
    const { kind, text } = readPart(entry, "part");
    const item = this.message(index);
    if (item.parts.has(position)) throw invalidResponse();
    this.part(item, position, kind);
    item.announced ||= text !== "";
    return [];
  }

  /** Starts an item. Everything before it is complete from here on. */
  private open(index: unknown, item: OutputItem): CoreEvent[] {
    if (typeof index === "number") {
      if (index < this.lastIndex) throw unsupportedOutput("interleaved output items");
      this.lastIndex = index;
    }
    this.state.entry();
    this.order.at(-1)?.last?.close();
    const { id, name } = item.type === "function_call" ? item : { id: "", name: "" };
    const streamed: StreamedItem = { type: item.type, id, name, parts: new Map(), last: null, done: false, announced: false };
    this.items.set(index, streamed);
    this.order.push(streamed);
    return item.type === "function_call" ? this.tools.start(id, name) : [];
  }

  /** Some servers send text without announcing its item. */
  private message(index: unknown): StreamedItem {
    if (!this.items.has(index)) this.open(index, { type: "message", parts: null, unfinished: false });
    const item = this.items.get(index)!;
    if (item.type !== "message") throw invalidResponse();
    return item;
  }

  /** Lazy open keeps blank reasoning items out of this.order. */
  private reasoning(index: unknown): StreamedItem {
    if (!this.items.has(index)) this.open(index, { type: "reasoning", summary: null, content: null, unfinished: false });
    const item = this.items.get(index)!;
    if (item.type !== "reasoning") throw invalidResponse();
    return item;
  }

  private call(index: unknown): StreamedItem {
    const item = this.items.get(index);
    if (item?.type !== "function_call") throw unsupportedOutput("arguments without a tool call");
    return item;
  }

  private part(item: StreamedItem, position: unknown, kind: Part["kind"] | "thinking" | "arguments"): StreamedText {
    const known = item.parts.get(position);
    if (known && known.kind !== kind) throw invalidResponse(CONTRADICTION);
    if (known) return known.text;
    this.state.entry();
    item.last?.close();
    const text = new StreamedText();
    item.last = text;
    item.parts.set(position, { kind, text });
    this.refused ||= kind === "refusal";
    return text;
  }

  private append(item: StreamedItem, position: unknown, kind: Part["kind"] | "thinking" | "arguments", text: string): CoreEvent[] {
    const streamed = this.part(item, position, kind);
    if (text === "") return [];
    // Closed parts are finished or were followed by other content, which cannot be reordered.
    if (streamed.closed || item !== this.order.at(-1)) throw unsupportedOutput("interleaved output items");
    streamed.append(text);
    if (kind === "arguments") return this.tools.arguments(this.tools.current, text);
    return kind === "thinking" ? this.tools.thinking(text) : this.tools.text(text);
  }

  /** Compares a final text with the deltas. Some servers send it only here. */
  private finishPart(item: StreamedItem, position: unknown, kind: Part["kind"] | "thinking" | "arguments", final: unknown): CoreEvent[] {
    if (typeof final !== "string") throw invalidResponse();
    const streamed = this.part(item, position, kind);
    const events = this.append(item, position, kind, streamed.missingFrom(final));
    streamed.close();
    item.announced = false;
    return events;
  }

  private finishItem(index: unknown, final: OutputItem | null): CoreEvent[] {
    if (!final) return [];
    const events = this.items.has(index) ? [] : this.open(index, final);
    const item = this.items.get(index)!;
    if (item.done) throw invalidResponse();
    events.push(...this.reconcile(item, final));
    item.done = true;
    item.last?.close();
    if (item.type === "function_call" && item === this.order.at(-1)) this.tools.close();
    return events;
  }

  private reconcile(item: StreamedItem, final: OutputItem): CoreEvent[] {
    this.unfinished ||= final.unfinished;
    if (final.type === "function_call") {
      if (item.type !== final.type || item.id !== final.id || item.name !== final.name) throw invalidResponse(CONTRADICTION);
      return final.arguments === null ? [] : this.finishPart(item, 0, "arguments", final.arguments);
    }
    if (item.type !== final.type) throw invalidResponse(CONTRADICTION);
    if (final.type === "reasoning") {
      return [
        ...(final.summary ?? []).flatMap((text, position) => this.finishPart(item, `s:${position}`, "thinking", text)),
        ...(final.content ?? []).flatMap((text, position) => this.finishPart(item, `c:${position}`, "thinking", text)),
      ];
    }
    if (final.parts === null) return [];
    const { length } = final.parts;
    for (const [position, { text }] of item.parts) if (text.length > 0 && !(Number(position) < length)) throw invalidResponse(CONTRADICTION);
    return final.parts.flatMap(({ kind, text }, position) => this.finishPart(item, position, kind, text));
  }

  private finish(type: string, response: unknown): CoreEvent[] {
    if (!isObject(response)) throw invalidResponse();
    assertNoError(response);
    if (type !== `response.${String(response.status)}`) throw invalidResponse(CONTRADICTION);
    // Some servers leave the output out here. Otherwise it has to contain everything that was streamed.
    const output = Array.isArray(response.output) ? (response.output as unknown[]) : [];
    const final = output.map((entry, index) => readItem(entry, `output[${index}]`)).filter((item) => item !== null);
    if (final.length > 0 && final.length < this.order.length) throw invalidResponse(CONTRADICTION);
    const events = final.flatMap((item, position) => {
      // Matched by order, because servers differ in whether they count reasoning items.
      const opened = position < this.order.length ? [] : this.open(`final ${position}`, item);
      return [...opened, ...this.reconcile(this.order[position]!, item)];
    });
    if (type === "response.completed" && this.unfinished) throw invalidResponse(CONTRADICTION);
    if (this.order.some((item) => item.announced)) throw incompleteStream();
    const finish = decodeFinish(response);
    return [...events, ...this.tools.finish(this.refused ? "refusal" : finish, decodeUsage(response.usage))];
  }
}

function assertNoLogprobs(value: JsonObject): void {
  if (!isEmpty(value.logprobs ?? [])) throw unsupportedOutput("logprobs");
}

function isReasoningTextPart(part: unknown): part is JsonObject & { type: "reasoning_text"; text: string } {
  return isObject(part) && part.type === "reasoning_text" && typeof part.text === "string";
}

function createEncoder(model: string, clientBody: JsonObject, state: StreamState): (event: CoreEvent) => string {
  const includeSummary = wantsResponsesSummary(clientBody);
  const base = responseBase(model, clientBody);
  // Every one of the few events that contain it is built from this copy of the client's settings.
  state.keep(JSON.stringify(base));
  const output: JsonObject[] = [];
  let sequence = 0;
  let open:
    | { kind: "thinking"; id: string; text: string }
    | { kind: "text"; id: string; text: string }
    | { kind: "call"; id: string; callId: string; name: string; text: string }
    | null = null;

  const send = (type: string, fields: JsonObject) => sseMessage({ type, ...fields, sequence_number: sequence++ }, type);
  const place = () => ({ output_index: output.length, item_id: open!.id });
  const start = () => (sequence > 0 ? "" : send("response.created", { response: base }) + send("response.in_progress", { response: base }));
  // The closing events repeat every text, so all of it is kept.
  const collect = (text: string) => {
    state.retain(text.length);
    open!.text += text;
  };
  const close = (truncated = false) => {
    if (!open) return "";
    const { kind, id, text } = open;
    const at = place();
    const item =
      open.kind === "thinking"
        ? reasoningItem(text, id)
        : open.kind === "text"
          ? messageItem(text, id)
          : callItem(open.callId, open.name, text, { id, status: truncated ? "incomplete" : "completed" });
    // Arguments that were cut off are never announced as done.
    const done =
      truncated ? "" : kind === "thinking"
        ? send("response.reasoning_summary_text.done", { ...at, summary_index: 0, text }) + send("response.reasoning_summary_part.done", { ...at, summary_index: 0, part: summaryPart(text) })
        : kind === "text"
          ? send("response.output_text.done", { ...at, content_index: 0, text, logprobs: [] }) + send("response.content_part.done", { ...at, content_index: 0, part: textPart(text) })
          : send("response.function_call_arguments.done", { ...at, arguments: text });
    const result = done + send("response.output_item.done", { output_index: output.length, item });
    output.push(item);
    open = null;
    return result;
  };

  return (event) => {
    switch (event.type) {
      case "thinking": {
        if (!includeSummary) return "";
        let before = "";
        if (open?.kind !== "thinking") {
          before = start() + close();
          state.entry();
          open = { kind: "thinking", id: newId("rs"), text: "" };
          before += send("response.output_item.added", { output_index: output.length, item: { id: open.id, type: "reasoning", status: "in_progress", summary: [] } });
          before += send("response.reasoning_summary_part.added", { ...place(), summary_index: 0, part: summaryPart("") });
        }
        collect(event.text);
        return before + send("response.reasoning_summary_text.delta", { ...place(), summary_index: 0, delta: event.text });
      }
      case "text": {
        let before = "";
        if (open?.kind !== "text") {
          before = start() + close();
          state.entry();
          open = { kind: "text", id: newId("msg"), text: "" };
          before += send("response.output_item.added", { output_index: output.length, item: { ...messageItem("", open.id), status: "in_progress", content: [] } });
          before += send("response.content_part.added", { ...place(), content_index: 0, part: textPart("") });
        }
        collect(event.text);
        return before + send("response.output_text.delta", { ...place(), content_index: 0, delta: event.text, logprobs: [] });
      }
      case "tool_start": {
        const before = start() + close();
        state.entry(event.id, event.name);
        open = { kind: "call", id: newId("fc"), callId: event.id, name: event.name, text: "" };
        return before + send("response.output_item.added", { output_index: output.length, item: { ...callItem(event.id, event.name, "", { id: open.id }), status: "in_progress" } });
      }
      case "tool_arguments":
        collect(event.text);
        return send("response.function_call_arguments.delta", { ...place(), delta: event.text });
      case "finish": {
        const before = start() + close(event.truncated);
        const response = finishResponse(base, output, event.finish, event.usage);
        return before + send(response.status === "completed" ? "response.completed" : "response.incomplete", { response });
      }
    }
  };
}
