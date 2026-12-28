import type { JsonWork, StreamState } from "./budget.ts";
import { invalidResponse, unsupportedOutput, unsupportedParameter, type GatewayError } from "./errors.ts";
import { Fields, isEmpty, isObject, type JsonObject } from "./json.ts";
import type { Protocol } from "../../shared/provider-types.ts";

// The small common subset used only to translate between two different
// protocols. Same-protocol traffic never passes through these types.

export type ThinkingBlock = { type: "thinking"; text: string };
export type TextBlock = { type: "text"; text: string };
/** Arguments are the JSON text exactly as the model or client wrote it. */
export type ToolCall = { type: "tool_call"; id: string; name: string; arguments: string };
export type ToolResult = { type: "tool_result"; id: string; texts: string[] };

export const REASONING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningLevel = (typeof REASONING_LEVELS)[number];
export type ReasoningDisplay = "summarized" | "omitted";
export type CoreReasoning =
  | { mode: "none"; display?: ReasoningDisplay }
  | { mode: "auto"; display?: ReasoningDisplay }
  | { mode: "level"; level: ReasoningLevel; display?: ReasoningDisplay }
  | { mode: "budget"; budgetTokens: number; display?: ReasoningDisplay };

export interface EncodeOptions {
  thinkingCompat?: boolean;
}

export function shouldOmitThinking(clientBody: JsonObject): boolean {
  return (
    (isObject(clientBody.thinking) && clientBody.thinking.display === "omitted") ||
    (isObject(clientBody.reasoning) && clientBody.reasoning.summary === "none")
  );
}

export const LEVEL_TO_BUDGET: Record<ReasoningLevel, number> = { minimal: 1024, low: 2048, medium: 8192, high: 16384, xhigh: 32768, max: 32768 };

export function isReasoningLevel(value: unknown): value is ReasoningLevel {
  return typeof value === "string" && (REASONING_LEVELS as readonly string[]).includes(value);
}

export function reasoningToBudget(reasoning: CoreReasoning): number | null {
  switch (reasoning.mode) {
    case "none":
      return null;
    case "auto":
      return 8192;
    case "level":
      return LEVEL_TO_BUDGET[reasoning.level];
    case "budget":
      return Math.max(1024, reasoning.budgetTokens);
  }
}

export function reasoningToEffort(reasoning: CoreReasoning): "none" | ReasoningLevel {
  switch (reasoning.mode) {
    case "none":
      return "none";
    case "auto":
      return "medium";
    case "level":
      return reasoning.level;
    case "budget":
      return reasoning.budgetTokens <= 1536 ? "minimal" : reasoning.budgetTokens <= 4096 ? "low" : reasoning.budgetTokens <= 16384 ? "medium" : "high";
  }
}

export type CoreTurn = { role: "assistant"; blocks: (ThinkingBlock | TextBlock | ToolCall)[] } | { role: "user"; blocks: TextBlock[] } | { role: "tool"; blocks: ToolResult[] };

export interface CoreTool {
  name: string;
  description?: string;
  parameters: JsonObject;
  strict?: boolean;
}

export type CoreToolChoice = "auto" | "none" | "required" | { name: string };

export interface CoreRequest {
  stream: boolean;
  system: string[];
  turns: CoreTurn[];
  tools: CoreTool[];
  toolChoice?: CoreToolChoice | undefined;
  parallelTools?: boolean | undefined;
  maxTokens?: number | undefined;
  temperature?: number | undefined;
  topP?: number | undefined;
  stop?: string[] | undefined;
  reasoning?: CoreReasoning | undefined;
}

export type CoreFinish = "stop" | "length" | "tool_calls" | "refusal";

/** Input counts include cached tokens. A missing count is unknown, not zero. */
export interface CoreUsage {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
}

export interface CoreResult {
  blocks: (ThinkingBlock | TextBlock | ToolCall)[];
  finish: CoreFinish;
  /** The last block is a tool call that the provider could not finish. */
  truncated: boolean;
  usage: CoreUsage | null;
}

/** Decoders emit tool events strictly in order: each call is complete before anything else starts. */
export type CoreEvent =
  | { type: "thinking"; text: string }
  | { type: "text"; text: string }
  | { type: "tool_start"; index: number; id: string; name: string }
  | { type: "tool_arguments"; index: number; text: string }
  | { type: "finish"; finish: CoreFinish; usage: CoreUsage | null; truncated: boolean };

export interface StreamMessage {
  event: string | null;
  data: string;
}

/** Turns provider stream messages into core events. */
export interface StreamDecoder {
  step(message: StreamMessage, value: JsonObject | null): CoreEvent[];
  /** The provider closed the stream without an explicit end marker. */
  end(): CoreEvent[];
}

/**
 * "waiting" until the provider sent a valid beginning: heartbeats and unknown
 * events alone do not start an answer. "done" with the message that completes it.
 */
export type StreamPhase = "waiting" | "open" | "done";

/**
 * How an answer ended in substance, whatever its framing.
 *
 * - incomplete: regular, but cut off by a limit, a filter or a pause.
 * - failed, canceled: the provider says so itself, inside a regular answer.
 * - unknown: regular, for a reason that this release does not know.
 */
export type Ending = "completed" | "incomplete" | "failed" | "canceled" | "unknown";

/** Watches a same-protocol stream without changing it. */
export interface StreamMonitor {
  /** Throws for an event that the protocol does not allow at this point, and for a failure that can still be reported in another way. */
  step(message: StreamMessage, value: JsonObject | null): StreamPhase;
  /** Valid once step() returned "done" or end() returned. */
  ending(): Ending;
  /** Returns what is missing at the end, or throws if the answer is incomplete. */
  end(): string;
}

export interface Dialect {
  protocol: Protocol;
  /** Appended to the provider's base URL. */
  endpoint: string;
  modelsEndpoint: string;
  /** Refuses fields that would need state or routing this server does not offer. */
  checkNative(body: JsonObject): void;
  /**
   * Checks the form of the fields that every provider of this protocol knows.
   * Fields, item types and tool types that it does not know are left alone.
   */
  checkInput(body: JsonObject): void;
  isResult(body: JsonObject): boolean;
  createMonitor(state: StreamState): StreamMonitor;
  decodeRequest(body: JsonObject): CoreRequest;
  /** Tool arguments are JSON inside a string. Where a protocol needs them parsed, that is done through json. */
  encodeRequest(request: CoreRequest, model: string, json: JsonWork, options?: EncodeOptions): JsonObject;
  decodeResult(body: JsonObject, json: JsonWork): CoreResult;
  encodeResult(result: CoreResult, model: string, clientBody: JsonObject, json: JsonWork): JsonObject;
  createDecoder(state: StreamState): StreamDecoder;
  createEncoder(model: string, clientBody: JsonObject, state: StreamState): (event: CoreEvent) => string;
  errorBody(error: GatewayError): JsonObject;
  streamError(error: GatewayError): string;
  /**
   * How a body that passed isResult() ended. "missing": it does not say.
   * "invalid": it says that it did not end, which makes it no answer at all.
   */
  endingOf(body: JsonObject): Ending | "missing" | "invalid";
  /** Judges a body that passed isResult(). Throws when it reports a failure or is not a finished answer. */
  assess(body: JsonObject): "complete" | "incomplete";
  /** A small real request for the console's model test. */
  testBody(model: string): JsonObject;
}

/** Extensions with which some servers let a request pick another model, route or account. */
const ROUTING_FIELDS = ["models", "provider", "route", "fallbacks", "base_url", "api_base", "api_key", "headers", "extra_headers"];

export function refuseFields(body: JsonObject, extra: readonly string[] = []): void {
  for (const field of [...ROUTING_FIELDS, ...extra]) if (body[field] !== undefined && body[field] !== null) throw unsupportedParameter(field);
}

/** Text, or a list of typed parts. Parts of the given types need a text. */
export function checkContent(owner: Fields, name: string, textTypes: readonly string[]): "text" | "list" | undefined {
  const value = owner.take(name);
  if (value === undefined) return undefined;
  if (typeof value === "string") return "text";
  if (!Array.isArray(value)) throw owner.invalid(name, "must be a string or a list");
  for (const part of owner.sections(name)) if (textTypes.includes(part.string("type"))) part.string("text");
  return "list";
}

export function checkFunction(tool: Fields, schema: string): void {
  tool.string("name");
  tool.optionalString("description");
  tool.section(schema);
  tool.boolean("strict");
}

/** A name such as "auto", or an object. Some servers know more names. */
export function checkToolChoice(fields: Fields): void {
  if (typeof fields.take("tool_choice") !== "string") fields.section("tool_choice");
}

export function errorIn(holder: unknown): unknown {
  return isObject(holder) ? (holder.error ?? null) : null;
}

export function sseMessage(value: JsonObject | string, event?: string): string {
  const data = typeof value === "string" ? value.replaceAll("\n", "\ndata: ") : JSON.stringify(value);
  return `${event === undefined ? "" : `event: ${event}\n`}data: ${data}\n\n`;
}

/** Reads a string or a list of text parts. Empty parts carry nothing and are left out. */
export function readTexts(owner: Fields, name: string, types: readonly string[], source: "request" | "output" = "request"): string[] {
  const value = owner.take(name);
  if (value === undefined) return [];
  if (typeof value === "string") return value === "" ? [] : [value];
  if (!Array.isArray(value)) throw owner.invalid(name, "must be a string or a list");
  return value.map((part, index) => readText(new Fields(part, `${owner.at(name)}[${index}]`, source), types)).filter((text) => text !== "");
}

export function readText(part: Fields, types: readonly string[]): string {
  if (!types.includes(String(part.take("type")))) throw part.unsupported("type");
  const text = part.string("text");
  for (const name of ["annotations", "logprobs", "citations"]) part.neutral(name, isEmpty);
  part.finish();
  return text;
}

export function textBlocks(texts: string[]): TextBlock[] {
  return texts.map((text) => ({ type: "text", text }));
}

/** A single text stays a plain string, which more servers accept than a list of parts. */
export function compactTexts(texts: string[], type: string): string | JsonObject[] {
  return texts.length <= 1 ? (texts[0] ?? "") : texts.map((text) => ({ type, text }));
}

export function assertNotEmpty(blocks: readonly unknown[], owner: Fields): void {
  if (blocks.length === 0) throw owner.invalid("content", "must not be empty");
}

/**
 * Checks the tool calls of a complete answer. Each needs one complete JSON object. Only the last block may be
 * unfinished, and only when the finish reason says that the answer was cut off.
 */
export function finishCalls(blocks: CoreResult["blocks"], reported: CoreFinish, json: JsonWork): Pick<CoreResult, "blocks" | "finish" | "truncated"> {
  let truncated = false;
  const checked = blocks.map((block, index) => {
    if (block.type !== "tool_call" || json.accepts(block.arguments)) return block;
    if (isCut(reported) && index === blocks.length - 1) truncated = true;
    else if (block.arguments === "") return { ...block, arguments: "{}" };
    else throw brokenCall();
    return block;
  });
  return { blocks: checked, finish: finishWithTools(reported, blocks.some((block) => block.type === "tool_call")), truncated };
}

function isCut(finish: CoreFinish): boolean {
  return finish === "length" || finish === "refusal";
}

function brokenCall(): GatewayError {
  return invalidResponse("The provider sent a tool call with incomplete or invalid arguments.");
}

/** Shared bookkeeping of the three stream decoders. */
export class ToolSequence {
  private readonly state: StreamState;
  private count = 0;
  private open = false;
  /** Arguments of the last call, kept until it is known to be valid. */
  private args = "";
  /** The last call ended without valid arguments. Only a cut-off answer may end like this. */
  private unfinished = false;

  constructor(state: StreamState) {
    this.state = state;
  }

  get started(): boolean {
    return this.count > 0;
  }

  /** Index of the most recent call. */
  get current(): number {
    return this.count - 1;
  }

  start(id: unknown, name: unknown): CoreEvent[] {
    if (typeof id !== "string" || id === "" || typeof name !== "string" || name === "") throw unsupportedOutput("tool call without ID or name");
    const events = this.settle();
    this.state.entry(id, name);
    this.count += 1;
    this.open = true;
    return [...events, { type: "tool_start", index: this.current, id, name }];
  }

  arguments(index: number, text: string): CoreEvent[] {
    if (text === "") return [];
    if (!this.open || index !== this.current) throw unsupportedOutput("interleaved tool calls");
    this.state.retain(text.length);
    this.args += text;
    return [{ type: "tool_arguments", index, text }];
  }

  /**
   * The provider ended the call. Whether missing or broken arguments are an
   * error is decided by what follows: some protocols report a cut-off later.
   */
  close(): void {
    if (!this.open) return;
    this.open = false;
    this.unfinished = !this.state.json.accepts(this.args);
    if (this.unfinished) return;
    this.state.free(this.args.length);
    this.args = "";
  }

  thinking(text: string): CoreEvent[] {
    return text === "" ? [] : [...this.settle(), { type: "thinking", text }];
  }

  text(text: string): CoreEvent[] {
    return text === "" ? [] : [...this.settle(), { type: "text", text }];
  }

  finish(reported: CoreFinish, usage: CoreUsage | null): CoreEvent[] {
    this.close();
    const truncated = this.unfinished && isCut(reported);
    const events = truncated ? [] : this.settle();
    return [...events, { type: "finish", finish: finishWithTools(reported, this.started), usage, truncated }];
  }

  /** Something follows the last call, so it has to be complete. A call without any arguments gets an empty object. */
  private settle(): CoreEvent[] {
    this.close();
    if (!this.unfinished) return [];
    if (this.args !== "") throw brokenCall();
    this.unfinished = false;
    return [{ type: "tool_arguments", index: this.current, text: "{}" }];
  }
}

/** Some servers report a plain stop although the answer ends in tool calls. */
export function finishWithTools(finish: CoreFinish, hasTools: boolean): CoreFinish {
  return finish === "stop" && hasTools ? "tool_calls" : finish;
}

export function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Leaves unknown counts out instead of storing undefined. */
export function usageOf(input: number | undefined, output: number | undefined, details: { cacheRead?: number | undefined; cacheWrite?: number | undefined; reasoning?: number | undefined }): CoreUsage | null {
  if (input === undefined || output === undefined) return null;
  const known = Object.fromEntries(Object.entries(details).filter(([, value]) => value !== undefined));
  return { input, output, ...known };
}
