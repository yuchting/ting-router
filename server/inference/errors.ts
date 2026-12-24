/** The only detail passed on. Other fields of a provider's error, and their names, stay here. */
export interface ErrorDetails {
  error_code: string;
}

interface ErrorOptions {
  param?: string | null;
  headers?: Record<string, string>;
  details?: ErrorDetails | null;
  untrusted?: boolean;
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

  constructor(status: number, code: string, message: string, { param = null, headers = {}, details = null, untrusted = false }: ErrorOptions = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.param = param;
    this.headers = headers;
    this.details = details;
    this.untrusted = untrusted;
  }
}

/** Both SDK families honor this header. For failures that a repeated, possibly billed, attempt cannot fix. */
export const NO_RETRY = { "x-should-retry": "false" };

export function invalidParameter(param: string, problem: string): GatewayError {
  return new GatewayError(400, "invalid_parameter", `"${param}" ${problem}.`, { param });
}

export function unsupportedParameter(param: string): GatewayError {
  return new GatewayError(400, "unsupported_parameter", `"${param}" has a value that ting-router cannot pass to the provider of this model without changing its meaning.`, { param });
}

export function unsupportedOutput(what: string): GatewayError {
  // Field names and types can be chosen by the provider, so only short, plain ones are repeated.
  const shown = /^[\w .[\]/-]{1,100}$/.test(what) ? `"${what}"` : "content of an unknown kind";
  return new GatewayError(502, "unsupported_provider_output", `The provider returned ${shown}, which cannot be expressed in the protocol of this request.`, { headers: NO_RETRY, untrusted: true });
}

export function invalidResponse(message = "The provider sent a response that does not follow its protocol."): GatewayError {
  return new GatewayError(502, "provider_invalid_response", message, { headers: NO_RETRY });
}

export function responseTooLarge(what = "response"): GatewayError {
  return new GatewayError(502, "provider_response_too_large", `The provider's ${what} is larger than this server accepts.`, { headers: NO_RETRY });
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
  return new GatewayError(502, "provider_stream_incomplete", "The provider ended the stream before the answer was complete.");
}
