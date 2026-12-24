import type { IncomingHttpHeaders } from "node:http";
import type { Reservation } from "../inference/budget.ts";
import { isObject, type JsonObject } from "../inference/json.ts";
import type { AttemptContext, DetailCapture, ModifierAudit } from "../inference/telemetry.ts";
import { DETAIL_LIMITS, dictionaryCost, PROJECTION_COST, Redactor, type PrivateWords } from "./redact.ts";

/** Session headers of the clients that ting-router knows, see downstream-session.ts. */
const SESSION_HEADERS = ["x-claude-code-session-id", "session-id", "session_id", "x-session-affinity", "x-ting-session-id"];
/** Fields that hold a session ID, or that known clients fill with it. */
const SESSION_FIELDS = ["session_id", "prompt_cache_key", "previous_response_id", "conversation"];
const USER_FIELDS = ["user", "safety_identifier"];
/** Longer ones are no valid IDs or keys, and are not looked for. */
const MAX_WORD = 1_024;
const MAX_WORDS = 64;

/** Bytes per character of the finished JSON until it is stored: the text here, the message to the thread, the text there, and SQLite's copy in UTF-8. */
const HANDOFF_COST = 2 + 2 + 2 + 3;
/** One attempt with its error text, as values and as JSON. */
const ATTEMPT_COST = 8 * 1_024;
const MAX_ERROR_TEXT = 500;
/** Characters of the finished record apart from its parts. */
const FRAME = 1_024;
const RULE = 256;

/**
 * Collects the detail of one request. Every part is reduced to its small,
 * redacted form at once; no reference to a body is kept. The memory is counted
 * apart from that of the requests themselves, so details never displace one,
 * and it is reserved before anything is built. Without room the record is given
 * up: then it holds nothing, and all further calls do nothing.
 */
export class DetailRecord implements DetailCapture {
  /** Holds the memory of this record. After finish() it belongs to whoever takes the JSON. */
  readonly memory: Reservation;
  /** "lost": given up for lack of memory. "revoked": an admin turned details off, or storage failed. */
  state: "open" | "finished" | "lost" | "revoked" = "open";
  shortened = false;
  private redactor: Redactor | null = null;
  private dictionary = 0;
  /** Finished JSON texts. */
  private readonly parts = new Map<string, string>();
  private readonly attempts = new Map<number, { context: AttemptContext; json: string }>();
  /** Of all JSON texts above. */
  private chars = 0;

  constructor(memory: Reservation, headers: IncomingHttpHeaders, body: JsonObject) {
    this.memory = memory;
    const words = privateWords(headers, body);
    // More of them than can be looked for: nothing could be stored safely.
    if (!words) {
      this.end("lost");
      return;
    }
    this.dictionary = dictionaryCost(words);
    if (this.reserve(0)) this.redactor = new Redactor(words);
  }

  original(body: JsonObject, bytes: number): void {
    this.project("original", body, { bytes });
  }

  modified(body: JsonObject): void {
    this.project("modified", body);
  }

  answer(body: JsonObject): void {
    this.project("answer", body);
  }

  attempt(position: number, context: AttemptContext): void {
    this.describe(position, context, null);
  }

  failed(position: number, message: string): void {
    const known = this.attempts.get(position);
    if (known) this.describe(position, known.context, message);
  }

  /** The finished record as JSON, or null if there is none. */
  finish({ stream, modifier }: { stream: boolean; modifier: ModifierAudit | null }): string | null {
    if (this.state !== "open") return null;
    const size = this.chars + FRAME + RULE * (modifier?.rules.length ?? 0);
    if (size > DETAIL_LIMITS.stored) return this.end("lost");
    if (!this.reserve(size * HANDOFF_COST)) return null;
    const part = (name: string, missing: string | null) => this.parts.get(name) ?? JSON.stringify(missing);
    const json =
      `{"version":1,"original":${part("original", null)},"modifier":${JSON.stringify(modifier)},"modified":${part("modified", this.parts.has("original") ? "unchanged" : null)},` +
      `"attempts":[${[...this.attempts.values()].map((attempt) => attempt.json).join(",")}],"answer":${part("answer", stream ? "not stored: streams are never recorded" : null)}}`;
    this.clear();
    this.state = "finished";
    this.memory.hold(json.length * HANDOFF_COST);
    return json;
  }

  /** Drops everything at once. A record that was finished before belongs to its new owner. */
  revoke(): void {
    if (this.state === "open") this.end("revoked");
  }

  /** The record cannot be completed. */
  giveUp(): void {
    if (this.state === "open") this.end("lost");
  }

  private project(name: string, body: JsonObject, extra: { bytes?: number } = {}): void {
    this.build(PROJECTION_COST, (redactor) => {
      const { value, shortened } = redactor.body(body);
      const json = JSON.stringify({ ...extra, value, shortened });
      this.shortened ||= shortened;
      this.chars += json.length - (this.parts.get(name)?.length ?? 0);
      this.parts.set(name, json);
    });
  }

  private describe(position: number, context: AttemptContext, message: string | null): void {
    this.build(ATTEMPT_COST, (redactor) => {
      const { format, endpoint, translated, upstreamModel } = context;
      const text = message === null ? null : redactor.text(message, MAX_ERROR_TEXT).text;
      const json = JSON.stringify({ position, format, endpoint, translated, upstreamModel: redactor.text(upstreamModel, DETAIL_LIMITS.name * 2).text, message: text });
      this.chars += json.length - (this.attempts.get(position)?.json.length ?? 0);
      this.attempts.set(position, { context, json });
    });
  }

  /** Runs synchronously, so its own cost is reserved only meanwhile. What stays is reserved afterwards. */
  private build(cost: number, work: (redactor: Redactor) => void): void {
    if (this.state !== "open" || !this.redactor || !this.reserve(cost)) return;
    try {
      work(this.redactor);
    } catch (error) {
      this.giveUp();
      throw error;
    }
    this.reserve(0);
  }

  /** For what is kept, and for this much more. */
  private reserve(more: number): boolean {
    if (this.memory.hold(this.dictionary + this.chars * 2 + this.attempts.size * RULE + more)) return true;
    this.end("lost");
    return false;
  }

  private end(state: "lost" | "revoked"): null {
    this.state = state;
    this.clear();
    this.memory.release();
    return null;
  }

  private clear(): void {
    this.redactor = null;
    this.parts.clear();
    this.attempts.clear();
    this.chars = this.dictionary = 0;
  }
}

/** Collects references only. Null if there are more than can be looked for. */
function privateWords(headers: IncomingHttpHeaders, body: JsonObject): PrivateWords | null {
  const secrets: string[] = [];
  const sessions: string[] = [];
  const add = (list: string[], value: unknown) => {
    if (typeof value === "string" && value !== "" && value.length <= MAX_WORD) list.push(value);
  };
  add(secrets, /^Bearer +(\S+)$/i.exec(headers.authorization ?? "")?.[1]);
  for (const name of ["authorization", "x-api-key", "cookie"]) add(secrets, headers[name]);
  for (const name of SESSION_HEADERS) {
    const value = headers[name];
    if (typeof value !== "string" || value.length > MAX_WORD) continue;
    add(sessions, value.trim());
    // Node joins a repeated header like this.
    if (value.includes(", ")) for (const part of value.split(", ", MAX_WORDS)) add(sessions, part.trim());
  }
  for (const name of SESSION_FIELDS) {
    const value = body[name];
    add(sessions, isObject(value) ? value.id : value);
  }
  for (const name of USER_FIELDS) add(secrets, body[name]);
  if (isObject(body.metadata)) {
    let count = 0;
    for (const name in body.metadata) {
      if ((count += 1) > MAX_WORDS) return null;
      const value = body.metadata[name];
      add(/session|conversation|thread/i.test(name) ? sessions : secrets, value);
      // Claude Code puts its session ID into a longer text.
      if (typeof value === "string" && value.length <= MAX_WORD) for (const id of value.match(/[0-9a-fA-F-]{36}/g) ?? []) add(sessions, id);
    }
  }
  return secrets.length + sessions.length > 4 * MAX_WORDS ? null : { secrets, sessions };
}
