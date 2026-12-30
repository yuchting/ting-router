// Three separate judges of what a provider was sent, for multi-turn tests. Each looks at recorded bodies only:
//
// - comparePrefix(): whether a later prompt begins with the exact text of an earlier one, which a prompt cache needs.
// - BindingFixture: whether opaque parts come back after the same prompt as when they were issued. It imitates the
//   documented outcomes of such a check, and not the check: a part is any string, and what is expected of it is
//   remembered here. That it accepts something says nothing about a real provider.
// - script(): one prepared answer for each call, for a provider that fails in the middle of a session.
//
// They share no code with the server, so that they cannot share its mistakes.
import type { Protocol } from "../../shared/provider-types.ts";
import { json, named, sse, type FakeUpstream } from "./fake-upstream.ts";

type Json = Record<string, any>;
type Reply = FakeUpstream["reply"];

const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isOpaque = (block: unknown) => isRecord(block) && (block.type === "thinking" || block.type === "redacted_thinking");

/** The same value with its keys in alphabetical order. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  return isRecord(value) ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])])) : value;
}

/** Without the cache marker of a block, a tool or an instruction, and of the blocks in its content. Client data below that is kept. */
function unmarked(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const rest = { ...value };
  delete rest.cache_control;
  if (Array.isArray(rest.content)) rest.content = rest.content.map(unmarked);
  return rest;
}

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined ? [] : [value]);

/** Everything that a prompt cache sees, in its order. */
function promptOf(protocol: Protocol, body: Json): unknown[] {
  if (protocol === "anthropic-messages") return [listOf(body.tools).map(unmarked), listOf(body.system).map(unmarked), ...listOf(body.messages).map(unmarked)];
  return protocol === "openai-chat" ? [listOf(body.tools), ...listOf(body.messages)] : [listOf(body.tools), body.instructions ?? null, ...listOf(body.input)];
}

/** The Messages protocol defines a text as short for a list with this one text. */
function spelledOut(item: unknown): unknown {
  return isRecord(item) && typeof item.role === "string" && typeof item.content === "string" ? { ...item, content: [{ type: "text", text: item.content }] } : item;
}

/**
 * Null if the later prompt begins with the earlier one, text for text and with
 * the same order of keys. Otherwise the index of the first item that differs:
 * 0 are the tools, then come the instructions, unless they are messages, and
 * then the messages or items. Only cache markers do not count.
 */
export function comparePrefix(protocol: Protocol, earlier: Json, later: Json, { shorthand = false } = {}): number | null {
  const texts = (body: Json) => promptOf(protocol, body).map((item) => JSON.stringify(shorthand && protocol === "anthropic-messages" ? spelledOut(item) : item));
  const next = texts(later);
  const at = texts(earlier).findIndex((text, index) => text !== next[index]);
  return at === -1 ? null : at;
}

export type MismatchMode = "error" | "drop_block" | "accept_mismatched";

export interface Finding {
  /** As the provider names it, such as messages.1.content.0. */
  path: string;
  block: Json;
  /** "unknown": this fixture has never issued it. */
  state: "matches" | "differs" | "unknown";
}

/** Imitates a Messages provider that ties each opaque part to the parsed JSON before it. Key order and cache markers do not count. */
export class BindingFixture {
  readonly mode: MismatchMode;
  /** By the part itself: the prompt before it, and the opaque part before that one. */
  private readonly issued = new Map<string, { prompt: string; previous: string | null }>();

  constructor(mode: MismatchMode) {
    this.mode = mode;
  }

  /** Every opaque part in the prompt, in its order. */
  inspect(body: Json): Finding[] {
    return this.walk(body).findings;
  }

  /** Answers with these blocks, unless a part does not belong where it is and the mode is "error". */
  answer(content: Json[]): Reply {
    return (res, request) => {
      const body = request.body as Json;
      const { findings, last } = this.walk(body);
      const wrong = findings.filter(({ state }) => state !== "matches");
      if (wrong.length > 0 && this.mode === "error") {
        // The documented error: it has a text, and neither a code nor details.
        return json({ type: "error", error: { type: "invalid_request_error", message: `${wrong[0]!.path}: Invalid \`signature\` in \`thinking\` block. The block is bound to a different conversation.` } }, 400)(res, request);
      }
      this.issue(body, content, last);
      const dropped = this.mode === "drop_block" ? wrong.map(({ path }) => ({ type: "thinking_dropped", path, reason: "prefix_binding_mismatch" })) : [];
      return messagesAnswer(content, body.stream === true, dropped.length > 0 ? { input_transformations: dropped } : {})(res, request);
    };
  }

  private issue(body: Json, content: Json[], last: string | null): void {
    let previous = last;
    for (const [index, block] of content.entries()) {
      if (!isOpaque(block)) continue;
      const mark = markOf(block);
      this.issued.set(mark, { prompt: before(body, [...listOf(body.messages), { role: "assistant", content }], listOf(body.messages).length, index), previous });
      previous = mark;
    }
  }

  private walk(body: Json): { findings: Finding[]; last: string | null } {
    const findings: Finding[] = [];
    let last: string | null = null;
    const messages = listOf(body.messages);
    for (const [at, message] of messages.entries()) {
      if (!isRecord(message) || !Array.isArray(message.content)) continue;
      for (const [index, block] of (message.content as unknown[]).entries()) {
        if (!isRecord(block) || !isOpaque(block)) continue;
        const mark = markOf(block);
        const known = this.issued.get(mark);
        // The oldest parts can be missing, but none between two others.
        const isSame = known?.prompt === before(body, messages, at, index) && (last === null || known.previous === last);
        findings.push({ path: `messages.${at}.content.${index}`, block, state: !known ? "unknown" : isSame ? "matches" : "differs" });
        if (isSame) last = mark;
      }
    }
    return { findings, last };
  }
}

const markOf = (block: Json) => JSON.stringify(sorted(unmarked(block)));

/** The prompt before one block, as parsed JSON. Opaque parts are not compared as content. */
function before(body: Json, messages: unknown[], at: number, index: number): string {
  const visible = (message: unknown, end?: number) => (isRecord(message) && Array.isArray(message.content) ? { ...message, content: (message.content as unknown[]).slice(0, end).filter((block) => !isOpaque(block)) } : message);
  const earlier = [...messages.slice(0, at).map((message) => visible(message)), visible(messages[at], index)];
  return JSON.stringify(sorted([listOf(body.system).map(unmarked), listOf(body.tools).map(unmarked), earlier.map(unmarked)]));
}

/** Clients join answers with the same ID into one turn, so each needs its own. */
let answers = 0;

/** A complete answer of the Messages protocol, whole or streamed. */
export function messagesAnswer(content: Json[], isStreamed: boolean, extra: Json = {}): Reply {
  const stop_reason = content.at(-1)?.type === "tool_use" ? "tool_use" : "end_turn";
  const message = { id: `msg_synthetic_${++answers}`, type: "message", role: "assistant", model: "real-model", content, stop_reason, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 7 }, ...extra };
  if (!isStreamed) return json(message);
  const parts = (block: Json): [Json, Json[]] => {
    switch (block.type) {
      case "thinking": return [{ ...block, thinking: "", signature: "" }, [{ type: "thinking_delta", thinking: block.thinking }, { type: "signature_delta", signature: block.signature }]];
      case "text": return [{ ...block, text: "" }, [{ type: "text_delta", text: block.text }]];
      case "tool_use": return [{ ...block, input: {} }, [{ type: "input_json_delta", partial_json: JSON.stringify(block.input) }]];
      default: return [block, []];
    }
  };
  const events: Json[] = [
    { type: "message_start", message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } },
    ...content.flatMap((block, index) => {
      const [content_block, deltas] = parts(block);
      return [{ type: "content_block_start", index, content_block }, ...deltas.map((delta) => ({ type: "content_block_delta", index, delta })), { type: "content_block_stop", index }];
    }),
    { type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 7 } },
    { type: "message_stop" },
  ];
  return sse(events.map((event) => named(event as { type: string })));
}

/** The provider is overloaded, in the form of the Messages protocol. */
export const overloaded: Reply = json({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, 529);

/** One reply for each call, in this order. A call too many gets status 500 and is counted. */
export function script(...replies: Reply[]): { reply: Reply; left(): number; surplus(): number } {
  let calls = 0;
  return {
    reply: (res, request) => (replies[calls++] ?? json({ error: { type: "api_error", message: "The script has ended." } }, 500))(res, request),
    left: () => Math.max(0, replies.length - calls),
    surplus: () => Math.max(0, calls - replies.length),
  };
}
