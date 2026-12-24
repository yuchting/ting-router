import { count } from "./core.ts";
import { isObject, type JsonObject } from "./json.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import type { TokenCounts } from "../../shared/usage-types.ts";

/** What a provider reported about one attempt, in the terms of no protocol. */
export interface ObservedUsage extends TokenCounts {
  /** "partial": there was no valid final count of the output, for example because the answer broke off. The output is then unknown, whatever was reported so far. */
  state: "final" | "partial";
  /** Tokens were written to a cache for a lifetime that has no rate of its own. */
  otherLifetime: boolean;
  /** Cache use was reported, but in counts that are invalid or contradict the total. That is not the same as no report. */
  cacheUnclear: boolean;
}

/** Larger counts are not believed. */
export const MAX_TOKENS = 1e12;
/** Choices of one stream whose end is watched. With more, no output count is taken for the final one. */
const MAX_CHOICES = 1_024;

const RAW = ["input", "cacheRead", "cacheWrite", "cacheWrite5m", "cacheWrite1h", "cacheWrite12h", "output", "reasoning"] as const;
type Raw = Record<(typeof RAW)[number], number | null>;

const NOTHING: Raw = { input: null, cacheRead: null, cacheWrite: null, cacheWrite5m: null, cacheWrite1h: null, cacheWrite12h: null, output: null, reasoning: null };

/**
 * Reads the counts of one attempt from the provider's own answer, before any
 * translation. Counts in a stream are cumulative: a later one replaces an
 * earlier one and is never added to it. It only reads, and keeps numbers only.
 *
 * Input counts are taken as soon as they are reported. An output count is only
 * taken from a report that comes at the end of the answer: earlier ones say
 * how much there was so far, and that is never shown as the result.
 */
export class UsageMeter {
  private readonly protocol: Protocol;
  private raw: Raw = NOTHING;
  private seen = false;
  private unclear = false;
  /** Chat Completions: each choice that has begun, and whether it has a finish reason. */
  private readonly choices = new Map<number, boolean>();
  private unfinished = 0;
  /** Chat Completions: the choices cannot be followed, so nothing proves the end. */
  private confused = false;
  /** Messages: a stop reason was reported. */
  private stopped = false;

  constructor(protocol: Protocol) {
    this.protocol = protocol;
  }

  /** A complete answer that was not streamed, whether it reports success or a failure. Returns whether it has valid final counts. */
  body(body: JsonObject): boolean {
    return this.add(body.usage, this.protocol !== "openai-responses" || !(body.status === "in_progress" || body.status === "queued"));
  }

  /** One parsed event of a stream. Returns whether it has valid final counts. */
  event(value: JsonObject): boolean {
    switch (this.protocol) {
      case "openai-chat":
        // Some servers repeat the counts so far in every chunk, others send them once, with or after the last finish reason.
        this.follow(value.choices);
        return this.add(value.usage, this.choices.size > 0 && this.unfinished === 0 && !this.confused);
      case "openai-responses":
        if (!["response.completed", "response.incomplete", "response.failed"].includes(String(value.type)) || !isObject(value.response)) return false;
        return this.add(value.response.usage, true);
      case "anthropic-messages":
        if (value.type === "message_start" && isObject(value.message)) return this.add(value.message.usage, false);
        if (value.type !== "message_delta") return false;
        this.stopped ||= isObject(value.delta) && typeof value.delta.stop_reason === "string" && value.delta.stop_reason !== "";
        return this.add(value.usage, this.stopped);
    }
  }

  /** Null if the provider reported nothing. */
  result(): ObservedUsage | null {
    if (!this.seen) return null;
    const { output, reasoning, cacheWrite12h } = this.raw;
    const { unclear, ...counts } = this.protocol === "anthropic-messages" ? separate(this.raw) : split(this.raw, this.unclear);
    return {
      state: output === null ? "partial" : "final",
      ...counts,
      output,
      reasoning: output !== null && reasoning !== null && reasoning <= output ? reasoning : null,
      otherLifetime: (cacheWrite12h ?? 0) > 0,
      cacheUnclear: unclear || this.unclear,
    };
  }

  /** A choice counts from its first delta or finish reason, as in the monitor of the protocol. */
  private follow(choices: unknown): void {
    for (const choice of Array.isArray(choices) ? (choices as unknown[]) : []) {
      if (!isObject(choice)) return this.loseTrack();
      const { index: given = 0, finish_reason: reason } = choice;
      const isFinished = typeof reason === "string" && reason !== "";
      if (!isFinished && !isObject(choice.delta)) continue;
      const index = count(given);
      if (index === undefined || (!this.choices.has(index) && this.choices.size >= MAX_CHOICES)) return this.loseTrack();
      if (!this.choices.has(index)) {
        this.choices.set(index, false);
        this.unfinished += 1;
        // What looked like the final count did not cover this choice.
        this.forgetOutput();
      }
      if (!isFinished || this.choices.get(index)) continue;
      this.choices.set(index, true);
      this.unfinished -= 1;
    }
  }

  private loseTrack(): void {
    this.confused = true;
    this.forgetOutput();
  }

  private forgetOutput(): void {
    this.raw = { ...this.raw, output: null, reasoning: null };
  }

  private add(usage: unknown, isEnd: boolean): boolean {
    if (!isObject(usage)) return false;
    const { invalidCache, ...next } = this.protocol === "anthropic-messages" ? messagesCounts(usage) : openaiCounts(usage);
    // In the OpenAI formats the cache counts are parts of the total in the same report, so they do not outlive it.
    if (this.protocol !== "anthropic-messages" && next.input !== null && this.raw.input !== null && next.input !== this.raw.input) {
      this.raw = { ...this.raw, cacheRead: null, cacheWrite: null, cacheWrite12h: null };
      this.unclear = false;
    }
    if (invalidCache || next.cacheRead !== null || next.cacheWrite !== null) this.unclear = invalidCache;
    const isFinal = isEnd && next.output !== null;
    // Together, because reasoning is a part of this very output.
    if (isFinal) this.raw = { ...this.raw, output: next.output, reasoning: next.reasoning };
    for (const name of RAW) {
      if (next[name] === null) continue;
      this.seen = true;
      if (name !== "output" && name !== "reasoning") this.raw = { ...this.raw, [name]: next[name] };
    }
    return isFinal;
  }
}

function tokens(value: unknown): number | null {
  const known = count(value);
  return known === undefined || known > MAX_TOKENS ? null : known;
}

type Counts = Raw & { invalidCache: boolean };

/** Whether any of these is present without being a valid count. */
function anyInvalid(...values: unknown[]): boolean {
  return values.some((value) => value !== undefined && value !== null && tokens(value) === null);
}

/** Chat Completions and Responses differ only in the names. */
function openaiCounts(usage: JsonObject): Counts {
  const section = (...names: string[]) => names.map((name) => usage[name]).find(isObject) ?? {};
  const input = section("prompt_tokens_details", "input_tokens_details");
  const written = isObject(input.cache_write_tokens_details) ? input.cache_write_tokens_details : {};
  return {
    ...NOTHING,
    input: tokens(usage.prompt_tokens ?? usage.input_tokens),
    cacheRead: tokens(input.cached_tokens),
    cacheWrite: tokens(input.cache_write_tokens),
    cacheWrite12h: tokens(written.ttl_12h_tokens),
    output: tokens(usage.completion_tokens ?? usage.output_tokens),
    reasoning: tokens(section("completion_tokens_details", "output_tokens_details").reasoning_tokens),
    invalidCache: anyInvalid(input.cached_tokens, input.cache_write_tokens),
  };
}

function messagesCounts(usage: JsonObject): Counts {
  const written = isObject(usage.cache_creation) ? usage.cache_creation : {};
  return {
    ...NOTHING,
    input: tokens(usage.input_tokens),
    cacheRead: tokens(usage.cache_read_input_tokens),
    cacheWrite: tokens(usage.cache_creation_input_tokens),
    cacheWrite5m: tokens(written.ephemeral_5m_input_tokens),
    cacheWrite1h: tokens(written.ephemeral_1h_input_tokens),
    output: tokens(usage.output_tokens),
    reasoning: isObject(usage.output_tokens_details) ? tokens(usage.output_tokens_details.thinking_tokens) : null,
    invalidCache: anyInvalid(usage.cache_read_input_tokens, usage.cache_creation_input_tokens, written.ephemeral_5m_input_tokens, written.ephemeral_1h_input_tokens),
  };
}

/**
 * OpenAI formats: the total contains cache reads and writes. Without a count
 * of reads the total is a mixture. Without one of writes, the server does not
 * tell them from other input. Parts larger than the whole contradict it: then
 * nobody knows which of them is right, and only the total is kept.
 */
function split({ input, cacheRead, cacheWrite }: Raw, hasInvalid: boolean) {
  const lifetimes = { cacheWrite5m: null, cacheWrite1h: null };
  if (input !== null && (cacheRead ?? 0) + (cacheWrite ?? 0) > input) return { input, uncachedInput: null, cacheRead: null, cacheWrite: null, ...lifetimes, unclear: true };
  const uncachedInput = input === 0 ? 0 : input === null || cacheRead === null || hasInvalid ? null : input - cacheRead - (cacheWrite ?? 0);
  return { input, uncachedInput, cacheRead, cacheWrite, ...lifetimes, unclear: false };
}

/**
 * Anthropic: three separate counts, whose sum is the total. Each lifetime of
 * cache writes stays known by itself, also if the other one is missing.
 */
function separate({ input: uncachedInput, cacheRead, cacheWrite: reported, cacheWrite5m, cacheWrite1h }: Raw) {
  const both = cacheWrite5m === null || cacheWrite1h === null ? null : cacheWrite5m + cacheWrite1h;
  const unclear = reported !== null && (cacheWrite5m ?? 0) + (cacheWrite1h ?? 0) > reported;
  const cacheWrite = unclear ? null : (reported ?? both);
  return {
    input: uncachedInput === null || cacheRead === null || cacheWrite === null ? null : uncachedInput + cacheRead + cacheWrite,
    uncachedInput,
    cacheRead,
    cacheWrite,
    cacheWrite5m: unclear ? null : cacheWrite5m,
    cacheWrite1h: unclear ? null : cacheWrite1h,
    unclear,
  };
}
