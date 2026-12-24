import type { Readable } from "node:stream";
import { createParser } from "eventsource-parser";
import type { StreamState } from "./budget.ts";
import type { StreamMessage } from "./core.ts";
import { GatewayError, responseTooLarge } from "./errors.ts";
import { toEgressError } from "../egress.ts";

const COMMENT = Symbol("comment");
export type StreamItem = StreamMessage | typeof COMMENT;

export function isComment(item: StreamItem): item is typeof COMMENT {
  return item === COMMENT;
}

/**
 * Reads the next network chunk only after all messages of the previous one
 * were consumed, so a slow consumer slows the provider down. The caller owns
 * the body and must release it.
 */
export async function* readMessages(body: Readable, state: StreamState): AsyncGenerator<StreamItem> {
  let ready: StreamItem[] = [];
  let overflow = false;
  /** Characters since the last complete message, including lines the parser ignores. */
  let waiting = 0;
  const { maxEventChars } = state.limits;
  const parser = createParser({
    maxBufferSize: maxEventChars,
    onEvent: ({ event, data }) => void ready.push({ event: event ?? null, data }),
    onComment: () => void (ready.at(-1) !== COMMENT && ready.push(COMMENT)),
    onError: (error) => void (overflow ||= error.type === "max-buffer-size-exceeded"),
  });
  const decoder = new TextDecoder();
  const feed = function* (text: string): Generator<StreamItem> {
    waiting += text.length;
    state.buffer(waiting);
    parser.feed(text);
    if (overflow || waiting > maxEventChars + text.length) throw responseTooLarge("stream event");
    const messages = ready;
    ready = [];
    yield* messages;
    if (messages.length === 0) return;
    waiting = text.length;
    state.buffer(waiting);
  };
  try {
    for await (const chunk of body.iterator({ destroyOnReturn: false })) {
      state.receive((chunk as Buffer).length);
      yield* feed(decoder.decode(chunk as Buffer, { stream: true }));
    }
  } catch (error) {
    throw error instanceof GatewayError ? error : toEgressError(error);
  }
  // Some servers leave out the blank line after the last message.
  yield* feed(`${decoder.decode()}\n\n`);
}

/** After a complete answer the connection can be reused; otherwise closing it cancels the provider's work. */
export async function release(body: Readable & { dump(options: { limit: number; signal: AbortSignal }): Promise<unknown> }, complete: boolean): Promise<void> {
  if (complete) void body.dump({ limit: 64 * 1024, signal: AbortSignal.timeout(1_000) }).catch(() => undefined);
  else await closeBody(body);
}

/** Resolves when the body is closed, so that nothing of this call is left when another one starts. */
export async function closeBody(body: Readable): Promise<void> {
  if (body.closed) return;
  const closed = new Promise((resolve) => body.once("close", resolve));
  body.destroy();
  await closed;
}
