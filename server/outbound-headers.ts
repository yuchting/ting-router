import type { IncomingHttpHeaders } from "node:http";
import { AppError } from "./errors.ts";
import { PROVIDER_LIMITS, type EffectiveHeader, type ManagedHeader, type Protocol } from "../shared/provider-types.ts";

export interface ManagedHeaderValue extends ManagedHeader {
  value: string;
}

/** Everything header resolution needs to know about a provider. */
export interface HeaderOwner {
  format: Protocol;
  apiKey: string | null;
  headers: readonly ManagedHeaderValue[];
  vendorHeaders?: Readonly<Record<string, string>> | undefined;
  bearerAuth?: boolean | undefined;
}

export interface HeaderOptions {
  /** Headers of a client that speaks the provider's own protocol. */
  client?: IncomingHttpHeaders;
  body: boolean;
  stream: boolean;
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
  return Object.fromEntries(resolve(owner, options).map(({ name, value }) => [name, value]));
}

export function describeHeaders(owner: HeaderOwner): EffectiveHeader[] {
  const client = Object.fromEntries(FROM_CLIENT[owner.format].map((name) => [name, "(sent by the client, if any)"]));
  return resolve(owner, { client, body: true, stream: false }).map((header) => {
    const secret = header.source === "managed" || header.name === "authorization" || header.name === "x-api-key";
    return secret ? { ...header, value: "(hidden)" } : header;
  });
}

function resolve({ format, apiKey, headers, vendorHeaders, bearerAuth }: HeaderOwner, { client = {}, body, stream }: HeaderOptions): EffectiveHeader[] {
  const result = new Map<string, EffectiveHeader>();
  const set = (source: EffectiveHeader["source"], name: string, value: string) => result.set(name, { name, value, source });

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
        set("protected", name, value);
      }
    }
  }
  if (apiKey !== null) {
    if (format === "anthropic-messages" && !bearerAuth) set("protected", "x-api-key", apiKey);
    else set("protected", "authorization", `Bearer ${apiKey}`);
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
