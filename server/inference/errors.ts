/** The only detail passed on. Other fields of a provider's error, and their names, stay here. */
export interface ErrorDetails {
  error_code: string;
}

/**
 * What a Combo does after a failure that happened before the client received
 * anything. The default is "terminal", so that a new kind of error is never
 * repeated elsewhere by accident.
 *
 * - terminal: the client's input, a refusal by policy or for lack of permission,
 *   a cancellation, or a limit of this server. Another provider must not be asked.
 * - transient: the provider is overloaded or could not be reached.
 * - candidate: only this provider or its configuration cannot serve the request.
 */
export type FailureKind = "terminal" | "transient" | "candidate";

/** Kinds of errors that a provider reports, for records. The codes of this server's own errors are fixed already. */
export type ProviderCategory =
  | "provider_auth_failed" | "provider_error" | "provider_not_found" | "provider_overloaded" | "provider_policy_refusal" | "provider_quota_exhausted" | "provider_rate_limited" | "provider_request_rejected" | "provider_request_too_large"
  | "provider_server_error" | "provider_timeout";

interface ErrorOptions {
  param?: string | null;
  headers?: Record<string, string>;
  details?: ErrorDetails | null;
  untrusted?: boolean;
  refused?: boolean;
  kind?: FailureKind;
  /** Required for a code that a provider chose. */
  category?: string;
}

/**
 * A failure in protocol-neutral form. Each dialect renders it in its own
 * envelope. The message is shown to the client and must not contain secrets.
 */
export class GatewayError extends Error {
  override name = "GatewayError";
  readonly status: number;
  readonly code: string;
  readonly param: string | null;
  /** Response headers such as Retry-After. */
  readonly headers: Record<string, string>;
  /** The machine-readable "details" object of the Anthropic protocol. */
  readonly details: ErrorDetails | null;
  /** The texts come from a provider. Show them only through visibleError(). */
  readonly untrusted: boolean;
  /** A provider refuses by policy, permission or billing. No other one is asked to get around that. */
  readonly refused: boolean;
  readonly kind: FailureKind;
  /** For records: the code, or its fixed category if the code comes from a provider. The client gets the code. */
  readonly category: string;

  constructor(status: number, code: string, message: string, { param = null, headers = {}, details = null, untrusted = false, refused = false, kind = "terminal", category }: ErrorOptions = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.param = param;
    this.headers = headers;
    this.details = details;
    this.untrusted = untrusted;
    this.refused = refused;
    this.kind = kind;
    this.category = category ?? code;
  }
}

/** Both SDK families honor this header. For failures that a repeated, possibly billed, attempt cannot fix. */
export const NO_RETRY = { "x-should-retry": "false" };

export function invalidParameter(param: string, problem: string): GatewayError {
  return new GatewayError(400, "invalid_parameter", `"${param}" ${problem}.`, { param });
}

export function unsupportedParameter(param: string): GatewayError {
  return new GatewayError(400, "unsupported_parameter", `"${param}" has a value that ting-router cannot pass to the provider of this model without changing its meaning.`, { param, kind: "candidate" });
}

/** The value is valid in the client's protocol, but not for this provider. */
export function invalidForProvider(param: string, problem: string): GatewayError {
  return new GatewayError(400, "invalid_parameter", `"${param}" ${problem}.`, { param, kind: "candidate" });
}

/** Input that is sound in the client's protocol, as was checked before, but that this provider cannot get, or refuses in its translated form. */
export function asCandidateProblem(error: unknown): unknown {
  if (!(error instanceof GatewayError) || error.status !== 400 || error.kind !== "terminal") return error;
  const { status, code, message, param, headers, details, untrusted, refused, category } = error;
  return new GatewayError(status, code, message, { param, headers, details, untrusted, refused, category, kind: "candidate" });
}

export function accountBound(param: string): GatewayError {
  return new GatewayError(400, "account_bound_input", `"${param}" can be used only by the provider account that issued it, and a Combo does not know which one that was. Continue with the direct model that the data came from, or leave it out.`, { param });
}

export function mcpRequired(mcpUrl: string, missing: readonly string[]): GatewayError {
  const list = missing.join(", ");
  return new GatewayError(
    400,
    "ting_router_mcp_required",
    `This Combo requires the built-in ting-router MCP server (${mcpUrl}) exposing ${list}. Register ${mcpUrl} with your client API key (Bearer token), or disable strictMcpCheck on the modifier profile.`,
    { param: "tools", headers: NO_RETRY, details: { error_code: "ting_router_mcp_required" } },
  );
}

export function unsupportedOutput(what: string): GatewayError {
  // Field names and types can be chosen by the provider, so only short, plain ones are repeated.
  const shown = /^[\w .[\]/-]{1,100}$/.test(what) ? `"${what}"` : "content of an unknown kind";
  return new GatewayError(502, "unsupported_provider_output", `The provider returned ${shown}, which cannot be expressed in the protocol of this request.`, { headers: NO_RETRY, untrusted: true, kind: "candidate" });
}

export function invalidResponse(message = "The provider sent a response that does not follow its protocol."): GatewayError {
  return new GatewayError(502, "provider_invalid_response", message, { headers: NO_RETRY, kind: "candidate" });
}

/** Somebody stopped the answer in the provider account. It is not started again elsewhere. */
export function canceledByProvider(): GatewayError {
  return new GatewayError(502, "provider_canceled", "The answer was canceled at the provider.", { headers: NO_RETRY });
}

export function responseTooLarge(what = "response"): GatewayError {
  return new GatewayError(502, "provider_response_too_large", `The provider's ${what} is larger than this server accepts.`, { headers: NO_RETRY });
}

export function requestTooLarge(limit: number): GatewayError {
  return new GatewayError(413, "request_too_large", `The request body is larger than ${limit} bytes.`);
}

/** Not repeated: the same request can never fit. */
export function requestTooComplex(values: number, depth: number): GatewayError {
  return new GatewayError(413, "request_too_complex", `The request body or a tool call in it has more than ${values} JSON values or ${depth} levels.`);
}

/** The shared memory budget is used up. After a provider call, a repetition would be billed again. */
export function busy({ billed = false } = {}): GatewayError {
  return new GatewayError(503, "server_busy", "Too many requests are in progress. Try again shortly.", { headers: { "retry-after": "1", ...(billed ? NO_RETRY : {}) } });
}

export function credentialEcho(): GatewayError {
  return new GatewayError(502, "provider_credential_echo", "The provider repeated a credential of this server in its answer, so the answer was withheld.", { headers: NO_RETRY });
}

export function incompleteStream(): GatewayError {
  return new GatewayError(502, "provider_stream_incomplete", "The provider ended the stream before the answer was complete.", { kind: "transient" });
}

/** Configuration problems are for the administrator; the console shows the details. */
export function providerUnavailable(kind: FailureKind = "candidate"): GatewayError {
  return new GatewayError(503, "provider_unavailable", "The provider of this model is not usable at the moment. Ask the administrator to check it.", { headers: NO_RETRY, kind });
}

export function unknownKey(): GatewayError {
  return new GatewayError(401, "invalid_api_key", "The API key is missing, unknown, disabled or revoked.");
}

export function unknownModel(model: string): GatewayError {
  return new GatewayError(404, "model_not_found", `The model "${model.slice(0, 128)}" does not exist or is disabled.`, { param: "model" });
}
