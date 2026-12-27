import type { EventName } from "../history/events.ts";
import { Redactor } from "../history/redact.ts";
import { isObject } from "../inference/json.ts";

export type OAuthLogLevel = "info" | "warn" | "error";
export type OAuthLogSink = (level: OAuthLogLevel, line: string) => void;
export type OAuthHistorySink = (name: EventName, fields?: Record<string, string | number | null>) => void;

export interface OAuthLoggerOptions {
  sink?: OAuthLogSink | undefined;
  history?: OAuthHistorySink | undefined;
  now?: (() => Date) | undefined;
}

export interface OAuthLogger {
  info(event: string, fields?: Record<string, unknown>, secrets?: readonly string[]): void;
  warn(event: string, fields?: Record<string, unknown>, secrets?: readonly string[]): void;
  error(event: string, fields?: Record<string, unknown>, secrets?: readonly string[]): void;
  history(name: EventName, fields?: Record<string, string | number | null>): void;
}

const BARE_TOKEN = /^[\w.:/@,-]+$/;
const CONTROL_CHARS = /[\x00-\x1f\x7f]+/g;
const REQUEST_ID_HEADERS = ["x-request-id", "openai-request-id", "x-github-request-id", "request-id", "cf-ray"] as const;
const MAX_KEYS = 20;

function isDefaultSinkEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.TING_OAUTH_LOG?.trim().toLowerCase();
  if (raw === "off" || raw === "0" || raw === "false") return false;
  if (raw === "on" || raw === "1" || raw === "true") return true;
  return env.NODE_TEST_CONTEXT === undefined;
}

const defaultSink: OAuthLogSink = (level, line) => {
  if (!isDefaultSinkEnabled()) return;
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
};

function sanitizeText(value: string, secrets: readonly string[] | undefined, maxLen: number): string {
  const nonEmpty = (secrets ?? []).filter((secret): secret is string => typeof secret === "string" && secret.length > 0);
  let text = value;
  for (const secret of nonEmpty) {
    if (secret.length >= 6 && secret.length < 8) {
      text = text.replaceAll(secret, "[redacted]");
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret) text = text.replaceAll(encoded, "[redacted]");
    }
  }
  const redactor = new Redactor({ secrets: nonEmpty, sessions: [] });
  return redactor.text(text, maxLen).text.replace(CONTROL_CHARS, " ").trim();
}

function formatField(value: unknown, secrets: readonly string[] | undefined): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  const clean = sanitizeText(String(value), secrets, 320);
  return BARE_TOKEN.test(clean) ? clean : JSON.stringify(clean);
}

/**
 * Creates a structured, credential-safe logger for OAuth flows.
 * Process logs go to stdout/stderr via `sink`; fixed-format codes go to `history.db` via `history`.
 */
export function createOAuthLogger({ sink = defaultSink, history = () => undefined, now = () => new Date() }: OAuthLoggerOptions = {}): OAuthLogger {
  const write = (level: OAuthLogLevel, event: string, fields: Record<string, unknown> = {}, secrets?: readonly string[]) => {
    const parts = [`${now().toISOString()} [oauth] ${event}`];
    for (const [key, value] of Object.entries(fields)) {
      const formatted = formatField(value, secrets);
      if (formatted !== null) parts.push(`${key}=${formatted}`);
    }
    sink(level, parts.join(" "));
  };
  return {
    info: (event, fields, secrets) => write("info", event, fields, secrets),
    warn: (event, fields, secrets) => write("warn", event, fields, secrets),
    error: (event, fields, secrets) => write("error", event, fields, secrets),
    history: (name, fields) => history(name, fields),
  };
}

/** Origin and path only — never userinfo, query parameters, or fragments. */
export function safeUrl(raw: string): string {
  if (!URL.canParse(raw)) return "[invalid-url]";
  const url = new URL(raw);
  return `${url.origin}${url.pathname}`;
}

/** Keeps dynamic registration placeholder readable; masks issued/public client IDs to prefix + length. */
export function maskClientId(clientId: string): string {
  if (clientId === "dynamic_agent_client") return clientId;
  if (clientId.length === 0) return "";
  if (clientId.length <= 10) return `len=${clientId.length}`;
  return `${clientId.slice(0, 8)}...(len=${clientId.length})`;
}

/** Case-insensitive single-value HTTP header lookup. */
export function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue;
    if (typeof value === "string" && value !== "") return value;
    if (Array.isArray(value) && typeof value[0] === "string" && value[0] !== "") return value[0];
  }
  return undefined;
}

export function requestIdOf(headers: Record<string, string | string[] | undefined>): string | undefined {
  for (const name of REQUEST_ID_HEADERS) {
    const value = headerValue(headers, name);
    if (value) return value;
  }
  return undefined;
}

function sortedKeyList(keys: Iterable<string>): string {
  return [...new Set(keys)].sort().slice(0, MAX_KEYS).join(",");
}

/** Extracts safe metadata from a form-urlencoded OAuth request body without exposing secrets. */
export function sanitizeFormMeta(body: unknown): Record<string, unknown> {
  let params: URLSearchParams | null = null;
  if (body instanceof URLSearchParams) params = body;
  else if (typeof body === "string" && body !== "") params = new URLSearchParams(body);
  if (!params) return {};
  const meta: Record<string, unknown> = {};
  const keys = sortedKeyList(params.keys());
  if (keys) meta.formKeys = keys;
  const grantType = params.get("grant_type");
  if (grantType) meta.grantType = grantType;
  const scope = params.get("scope");
  if (scope) meta.scope = scope;
  const tokenTypeHint = params.get("token_type_hint");
  if (tokenTypeHint) meta.tokenTypeHint = tokenTypeHint;
  const clientId = params.get("client_id");
  if (clientId) meta.clientId = maskClientId(clientId);
  const redirectUri = params.get("redirect_uri");
  if (redirectUri) meta.redirectUri = safeUrl(redirectUri);
  const resource = params.get("resource");
  if (resource) meta.resource = safeUrl(resource);
  const code = params.get("code");
  if (code !== null) {
    meta.hasCode = true;
    meta.codeLen = code.length;
  }
  const codeVerifier = params.get("code_verifier");
  if (codeVerifier !== null) {
    meta.hasCodeVerifier = true;
    meta.verifierLen = codeVerifier.length;
  }
  if (params.has("refresh_token")) meta.hasRefreshToken = true;
  if (params.has("device_code")) meta.hasDeviceCode = true;
  if (params.has("client_secret")) meta.hasClientSecret = true;
  if (params.has("token")) meta.hasToken = true;
  return meta;
}

/** Extracts safe metadata from a JSON OAuth request body without exposing secrets. */
export function sanitizeJsonRequestMeta(body: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return {};
  }
  if (!isObject(parsed)) return {};
  const meta: Record<string, unknown> = {};
  const keys = sortedKeyList(Object.keys(parsed));
  if (keys) meta.jsonKeys = keys;
  if (typeof parsed.grant_type === "string" && parsed.grant_type) meta.grantType = parsed.grant_type;
  if (typeof parsed.client_id === "string" && parsed.client_id) meta.clientId = maskClientId(parsed.client_id);
  if (typeof parsed.redirect_uri === "string" && parsed.redirect_uri) meta.redirectUri = safeUrl(parsed.redirect_uri);
  if (typeof parsed.code === "string" && parsed.code) {
    meta.hasCode = true;
    meta.codeLen = parsed.code.length;
  } else if (parsed.code) {
    meta.hasCode = true;
  }
  if (typeof parsed.code_verifier === "string" && parsed.code_verifier) {
    meta.hasCodeVerifier = true;
    meta.verifierLen = parsed.code_verifier.length;
  } else if (parsed.code_verifier) {
    meta.hasCodeVerifier = true;
  }
  if (parsed.refresh_token) meta.hasRefreshToken = true;
  if (parsed.state) meta.hasState = true;
  return meta;
}

/** Extracts sanitized upstream HTTP error diagnostics without exposing credentials or raw tokens. */
export function summarizeResponseError(
  status: number,
  headers: Record<string, string | string[] | undefined>,
  json: unknown,
  text: string,
  secrets?: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = { status };
  const contentType = headerValue(headers, "content-type");
  if (contentType) out.contentType = sanitizeText(contentType, secrets, 80);
  const requestId = requestIdOf(headers);
  if (requestId) out.requestId = sanitizeText(requestId, secrets, 128);
  const retryAfter = headerValue(headers, "retry-after-ms") ?? headerValue(headers, "retry-after");
  if (retryAfter) out.retryAfter = sanitizeText(retryAfter, secrets, 64);
  const serverDate = headerValue(headers, "date");
  if (serverDate) out.serverDate = sanitizeText(serverDate, secrets, 64);
  if (status >= 300 && status < 400) {
    const location = headerValue(headers, "location");
    if (location) out.location = safeUrl(location);
  }
  if (headerValue(headers, "dpop-nonce") !== undefined) out.hasDpopNonce = true;

  let upstreamError: string | undefined;
  let upstreamDescription: string | undefined;
  if (isObject(json)) {
    const keys = sortedKeyList(Object.keys(json));
    if (keys) out.bodyKeys = keys;
    const nestedError = isObject(json.error) ? json.error : null;
    if (nestedError) {
      const nestedKeys = sortedKeyList(Object.keys(nestedError));
      if (nestedKeys) out.nestedErrorKeys = nestedKeys;
    }
    if (typeof json.error === "string" && json.error) upstreamError = json.error;
    else if (nestedError && typeof nestedError.code === "string" && nestedError.code) upstreamError = nestedError.code;
    else if (nestedError && typeof nestedError.type === "string" && nestedError.type) upstreamError = nestedError.type;
    if (upstreamError) out.upstreamError = sanitizeText(upstreamError, secrets, 100);
    if (nestedError && typeof nestedError.type === "string" && nestedError.type && nestedError.type !== upstreamError) {
      out.upstreamErrorType = sanitizeText(nestedError.type, secrets, 100);
    }
    if (typeof json.error_reason === "string" && json.error_reason) {
      out.upstreamErrorReason = sanitizeText(json.error_reason, secrets, 100);
    }
    const rawDesc = [
      json.error_description,
      nestedError?.error_description,
      nestedError?.description,
      nestedError?.message,
      nestedError?.detail,
      json.message,
      json.detail,
    ].find((candidate): candidate is string => typeof candidate === "string" && candidate.trim() !== "");
    if (rawDesc) {
      upstreamDescription = rawDesc;
      out.upstreamDescription = sanitizeText(rawDesc, secrets, 300);
    }
    if (typeof json.error_uri === "string" && json.error_uri) {
      out.upstreamErrorUri = safeUrl(json.error_uri);
    }
  }
  if ((!isObject(json) || (!upstreamError && !upstreamDescription)) && text.trim() !== "") {
    out.bodySnippet = sanitizeText(text.slice(0, 1264), secrets, 240);
  }
  return out;
}

/** Structural summary of a successful token endpoint response. Never logs tokens or user PII. */
export function summarizeTokenSuccess(json: unknown): Record<string, unknown> {
  if (!isObject(json)) return {};
  const out: Record<string, unknown> = {};
  const keys = sortedKeyList(Object.keys(json));
  if (keys) out.bodyKeys = keys;
  if (typeof json.token_type === "string" && json.token_type) out.tokenType = sanitizeText(json.token_type, undefined, 32);
  out.hasAccessToken = typeof json.access_token === "string" && json.access_token !== "";
  out.hasRefreshToken = typeof json.refresh_token === "string" && json.refresh_token !== "";
  out.hasIdToken = typeof json.id_token === "string" && json.id_token !== "";
  if (typeof json.expires_in === "number" && Number.isFinite(json.expires_in)) out.expiresIn = json.expires_in;
  else if (typeof json.expires_in === "string" && json.expires_in) out.expiresIn = sanitizeText(json.expires_in, undefined, 32);
  const scope = typeof json.scope === "string" ? json.scope.trim() : "";
  out.hasScope = scope !== "";
  if (scope !== "") out.scopeCount = scope.split(/\s+/).length;
  out.hasEarliestRefreshAt = json.earliest_refresh_at !== undefined && json.earliest_refresh_at !== null;
  return out;
}

/** Safe summary of a thrown error across VendorError, EgressError, AppError, and oauth4webapi errors. */
export function summarizeError(error: unknown, secrets?: readonly string[]): Record<string, unknown> {
  if (!(error instanceof Error)) {
    return { errorName: typeof error, errorDetail: sanitizeText(String(error), secrets, 200) };
  }
  const fields = error as Error & { code?: unknown; kind?: unknown; status?: unknown; error?: unknown; cause?: unknown };
  const out: Record<string, unknown> = { errorName: error.name };
  const code = typeof fields.error === "string" && fields.error ? fields.error : typeof fields.code === "string" && fields.code ? fields.code : undefined;
  if (code) out.errorCode = sanitizeText(code, secrets, 100);
  if (typeof fields.kind === "string" && fields.kind) out.errorKind = fields.kind;
  if (typeof fields.status === "number" && Number.isFinite(fields.status)) out.httpStatus = fields.status;
  if (isObject(fields.cause) && typeof fields.cause.claim === "string" && /^[\w.:-]{1,64}$/.test(fields.cause.claim)) {
    out.failedClaim = fields.cause.claim;
  }
  if (error.message) out.errorDetail = sanitizeText(error.message, secrets, 200);
  return out;
}
