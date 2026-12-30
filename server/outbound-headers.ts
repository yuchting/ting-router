import type { IncomingHttpHeaders } from "node:http";
import { AppError } from "./errors.ts";
import type { VendorHeaderEntry } from "../shared/account-types.ts";
import { PROVIDER_LIMITS, type EffectiveHeader, type ManagedHeader, type Protocol } from "../shared/provider-types.ts";

export interface ManagedHeaderValue extends ManagedHeader {
  value: string;
}

export interface VendorHeaderConfig {
  overrides: Record<string, string>;
  deleted: string[];
}

/** Everything header resolution needs to know about a provider. */
export interface HeaderOwner {
  format: Protocol;
  apiKey: string | null;
  headers: readonly ManagedHeaderValue[];
  vendorHeaders?: Readonly<Record<string, string>> | undefined;
  bearerAuth?: boolean | undefined;
  /**
   * The values among the vendor headers that this server has made for this
   * request alone. A header counts as one of them only while it has this value,
   * so never after somebody has replaced it.
   */
  generatedHeaders?: Readonly<Record<string, string>> | undefined;
}

export interface HeaderOptions {
  /** Headers of a client that speaks the provider's own protocol. */
  client?: IncomingHttpHeaders;
  body: boolean;
  stream: boolean;
}

/** A header as it is sent. */
export interface ResolvedHeader extends EffectiveHeader {
  /** Where the final value comes from, if that is the API key or token, or if it was made for this request alone. */
  origin?: "credential" | "generated";
}

export const USER_AGENT = "ting-router";

// The older Anthropic version is the one that still accepts temperature and top_p,
// which translated requests may carry.
const DEFAULTS: Record<Protocol, Record<string, string>> = {
  "openai-chat": {},
  "openai-responses": {},
  "anthropic-messages": { "anthropic-version": "2023-06-01" },
};

/** The only client headers that travel on. Account selectors such as OpenAI-Organization are not among them. */
const FROM_CLIENT: Record<Protocol, readonly string[]> = {
  "openai-chat": ["openai-beta"],
  "openai-responses": ["openai-beta"],
  "anthropic-messages": ["anthropic-version", "anthropic-beta"],
};

// Credentials, framing, hop-by-hop, forwarding, and client identity.
const RESERVED = new Set([
  "authorization", "x-api-key", "api-key", "cookie", "cookie2", "set-cookie", "host", "content-length", "content-type", "content-encoding", "transfer-encoding",
  "connection", "keep-alive", "te", "trailer", "upgrade", "http2-settings", "expect", "accept", "accept-encoding", "forwarded", "via", "x-real-ip", "origin", "referer",
  "user-agent", "x-app", "originator",
]);
const RESERVED_PREFIXES = ["proxy-", "x-forwarded-", "x-stainless-", "x-ting-", "sec-"];

const NAME = /^[a-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const VALUE = /^[\x20-\x7e]+$/;

/** Shared by inference, discovery and model tests, so the console describes what is really sent. */
export function outboundHeaders(owner: HeaderOwner, options: HeaderOptions): Record<string, string> {
  return headerRecord(resolveHeaders(owner, options));
}

export function headerRecord(headers: readonly ResolvedHeader[]): Record<string, string> {
  return Object.fromEntries(headers.map(({ name, value }) => [name, value]));
}

export function describeHeaders(owner: HeaderOwner): EffectiveHeader[] {
  const client = Object.fromEntries(FROM_CLIENT[owner.format].map((name) => [name, "(sent by the client, if any)"]));
  return resolveHeaders(owner, { client, body: true, stream: false }).map(({ name, value, source }) => {
    const secret = source === "managed" || name === "authorization" || name === "x-api-key";
    return { name, value: secret ? "(hidden)" : value, source };
  });
}

/** The rules themselves. Whoever needs to know what is sent, or where it comes from, asks here. */
export function resolveHeaders({ format, apiKey, headers, vendorHeaders, bearerAuth, generatedHeaders }: HeaderOwner, { client = {}, body, stream }: HeaderOptions): ResolvedHeader[] {
  const result = new Map<string, ResolvedHeader>();
  const set = (source: EffectiveHeader["source"], name: string, value: string, origin?: ResolvedHeader["origin"]) => result.set(name, { name, value, source, ...(origin ? { origin } : {}) });

  set("protocol", "accept", stream ? "text/event-stream" : "application/json");
  for (const [name, value] of Object.entries(DEFAULTS[format])) set("protocol", name, value);
  for (const name of FROM_CLIENT[format]) {
    const value = client[name];
    if (value === undefined) continue;
    if (typeof value !== "string" || value.length > PROVIDER_LIMITS.headerValue || !VALUE.test(value)) {
      throw new AppError(400, "invalid_header", `The ${name} header is not valid.`);
    }
    set("client", name, value);
  }
  for (const { name, mode, value } of headers) {
    if (mode === "override" || result.get(name)?.source !== "client") set("managed", name, value);
  }
  if (vendorHeaders) {
    for (const [rawName, value] of Object.entries(vendorHeaders)) {
      const name = rawName.toLowerCase();
      if (name === "anthropic-beta" && result.has(name)) {
        const merged = [...new Set([...value.split(","), ...result.get(name)!.value.split(",")].map((token) => token.trim()).filter(Boolean))].join(",");
        set("protected", name, merged);
      } else {
        set("protected", name, value, generatedHeaders?.[name] === value ? "generated" : undefined);
      }
    }
  }
  if (apiKey !== null) {
    if (format === "anthropic-messages" && !bearerAuth) set("protected", "x-api-key", apiKey, "credential");
    else set("protected", "authorization", `Bearer ${apiKey}`, "credential");
  }
  if (body) set("protected", "content-type", "application/json");
  if (!result.has("user-agent")) set("protected", "user-agent", USER_AGENT);
  set("protected", "accept-encoding", "identity");
  return [...result.values()];
}

/** A header without a value keeps the stored value of the same name. */
export function parseManagedHeaders(input: unknown, stored: readonly ManagedHeaderValue[]): ManagedHeaderValue[] {
  if (!Array.isArray(input) || input.length > PROVIDER_LIMITS.headers) throw invalid(`Send a list of at most ${PROVIDER_LIMITS.headers} headers.`);
  const seen = new Set<string>();
  return input.map((entry: unknown) => {
    const { name: rawName, mode, value: rawValue } = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
    const name = typeof rawName === "string" ? rawName.trim().toLowerCase() : "";
    if (!NAME.test(name)) throw invalid("A header name contains characters that are not allowed.");
    if (RESERVED.has(name) || RESERVED_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      throw new AppError(422, "reserved_header", `The header "${name}" is controlled by ting-router.`);
    }
    if (seen.has(name)) throw invalid(`The header "${name}" is listed twice.`);
    seen.add(name);
    if (mode !== "default" && mode !== "override") throw invalid(`Choose "default" or "override" for "${name}".`);
    const value = rawValue === undefined ? stored.find((header) => header.name === name)?.value : typeof rawValue === "string" ? rawValue.trim() : "";
    if (value === undefined || value.length > PROVIDER_LIMITS.headerValue || !VALUE.test(value)) {
      throw invalid(`Enter a value for "${name}" with 1 to ${PROVIDER_LIMITS.headerValue} printable ASCII characters.`);
    }
    return { name, mode, value };
  });
}

function invalid(message: string): AppError {
  return new AppError(422, "invalid_header", message);
}

// Security/auth/framing/forwarding headers that even OAuth vendor customization must never override.
const VENDOR_BLOCKED_HEADERS = new Set([
  "authorization", "x-api-key", "api-key", "cookie", "cookie2", "set-cookie", "host", "content-length", "content-type", "content-encoding", "transfer-encoding",
  "connection", "keep-alive", "te", "trailer", "upgrade", "http2-settings", "expect", "accept", "accept-encoding", "forwarded", "via", "x-real-ip", "origin", "referer",
]);
const VENDOR_BLOCKED_PREFIXES = ["proxy-", "x-forwarded-", "x-ting-", "sec-"];
const GOOGLE_ULTRA_BLOCKED_HEADERS = new Set(["x-goog-api-key", "x-goog-user-project", "dpop"]);
const VENDOR_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;

function assertVendorHeaderName(rawName: unknown, vendorId?: string): { name: string; lower: string } {
  const name = typeof rawName === "string" ? rawName.trim() : "";
  if (!VENDOR_NAME.test(name)) throw invalid("A header name contains characters that are not allowed.");
  const lower = name.toLowerCase();
  const ultraBlocked = vendorId === "google-ai-ultra" && GOOGLE_ULTRA_BLOCKED_HEADERS.has(lower);
  if (VENDOR_BLOCKED_HEADERS.has(lower) || VENDOR_BLOCKED_PREFIXES.some((prefix) => lower.startsWith(prefix)) || ultraBlocked) {
    throw new AppError(422, "reserved_header", `The header "${lower}" cannot be customized.`);
  }
  return { name, lower };
}

function assertVendorHeaderValue(name: string, rawValue: unknown): string {
  const value = typeof rawValue === "string" ? rawValue.trim() : "";
  if (value.length < 1 || value.length > PROVIDER_LIMITS.headerValue || !VALUE.test(value)) {
    throw invalid(`Enter a value for "${name}" with 1 to ${PROVIDER_LIMITS.headerValue} printable ASCII characters.`);
  }
  return value;
}

/** Validates user-submitted vendor headers and stores only the diff against built-in defaults. */
export function parseVendorHeaderOverrides(vendorId: string, input: unknown, defaults: readonly VendorHeaderEntry[]): VendorHeaderConfig {
  if (!Array.isArray(input) || input.length > PROVIDER_LIMITS.headers) {
    throw invalid(`Send a list of at most ${PROVIDER_LIMITS.headers} headers.`);
  }
  const defaultMap = new Map(defaults.map((entry) => [entry.name.toLowerCase(), entry]));
  const seen = new Set<string>();
  const overrides: Record<string, string> = {};
  for (const rawEntry of input as unknown[]) {
    const entry = (typeof rawEntry === "object" && rawEntry !== null ? rawEntry : {}) as Record<string, unknown>;
    const { name, lower } = assertVendorHeaderName(entry.name, vendorId);
    if (seen.has(lower)) throw invalid(`The header "${lower}" is listed twice.`);
    seen.add(lower);
    const value = assertVendorHeaderValue(name, entry.value);
    const builtIn = defaultMap.get(lower);
    if (!builtIn || builtIn.value !== value) overrides[name] = value;
  }
  const deleted = [...defaultMap.keys()].filter((lower) => !seen.has(lower)).sort();
  return { overrides, deleted };
}

/** Validates a stored JSON vendor_headers document. Throws on invalid shape or blocked headers. */
export function parseStoredVendorHeaders(raw: unknown, vendorId?: string): VendorHeaderConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw invalid("Invalid stored vendor headers.");
  const record = raw as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 2 || !Object.hasOwn(record, "overrides") || !Object.hasOwn(record, "deleted")) {
    throw invalid("Invalid stored vendor headers.");
  }
  const { overrides: rawOverrides, deleted: rawDeleted } = record;
  if (typeof rawOverrides !== "object" || rawOverrides === null || Array.isArray(rawOverrides) || !Array.isArray(rawDeleted)) {
    throw invalid("Invalid stored vendor headers.");
  }
  const overrideEntries = Object.entries(rawOverrides as Record<string, unknown>);
  if (overrideEntries.length > PROVIDER_LIMITS.headers || rawDeleted.length > PROVIDER_LIMITS.headers) {
    throw invalid("Too many stored vendor headers.");
  }
  const seenOverrides = new Set<string>();
  const overrides: Record<string, string> = {};
  for (const [rawName, rawValue] of overrideEntries) {
    const { name, lower } = assertVendorHeaderName(rawName, vendorId);
    if (seenOverrides.has(lower)) throw invalid("Duplicate stored vendor header.");
    seenOverrides.add(lower);
    overrides[name] = assertVendorHeaderValue(name, rawValue);
  }
  const seenDeleted = new Set<string>();
  const deleted: string[] = [];
  for (const rawName of rawDeleted as unknown[]) {
    const { name, lower } = assertVendorHeaderName(rawName, vendorId);
    if (name !== lower || seenDeleted.has(lower) || seenOverrides.has(lower)) throw invalid("Invalid deleted vendor header.");
    seenDeleted.add(lower);
    deleted.push(lower);
  }
  return { overrides, deleted };
}

/** Merges built-in vendor defaults with a stored diff config for UI display. */
export function resolveVendorHeaderList(defaults: readonly VendorHeaderEntry[], config: VendorHeaderConfig | null): VendorHeaderEntry[] {
  if (!config) return defaults.map((entry) => ({ ...entry }));
  const deleted = new Set(config.deleted.map((name) => name.toLowerCase()));
  const remaining = new Map(Object.entries(config.overrides).map(([name, value]) => [name.toLowerCase(), { name, value }]));
  const result: VendorHeaderEntry[] = [];
  for (const entry of defaults) {
    const lower = entry.name.toLowerCase();
    if (deleted.has(lower)) continue;
    const override = remaining.get(lower);
    if (override) {
      result.push({ name: entry.name, value: override.value });
      remaining.delete(lower);
    } else {
      result.push({ ...entry });
    }
  }
  for (const extra of remaining.values()) result.push(extra);
  return result;
}
