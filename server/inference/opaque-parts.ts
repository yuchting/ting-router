import { createHash, type Hash } from "node:crypto";
import type { Protocol } from "../../shared/provider-types.ts";
import { canonicalJson, isEmpty, isObject, type JsonObject } from "./json.ts";

// Where two protocols put the parts of an answer that only their issuer can
// read, and one way to say what came before such a part. Signatures and
// encrypted contents are strings here, which are compared and never understood.
//
// Two prompts are the same if they are the same JSON values, regardless of key
// order. In Messages, cache markers do not count. Neither does the difference
// between text and a list with that one text as message content: the protocol
// defines the first as short for the second, and clients change between them
// (https://platform.claude.com/docs/en/api/messages/create).
// In Responses, an assistant answer item with status "completed" compares like
// the same item without status. This is output metadata (optional on reasoning
// items: https://platform.openai.com/docs/api-reference/responses/object).
// Neither protocol rewrites its wire payload for a comparison. All other
// Responses fields count, including status outside assistant answer items.
// Null is not a missing field.

/** Changes whenever the rules below do, so that older entries match nothing. */
const RULES = "ting-prefix-v3";

export type OpaqueProtocol = Exclude<Protocol, "openai-chat">;

export function hasOpaqueParts(protocol: Protocol): protocol is OpaqueProtocol {
  return protocol !== "openai-chat";
}

/** What an answer of the Responses protocol consists of. Everything else in a request ends a turn of the assistant. */
const ANSWER_ITEMS: ReadonlySet<unknown> = new Set(["reasoning", "message", "function_call", "custom_tool_call", "web_search_call", "local_shell_call", "shell_call", "apply_patch_call"]);
const ANSWER_BLOCKS: ReadonlySet<unknown> = new Set(["thinking", "redacted_thinking", "text", "tool_use"]);

/** Whether a new answer can contain it. Another kind of content could mean something for the parts beside it that is not known here. */
export function isKnownPart(protocol: OpaqueProtocol, part: JsonObject): boolean {
  return protocol === "anthropic-messages" ? ANSWER_BLOCKS.has(part.type) : isAnswerItem(part) && part.status !== "in_progress" && part.status !== "incomplete";
}

/** "unsigned" is thinking of another provider or without its signature. A Combo sends it to nobody. */
export type PartKind = "opaque" | "unsigned" | "visible";

export function kindOf(protocol: OpaqueProtocol, part: unknown): PartKind {
  if (!isObject(part)) return "visible";
  if (protocol === "openai-responses") return part.type === "reasoning" && !isEmpty(part.encrypted_content ?? "") ? "opaque" : "visible";
  if (part.type === "redacted_thinking") return "opaque";
  if (part.type !== "thinking") return "visible";
  return typeof part.signature === "string" && part.signature !== "" ? "opaque" : "unsigned";
}

/** One message, or one item, or all items of one answer. */
export interface Group {
  /** What is written before the parts, for a protocol that has something there. */
  header: string | null;
  parts: readonly unknown[];
  /** A turn of the assistant whose parts are listed. Only there can opaque ones be. */
  isAnswer: boolean;
}

export function groupsOf(protocol: OpaqueProtocol, body: JsonObject): Group[] {
  if (protocol === "anthropic-messages") return (Array.isArray(body.messages) ? (body.messages as unknown[]) : []).map(messageGroup);
  const groups: { header: null; parts: unknown[]; isAnswer: boolean }[] = [];
  for (const item of Array.isArray(body.input) ? (body.input as unknown[]) : [body.input]) {
    const isAnswer = isObject(item) && isAnswerItem(item);
    const last = groups.at(-1);
    if (isAnswer && last?.isAnswer) last.parts.push(item);
    else groups.push({ header: null, parts: [item], isAnswer });
  }
  return groups;
}

export function isAnswerItem(item: JsonObject): boolean {
  return ANSWER_ITEMS.has(item.type) && (item.type !== "message" || item.role === "assistant");
}

function messageGroup(message: unknown): Group {
  if (!isObject(message)) return { header: null, parts: [message], isAnswer: false };
  const { content, ...rest } = message;
  const isList = Array.isArray(content);
  const isText = typeof content === "string";
  // Spelled out for the comparison only. A text is no answer whose parts can be put back, so nothing of this gets into a body.
  const parts = isList ? (content as unknown[]) : [isText ? { type: "text", text: content } : content];
  return { header: canonicalJson([rest, isList || isText]), parts, isAnswer: isList && message.role === "assistant" };
}

/** The header of the message that a client makes from an answer. */
export function answerHeader(protocol: OpaqueProtocol): string | null {
  return protocol === "anthropic-messages" ? canonicalJson([{ role: "assistant" }, true]) : null;
}

/**
 * Whether an answer to this request begins a turn of its own, at a place that
 * the next request will show. After a turn that the client has begun, or a text
 * as the whole input, nobody can tell where its parts will be.
 */
export function startsTurn(protocol: OpaqueProtocol, body: JsonObject): boolean {
  if (protocol === "openai-responses") return Array.isArray(body.input) && groupsOf(protocol, body).at(-1)?.isAnswer === false;
  const last = Array.isArray(body.messages) ? (body.messages as unknown[]).at(-1) : undefined;
  return isObject(last) && last.role !== "assistant";
}

/** The client does not want any reasoning, so there is no use for an earlier one. */
export function isWithoutReasoning(protocol: OpaqueProtocol, body: JsonObject): boolean {
  return protocol === "anthropic-messages" ? isObject(body.thinking) && body.thinking.type === "disabled" : isObject(body.reasoning) && body.reasoning.effort === "none";
}

/** The same body with other parts in these groups. Nothing that others can see is changed. */
export function withParts(protocol: OpaqueProtocol, body: JsonObject, changes: ReadonlyMap<number, readonly unknown[]>): JsonObject {
  if (changes.size === 0) return body;
  if (protocol === "anthropic-messages") return { ...body, messages: (body.messages as unknown[]).map((message, index) => (changes.has(index) ? { ...(message as JsonObject), content: changes.get(index) } : message)) };
  return { ...body, input: groupsOf(protocol, body).flatMap(({ parts }, index) => changes.get(index) ?? parts) };
}

/** The body without any opaque part. The same object if there is none. */
export function withoutOpaque(protocol: OpaqueProtocol, body: JsonObject): JsonObject {
  const isOpaque = (part: unknown) => kindOf(protocol, part) === "opaque";
  const changes = groupsOf(protocol, body).flatMap(({ parts, isAnswer }, index): [number, unknown[]][] => (isAnswer && parts.some(isOpaque) ? [[index, parts.filter((part) => !isOpaque(part))]] : []));
  return withParts(protocol, body, new Map(changes));
}

/** One comparison line for one part, both at issuance and on replay. */
export function lineOf(protocol: OpaqueProtocol, part: unknown): string {
  if (protocol === "anthropic-messages") return canonicalJson(unmarked(part));
  if (isObject(part) && part.status === "completed" && isAnswerItem(part)) {
    const rest = { ...part };
    delete rest.status;
    return canonicalJson(rest);
  }
  return canonicalJson(part);
}

/** Without the cache markers, where the protocol has a place for them. The input of a tool can have a field of that name. */
export function unmarked(part: unknown): unknown {
  if (!isObject(part)) return part;
  const rest = { ...part };
  delete rest.cache_control;
  if (rest.type === "tool_result" && Array.isArray(rest.content)) rest.content = (rest.content as unknown[]).map(unmarked);
  return rest;
}

export function digestOf(line: string): string {
  return createHash("sha256").update(line, "utf8").digest("hex");
}

/**
 * Everything before a place in the prompt. It is made in one pass: each line is
 * added once, and the digest up to there can be asked for at any time. JSON has
 * no line breaks outside of its strings' escapes, so two lists of lines never
 * give the same text.
 */
export class Prefix {
  private readonly hash: Hash;

  private constructor(hash: Hash) {
    this.hash = hash;
  }

  /** The beginning of the prompt: the instructions and the tools. */
  static of(protocol: OpaqueProtocol, body: JsonObject): Prefix {
    const names = protocol === "anthropic-messages" ? ["system", "tools"] : ["instructions", "tools"];
    const head = names.map((name) => [name, protocol === "anthropic-messages" && Array.isArray(body[name]) ? (body[name] as unknown[]).map(unmarked) : body[name]]);
    const prefix = new Prefix(createHash("sha256"));
    // A text as the whole input is not a list with that text.
    prefix.add(canonicalJson([RULES, protocol, Object.fromEntries(head), Array.isArray(body.input)]));
    return prefix;
  }

  add(line: string | null): void {
    if (line !== null) this.hash.update(line, "utf8").update("\n");
  }

  digest(): string {
    return this.hash.copy().digest("hex");
  }

  copy(): Prefix {
    return new Prefix(this.hash.copy());
  }
}

/** Tells one answer from another one to the same prompt, by what everybody can read of it. */
export class TurnMark {
  private readonly protocol: OpaqueProtocol;
  private readonly hash = createHash("sha256");
  private readonly calls: string[] = [];

  constructor(protocol: OpaqueProtocol) {
    this.protocol = protocol;
  }

  /** For visible parts only, in their order. */
  add(part: unknown, line: string): void {
    this.hash.update(line, "utf8").update("\n");
    if (!isObject(part)) return;
    const id = this.protocol === "anthropic-messages" ? (part.type === "tool_use" ? part.id : undefined) : part.call_id;
    if (typeof id === "string" && id !== "") this.calls.push(id);
  }

  /**
   * "turn" stays the same if a client changes a text beside its tool calls, so
   * that this costs only the parts after the text. "content" does not. Some
   * providers number their calls anew in each answer, so only the content says
   * that it is really this turn.
   */
  end(): { turn: string; content: string } {
    const content = this.hash.digest("hex");
    return { turn: digestOf(canonicalJson(this.calls.length > 0 ? ["calls", this.calls] : ["content", content])), content };
  }
}
