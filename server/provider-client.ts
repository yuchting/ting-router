import type { IncomingHttpHeaders } from "node:http";
import type { Readable } from "node:stream";
import type { Dispatcher } from "undici";
import type { CredentialGuard } from "./credential-guard.ts";
import { toEgressError, type Egress, type EgressRequest } from "./egress.ts";
import { AppError } from "./errors.ts";
import { GatewayError, invalidResponse, NO_RETRY, responseTooLarge, type FailureKind, type ProviderCategory } from "./inference/errors.ts";
import { assertJsonLimits, isObject, parseJsonObject, type JsonObject } from "./inference/json.ts";
import { closeBody } from "./inference/sse.ts";
import { headerRecord, resolveHeaders, type ResolvedHeader } from "./outbound-headers.ts";
import type { ProviderTarget } from "./providers.ts";
import { endpointUrl } from "./upstream-url.ts";

const MAX_ERROR_BYTES = 64 * 1024;
const MAX_MESSAGE = 500;
const RESPONSE_HEADERS = ["retry-after", "retry-after-ms", "request-id", "x-request-id"];

export interface ProviderCall {
  /** An endpoint of a dialect, never client input. */
  endpoint: string;
  search?: string;
  /** Sent as a POST when present. */
  body?: string;
  stream?: boolean;
  /** Headers of a client that speaks the provider's own protocol. */
  client?: IncomingHttpHeaders | undefined;
  signal: AbortSignal;
  headersTimeoutMs?: number;
  idleTimeoutMs?: number;
}

export type ProviderResponse = Dispatcher.ResponseData;

/**
 * A call with everything decided. It is frozen and copied from the target and
 * the client, so what is found out about it is true of what is sent. It contains
 * the credential: never serialize it or put it in a log.
 */
export interface PreparedCall {
  readonly target: Readonly<Pick<ProviderTarget, "id" | "account" | "connectionId">>;
  readonly request: Readonly<EgressRequest>;
  /** Those of the request, with their origin. */
  readonly headers: readonly Readonly<ResolvedHeader>[];
}

export function prepareCall({ id, account, connectionId, ...target }: ProviderTarget, call: ProviderCall): PreparedCall {
  // Nothing is sent without the credential that belongs to it.
  if (account && (account.version === undefined || target.apiKey === null)) throw new AppError(503, "account_not_ready", "The account of this provider is not ready.");
  const { endpoint, search, body, stream = false, client, signal, headersTimeoutMs, idleTimeoutMs } = call;
  const headers = resolveHeaders(target, { ...(client ? { client } : {}), body: body !== undefined, stream });
  return Object.freeze({
    target: Object.freeze({ id, ...(account ? { account: Object.freeze({ ...account }) } : {}), ...(connectionId === undefined ? {} : { connectionId }) }),
    request: Object.freeze({
      url: Object.freeze(endpointUrl(target.baseUrl, endpoint, search)),
      method: body === undefined ? "GET" : "POST",
      headers: Object.freeze(headerRecord(headers)),
      ...(body === undefined ? {} : { body }),
      signal,
      ...(headersTimeoutMs === undefined ? {} : { headersTimeoutMs }),
      ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
    }),
    headers: Object.freeze(headers.map((header) => Object.freeze(header))),
  });
}

/** Every request with a provider credential is made here or in sendCall(). The URL is always below the configured base URL. */
export async function callProvider(egress: Egress, target: ProviderTarget, call: ProviderCall): Promise<ProviderResponse> {
  return sendCall(egress, prepareCall(target, call));
}

export async function sendCall(egress: Egress, { request }: PreparedCall): Promise<ProviderResponse> {
  const response = await egress.request(request);
  // Without a listener, a connection error after the headers would end the process.
  response.body.on("error", () => undefined);
  return response;
}

export function mediaType(response: ProviderResponse): string {
  return String(response.headers["content-type"] ?? "").split(";", 1)[0]!.trim().toLowerCase();
}

export function assertPlainEncoding(response: ProviderResponse): void {
  const encoding = response.headers["content-encoding"];
  if (encoding !== undefined && encoding !== "identity") throw invalidResponse("The provider compressed its response although this was not requested.");
}

/** Reads a complete body of limited size and closes the connection when it is larger. onSize can throw to stop earlier. */
export async function readBounded(body: Readable, limit: number, onSize: (size: number) => void = () => undefined): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of body) {
      size += (chunk as Buffer).length;
      if (size > limit) throw responseTooLarge();
      onSize(size);
      chunks.push(chunk as Buffer);
    }
  } catch (error) {
    throw error instanceof GatewayError ? error : toEgressError(error);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const STATUS_BY_CODE: Record<string, number> = {
  invalid_request_error: 400, not_found_error: 404, request_too_large: 413, rate_limit_error: 429, rate_limit_exceeded: 429, insufficient_quota: 429, overloaded_error: 529, timeout_error: 504,
};

/** Other statuses mean that the request itself, or this server's access, was refused. */
const TRANSIENT_STATUS: ReadonlySet<unknown> = new Set([408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529]);
/** Refusals by policy, permission or billing. They count whatever the status is. */
const REFUSALS: ReadonlySet<unknown> = new Set([
  "authentication_error", "permission_error", "permission_denied", "insufficient_permissions", "invalid_api_key", "billing_error", "insufficient_quota", "subscription_sharing_usage_limit_exceeded",
  "content_policy_violation", "content_filter", "image_content_policy_violation", "policy_violation", "cyber_policy", "invalid_prompt", "safety_error",
]);
/** The same for the detail that Anthropic adds to an error whose type is that of a temporary one. */
const REFUSAL_DETAILS: ReadonlySet<unknown> = new Set(["enforced_spend_limit_reached"]);
/** Errors inside a body or stream have no status of their own. An unknown label is not taken for a temporary problem. */
const TRANSIENT_LABELS: ReadonlySet<unknown> = new Set([
  "rate_limit_error", "rate_limit_exceeded", "overloaded_error", "overloaded", "timeout_error", "timeout", "api_error", "server_error", "internal_error", "internal_server_error", "service_unavailable", "slow_down",
  "subscription_sharing_usage_unavailable", "subscription_sharing_user_unavailable",
]);
const REQUEST_LABELS: ReadonlySet<unknown> = new Set(["invalid_request_error", "not_found_error", "request_too_large", "model_not_found", "context_length_exceeded"]);

/** Judges the provider's own words, which are never shown because of this. */
function isRefusal({ type, code, details }: JsonObject): boolean {
  return REFUSALS.has(type) || REFUSALS.has(code) || (isObject(details) && REFUSAL_DETAILS.has(details.error_code));
}

function failureKind(status: number | null, error: JsonObject): FailureKind {
  if (isRefusal(error)) return "terminal";
  const labels = [error.type, error.code];
  if (status !== null) return TRANSIENT_STATUS.has(status) ? "transient" : "terminal";
  if (labels.some((label) => REQUEST_LABELS.has(label))) return "terminal";
  if (labels.some((label) => TRANSIENT_LABELS.has(label) || TRANSIENT_STATUS.has(label))) return "transient";
  // An error without any label says nothing about the request.
  return labels.every((label) => label === undefined || label === null || label === "error") ? "transient" : "terminal";
}

const QUOTA_LABELS: ReadonlySet<unknown> = new Set(["insufficient_quota", "billing_error", "enforced_spend_limit_reached", "subscription_sharing_usage_limit_exceeded"]);
const ACCESS_LABELS: ReadonlySet<unknown> = new Set(["authentication_error", "permission_error", "permission_denied", "insufficient_permissions", "invalid_api_key"]);

/** What records say about a provider's error. The provider's own label can be any text, so it only selects one of these. */
function categoryOf(status: number | null, error: JsonObject): ProviderCategory {
  const labels = [error.type, error.code, isObject(error.details) ? error.details.error_code : null];
  const has = (...names: string[]) => labels.some((label) => names.includes(label as string));
  if (labels.some((label) => QUOTA_LABELS.has(label))) return "provider_quota_exhausted";
  if (labels.some((label) => ACCESS_LABELS.has(label))) return "provider_auth_failed";
  if (isRefusal(error)) return "provider_policy_refusal";
  if (has("rate_limit_error", "rate_limit_exceeded", "slow_down")) return "provider_rate_limited";
  if (has("overloaded_error", "overloaded")) return "provider_overloaded";
  if (has("timeout_error", "timeout")) return "provider_timeout";
  if (has("context_length_exceeded", "request_too_large")) return "provider_request_too_large";
  if (has("not_found_error", "model_not_found")) return "provider_not_found";
  switch (status) {
    case 404: return "provider_not_found";
    case 408: case 504: return "provider_timeout";
    case 413: return "provider_request_too_large";
    case 429: return "provider_rate_limited";
    case 529: return "provider_overloaded";
  }
  if (has("invalid_request_error") || (status !== null && status >= 400 && status < 500)) return "provider_request_rejected";
  if (status !== null || has("api_error", "server_error", "internal_error", "internal_server_error", "service_unavailable")) return "provider_server_error";
  return "provider_error";
}

/**
 * An error object from a provider body or stream. Pass null when no HTTP
 * status describes it. Only a message, a code, a parameter name and the known
 * detail are taken over; other fields and their names are ignored. The texts
 * are still raw: show them only through visibleError().
 */
export function providerFailure(status: number | null, value: unknown, headers: Record<string, string> = {}): GatewayError {
  const error = isObject(value) ? value : { message: value };
  const label = (candidate: unknown) => (typeof candidate === "string" && /^[\w.-]{1,64}$/.test(candidate) ? candidate : null);
  const code = label(error.code) ?? label(error.type) ?? "provider_error";
  const known = [error.type, error.code].map((name) => (typeof name === "string" && Object.hasOwn(STATUS_BY_CODE, name) ? STATUS_BY_CODE[name] : undefined)).find((candidate) => candidate !== undefined);
  const message = typeof error.message === "string" && error.message !== "" ? error.message.replace(/\p{Cc}+/gu, " ") : "The provider reported an error without details.";
  const detail = isObject(error.details) ? label(error.details.error_code) : null;
  const param = typeof error.param === "string" && /^[\w.[\]-]{1,200}$/.test(error.param) ? error.param : null;
  return new GatewayError(status ?? known ?? 502, code, message, { param, headers: isRefusal(error) ? { ...headers, ...NO_RETRY } : headers, details: detail === null ? null : { error_code: detail }, untrusted: true, refused: isRefusal(error), kind: failureKind(status, error), category: categoryOf(status, error) });
}

/**
 * Describes a response that is not a success. Consumes the body. "observe" gets
 * the same parsed body, if there is a valid one: a provider can bill, and
 * report, a request that failed. It must not keep or change it.
 */
export async function failureOf(response: ProviderResponse, observe: (body: JsonObject) => void = () => undefined): Promise<GatewayError> {
  const { statusCode: status, body } = response;
  if (status >= 300 && status < 400) {
    await closeBody(body);
    return new GatewayError(502, "provider_redirect", "The provider answered with a redirect, which is never followed. Check the configured base URL.", { headers: NO_RETRY, kind: "candidate" });
  }
  if (status === 401 || status === 403 || status === 407) {
    await closeBody(body);
    return new GatewayError(502, "provider_auth_failed", `The provider refused the configured credential or its permissions (status ${status}).`, { headers: NO_RETRY });
  }
  let content = null;
  try {
    assertPlainEncoding(response);
    const text = await readBounded(body, MAX_ERROR_BYTES);
    // At most 64 KiB, and only strings of limited length outlive this function.
    assertJsonLimits(text);
    content = parseJsonObject(text);
  } catch {
    await closeBody(body);
  }
  if (content) observe(content);
  const valid = status >= 400 && status <= 599 ? status : 502;
  const detail = content?.error ?? (typeof content?.message === "string" ? content : null);
  if (detail === null) return new GatewayError(valid, "provider_error", `The provider answered with status ${status}.`, { headers: passedHeaders(response), untrusted: true, kind: failureKind(valid, {}), category: categoryOf(valid, {}) });
  return providerFailure(valid, detail, passedHeaders(response));
}

/** The few response headers that clients use. Raw until safeHeaders() or visibleError(). */
function passedHeaders(response: ProviderResponse): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of RESPONSE_HEADERS) {
    const value = response.headers[name];
    if (typeof value === "string" && /^[\x20-\x7e]{1,200}$/.test(value)) headers[name] = value;
  }
  return headers;
}

/** A delay of a few digits. That a header value such as "1" equals it is a coincidence. */
const DELAY = /^\d{1,7}$/;

/** A header that contains a credential is left out: a cleaned ID or delay would be of no use. */
function safeHeaders(headers: Record<string, string>, guard: CredentialGuard): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([name, value]) => !RESPONSE_HEADERS.includes(name) || (name.startsWith("retry-after") && DELAY.test(value)) || !guard.reveals(value)));
}

/** Headers of a successful response that the client may see. */
export function answerHeaders(response: ProviderResponse, guard: CredentialGuard): Record<string, string> {
  return safeHeaders(passedHeaders(response), guard);
}

/** The form in which a failure may leave this server. Texts are cleaned before they are shortened. */
export function visibleError(error: GatewayError, guard: CredentialGuard): GatewayError {
  if (!error.untrusted) return error;
  const intact = (text: string) => guard.clean(text) === text;
  return new GatewayError(error.status, intact(error.code) ? error.code : "provider_error", guard.clean(error.message).slice(0, MAX_MESSAGE), {
    param: error.param !== null && intact(error.param) ? error.param : null,
    headers: safeHeaders(error.headers, guard),
    details: error.details && intact(error.details.error_code) ? error.details : null,
    refused: error.refused,
    kind: error.kind,
    category: error.category,
  });
}
