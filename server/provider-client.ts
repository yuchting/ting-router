import type { IncomingHttpHeaders } from "node:http";
import type { Readable } from "node:stream";
import type { Dispatcher } from "undici";
import type { CredentialGuard } from "./credential-guard.ts";
import { toEgressError, type Egress } from "./egress.ts";
import { GatewayError, invalidResponse, NO_RETRY, responseTooLarge } from "./inference/errors.ts";
import { assertJsonLimits, isObject, parseJsonObject } from "./inference/json.ts";
import { closeBody } from "./inference/sse.ts";
import { outboundHeaders } from "./outbound-headers.ts";
import type { ProviderTarget } from "./providers.ts";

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

/** Every request with a provider credential is made here. The URL is always below the configured base URL. */
export async function callProvider(egress: Egress, target: ProviderTarget, call: ProviderCall): Promise<ProviderResponse> {
  const { endpoint, search, body, stream = false, client, signal, headersTimeoutMs, idleTimeoutMs } = call;
  const response = await egress.request({
    url: { ...target.baseUrl, href: target.baseUrl.href + endpoint, ...(search ? { search } : {}) },
    method: body === undefined ? "GET" : "POST",
    headers: outboundHeaders(target, { ...(client ? { client } : {}), body: body !== undefined, stream }),
    ...(body === undefined ? {} : { body }),
    signal,
    ...(headersTimeoutMs === undefined ? {} : { headersTimeoutMs }),
    ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
  });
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
  invalid_request_error: 400, not_found_error: 404, request_too_large: 413, rate_limit_error: 429, rate_limit_exceeded: 429, overloaded_error: 529, timeout_error: 504,
};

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
  return new GatewayError(status ?? known ?? 502, code, message, { param, headers, details: detail === null ? null : { error_code: detail }, untrusted: true });
}

/** Describes a response that is not a success. Consumes the body. */
export async function failureOf(response: ProviderResponse): Promise<GatewayError> {
  const { statusCode: status, body } = response;
  if (status >= 300 && status < 400) {
    await closeBody(body);
    return new GatewayError(502, "provider_redirect", "The provider answered with a redirect, which is never followed. Check the configured base URL.", { headers: NO_RETRY });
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
  const valid = status >= 400 && status <= 599 ? status : 502;
  const detail = content?.error ?? (typeof content?.message === "string" ? content : null);
  if (detail === null) return new GatewayError(valid, "provider_error", `The provider answered with status ${status}.`, { headers: passedHeaders(response), untrusted: true });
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
  });
}
