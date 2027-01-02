import { busy, requestTooComplex, responseTooLarge } from "./errors.ts";
import { countValues, parseJsonObject, type JsonLimits, type JsonObject } from "./json.ts";

// Estimated bytes of memory, on the high side of measurements with Node 24.
// They decide what is admitted. They do not limit the heap: garbage that is
// not collected yet, network buffers and Node itself come on top.
//
// A text costs up to 2 bytes per character in each form in which it exists.
// Each form is counted by the share that is held while the form can exist.

/** Per byte of a body: the text, its translated or renamed form, and the bytes on the network. */
export const BODY_COST = 6;
/** Per character of a parsed text: the strings in the parsed form. */
const PARSED_COST = 2;
/** Per value of a parsed text, see countValues(): objects, keys, the parser's own records, and lists made while checking. */
const VALUE_COST = 192;
/** Per character of an event: the parser's line buffer, the message, and the output made from it. */
const EVENT_COST = 10;
/** Per character that is kept: a Responses client gets it again in up to four closing events. */
const RETAINED_COST = 12;
/** Per character of output that waits for the next event. */
const HELD_COST = 4;
const ENTRY_COST = 512;
/** Per message, part and tool that is read into the canonical form, and per slot in it with its digest. The values inside are those of the parsed request. */
export const CANONICAL_COST = 256;

/** A request body in all its forms, as open() in gateway.ts reserves them for the original. */
export function bodyCost(bytes: number, values: number): number {
  return bytes * (BODY_COST + PARSED_COST) + values * VALUE_COST;
}

/** Longest tool call ID. Some servers put signed state into it. */
const MAX_ID_CHARS = 8_192;

/** One memory allowance for all requests. Whoever holds data reserves for it first. */
export class WorkBudget {
  private readonly limit: number;
  private used = 0;
  private readonly listeners = new Set<() => void>();

  constructor(limit: number) {
    this.limit = limit;
  }

  get capacity(): number {
    return this.limit;
  }

  get available(): number {
    return Math.max(0, this.limit - this.used);
  }

  get reserved(): number {
    return this.used;
  }

  /** Called whenever memory is released or a reservation shrinks. Returns an unsubscribe callback. */
  onRelease(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }

  reservation(): Reservation {
    let held = 0;
    return {
      hold: (bytes) => {
        if (bytes > held && this.used - held + bytes > this.limit) return false;
        const delta = bytes - held;
        this.used += delta;
        held = bytes;
        if (delta < 0) this.notify();
        return true;
      },
      release: () => {
        if (held === 0) return;
        this.used -= held;
        held = 0;
        this.notify();
      },
    };
  }
}

export interface Reservation {
  /** Replaces the reserved amount. Returns false, and changes nothing, when the allowance is exhausted. */
  hold(bytes: number): boolean;
  /** Can be called more than once. */
  release(): void;
}

/**
 * Parses JSON after reserving for the result. Whoever creates one owns the
 * parsed forms: release() once none of them is referenced any more.
 */
export class JsonWork {
  private readonly limits: JsonLimits;
  private readonly reservation: Reservation;
  private readonly source: "request" | "answer";
  private held = 0;

  constructor(limits: JsonLimits, work: WorkBudget, source: "request" | "answer") {
    this.limits = limits;
    this.reservation = work.reservation();
    this.source = source;
  }

  /** Returns null for anything but a JSON object. */
  parse(text: string): JsonObject | null {
    const values = countValues(text, this.limits);
    const { maxJsonValues, maxJsonDepth } = this.limits;
    if (values === null) throw this.source === "request" ? requestTooComplex(maxJsonValues, maxJsonDepth) : responseTooLarge("JSON structure");
    const total = this.held + text.length * PARSED_COST + values * VALUE_COST;
    if (!this.reservation.hold(total)) throw busy({ billed: this.source === "answer" });
    this.held = total;
    return parseJsonObject(text);
  }

  /** Whether the text is a JSON object. The parsed form is not kept. */
  accepts(text: string): boolean {
    const before = this.held;
    const valid = this.parse(text) !== null;
    this.held = before;
    this.reservation.hold(before);
    return valid;
  }

  /** Can be called more than once, and parse() can be used again afterwards. */
  release(): void {
    this.held = 0;
    this.reservation.release();
  }
}

export interface StreamLimits extends JsonLimits {
  maxEventChars: number;
  /** Everything the provider sends in one stream, whether or not it is kept. */
  maxStreamBytes: number;
  /** Text, arguments and IDs kept at the same time for one stream. */
  maxRetainedChars: number;
  /** Output items, content parts, tool calls and choices of one stream. */
  maxStreamItems: number;
}

/** What one stream keeps in memory. All methods except keep() take constant time. */
export class StreamState {
  readonly limits: StreamLimits;
  /** For the current event and the tool arguments that it completes. Released after each event. */
  readonly json: JsonWork;
  private readonly reservation: Reservation;
  private received = 0;
  private unparsed = 0;
  private retained = 0;
  private entries = 0;
  private context = 0;
  private held = 0;

  constructor(limits: StreamLimits, work: WorkBudget) {
    this.limits = limits;
    this.json = new JsonWork(limits, work, "answer");
    this.reservation = work.reservation();
  }

  receive(bytes: number): void {
    this.received += bytes;
    if (this.received > this.limits.maxStreamBytes) throw responseTooLarge("stream");
  }

  /** Characters of events that are not processed yet. */
  buffer(chars: number): void {
    this.unparsed = chars;
    this.reserve();
  }

  retain(chars: number): void {
    this.retained += chars;
    if (this.retained > this.limits.maxRetainedChars) throw responseTooLarge("answer");
    this.reserve();
  }

  /** Output that is not sent yet, because a later event decides about it. */
  hold(chars: number): void {
    this.held = chars;
    this.reserve();
  }

  /** Settings of the client's request, as JSON, that the answer repeats. They do not count as part of the answer. */
  keep(settings: string): void {
    // They come from a request that was within the limits.
    const values = countValues(settings, { maxJsonValues: Infinity, maxJsonDepth: Infinity })!;
    this.context += settings.length * RETAINED_COST + values * VALUE_COST;
    this.reserve();
  }

  free(chars: number): void {
    this.retained -= chars;
    this.reserve();
  }

  /** An item that is remembered until the stream ends, with the IDs and names that belong to it. */
  entry(...names: string[]): void {
    this.entries += 1;
    if (this.entries > this.limits.maxStreamItems) throw responseTooLarge("number of output items");
    if (names.some((name) => name.length > MAX_ID_CHARS)) throw responseTooLarge("tool call ID or name");
    this.retain(names.reduce((sum, name) => sum + name.length, 0));
  }

  release(): void {
    this.json.release();
    this.reservation.release();
  }

  private reserve(): void {
    const total = this.unparsed * EVENT_COST + this.held * HELD_COST + this.retained * RETAINED_COST + this.context + this.entries * ENTRY_COST;
    if (!this.reservation.hold(total)) throw busy({ billed: true });
  }
}
