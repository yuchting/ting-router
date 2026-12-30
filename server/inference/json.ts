import { invalidParameter, responseTooLarge, unsupportedOutput, unsupportedParameter, type GatewayError } from "./errors.ts";

export type JsonObject = Record<string, unknown>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface RawJson {
  rawJSON(text: string): unknown;
  isRawJSON(value: unknown): value is { rawJSON: string };
}
const raw = JSON as unknown as RawJson;

/** Keeps the original digits of numbers that a double cannot represent, so forwarding does not change them. */
export function parseJson(text: string): unknown {
  const revive = (_key: string, value: unknown, context?: { source?: string }) => {
    const source = context?.source;
    if (typeof value !== "number" || source === undefined || Number.isSafeInteger(value)) return value;
    const digits = source.replace(/[eE].*$/, "").replace(/\D/g, "").length;
    return digits <= 15 && Number.isFinite(value) ? value : raw.rawJSON(source);
  };
  return JSON.parse(text, revive as (key: string, value: unknown) => unknown);
}

/**
 * One text for one JSON value: object keys are sorted, and nothing else is
 * changed. Digests are made from it. It is never sent, because the order of the
 * keys in a schema can matter to a model.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  if (!isObject(value) || raw.isRawJSON(value)) return JSON.stringify(value) ?? "null";
  const names = Object.keys(value).filter((name) => value[name] !== undefined);
  return `{${names.sort().map((name) => `${JSON.stringify(name)}:${canonicalJson(value[name])}`).join(",")}}`;
}

/**
 * Without recursion. The structure limit bounds the work. With "trusted", what
 * is frozen already counts as deeply frozen and is not visited again.
 */
export function deepFreeze<T extends object>(root: T, trusted = false): T {
  const open: object[] = [root];
  for (let value = open.pop(); value; value = open.pop()) {
    Object.freeze(value);
    for (const child of Object.values(value) as unknown[]) if (typeof child === "object" && child !== null && !(trusted && Object.isFrozen(child))) open.push(child);
  }
  return root;
}

/** A number that parseJson() keeps as its text. It looks like an object, but has no members of the client. */
export function isRawNumber(value: unknown): boolean {
  return raw.isRawJSON(value);
}

export interface JsonLimits {
  /** Size of the structure of one JSON text, as countValues() counts them. */
  maxJsonValues: number;
  /** Levels of nested lists and objects. Keeps every recursive step far away from the end of the stack. */
  maxJsonDepth: number;
}

export const JSON_LIMITS: JsonLimits = { maxJsonValues: 500_000, maxJsonDepth: 256 };

/**
 * Counts what a parser would have to build, without building it: one for each
 * list, one for each comma, and two for each object, since an object with new
 * keys costs the most. That is at least the number of elements and members. Text inside strings does not count. Invalid JSON is
 * counted up to its error or beyond, which is enough, as a parser stops there.
 * Returns null as soon as a limit is exceeded.
 */
export function countValues(text: string, { maxJsonValues, maxJsonDepth }: JsonLimits): number | null {
  let values = 0;
  let depth = 0;
  let quoted = false;
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if (quoted) {
      if (code === 0x5c) at += 1; // A backslash: the next character cannot end the string.
      else if (code === 0x22) quoted = false;
    } else if (code === 0x22) {
      quoted = true;
    } else if (code === 0x2c || code === 0x5b || code === 0x7b) {
      values += code === 0x7b ? 2 : 1;
      if (code !== 0x2c) depth += 1;
      if (values > maxJsonValues || depth > maxJsonDepth) return null;
    } else if (code === 0x5d || code === 0x7d) {
      depth -= 1;
    }
  }
  return values;
}

/** For small provider texts outside the shared allowance. Everything else is parsed by JsonWork. */
export function assertJsonLimits(text: string): void {
  if (countValues(text, JSON_LIMITS) === null) throw responseTooLarge("JSON structure");
}

/** Check the size of the structure first. */
export function parseJsonObject(text: string): JsonObject | null {
  try {
    const value = parseJson(text);
    return isObject(value) ? value : null;
  } catch {
    // Syntax errors. Extreme nesting was refused before.
    return null;
  }
}

interface NumberRange {
  min: number;
  max: number;
  integer?: boolean;
}

/** Gets a field that a translation cannot express, instead of the error being thrown. */
export type OnUnsupported = (path: string, value: unknown, error: GatewayError) => void;

/**
 * Reads an object field by field for translation. finish() refuses whatever
 * was not read, so that nothing can be dropped unnoticed.
 */
export class Fields {
  readonly path: string;
  private readonly object: JsonObject;
  private readonly unread: Set<string>;
  private readonly source: "request" | "output";
  private readonly onUnsupported: OnUnsupported | undefined;

  constructor(value: unknown, path: string, source: "request" | "output" = "request", onUnsupported?: OnUnsupported) {
    this.path = path;
    this.source = source;
    this.onUnsupported = onUnsupported;
    if (!isObject(value)) throw source === "request" ? invalidParameter(path || "body", "must be an object") : unsupportedOutput(path);
    this.object = value;
    this.unread = new Set(Object.keys(value));
  }

  at(name: string): string {
    return this.path ? `${this.path}.${name}` : name;
  }

  take(name: string): unknown {
    this.unread.delete(name);
    return this.object[name] ?? undefined;
  }

  /** Like take(), but preserves explicit JSON null instead of normalizing it to undefined. */
  takeRaw(name: string): unknown {
    this.unread.delete(name);
    return this.object[name];
  }

  string(name: string): string {
    const value = this.take(name);
    if (typeof value !== "string") throw this.invalid(name, "must be a string");
    return value;
  }

  number(name: string, { min, max, integer = false }: NumberRange): number | undefined {
    const taken = this.take(name);
    const value = raw.isRawJSON(taken) ? Number(taken.rawJSON) : taken;
    if (value === undefined) return undefined;
    if (typeof value !== "number" || value < min || value > max || (integer && !Number.isInteger(value))) {
      throw this.invalid(name, `must be ${integer ? "an integer" : "a number"} from ${min} to ${max}`);
    }
    return value;
  }

  optionalString(name: string): string | undefined {
    const value = this.take(name);
    if (value !== undefined && typeof value !== "string") throw this.invalid(name, "must be a string");
    return value;
  }

  /** An optional field that holds an object. */
  section(name: string): Fields | undefined {
    const value = this.take(name);
    return value === undefined ? undefined : new Fields(value, this.at(name), this.source, this.onUnsupported);
  }

  /** A required field that holds an object. */
  nested(name: string): Fields {
    return new Fields(this.take(name), this.at(name), this.source, this.onUnsupported);
  }

  boolean(name: string): boolean | undefined {
    const value = this.take(name);
    if (value !== undefined && typeof value !== "boolean") throw this.invalid(name, "must be a boolean");
    return value;
  }

  /** An optional list of objects. */
  sections(name: string): Fields[] {
    return this.list(name).map((entry, index) => new Fields(entry, `${this.at(name)}[${index}]`, this.source, this.onUnsupported));
  }

  list(name: string): unknown[] {
    const value = this.take(name);
    if (value !== undefined && !Array.isArray(value)) throw this.invalid(name, "must be a list");
    return value ?? [];
  }

  /** Accepts a field only while it asks for nothing beyond the default. */
  neutral(name: string, isNeutral: (value: unknown) => boolean): void {
    const value = this.take(name);
    if (value !== undefined && !isNeutral(value)) this.reject(name);
  }

  /** For a field whose value has no equivalent, while the rest of the object can still be read. */
  reject(name: string, error = this.unsupported(name)): void {
    if (!this.onUnsupported) throw error;
    this.onUnsupported(this.at(name), this.object[name], error);
  }

  /** Informational fields without influence on the translated result. */
  skip(...names: string[]): void {
    for (const name of names) this.unread.delete(name);
  }

  finish(): void {
    for (const name of this.unread) {
      const value = this.object[name];
      if (value === null || value === undefined || (this.source === "output" && isEmpty(value))) continue;
      this.reject(name);
    }
  }

  invalid(name: string, problem: string): GatewayError {
    return this.source === "request" ? invalidParameter(this.at(name), problem) : unsupportedOutput(this.at(name));
  }

  unsupported(name: string): GatewayError {
    return this.source === "request" ? unsupportedParameter(this.at(name)) : unsupportedOutput(this.at(name));
  }
}

export function isEmpty(value: unknown): boolean {
  return value === "" || (Array.isArray(value) && value.length === 0) || (isObject(value) && Object.keys(value).length === 0);
}
