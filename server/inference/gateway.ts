import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ApiKeys } from "../api-keys.ts";
import { CredentialGuard } from "../credential-guard.ts";
import { toEgressError, EgressError, type Egress } from "../egress.ts";
import { AppError } from "../errors.ts";
import type { RequestContext } from "../http-boundary.ts";
import { answerHeaders, assertPlainEncoding, callProvider, failureOf, mediaType, providerFailure, readBounded, visibleError, type ProviderResponse } from "../provider-client.ts";
import type { Providers, ResolvedModel } from "../providers.ts";
import type { Transport } from "../transport.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { anthropicMessages } from "./anthropic-messages.ts";
import { BODY_COST, JsonWork, StreamState, WorkBudget, type Reservation, type StreamLimits } from "./budget.ts";
import { sseMessage, type Dialect, type StreamMessage, type StreamPhase } from "./core.ts";
import { busy, GatewayError, invalidParameter, invalidResponse, NO_RETRY, unsupportedParameter } from "./errors.ts";
import { isObject, JSON_LIMITS, type JsonObject } from "./json.ts";
import { openaiChat } from "./openai-chat.ts";
import { openaiResponses } from "./openai-responses.ts";
import { closeBody, isComment, readMessages, release } from "./sse.ts";

export const DIALECTS: Record<Protocol, Dialect> = { "openai-chat": openaiChat, "openai-responses": openaiResponses, "anthropic-messages": anthropicMessages };

const ROUTES: Record<string, Dialect> = { "/v1/chat/completions": openaiChat, "/v1/responses": openaiResponses, "/v1/messages": anthropicMessages };
const WRITE_BYTES = 64 * 1024;
/** Both share one wire format here; the newer one only removed request fields. */
const ANTHROPIC_VERSIONS = ["2023-06-01", "2026-10-21"];
/** Events that wait for a valid beginning, or for the end of a possible credential. */
const MAX_HELD_CHARS = 256 * 1024;
const MAX_HELD_EVENTS = 64;

export interface InferenceLimits extends StreamLimits {
  /** Requests handled at the same time, including open streams. */
  maxActive: number;
  /** Estimated memory of all requests together. See budget.ts for what is counted. */
  maxWorkBytes: number;
  maxRequestBytes: number;
  maxResponseBytes: number;
  headersTimeoutMs: number;
  idleTimeoutMs: number;
  /** Longest time a client may take no data from an open response. */
  stallTimeoutMs: number;
}

/**
 * The largest allowed request with the largest allowed answer fits into the
 * work budget, even if both have as many JSON values as allowed.
 */
export const DEFAULT_LIMITS: InferenceLimits = {
  maxActive: 128,
  maxWorkBytes: 512 * 1024 * 1024,
  maxRequestBytes: 16 * 1024 * 1024,
  maxResponseBytes: 24 * 1024 * 1024,
  ...JSON_LIMITS,
  maxEventChars: 16 * 1024 * 1024,
  maxStreamBytes: 256 * 1024 * 1024,
  maxRetainedChars: 16 * 1024 * 1024,
  maxStreamItems: 16_384,
  headersTimeoutMs: 600_000,
  idleTimeoutMs: 300_000,
  stallTimeoutMs: 300_000,
};

export interface InferenceServices {
  keys: ApiKeys;
  providers: Providers;
  egress: Egress;
}

/** The client's request after authentication and parsing. It does not change between attempts. */
export interface ClientRequest {
  dialect: Dialect;
  body: JsonObject;
  model: string;
  stream: boolean;
  headers: IncomingMessage["headers"];
  beta: boolean;
  signal: AbortSignal;
}

/**
 * An answer whose beginning is known to be valid. Nothing was sent to the
 * client yet. Whoever holds it must call close(), whether or not it was
 * delivered: only then are the provider connection and the memory given back.
 */
export type Answer = { headers: Record<string, string>; close(): Promise<void> } & ({ kind: "json"; content: Buffer } | { kind: "stream"; first: string; rest: AsyncGenerator<string> });

/**
 * Serves /v1. Clients choose a public model name; the provider, its URL and
 * its credentials come only from the stored configuration.
 */
export function createInference({ keys, providers, egress }: InferenceServices, overrides: Partial<InferenceLimits> = {}) {
  const limits = { ...DEFAULT_LIMITS, ...overrides };
  const work = new WorkBudget(limits.maxWorkBytes);
  let active = 0;

  /**
   * Everything up to the answer. The request and its parsed form are counted
   * here, once for all attempts, and not referenced after it returns.
   */
  const open = async (req: IncomingMessage, dialect: Dialect, beta: boolean, signal: AbortSignal): Promise<Answer> => {
    const reservation = work.reservation();
    const parsed = new JsonWork(limits, work, "request");
    try {
      const text = await readBody(req, limits.maxRequestBytes, (size) => {
        if (!reservation.hold(size * BODY_COST)) throw busy();
      });
      // The key may have been revoked while a slow body was still arriving.
      authenticate(keys, req);
      const body = parsed.parse(text);
      if (!body) throw new GatewayError(400, "invalid_json", "The request body is not a valid JSON object.");
      const { model, stream = null } = body;
      if (typeof model !== "string") throw invalidParameter("model", "must be a string");
      if (stream !== null && typeof stream !== "boolean") throw invalidParameter("stream", "must be a boolean");

      const resolved = providers.resolveAlias(model);
      if (!resolved) throw new GatewayError(404, "model_not_found", `The model "${model.slice(0, 128)}" does not exist or is disabled.`, { param: "model" });
      return await attempt(egress, resolved, { dialect, body, model, stream: stream === true, headers: req.headers, beta, signal }, limits, work);
    } finally {
      parsed.release();
      reservation.release();
    }
  };

  return async ({ req, res, path, search }: RequestContext, transport: Transport): Promise<void> => {
    const dialect = ROUTES[path] ?? (req.headers["anthropic-version"] === undefined ? openaiChat : anthropicMessages);
    const canceled = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) canceled.abort();
    });
    let counted = false;
    try {
      // First of all, so that a key is never evaluated on a plaintext connection.
      if (!transport.trusted) {
        throw new GatewayError(403, "insecure_transport", "API keys are accepted only over the HTTPS public URL or from this machine. A key sent over plain HTTP should be replaced.", { headers: NO_RETRY });
      }
      assertRoute(path, req, res);
      authenticate(keys, req);
      if (path === "/v1/models") return sendModels(res, providers, req, search);
      const beta = assertProtocolOptions(dialect, req, search);

      if (active >= limits.maxActive) throw busy();
      active += 1;
      counted = true;
      await deliver(res, await open(req, dialect, beta, canceled.signal), dialect, canceled.signal, limits.stallTimeoutMs);
    } catch (error) {
      if (canceled.signal.aborted || res.headersSent) return void res.destroy();
      sendFailure(res, dialect, toGatewayError(error));
    } finally {
      if (counted) active -= 1;
    }
  };
}

/**
 * One request to one provider. It either returns an answer or throws, always
 * before the client received anything, so that a later release can try another
 * provider at this point without repeating output. When it throws, the call is
 * already closed. Its errors are safe to show.
 */
export async function attempt(egress: Egress, { target, upstreamModel }: ResolvedModel, request: ClientRequest, limits: InferenceLimits, work: WorkBudget): Promise<Answer> {
  const guard = new CredentialGuard(target);
  const state = new StreamState(limits, work);
  const memory = work.reservation();
  const parsedArguments = new JsonWork(limits, work, "request");
  const giveBack = () => {
    parsedArguments.release();
    memory.release();
    state.release();
  };
  let response: ProviderResponse | null = null;
  try {
    const provider = DIALECTS[target.format];
    const { stream, signal } = request;
    const native = provider === request.dialect;
    const body = JSON.stringify(encodeBody(provider, request, upstreamModel, parsedArguments));
    parsedArguments.release();
    response = await callProvider(egress, target, {
      endpoint: provider.endpoint,
      ...(request.beta ? { search: "?beta=true" } : {}),
      body,
      stream,
      client: native ? request.headers : undefined,
      signal,
      headersTimeoutMs: limits.headersTimeoutMs,
      idleTimeoutMs: limits.idleTimeoutMs,
    });
    if (response.statusCode !== 200) throw await failureOf(response);
    const headers = answerHeaders(response, guard);
    if (!stream) {
      const content = await readAnswer(response, provider, request, guard, limits, memory, state.json);
      return { kind: "json", headers, content, close: async () => giveBack() };
    }
    const rest = relay(response, native ? nativeStream(provider, request.model, guard, state) : translatedStream(provider, request, guard, state), guard, state);
    // Waiting for the first message turns an early failure into a proper error response.
    const first = await rest.next();
    if (first.done) throw invalidResponse();
    return {
      kind: "stream",
      headers,
      first: first.value,
      rest: visibleFailures(rest, guard),
      close: async () => {
        await rest.return(undefined);
        giveBack();
      },
    };
  } catch (error) {
    if (response) await closeBody(response.body);
    giveBack();
    throw visibleError(toGatewayError(error), guard);
  }
}

function encodeBody(provider: Dialect, { dialect, body, headers, beta }: ClientRequest, upstreamModel: string, json: JsonWork): JsonObject {
  if (provider === dialect) {
    dialect.checkNative(body);
    return { ...body, model: upstreamModel };
  }
  if (headers["anthropic-beta"] !== undefined) throw unsupportedParameter("anthropic-beta");
  if (beta) throw unsupportedParameter("beta");
  return provider.encodeRequest(dialect.decodeRequest(body), upstreamModel, json);
}

async function readAnswer(response: ProviderResponse, provider: Dialect, { dialect, model, body: clientBody }: ClientRequest, guard: CredentialGuard, limits: InferenceLimits, memory: Reservation, json: JsonWork): Promise<Buffer> {
  assertPlainEncoding(response);
  const text = await readBounded(response.body, limits.maxResponseBytes, (size) => {
    if (!memory.hold(size * BODY_COST)) throw busy({ billed: true });
  });
  const body = json.parse(text);
  if (!body) throw invalidResponse();
  if (!provider.isResult(body)) {
    if (body.error !== undefined && body.error !== null) throw providerFailure(null, body.error);
    throw invalidResponse();
  }
  // A failed answer of the Responses protocol is a regular body with an error inside.
  if (provider === dialect) shapeError(body, guard);
  guard.check(provider === dialect || !isObject(body.error) ? body : { ...body, error: null });
  let answer = body;
  if (provider === dialect) renameModel(body, model);
  else answer = dialect.encodeResult(provider.decodeResult(body, json), model, clientBody, json);
  const content = Buffer.from(JSON.stringify(answer));
  // Only the finished bytes outlive this function.
  json.release();
  if (!memory.hold(content.length)) throw busy({ billed: true });
  return content;
}

/** Replaces a provider's error inside a regular answer by its safe form. */
function shapeError(holder: JsonObject, guard: CredentialGuard): boolean {
  if (holder.error === undefined || holder.error === null) return false;
  const { code, message } = visibleError(providerFailure(null, holder.error), guard);
  holder.error = { code, message };
  return true;
}

interface StreamProcessor {
  /** Returns text for the client, and whether it should wait because a credential may have begun. */
  step(message: StreamMessage): { output: string; phase: StreamPhase; hold: boolean };
  end(): string;
}

function nativeStream(dialect: Dialect, model: string, guard: CredentialGuard, state: StreamState): StreamProcessor {
  const monitor = dialect.createMonitor(state);
  return {
    step(message) {
      const value = state.json.parse(message.data);
      const phase = monitor.step(message, value);
      const renamed = value !== null && renameModel(value, model);
      const shaped = isObject(value?.response) && shapeError(value.response, guard);
      const data = renamed || shaped ? JSON.stringify(value) : message.data;
      const hold = guard.inspect(message.event, data, value);
      return { output: sseMessage(data, message.event ?? undefined), phase, hold };
    },
    end: () => monitor.end(),
  };
}

function translatedStream(provider: Dialect, { dialect, model, body }: ClientRequest, guard: CredentialGuard, state: StreamState): StreamProcessor {
  const decoder = provider.createDecoder(state);
  const encode = dialect.createEncoder(model, body, state);
  let started = false;
  return {
    step(message) {
      const value = state.json.parse(message.data);
      const events = decoder.step(message, value);
      const hold = guard.inspect(null, "", value);
      started ||= events.length > 0;
      return { output: events.map(encode).join(""), phase: events.at(-1)?.type === "finish" ? "done" : started ? "open" : "waiting", hold };
    },
    end: () => decoder.end().map(encode).join(""),
  };
}

async function* relay(response: ProviderResponse, processor: StreamProcessor, guard: CredentialGuard, state: StreamState): AsyncGenerator<string> {
  let complete = false;
  try {
    assertPlainEncoding(response);
    if (mediaType(response) !== "text/event-stream") throw invalidResponse("The provider did not answer with an event stream.");
    let started = false;
    let held = "";
    let waiting = 0;
    for await (const item of readMessages(response.body, state)) {
      if (isComment(item)) {
        if (started && held === "") yield ":\n\n";
        continue;
      }
      const { output, phase, hold } = processor.step(item);
      state.json.release();
      held += output;
      waiting += 1;
      if (phase === "waiting") {
        // Heartbeats and unknown events are kept for the answer, but do not start it.
        if (held.length > MAX_HELD_CHARS) throw invalidResponse("The provider sent no answer after its first events.");
        state.hold(held.length);
        continue;
      }
      if (hold && phase === "open" && held.length <= MAX_HELD_CHARS && waiting <= MAX_HELD_EVENTS) {
        state.hold(held.length);
        continue;
      }
      guard.settle();
      waiting = 0;
      complete = phase === "done";
      if (held) {
        started = true;
        const text = held;
        held = "";
        yield text;
      }
      state.hold(0);
      if (complete) return;
    }
    const last = processor.end();
    guard.settle();
    complete = true;
    yield held + last;
  } finally {
    await release(response.body, complete);
  }
}

/** Errors after the first message carry provider texts as well. */
async function* visibleFailures(source: AsyncGenerator<string>, guard: CredentialGuard): AsyncGenerator<string> {
  try {
    yield* source;
  } catch (error) {
    throw visibleError(toGatewayError(error), guard);
  }
}

async function deliver(res: ServerResponse, answer: Answer, dialect: Dialect, signal: AbortSignal, stallTimeoutMs: number): Promise<void> {
  const patience = () => ({ signal: AbortSignal.any([signal, AbortSignal.timeout(stallTimeoutMs)]) });
  const write = async (chunk: string | Buffer) => {
    if (!res.write(chunk)) await once(res, "drain", patience());
  };
  /** The last bytes also have to be taken in time, or the slot would stay occupied. */
  const end = async () => {
    const closed = once(res, "close", patience());
    res.end();
    await closed;
  };
  try {
    signal.throwIfAborted();
    if (answer.kind === "json") {
      const { content } = answer;
      res.writeHead(200, { ...answer.headers, "Content-Type": "application/json; charset=utf-8", "Content-Length": content.length });
      // In parts, so that a slow client shows progress. A stall ends in the caller, which closes the connection.
      for (let at = 0; at < content.length; at += WRITE_BYTES) await write(content.subarray(at, at + WRITE_BYTES));
      return await end();
    }
    res.writeHead(200, { ...answer.headers, "Content-Type": "text/event-stream; charset=utf-8", "X-Accel-Buffering": "no" });
    try {
      await write(answer.first);
      for await (const text of answer.rest) await write(text);
    } catch (error) {
      if (signal.aborted || res.writableNeedDrain) return void res.destroy();
      // The status is already sent. An error event is the only honest ending.
      res.write(dialect.streamError(toGatewayError(error)));
    }
    await answer.close();
    await end();
  } finally {
    await answer.close();
  }
}

/** Replaces the provider's model name wherever these protocols place it. */
function renameModel(value: JsonObject, model: string): boolean {
  let changed = false;
  for (const holder of [value, value.response, value.message]) {
    if (isObject(holder) && typeof holder.model === "string") {
      holder.model = model;
      changed = true;
    }
  }
  return changed;
}

function assertRoute(path: string, req: IncomingMessage, res: ServerResponse): void {
  const method = path === "/v1/models" ? "GET" : path in ROUTES ? "POST" : null;
  if (!method) throw new GatewayError(404, "not_found", "This endpoint is not available on ting-router.");
  if (req.method === method) return;
  res.setHeader("Allow", method);
  throw new GatewayError(405, "method_not_allowed", `Use ${method} for this endpoint.`);
}

/**
 * Accepts a Bearer token or X-API-Key. Two different credentials are ambiguous
 * and refused. So is a repeated header: Node keeps only the first Authorization
 * in req.headers, while a proxy in front may have looked at another one.
 */
function authenticate(keys: ApiKeys, req: IncomingMessage): void {
  const names = req.rawHeaders.filter((_, index) => index % 2 === 0).map((name) => name.toLowerCase());
  if (["authorization", "x-api-key"].some((name) => names.indexOf(name) !== names.lastIndexOf(name))) {
    throw new GatewayError(401, "invalid_api_key", "Authorization or X-API-Key is present more than once. Send one credential.");
  }
  const { authorization, "x-api-key": header } = req.headers;
  const bearer = authorization === undefined ? undefined : (/^Bearer +(\S+)$/i.exec(authorization)?.[1] ?? "");
  const presented = [...new Set([bearer, header].filter((value) => value !== undefined))];
  const [secret] = presented;
  if (presented.length !== 1 || typeof secret !== "string" || secret === "" || keys.authenticate(secret) === null) {
    const message = presented.length > 1 ? "Authorization and X-API-Key contain different credentials. Send one." : "The API key is missing, unknown, disabled or revoked.";
    throw new GatewayError(401, "invalid_api_key", message);
  }
}

/** Returns whether the client asked for the Anthropic beta variant. */
function assertProtocolOptions(dialect: Dialect, req: IncomingMessage, search: string): boolean {
  const beta = dialect === anthropicMessages && search === "?beta=true";
  if (search !== "" && !beta) throw invalidParameter("query", "contains parameters that this endpoint does not support");
  if (dialect === anthropicMessages && !ANTHROPIC_VERSIONS.includes(String(req.headers["anthropic-version"]))) {
    throw invalidParameter("anthropic-version", `header must be ${ANTHROPIC_VERSIONS.join(" or ")}`);
  }
  const encoding = req.headers["content-encoding"];
  if (req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json" || (encoding !== undefined && encoding !== "identity")) {
    throw new GatewayError(415, "unsupported_media_type", "Send uncompressed application/json.");
  }
  return beta;
}

async function readBody(req: IncomingMessage, limit: number, onSize: (size: number) => void): Promise<string> {
  const tooLarge = () => new GatewayError(413, "request_too_large", `The request body is larger than ${limit} bytes.`);
  if (Number(req.headers["content-length"] ?? 0) > limit) throw tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  // Keep the socket usable after an early exit so the error can be delivered.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += (chunk as Buffer).length;
    if (size > limit) throw tooLarge();
    onSize(size);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendModels(res: ServerResponse, providers: Providers, req: IncomingMessage, search: string): void {
  const models = providers.publicModels();
  const send = (body: unknown) => void res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(body));
  if (req.headers["anthropic-version"] === undefined) {
    if (search !== "") throw invalidParameter("query", "contains parameters that this endpoint does not support");
    return send({
      object: "list",
      data: models.map(({ alias, createdAt }) => ({ id: alias, object: "model", created: Math.floor(createdAt / 1000), owned_by: "ting-router" })),
    });
  }
  const query = new URLSearchParams(search);
  const known = [...query.keys()];
  if (known.some((name) => name !== "limit" && name !== "after_id") || new Set(known).size !== known.length) {
    throw invalidParameter("query", "may contain only limit and after_id");
  }
  const limit = Number(query.get("limit") ?? 1_000);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1_000) throw invalidParameter("limit", "must be an integer from 1 to 1000");
  const after = query.get("after_id");
  const start = after === null ? 0 : models.findIndex(({ alias }) => alias === after) + 1;
  if (after !== null && start === 0) throw invalidParameter("after_id", "is not a known model");
  const page = models.slice(start, start + limit);
  send({
    data: page.map(({ alias, createdAt }) => ({ type: "model", id: alias, display_name: alias, created_at: new Date(createdAt).toISOString() })),
    has_more: start + limit < models.length,
    first_id: page[0]?.alias ?? null,
    last_id: page.at(-1)?.alias ?? null,
  });
}

const TRANSPORT_CODES = new Set(["timeout", "connect_timeout", "connect_failed", "connection_failed", "dns_failed", "tls_failed", "proxy_failed"]);

function toGatewayError(error: unknown): GatewayError {
  if (error instanceof GatewayError) return error;
  if (error instanceof AppError && error.status === 400) return new GatewayError(400, error.code, error.message);
  const { code, message } = error instanceof AppError || error instanceof EgressError ? error : unexpected(error);
  if (TRANSPORT_CODES.has(code)) return new GatewayError(code.endsWith("timeout") ? 504 : 502, code, message);
  // Configuration problems are for the administrator; the console shows the details.
  return new GatewayError(503, "provider_unavailable", "The provider of this model is not usable at the moment. Ask the administrator to check it.", { headers: NO_RETRY });
}

function unexpected(error: unknown): EgressError {
  if (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name)) return toEgressError(error);
  console.error("inference failed:", error instanceof Error ? error.name : "unknown error");
  return new EgressError("internal_error", "Internal error.");
}

function sendFailure(res: ServerResponse, dialect: Dialect, error: GatewayError): void {
  // The rest of an unread body is not worth receiving.
  if (!res.req.complete) res.setHeader("Connection", "close");
  res.writeHead(error.status, { ...error.headers, "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(dialect.errorBody(error)));
}
