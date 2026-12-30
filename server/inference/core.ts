import { createHash } from "node:crypto";
import { CANONICAL_COST, type JsonWork, type Reservation, type StreamState } from "./budget.ts";
import { busy, GatewayError, invalidResponse, unsupportedOutput, unsupportedParameter } from "./errors.ts";
import { canonicalJson, deepFreeze, Fields, isEmpty, isObject, isRawNumber, type JsonObject } from "./json.ts";
import type { Protocol } from "../../shared/provider-types.ts";

// The canonical form of a request. It is made for a translation to another
// protocol, and for requests with a context modifier. Everything else is
// forwarded as it came and never passes through these types.
//
// It has a readable part, which every protocol can express, and the complete
// request in its own protocol. Whatever the readable part cannot say is an
// opaque slot in the place where it was. A provider of the same protocol gets
// all of it back. For any other one, a direct model refuses the request, and a
// Combo sends what best-effort.ts makes of it.

/** A JSON value of one protocol that this server passes on without understanding it. */
export interface OpaqueSlot<T = unknown> {
  readonly kind: "opaque";
  readonly protocol: Protocol;
  /** The type of a block, item or tool, or the name of a field. */
  readonly tag: string;
  /** Part of the parsed request, deeply frozen. */
  readonly raw: T;
  /** SHA-256 of canonicalJson(raw) in hex. */
  readonly digest: string;
}

class Slot implements OpaqueSlot {
  readonly kind = "opaque";
  readonly protocol: Protocol;
  readonly tag: string;
  readonly raw: unknown;
  /** Made when it is first asked for. The value cannot change until then. */
  #digest: string | null = null;

  constructor(protocol: Protocol, tag: string, raw: unknown) {
    this.protocol = protocol;
    this.tag = tag;
    this.raw = raw;
  }

  get digest(): string {
    return (this.#digest ??= createHash("sha256").update(canonicalJson(this.raw), "utf8").digest("hex"));
  }
}

/** Fields of the original next to those that could be read. */
type WithSlots = { opaque?: OpaqueSlot[] };

export type ThinkingBlock = WithSlots & { type: "thinking"; text: string };
export type TextBlock = WithSlots & { type: "text"; text: string };
/** Arguments are the JSON text exactly as the model or client wrote it. */
export type ToolCall = WithSlots & { type: "tool_call"; id: string; name: string; arguments: string };
/** Without media and the mark of a failure when it comes from decodeRequest(): there, both are slots. */
export type ToolResult<S = never> = WithSlots & { type: "tool_result"; id: string; texts: (string | MediaBlock | S)[]; isError?: boolean };
/** An image or a PDF file. Only the best-effort translation of a Combo makes them; see best-effort.ts. */
export interface MediaBlock {
  type: "media";
  kind: "image" | "document";
  /** The data is Base64. */
  source: { mimeType: string; data: string } | { url: string };
  detail?: string;
  name?: string;
}
export type OutputFormat = { type: "json_object" } | { type: "json_schema"; schema: JsonObject; name?: string; description?: string; strict?: boolean };

export const REASONING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningLevel = (typeof REASONING_LEVELS)[number];
export type ReasoningDisplay = "summarized" | "omitted";
export type CoreReasoning =
  | { mode: "none" }
  | { mode: "auto" }
  | { mode: "level"; level: ReasoningLevel }
  | { mode: "budget"; budgetTokens: number };

export interface EncodeOptions {
  thinkingCompat?: boolean;
  baseUrl?: string;
}

export function shouldOmitThinking(clientBody: JsonObject): boolean {
  return isObject(clientBody.thinking) && clientBody.thinking.display === "omitted";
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

/** The role "system" is for instructions between two turns, which only the best-effort translation passes on. */
export type PortableTurn<S = never> =
  | { role: "assistant"; blocks: (ThinkingBlock | TextBlock | ToolCall | S)[] } | { role: "user"; blocks: (TextBlock | MediaBlock | S)[] } | { role: "tool"; blocks: (ToolResult<S> | S)[] } | { role: "system"; blocks: (TextBlock | S)[] };
/** The role "opaque" stands for a message or item that has no equivalent as a whole. */
export type CoreTurn = WithSlots & (PortableTurn<OpaqueSlot> | { role: "opaque"; blocks: OpaqueSlot[] });

export interface CoreTool extends WithSlots {
  name: string;
  description?: string;
  parameters: JsonObject;
  strict?: boolean;
}

export type CoreToolChoice = "auto" | "none" | "required" | { name: string };

interface CoreSettings {
  stream: boolean;
  toolChoice?: CoreToolChoice | undefined;
  parallelTools?: boolean | undefined;
  maxTokens?: number | undefined;
  temperature?: number | undefined;
  topP?: number | undefined;
  stop?: string[] | undefined;
  reasoning?: CoreReasoning | undefined;
  reasoningDisplay?: ReasoningDisplay | undefined;
  /** Only from the best-effort translation. */
  format?: OutputFormat | undefined;
}

/** What every protocol can express. */
export interface PortableRequest extends CoreSettings {
  system: string[];
  turns: PortableTurn[];
  tools: CoreTool[];
}

/** Deeply frozen when it comes from decodeRequest(), since all attempts share it. */
export interface CoreRequest extends CoreSettings, WithSlots {
  system: (string | OpaqueSlot)[];
  turns: CoreTurn[];
  tools: (CoreTool | OpaqueSlot)[];
  /** The complete request in the client's protocol, from which a provider of that protocol is served. */
  native?: NativeForm;
  /** Why no other protocol can express the request: the first reason in it. */
  refusal?: Refusal;
}

export interface NativeForm {
  readonly protocol: Protocol;
  /** The fields of the request in canonical order, without the model. Lists of messages, items and tools have one slot for each entry. */
  readonly fields: readonly { readonly name: string; readonly value: OpaqueSlot | readonly OpaqueSlot[] }[];
}

type Refusal = Readonly<Pick<GatewayError, "code" | "message" | "param" | "kind">>;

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
  /**
   * Freezes the body and refuses nothing: what other protocols cannot express
   * is kept, and reported by their encodeRequest(). The memory is the caller's.
   */
  decodeRequest(body: JsonObject, memory?: Reservation): CoreRequest;
  /**
   * For a request of the same protocol the result is the same JSON value apart from the model.
   * Tool arguments are JSON inside a string. Where a protocol needs them parsed, that is done through json.
   */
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

/** Entries of these have a slot of their own. */
const LISTS: ReadonlySet<string> = new Set(["messages", "input", "system", "tools"]);
/** Parts of an entry that belong to the protocol. Everything else inside is data of the client, such as schemas and arguments. */
const PARTS: ReadonlySet<string> = new Set(["content", "output", "summary", "tool_calls", "function"]);
/** Written first, because some servers have to know them before they can read the rest. */
const LEADING = ["type", "role"];

function inOrder(names: string[]): string[] {
  const rank = (name: string) => (LEADING.includes(name) ? LEADING.indexOf(name) : LEADING.length);
  return names.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1));
}

/** The same value with the keys of the protocol in a fixed order. Client data keeps its order, which can matter to a model. */
function canonicalEntry(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalEntry);
  if (!isObject(value) || isRawNumber(value)) return value;
  return Object.fromEntries(inOrder(Object.keys(value)).map((name) => [name, PARTS.has(name) ? canonicalEntry(value[name]) : value[name]]));
}

/** The request for a provider of the client's own protocol. Equal requests give equal texts, whatever the order of the client's keys. */
export function encodeNative({ fields }: NativeForm, model: string): JsonObject {
  const read = (value: OpaqueSlot | readonly OpaqueSlot[]) => ("kind" in value ? value.raw : value.map(({ raw }) => canonicalEntry(raw)));
  return Object.fromEntries([["model", model], ...fields.map(({ name, value }) => [name, read(value)])]);
}

/** Reasoning that only its own provider can check. Other protocols never get it, as documented; this is no reason to refuse the request. */
const PROVIDER_BOUND: ReadonlySet<string> = new Set(["signature", "redacted_thinking"]);

/** The readable part for another protocol. Throws if anything would be lost. */
export function portable(request: CoreRequest): PortableRequest {
  const { refusal, opaque } = request;
  if (refusal) throw new GatewayError(400, refusal.code, refusal.message, { param: refusal.param, kind: refusal.kind });
  const refuse = (slots: readonly OpaqueSlot[] = []) => {
    for (const { tag } of slots) if (!PROVIDER_BOUND.has(tag)) throw unsupportedParameter(tag);
  };
  const readable = <T>(entries: readonly (T | OpaqueSlot)[]): T[] =>
    entries.filter((entry): entry is T => {
      if (isSlot(entry)) refuse([entry]);
      else if (isObject(entry)) refuse((entry as WithSlots).opaque);
      return !isSlot(entry);
    });
  refuse(opaque);
  const turns = request.turns.map((turn): PortableTurn => {
    refuse(turn.opaque);
    switch (turn.role) {
      case "opaque":
        return { role: "user", blocks: readable<TextBlock>(turn.blocks) };
      case "user":
      case "system":
        return { ...turn, blocks: readable(turn.blocks) } as PortableTurn;
      case "assistant":
        return { role: "assistant", blocks: readable(turn.blocks).filter((block) => block.type !== "thinking" || block.text !== "") };
      case "tool":
        return { role: "tool", blocks: readable(turn.blocks).map((block) => ({ ...block, texts: readable(block.texts) })) };
    }
  });
  return { ...request, system: readable(request.system), turns, tools: readable(request.tools) };
}

export function isSlot(value: unknown): value is OpaqueSlot {
  return value instanceof Slot;
}

/** Leaves the member out when there is nothing in it. */
export function withSlots(opaque: OpaqueSlot[]): WithSlots {
  return opaque.length > 0 ? { opaque } : {};
}

/**
 * Reads a client's request into the canonical form. A decoder reads as if it
 * was translating. What it refuses becomes a slot instead of an error, and the
 * first refusal is kept for the providers that it concerns.
 */
export class RequestReader {
  /** The fields of the request itself. */
  readonly fields: Fields;
  private readonly protocol: Protocol;
  private readonly body: JsonObject;
  private readonly memory: Reservation | undefined;
  private readonly opaque: OpaqueSlot[] = [];
  private refusal: Refusal | null = null;
  private count = 0;

  constructor(protocol: Protocol, body: JsonObject, memory?: Reservation) {
    this.protocol = protocol;
    this.body = deepFreeze(body);
    this.memory = memory;
    this.fields = this.open(body, "", this.opaque);
    this.fields.skip("model");
  }

  /** Fields without an equivalent are added to the given slots. */
  open(value: unknown, path: string, opaque: OpaqueSlot[]): Fields {
    return new Fields(value, path, "request", (at, raw, error) => {
      this.refuse(error);
      opaque.push(this.slot(path === "" ? at : at.slice(path.length + 1), raw));
    });
  }

  slot(tag: string, raw: unknown): OpaqueSlot {
    this.reserve();
    return new Slot(this.protocol, tag, raw);
  }

  /** One setting of the request. */
  setting<T>(name: string, read: (fields: Fields) => T): T | undefined {
    const value = this.whole(name, this.body[name], () => read(this.fields));
    if (!isSlot(value)) return value;
    if (value.raw !== undefined) this.opaque.push(value);
    return undefined;
  }

  /** The entries of a list of the request. */
  list(name: string): unknown[] {
    return this.setting(name, (fields) => fields.list(name)) ?? [];
  }

  /** An entry that is either read completely or kept as one slot. */
  entry<T>(raw: unknown, read: () => T): T | OpaqueSlot {
    this.reserve();
    return this.whole(tagOf(raw), raw, read);
  }

  /** Like readTexts(). A part that is more than a text becomes a slot. */
  texts(owner: Fields, name: string, types: readonly string[]): (string | OpaqueSlot)[] {
    return this.parts(owner, name, (part, path) => readText(new Fields(part, path), types)).filter((text) => text !== "");
  }

  /** The same as blocks, which keep unknown fields next to their text. */
  blocks(owner: Fields, name: string, types: readonly string[]): (TextBlock | OpaqueSlot)[] {
    const blocks = this.parts(owner, name, (part, path): TextBlock => this.text(part, path, types));
    return blocks.map((block) => (typeof block === "string" ? { type: "text" as const, text: block } : block)).filter((block) => isSlot(block) || hasContent(block));
  }

  text(part: unknown, path: string, types: readonly string[]): TextBlock {
    const opaque: OpaqueSlot[] = [];
    const text = readText(this.open(part, path, opaque), types);
    return { type: "text", text, ...withSlots(opaque) };
  }

  finish(request: CoreRequest): CoreRequest {
    this.fields.finish();
    const names = inOrder(Object.keys(this.body).filter((name) => name !== "model" && this.body[name] !== undefined));
    const fields = names.map((name) => {
      const value = this.body[name];
      return { name, value: LISTS.has(name) && Array.isArray(value) ? (value as unknown[]).map((entry) => this.slot(tagOf(entry), entry)) : this.slot(name, value) };
    });
    const native: NativeForm = { protocol: this.protocol, fields };
    return deepFreeze({ ...request, ...withSlots(this.opaque), native, ...(this.refusal ? { refusal: this.refusal } : {}) }, true);
  }

  private reserve(): void {
    this.count += 1;
    if (this.memory && !this.memory.hold(this.count * CANONICAL_COST)) throw busy();
  }

  private parts<T>(owner: Fields, name: string, read: (part: unknown, path: string) => T): (T | string | OpaqueSlot)[] {
    const value = owner.take(name);
    if (value === undefined) return [];
    if (typeof value === "string") return [value];
    if (!Array.isArray(value)) throw owner.invalid(name, "must be a string or a list");
    return (value as unknown[]).map((part, index) => this.entry(part, () => read(part, `${owner.at(name)}[${index}]`)));
  }

  private whole<T>(tag: string, raw: unknown, read: () => T): T | OpaqueSlot {
    try {
      return read();
    } catch (error) {
      this.refuse(error);
      return this.slot(tag, raw);
    }
  }

  /** Only what is wrong with the request itself. Other errors, such as a lack of memory, end it. */
  private refuse(error: unknown): void {
    if (!(error instanceof GatewayError) || error.status !== 400) throw error;
    const { code, message, param, kind } = error;
    this.refusal ??= { code, message, param, kind };
  }
}

function hasContent({ text, opaque }: TextBlock): boolean {
  return text !== "" || opaque !== undefined;
}

function tagOf(raw: unknown): string {
  if (!isObject(raw)) return "unknown_item";
  return [raw.type, raw.role].find((name): name is string => typeof name === "string") ?? "unknown_item";
}

/** Whether a message says anything that another protocol can repeat. */
export function assertReadable(blocks: readonly (ThinkingBlock | TextBlock | ToolCall | ToolResult<OpaqueSlot> | OpaqueSlot)[], owner: Fields): void {
  assertNotEmpty(blocks.filter((block) => (isSlot(block) ? !PROVIDER_BOUND.has(block.tag) : block.type !== "thinking" || block.text !== "")), owner);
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

export function onlyTexts(parts: readonly (string | MediaBlock)[]): string[] {
  return parts.filter((part) => typeof part === "string");
}

/** The address of an image or a file, which can contain all of it. */
export function urlOf({ source }: MediaBlock): string {
  return "url" in source ? source.url : `data:${source.mimeType};base64,${source.data}`;
}

/** The OpenAI protocols want a name for a schema and for a file. The others can leave it out. */
export const DEFAULT_FORMAT_NAME = "response";
export const DEFAULT_FILE_NAME = "document.pdf";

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
