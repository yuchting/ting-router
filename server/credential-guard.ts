import { credentialEcho } from "./inference/errors.ts";
import { isObject } from "./inference/json.ts";
import type { ProviderTarget } from "./providers.ts";

const HIDDEN = "[hidden]";
/** From this length on, a value inside a longer word of an error text is treated as an echo. */
const MIN_INSIDE_WORD = 4;
/** From this length on, a value inside a model name or request ID is treated as an echo. */
const MIN_INSIDE_NAME = 8;
/** An unfinished match of this length holds a stream back until the next event decides. */
const HOLD_CHARS = 8;
/** An answer that ends inside a credential is refused from this length on, if at least half of it was sent. */
const GRAVE_CHARS = 12;
/** Text channels of one stream whose unfinished matches are remembered. */
const MAX_CHANNELS = 1_024;

/** Other headers carry versions, model names or titles, which an answer may well mention. */
const SECRET_NAME = /(?:^|[-_])(?:auth|authorization|authentication|(?:api)?key|token|secret|credentials?|password|signature)(?:$|[-_])/i;

/**
 * Keeps the credentials of one provider out of what clients and admins see.
 *
 * - Error texts are cleaned: clean().
 * - Names and header values that contain one are dropped by the caller: reveals().
 * - Answers of a model are never rewritten. A verbatim echo ends them with an
 *   error: check() and inspect(). Only values that cannot be ordinary words
 *   are looked for, because a false alarm would withhold a paid answer.
 *
 * Encoded, split or otherwise transformed credentials cannot be recognized.
 */
export class CredentialGuard {
  private readonly errorPattern: RegExp;
  private readonly secrets: string[];
  private readonly answerSecrets: string[];
  /** Per text channel, the end of the text so far that could be the beginning of a credential. */
  private readonly tails = new Map<string, string>();
  private readonly held = new Map<string, boolean>();

  constructor(target: ProviderTarget) {
    const { host, hostname } = new URL(target.baseUrl.origin);
    const words = [target.apiKey ?? "", ...target.headers.filter(({ name }) => SECRET_NAME.test(name)).map(({ value }) => value)].flatMap(distinctiveWords);
    // The words as well, because a provider may repeat the token of "Bearer <token>" alone.
    this.secrets = [...new Set([target.apiKey ?? "", ...target.headers.flatMap(({ value }) => [value, ...distinctiveWords(value)])])].filter((value) => value !== "");
    const addresses = [target.baseUrl.href, target.baseUrl.origin, host, hostname];
    const hidden = new Set([...this.secrets, ...this.secrets.filter((value) => value.length >= MIN_INSIDE_NAME).map(encodeURIComponent), ...addresses]);
    // One pass with the longest value first, so that no replacement is searched again.
    const alternatives = [...hidden].sort((a, b) => b.length - a.length).map((value) => {
      const literal = value.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
      // A short value is hidden where it stands alone; "1" must not garble every number.
      return value.length >= MIN_INSIDE_WORD ? literal : `(?<![A-Za-z0-9])${literal}(?![A-Za-z0-9])`;
    });
    this.errorPattern = new RegExp(alternatives.join("|"), "g");
    // Tool arguments are JSON inside a string, where some characters are escaped.
    this.answerSecrets = [...new Set(words.flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]))];
  }

  /** For error texts only. Also hides the provider's address. */
  clean(text: string): string {
    return text.replace(this.errorPattern, HIDDEN);
  }

  /** For names, codes and header values, which are useless when cleaned. */
  reveals(text: string): boolean {
    return this.secrets.some((value) => text === value || (value.length >= MIN_INSIDE_NAME && text.includes(value)));
  }

  /** Throws when any text or field name in an answer contains a credential. */
  check(value: unknown): void {
    if (this.answerSecrets.length > 0) walk(value, (text) => this.refuse(text));
  }

  /**
   * Checks one stream event, including text that was split across events.
   * Returns true while the end of a text could still become a credential:
   * the event should then wait for the next one.
   */
  inspect(event: string | null, data: string, value: unknown): boolean {
    if (this.answerSecrets.length === 0) return false;
    if (event !== null) this.refuse(event);
    // The raw form too: it is forwarded as received and can contain a repeated field name.
    this.refuse(data);
    walk(value, (text, channel) => {
      if (channel === null) return this.refuse(text);
      const joined = (this.tails.get(channel) ?? "") + text;
      this.refuse(joined);
      this.remember(channel, joined);
    });
    return this.held.size > 0;
  }

  /** Call before held events are sent. */
  settle(): void {
    if ([...this.held.values()].includes(true)) throw credentialEcho();
    this.held.clear();
  }

  private refuse(text: string): void {
    if (this.answerSecrets.some((secret) => text.includes(secret))) throw credentialEcho();
  }

  private remember(channel: string, text: string): void {
    this.tails.delete(channel);
    this.held.delete(channel);
    let tail = "";
    for (const secret of this.answerSecrets) {
      const start = unfinishedAt(text, secret);
      const length = start === -1 ? 0 : text.length - start;
      if (length >= Math.min(HOLD_CHARS, secret.length / 2)) {
        const grave = length >= GRAVE_CHARS && length * 2 >= secret.length;
        this.held.set(channel, grave || (this.held.get(channel) ?? false));
      }
      // Taken from the credential, so that the text of the event can be freed.
      if (length > tail.length) tail = secret.slice(0, length);
    }
    if (tail === "") return;
    this.tails.set(channel, tail);
    if (this.tails.size > MAX_CHANNELS) {
      const oldest = this.tails.keys().next().value!;
      this.tails.delete(oldest);
      this.held.delete(oldest);
    }
  }
}

/** Words of a value that cannot be confused with ordinary text. */
function distinctiveWords(value: string): string[] {
  return value.split(" ").filter((word) => word.length >= 16 || (word.length >= 8 && /[A-Za-z]/.test(word) && /\d/.test(word)));
}

/** Where the longest beginning of the secret starts that the text ends with, or -1. */
function unfinishedAt(text: string, secret: string): number {
  const first = secret[0]!;
  let at = text.indexOf(first, Math.max(0, text.length - secret.length + 1));
  while (at !== -1 && !secret.startsWith(text.slice(at))) at = text.indexOf(first, at + 1);
  return at;
}

const POSITIONS = ["index", "output_index", "content_index", "summary_index"];

/**
 * Visits every string and field name without recursion. Strings at or below a
 * "delta" field are pieces of a longer text; the channel tells these texts apart.
 */
function walk(root: unknown, visit: (text: string, channel: string | null) => void): void {
  const type = isObject(root) && typeof root.type === "string" ? root.type : "";
  const open: { value: unknown; place: string; path: string | null }[] = [{ value: root, place: type, path: null }];
  for (let entry = open.pop(); entry; entry = open.pop()) {
    const { value, path } = entry;
    if (typeof value === "string") {
      visit(value, path === null ? null : entry.place + path);
    } else if (Array.isArray(value)) {
      for (const item of (value as unknown[]).toReversed()) open.push({ value: item, place: entry.place, path });
    } else if (isObject(value)) {
      const place = POSITIONS.reduce((text, name) => (typeof value[name] === "number" ? `${text}|${name}${value[name]}` : text), entry.place);
      for (const [name, item] of Object.entries(value)) {
        visit(name, null);
        open.push({ value: item, place, path: path !== null ? `${path}.${name}` : name === "delta" ? "" : null });
      }
    }
  }
}
