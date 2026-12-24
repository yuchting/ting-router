import { countValues, isObject, parseJson, type JsonObject } from "../inference/json.ts";

// Turns a request or an answer into a small copy without credentials, session
// IDs and binary data. It recognizes fields and well-known forms of secrets.
// It cannot know what is private in a text that a person or model wrote.

const HIDDEN = "[redacted]";
const BINARY = "[binary omitted]";

/**
 * All limits count characters or values. "scanned" is what is read of one body,
 * whatever is kept of it, so that the work is limited as well as the result.
 */
export const DETAIL_LIMITS = { body: 48 * 1024, text: 8 * 1024, setting: 8 * 1024, name: 128, entries: 1_500, depth: 24, scanned: 128 * 1024, fields: 5_000, json: 32 * 1024, stored: 256 * 1024 } as const;
/** Read beyond the end of a text that is cut, so that a secret at the cut is seen as a whole. */
const MARGIN = 1_024;

/**
 * Bytes that body() can need at the same time, on the high side: the copy
 * (limited by "body") as values and as JSON, in which a character can take two;
 * texts being read; and parsed tool arguments, limited by "scanned" and "entries".
 */
export const PROJECTION_COST = 2 * DETAIL_LIMITS.body + 4 * (2 * DETAIL_LIMITS.body) + DETAIL_LIMITS.entries * 128 + 8 * (DETAIL_LIMITS.text + MARGIN) + 2 * DETAIL_LIMITS.scanned + DETAIL_LIMITS.entries * 192;

/** Fields with a known meaning in one of the three protocols. All others are only counted. */
const KNOWN = new Set([
  "model", "stream", "messages", "role", "content", "type", "text", "name", "tools", "tool_choice", "tool_calls", "function", "description", "arguments", "input", "output", "system", "instructions", "strict",
  "max_tokens", "max_completion_tokens", "max_output_tokens", "temperature", "top_p", "top_k", "n", "seed", "stop", "stop_sequences", "frequency_penalty", "presence_penalty", "parallel_tool_calls", "disable_parallel_tool_use",
  "response_format", "json_schema", "format", "reasoning", "reasoning_effort", "effort", "verbosity", "summary", "thinking", "budget_tokens", "stream_options", "include_usage", "store", "service_tier", "truncation", "include", "modalities",
  "refusal", "finish_reason", "stop_reason", "stop_sequence", "status", "error", "code", "message", "choices", "index", "object", "incomplete_details", "reason", "is_error", "cache_control", "ttl",
  "image_url", "url", "detail", "file", "filename", "source", "media_type", "title", "input_audio", "usage", "id", "call_id", "tool_call_id", "tool_use_id",
  "prompt_tokens", "completion_tokens", "total_tokens", "input_tokens", "output_tokens", "prompt_tokens_details", "completion_tokens_details", "input_tokens_details", "output_tokens_details", "cached_tokens", "cache_write_tokens",
  "reasoning_tokens", "thinking_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "cache_creation", "ephemeral_5m_input_tokens", "ephemeral_1h_input_tokens",
]);
/** Their members have names that a client or model chose. */
const FREE = new Set(["parameters", "input_schema", "schema"]);
const IDS = new Set(["id", "call_id", "tool_call_id", "tool_use_id"]);
/** Long lists that must not take the room of the conversation. */
const SETTINGS = new Set(["tools", "system", "instructions", "response_format", "text"]);
/** Whatever is below a member with such a name is left out as a whole. */
const SECRET_NAME = /pass(?:word|wd|phrase|code)|pwd|secret|token|api[-_]?key|private[-_]?key|access[-_]?key|auth|bearer|jwt|cookie|credential|signature|session/i;
/** Fields of the protocols with encoded files. */
const DATA = new Set(["data", "file_data", "b64_json", "partial_image_b64"]);
/** The same among names that a client or model chose. */
const BINARY_NAME = /^(?:data|bytes|blob|buffer|binary)$|base64|b64|(?:file|image|audio|video|inline|binary|raw)[-_]?(?:data|bytes)$/i;

const PATTERNS: [RegExp, string | ((match: string, ...groups: string[]) => string)][] = [
  [/-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g, HIDDEN],
  // A list or object under such a name, in a text that could not be read as JSON: nothing tells where it ends.
  [/((?:pass(?:word|wd|phrase)|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|credential|cookie|authorization|session)[\w-]{0,40}["'\\]{0,4}\s{0,8}[:=]\s{0,8})[{[][\s\S]*$/i, (_, name) => `${name}${HIDDEN} [the rest of this text is omitted]`],
  [/\bdata:[\w.+/;=-]{0,100},[A-Za-z0-9+/=_%-]*/gi, BINARY],
  [/\bhttps?:\/\/[^\s"'<>\\]+/gi, cleanUrl],
  [/\b((?:set-)?cookie|(?:proxy-)?authorization)(["'\\]{0,4}\s{0,8}[:=]\s{0,8})[^\r\n]{1,4096}/gi, (_, name, between) => `${name}${between}${HIDDEN}`],
  [/\b(bearer|basic)\s{1,4}[\w.~+/=-]{6,}/gi, (_, scheme) => `${scheme} ${HIDDEN}`],
  [/\b(?:sk|pk|rk|tr|gh[a-z]|xox[a-z]|glpat|hf|npm|AIza|github_pat)[-_][\w-]{8,}/g, HIDDEN],
  [/\b(?:AIza[\w-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{12,}|eyJ[\w-]{6,}\.[\w-]{6,}(?:\.[\w-]*)?)/g, HIDDEN],
  [
    /((?:password|passwd|passphrase|secret|token|api[-_]?key|access[-_]?key|credential|session[-_]?id)[\w-]{0,40})(["'\\]{0,4}\s{0,8}[:=]\s{0,8})(\\?"[^"\\]*\\?"?|'[^']*'?|[^\s"',;}\\]+)/gi,
    // Plain numbers are settings such as max_tokens=100.
    (match, name, between, value) => (/^\d{1,9}$/.test(value) || value === HIDDEN ? match : `${name}${between}${HIDDEN}`),
  ],
  [/[A-Za-z0-9+/_-]{256,}={0,2}/g, BINARY],
  [/[A-Za-z0-9_-]{32,}/g, (match) => (/[a-z]/.test(match) && /[A-Z]/.test(match) && /\d/.test(match) ? HIDDEN : match)],
];

/** Scheme, host and path. Everything that commonly carries a credential goes. */
function cleanUrl(url: string): string {
  const [, scheme, authority, rest] = /^(https?:\/\/)([^/?#]*)(.*)$/i.exec(url)!;
  const path = /^[^?#]*/.exec(rest!)![0];
  const host = authority!.slice(authority!.lastIndexOf("@") + 1);
  const clean = path.split("/").map((part) => (part.length >= 24 && /\d/.test(part) ? HIDDEN : part)).join("/");
  return scheme! + host + clean + (path.length < rest!.length ? "[query omitted]" : "");
}

/** A shortened copy and whether anything was left out for its size. */
export interface Projection {
  value: unknown;
  shortened: boolean;
}

/** Values that must not appear in a detail, whatever they look like. */
export interface PrivateWords {
  /** Credentials and names of users. Those with less than 8 characters are ordinary words, and stay. */
  secrets: readonly string[];
  /** Session IDs. They are looked for whatever their length is. */
  sessions: readonly string[];
}

/** From this length on, a value is cut out exactly. A shorter one takes the whole word with it. */
const DISTINCT = 8;

/** Bytes that a Redactor needs for these words: each in up to three spellings. */
export function dictionaryCost({ secrets, sessions }: PrivateWords): number {
  return [...secrets, ...sessions].reduce((sum, word) => sum + 2 * word.length * (1 + 2 + 9) + 512, 1_024);
}

/** The value as it is, inside JSON, and inside a URL. */
function spellings(value: string): string[] {
  const text = value.toWellFormed();
  return [value, JSON.stringify(text).slice(1, -1), encodeURIComponent(text)];
}

/** What one body may still use. */
interface Room {
  entries: number;
  fields: number;
  scanned: number;
  shortened: boolean;
}

/** Copies the known fields of request and answer bodies within fixed limits. */
export class Redactor {
  private readonly long: string[];
  private readonly short: string[];

  constructor({ secrets, sessions }: PrivateWords) {
    const known = [...new Set([...secrets.filter(({ length }) => length >= DISTINCT), ...sessions.filter((value) => value !== "")].flatMap(spellings))];
    this.long = known.filter(({ length }) => length >= DISTINCT).sort((a, b) => b.length - a.length);
    this.short = known.filter(({ length }) => length < DISTINCT);
  }

  text(text: string, limit: number = DETAIL_LIMITS.text): { text: string; shortened: boolean } {
    let part = text;
    if (text.length > limit + MARGIN) {
      let end = limit + MARGIN;
      // The last word may be the beginning of a secret.
      while (end > 0 && text.charCodeAt(end - 1) > 0x20 && text.charCodeAt(end - 1) < 0x7f) end -= 1;
      part = text.slice(0, end);
    }
    part = this.withoutKnown(part);
    for (const [pattern, replacement] of PATTERNS) part = part.replace(pattern, replacement as string);
    // Each of these would take six characters in JSON.
    part = part.toWellFormed().replace(/[^\P{Cc}\t\n\r]/gu, " ");
    if (part.length <= limit && text.length <= limit + MARGIN) return { text: part, shortened: false };
    return { text: `${part.slice(0, limit)}[shortened, ${text.length} characters in total]`, shortened: true };
  }

  /**
   * A short session ID, such as "a1", also occurs in ordinary words, and nobody
   * can tell which is meant. So every word that contains it is left out as a
   * whole. That removes harmless text, but no occurrence stays.
   */
  private withoutKnown(text: string): string {
    for (const value of this.long) text = text.replaceAll(value, HIDDEN);
    if (!this.short.some((value) => text.includes(value))) return text;
    return text.replace(/\S+/g, (word) => (this.short.some((value) => word.includes(value)) ? HIDDEN : word));
  }

  body(body: JsonObject): Projection {
    const room: Room = { entries: 0, fields: 0, scanned: 0, shortened: false };
    const value = this.fields(body, { left: DETAIL_LIMITS.body }, 0, false, room);
    return { value, shortened: room.shortened };
  }

  /** "space" is shared by everything below one field. In a "free" part a client or model chose the names. */
  private copy(value: unknown, space: { left: number }, depth: number, free: boolean, room: Room): unknown {
    if (value === null || typeof value === "boolean") {
      space.left -= 8;
      return value;
    }
    if (typeof value === "number") {
      space.left -= 8;
      return this.shown(String(value), value);
    }
    room.entries += 1;
    if (space.left <= 0 || room.entries > DETAIL_LIMITS.entries || depth > DETAIL_LIMITS.depth) {
      space.left -= 40;
      return cut(room, sizeOf(value));
    }
    if (typeof value === "string") return this.string(value, space, depth, room);
    if (Array.isArray(value)) return this.list(value, space, depth, free, room);
    if (!isObject(value)) return cut(room, "value");
    const raw = (value as { rawJSON?: unknown }).rawJSON;
    // A number that a double cannot represent, see parseJson().
    if (Object.getPrototypeOf(value) === null && typeof raw === "string") return this.shown(raw, raw.slice(0, 64));
    return this.fields(value, space, depth, free, room);
  }

  private shown(text: string, value: unknown): unknown {
    return this.long.includes(text) || this.short.includes(text) ? HIDDEN : value;
  }

  private string(value: string, space: { left: number }, depth: number, room: Room): string {
    if (room.scanned >= DETAIL_LIMITS.scanned) return cut(room, sizeOf(value));
    const parsed = this.parse(value, room);
    let text: string;
    if (parsed !== null) {
      room.scanned += value.length;
      // Tool arguments and results: here the names tell what is secret, however deep it is.
      const own = { left: Math.min(DETAIL_LIMITS.text, space.left) };
      text = JSON.stringify(this.copy(parsed, own, depth + 1, true, room));
    } else {
      const limit = Math.min(DETAIL_LIMITS.text, space.left);
      room.scanned += Math.min(value.length, limit + MARGIN);
      const result = this.text(value, limit);
      room.shortened ||= result.shortened;
      text = result.text;
    }
    space.left -= text.length + 8;
    return text;
  }

  /** The list or object that a text consists of. Null for any other text, and for one that is too large to look at. */
  private parse(text: string, room: Room): unknown {
    if (text.length > Math.min(DETAIL_LIMITS.json, DETAIL_LIMITS.scanned - room.scanned) || !/^\s*[{[]/.test(text)) return null;
    if (countValues(text, { maxJsonValues: DETAIL_LIMITS.entries - room.entries, maxJsonDepth: DETAIL_LIMITS.depth }) === null) return null;
    try {
      return parseJson(text);
    } catch {
      return null;
    }
  }

  /** The first entry, then the last ones: the newest messages say most about a request. */
  private list(value: unknown[], space: { left: number }, depth: number, free: boolean, room: Room): unknown[] {
    if (value.length === 0) return [];
    const first = this.copy(value[0], space, depth + 1, free, room);
    const last: unknown[] = [];
    let at = value.length - 1;
    for (; at > 0 && space.left > 0 && room.entries < DETAIL_LIMITS.entries; at--) last.push(this.copy(value[at], space, depth + 1, free, room));
    return [first, ...(at > 0 ? [cut(room, `${at} entries`)] : []), ...last.reverse()];
  }

  private fields(value: JsonObject, space: { left: number }, depth: number, free: boolean, room: Room): JsonObject {
    const result: JsonObject = {};
    let other = 0;
    // Not Object.entries(): that would copy the list of all fields first.
    for (const name in value) {
      if (!Object.hasOwn(value, name)) continue;
      room.fields += 1;
      if (space.left <= 0 || room.entries > DETAIL_LIMITS.entries || room.fields > DETAIL_LIMITS.fields) {
        result["[omitted]"] = cut(room, "further fields");
        break;
      }
      const member = value[name];
      if (free && name !== "__proto__") {
        const shown = this.text(name, DETAIL_LIMITS.name).text;
        space.left -= shown.length + 16;
        // First of all, and with everything below it.
        if (SECRET_NAME.test(name)) result[shown] = HIDDEN;
        else if (BINARY_NAME.test(name) && (typeof member === "string" || Array.isArray(member))) result[shown] = binary(member);
        else result[shown] = this.copy(member, space, depth + 1, true, room);
      } else if (DATA.has(name) && typeof member === "string") {
        space.left -= name.length + 40;
        result[name] = binary(member);
      } else if (!KNOWN.has(name) && !FREE.has(name)) {
        other += 1;
      } else {
        space.left -= name.length + 16;
        if (IDS.has(name)) {
          result[name] = typeof member === "string" && member.length <= DETAIL_LIMITS.name ? this.text(member, DETAIL_LIMITS.name).text : HIDDEN;
        } else if (FREE.has(name) || ((name === "input" || name === "output") && isObject(member))) {
          result[name] = this.copy(member, space, depth + 1, true, room);
        } else if (depth === 0 && SETTINGS.has(name)) {
          const own = { left: Math.min(space.left, DETAIL_LIMITS.setting) };
          const before = own.left;
          result[name] = this.copy(member, own, depth + 1, false, room);
          space.left -= before - own.left;
        } else {
          result[name] = this.copy(member, space, depth + 1, false, room);
        }
      }
    }
    if (other > 0) result["[other fields]"] = other;
    return result;
  }
}

function cut(room: Room, what: string): string {
  room.shortened = true;
  return `[omitted: ${what}]`;
}

function sizeOf(value: unknown): string {
  return typeof value === "string" ? `text of ${value.length} characters` : Array.isArray(value) ? `list of ${value.length}` : isObject(value) ? "object" : "value";
}

function binary(value: string | unknown[]): string {
  return `${BINARY.slice(0, -1)}: ${Array.isArray(value) ? `${value.length} values` : `${value.length} characters`}]`;
}
