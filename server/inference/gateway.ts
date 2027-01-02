import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Accounts } from "../accounts/accounts.ts";
import type { ApiKeys } from "../api-keys.ts";
import type { CcrStore } from "../ccr-store.ts";
import type { ComboRoute, Combos } from "../combos.ts";
import type { ContextAccess } from "../context-access.ts";
import type { PrefixLedgerBackend } from "../prefix-ledger.ts";
import type { HeadroomSidecarService } from "../../shared/sidecar-types.ts";
import { CredentialGuard } from "../credential-guard.ts";
import { toEgressError, EgressError, type Egress } from "../egress.ts";
import { AppError } from "../errors.ts";
import type { RequestContext } from "../http-boundary.ts";
import { AVAILABLE_RULES, runRules, Sidecars, type Rule, type RuleAudit } from "../modifier-rules.ts";
import { detectMcpTools, hasDeclaredTools, requiredMcpTools } from "../mcp/presence.ts";
import { answerHeaders, assertPlainEncoding, callProvider, failureOf, mediaType, prepareCall, providerFailure, readBounded, sendCall, visibleError, type PreparedCall, type ProviderResponse } from "../provider-client.ts";
import type { Providers, ResolvedModel } from "../providers.ts";
import type { PackSource } from "../rule-contract.ts";
import type { SecretStore } from "../secret-store.ts";
import type { SessionBindings } from "../session-bindings.ts";
import type { Transport } from "../transport.ts";
import type { ApiKey } from "../../shared/api-types.ts";
import { isUpstreamModel, type Protocol } from "../../shared/provider-types.ts";
import { anthropicMessages, checkCacheMarkers, hasClaudeCache, lacksSignedThinking, stripUnsignedThinkingBlocks } from "./anthropic-messages.ts";
import { bestEffort, TARGETS, type Target } from "./best-effort.ts";
import { BODY_COST, JsonWork, StreamState, WorkBudget, type Reservation, type StreamLimits } from "./budget.ts";
import { accountReference } from "./account-state.ts";
import { collectResponse, planBody } from "./chatgpt-plan.ts";
import { claudeOAuthBody, stableOAuthSessionId } from "./claude-oauth.ts";
import { tryInOrder, type ComboLimits } from "./combo.ts";
import { Continuity, type Passage, type Prepared } from "./continuity.ts";
import { errorIn, sseMessage, type CoreEvent, type CoreRequest, type CoreResult, type Dialect, type EncodeOptions, type Ending, type StreamMessage, type StreamPhase } from "./core.ts";
import { findSession, type DownstreamSession } from "./downstream-session.ts";
import { accountBound, asCandidateProblem, busy, canceledByProvider, GatewayError, invalidForProvider, invalidParameter, invalidResponse, mcpRequired, NO_RETRY, providerUnavailable, requestTooLarge, unknownKey, unknownModel, unsupportedParameter } from "./errors.ts";
import { CLOUDCODE_GENERATE_ENDPOINT, CLOUDCODE_STREAM_ENDPOINT, CloudCodeEventDecoder, decodeCloudCodeResult, encodeCloudCodeBody } from "./google-cloudcode.ts";
import { collectInteractionsResult, encodeInteractionsBody, INTERACTIONS_ENDPOINT, InteractionsEventDecoder } from "./google-interactions.ts";
import { isObject, JSON_LIMITS, type JsonObject } from "./json.ts";
import { checkNativeThinkingCompat, openaiChat } from "./openai-chat.ts";
import { hasOpaqueParts, withoutOpaque } from "./opaque-parts.ts";
import { openaiResponses } from "./openai-responses.ts";
import { closeBody, isComment, readMessages, release } from "./sse.ts";
import { notify, type AttemptRecord, type DetailCapture, type Failure, type InferenceHooks, type RequestRecord } from "./telemetry.ts";
import { UsageMeter } from "./usage.ts";
import { codexBody, xaiGrokBody } from "./vendor-routes.ts";

export const DIALECTS: Record<Protocol, Dialect> = { "openai-chat": openaiChat, "openai-responses": openaiResponses, "anthropic-messages": anthropicMessages };

const ROUTES: Record<string, Dialect> = { "/v1/chat/completions": openaiChat, "/v1/responses": openaiResponses, "/v1/messages": anthropicMessages };
const WRITE_BYTES = 64 * 1024;
/** Both share one wire format here; the newer one only removed request fields. */
const ANTHROPIC_VERSIONS = ["2023-06-01", "2026-10-21"];
/** Events that wait for a valid beginning, or for the end of a possible credential. */
const MAX_HELD_CHARS = 256 * 1024;
const MAX_HELD_EVENTS = 64;

export interface InferenceLimits extends StreamLimits, ComboLimits {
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
  candidateTimeoutMs: 600_000,
  comboTimeoutMs: 900_000,
};

export interface InferenceServices {
  keys: ApiKeys;
  providers: Providers;
  egress: Egress;
  combos: Combos;
  sessions: SessionBindings;
  accounts: Accounts;
  secrets: SecretStore;
  packs: PackSource;
  /** Whoever creates it also closes it, after the last request. */
  context: ContextAccess;
  /** Current runtime `<PublicUrl>/mcp` endpoint for actionable strict-mode error messages. */
  mcpUrl?: (() => string) | undefined;
  /** Managed local Headroom sidecar for `headroom-compress@1`. */
  headroom?: HeadroomSidecarService | undefined;
  /** Dual-backed Prefix Ledger for `headroom-compress@1`. */
  prefixLedger?: PrefixLedgerBackend | undefined;
  /** Dual-backed CCR entry store for `headroom-compress@1`. */
  ccrStore?: CcrStore | undefined;
}

export interface InferenceOptions {
  limits?: Partial<InferenceLimits> | undefined;
  /** Rules that context modifier profiles can contain. */
  rules?: readonly Rule[] | undefined;
  hooks?: InferenceHooks | undefined;
  /** Shared server-wide memory budget; created internally when omitted. */
  work?: WorkBudget | undefined;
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
  /** Authenticated API key ID, used for per-key OAuth session isolation. */
  keyId?: string | undefined;
  /** Recognized client session, used for cache-safe OAuth session stability. */
  session?: DownstreamSession | null;
  /** The canonical form. It is made when an attempt first needs it, and shared by all attempts. */
  core?: () => CoreRequest;
  /**
   * Set for Combos. An answer that reports a failure, or no regular end,
   * counts as a failed attempt.
   */
  combo?: ComboContext;
}

interface ComboContext {
  id: string;
  /** The session is pinned to a revision of a context modifier profile, also to one without rules, and not to none. */
  profiled: boolean;
  /** Decides about the parts of the history that only their issuer can read. */
  continuity: Continuity;
  /** The setting of the client. False if either its own request or the changed one says so. */
  store: unknown;
  /** Like "core", for providers of other protocols: without the parts that only their issuer can read. */
  readable: () => CoreRequest;
}

/**
 * Track 1 forwards the client's JSON as it is: to a provider of the same
 * protocol, unless the session has a context modifier profile. Everything else
 * is encoded from the canonical form (Track 2), also for a candidate of the same
 * protocol, so that all candidates get the same modified request.
 */
function isForwarded(provider: Dialect, { dialect, combo }: ClientRequest): boolean {
  return provider === dialect && !combo?.profiled;
}

function coreOf({ core, dialect, body }: ClientRequest): CoreRequest {
  return core ? core() : dialect.decodeRequest(body);
}

/** The settings about which some models have limits of their own. */
const REASONING_LIMITS: ReadonlySet<string | null> = new Set(["reasoning", "reasoning.summary", "thinking", "thinking.budget_tokens", "max_tokens"]);

/**
 * For a provider of another protocol than the client's. A direct model refuses
 * what cannot be translated exactly. In a Combo that is no reason to pass a
 * model over, so everything is translated that can be.
 */
function translate(request: ClientRequest, target: Target, json: JsonWork, encode: (core: CoreRequest) => JsonObject): JsonObject {
  if (!request.combo) return encode(coreOf(request));
  try {
    const core = bestEffort(request.combo.readable(), target, json);
    try {
      return encode(core);
    } catch (error) {
      if (!(error instanceof GatewayError) || error.kind !== "candidate" || !REASONING_LIMITS.has(error.param)) throw error;
      // This model does not have the level of thinking, or not with this limit or this history. It then thinks as it does by default.
      return encode({ ...core, reasoning: undefined, reasoningDisplay: undefined });
    }
  } catch (error) {
    // assertPortable() has found the form of the request sound, so another provider may well take it.
    throw asCandidateProblem(error);
  }
}

function sanitizeUserAgent(raw: string | string[] | undefined): string | null {
  const joined = Array.isArray(raw) ? raw.join(" ") : raw;
  if (typeof joined !== "string") return null;
  let cleaned = joined
    .replace(/[^\x20-\x7e]+/g, " ")
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\b(?:sk|tr)_[A-Za-z0-9._-]+/g, "[redacted]")
    .replace(/\bsk-[A-Za-z0-9._-]+/g, "[redacted]")
    .replace(/:\/\/[^/\s]+@/g, "://[redacted]@")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) return null;
  if (cleaned.length > 120) cleaned = `${cleaned.slice(0, 120)}...`;
  return cleaned;
}

function tryFindSession(rawHeaders: readonly string[], protocol: Protocol, body: JsonObject): DownstreamSession | null {
  try {
    return findSession(rawHeaders, protocol, body);
  } catch {
    return null;
  }
}

/**
 * What is learned about one attempt while it runs. It only looks at values
 * that were parsed anyway, changes none of them, and cannot fail a request.
 */
export class Observation {
  /** Whether a request to the provider was begun. */
  contacted = false;
  usage: UsageMeter | null = null;
  private firstModel: string | null = null;
  /** The name next to the final counts. Earlier events of a stream can still carry the name that was asked for. */
  private billedModel: string | null = null;
  private readonly position: number;
  readonly capture: DetailCapture | null;

  constructor(position = 0, capture: DetailCapture | null = null) {
    this.position = position;
    this.capture = capture;
  }

  get reportedModel(): string | null {
    return this.billedModel ?? this.firstModel;
  }

  begin(provider: Dialect, request: ClientRequest, upstreamModel: string): void {
    this.contacted = true;
    this.usage = new UsageMeter(provider.protocol);
    notify(() => this.capture?.attempt(this.position, { format: provider.protocol, endpoint: provider.endpoint, translated: provider !== request.dialect, upstreamModel }));
  }

  /**
   * Call it before the content is judged or changed: a provider can bill, and
   * report, an answer that then turns out to be unusable.
   */
  see(kind: "body" | "event", value: JsonObject | null, guard: CredentialGuard): void {
    if (!value) return;
    notify(() => {
      const isFinal = this.usage?.[kind](value) ?? false;
      if (!isFinal && this.firstModel !== null) return;
      const isName = (name: unknown): name is string => typeof name === "string" && isUpstreamModel(name) && !guard.reveals(name);
      const model = [value, value.response, value.message].map((holder) => (isObject(holder) ? holder.model : null)).find(isName) ?? null;
      this.firstModel ??= model;
      if (isFinal && model !== null) this.billedModel = model;
    });
  }
}

/**
 * An answer whose beginning is known to be valid. Nothing was sent to the
 * client yet. Whoever holds it must call close(), whether or not it was
 * delivered: only then are the provider connection and the memory given back.
 */
export type Answer = { headers: Record<string, string>; end(): AnswerEnd; close(): Promise<void> } & ({ kind: "json"; content: Buffer } | { kind: "stream"; first: string; rest: AsyncGenerator<string> });

/** What the provider said about the end of its answer. Valid once the answer was read completely. */
export interface AnswerEnd {
  ending: Ending;
  /** Set for a failure that the provider reports inside its regular answer. */
  failure: Failure | null;
}

/** An answer on its way to the client, and the one report of how its attempt ended. */
interface Running {
  answer: Answer;
  /** The error is the one that broke the answer off, if there was one. */
  report(end: AnswerEnd, error?: GatewayError): void;
}

/**
 * Serves /v1. Clients choose a public model name; the provider, its URL and
 * its credentials come only from the stored configuration.
 */
export function createInference({ keys, providers, egress, combos, sessions, accounts, secrets, packs, context, mcpUrl = () => "/mcp", headroom, prefixLedger, ccrStore }: InferenceServices, { limits: overrides = {}, rules = AVAILABLE_RULES, hooks = {}, work: sharedWork }: InferenceOptions = {}) {
  const limits = { ...DEFAULT_LIMITS, ...overrides };
  const work = sharedWork ?? new WorkBudget(limits.maxWorkBytes);
  const continuity = new Continuity({ context, secrets, work });
  const sidecars = new Sidecars(work);
  let active = 0;

  /**
   * One attempt. It is reported here if it fails before its answer begins, and
   * otherwise by whoever delivers the answer. Its errors say whether another
   * provider may be asked.
   */
  const run = async (record: RequestRecord, candidate: Pick<AttemptRecord, "position" | "modelId" | "providerId">, model: () => ResolvedModel, request: ClientRequest, client: AbortSignal, capture: DetailCapture | null): Promise<Running> => {
    const started = performance.now();
    const startedAt = Date.now();
    const observed = new Observation(candidate.position, capture);
    let resolved: ResolvedModel | null = null;
    const attempted = { traceId: record.traceId, ...candidate };
    record.attempts += 1;
    let readyMs: number | null = null;
    const report = ({ ending, failure }: AnswerEnd, error?: GatewayError) => {
      if (error) notify(() => capture?.failed(candidate.position, error.message));
      notify(() =>
        hooks.attempt?.({
          ...attempted, startedAt, outcome: ending, contacted: observed.contacted, format: resolved?.target.format ?? null, upstreamModel: resolved?.upstreamModel ?? null, reportedModel: observed.reportedModel,
          usage: observed.usage?.result() ?? null, readyMs, failure, durationMs: performance.now() - started,
          ...(record.mcpCheck ? { mcpCheck: record.mcpCheck } : {}),
        }),
      );
    };
    try {
      const configured = model();
      resolved = configured;
      // An account's access may have to be renewed first. That is no request to the provider yet.
      resolved = { ...configured, target: await accounts.prepare(configured.target) };
      const answer = await attempt(egress, resolved, request, limits, work, observed);
      const beginning = (readyMs = performance.now() - started);
      notify(() => hooks.ready?.({ ...attempted, readyMs: beginning }));
      return { answer, report };
    } catch (error) {
      const failure = toGatewayError(error);
      if (resolved && failure.category === "provider_auth_failed") accounts.rejected(resolved.target);
      if (client.aborted) report({ ending: "canceled", failure: null });
      else report({ ending: failure.category === "provider_canceled" ? "canceled" : "failed", failure: describe(failure) }, failure);
      throw failure;
    }
  };

  /**
   * One logical request to a Combo. The order, the session's rules and the
   * changed body are determined once, before the first attempt. The memory of
   * a changed body belongs to the caller's reservation.
   */
  const openCombo = async (route: ComboRoute, key: ApiKey, req: IncomingMessage, original: ClientRequest, memory: Reservation, decoded: Reservation, translated: Reservation, record: RequestRecord, capture: DetailCapture | null): Promise<Running> => {
    const { dialect, model, signal } = original;
    assertPortable(dialect, original.body);
    const session = findSession(req.rawHeaders, dialect.protocol, original.body);
    record.session = session?.source ?? null;
    const audit: RuleAudit[] = [];

    // SPEC §4.0: peek without writing so paths (a) no_session and (b) no_tools
    // forward untouched with zero session_bindings, ledger, or CCR writes.
    const preview = sessions.peek(key.id, route.id, session);
    const skipReason = preview.profileId !== null
      ? (session === null ? "no_session" : !hasDeclaredTools(dialect.protocol, original.body) ? "no_tools" : null)
      : null;

    if (skipReason !== null || session === null) {
      if (skipReason !== null) {
        record.modifier = { profileId: null, revision: null, binding: "skipped", rules: audit };
        record.modifierSkipReason = skipReason;
        record.modifierPipeline = skipReason;
        record.skippedUserAgent = sanitizeUserAgent(req.headers["user-agent"]);
      } else {
        record.modifier = { profileId: null, revision: null, binding: "request", rules: audit };
        record.modifierSkipReason = null;
        record.modifierPipeline = null;
      }
      const core = memoize(() => (decoded.release(), dialect.decodeRequest(original.body, decoded)));
      const portable = dialect.protocol === "openai-responses" ? withoutOpaque(dialect.protocol, original.body) : original.body;
      const readable = portable === original.body ? core : memoize(() => dialect.decodeRequest(portable, translated));
      const request: ClientRequest = { ...original, body: original.body, session, core, combo: { id: route.id, profiled: false, continuity, store: original.body.store, readable } };
      return tryInOrder(route, model, limits, signal, {
        attempt: ({ modelId, providerId, open: openModel }, position, limited) => run(record, { position, modelId, providerId }, openModel, { ...request, signal: limited }, signal, capture),
        skipped: ({ modelId, providerId }, position, error) =>
          notify(() =>
            hooks.attempt?.({
              traceId: record.traceId, position, modelId, providerId, startedAt: Date.now(), outcome: "skipped", contacted: false, format: null, upstreamModel: null, reportedModel: null, usage: null, readyMs: null, failure: describe(error), durationMs: 0,
            }),
          ),
        withdrawn: ({ modelId }) => combos.withdrawn(key.id, route.id, modelId),
      });
    }

    const { rules: pinned, strictMcpCheck, ...binding } = sessions.resolve(key.id, route.id, model, session);
    record.modifier = { ...binding, rules: audit };
    record.modifierSkipReason = null;
    record.modifierPipeline = binding.profileId !== null ? "applied" : null;
    const required = requiredMcpTools(pinned);
    let mcpCheck: "passed" | "warned" | undefined;
    if (required.length > 0) {
      const { missing } = detectMcpTools(dialect.protocol, original.body, required);
      if (missing.length > 0) {
        if (strictMcpCheck) throw mcpRequired(mcpUrl(), missing);
        mcpCheck = "warned";
        record.mcpCheck = "warned";
        record.mcpMissing = missing.length;
      } else {
        mcpCheck = "passed";
        record.mcpCheck = "passed";
      }
    }
    // The memory for a canonical form goes from the one that a rule has read to the next one.
    const form = (current: JsonObject, own = decoded) => memoize(() => (own.release(), dialect.decodeRequest(current, own)));
    const sidecarContext = headroom && prefixLedger && ccrStore && binding.profileId !== null
      ? {
          keyId: key.id,
          comboId: route.id,
          sessionDigest: session.digest.toString("hex"),
          modifierRevision: `${binding.profileId}@${binding.revision}`,
          store: original.body.store,
          headroom: headroom.client(),
          ledger: prefixLedger,
          ccr: ccrStore,
        }
      : undefined;
    const { body, core } = await runRules(pinned, rules, { protocol: dialect.protocol, body: original.body }, { memory, limits, signal, packs, sidecars, form, audit, mcpCheck, sidecarContext });
    // A rule must not add what a client may not send either.
    if (body !== original.body) {
      notify(() => capture?.modified(body));
      assertPortable(dialect, body);
    }

    // A translation leaves signed thinking of the Messages protocol out by itself, and keeps the text next to the signature.
    const portable = dialect.protocol === "openai-responses" ? withoutOpaque(dialect.protocol, body) : body;
    const readable = portable === body ? core : memoize(() => dialect.decodeRequest(portable, translated));
    const store = [original.body, body].some((sent) => sent.store === false) ? false : body.store;
    const request: ClientRequest = { ...original, body, session, core, combo: { id: route.id, profiled: binding.profileId !== null, continuity, store, readable } };
    return tryInOrder(route, model, limits, signal, {
      attempt: ({ modelId, providerId, open: openModel }, position, limited) => run(record, { position, modelId, providerId }, openModel, { ...request, signal: limited }, signal, capture),
      skipped: ({ modelId, providerId }, position, error) =>
        notify(() =>
          hooks.attempt?.({
            traceId: record.traceId, position, modelId, providerId, startedAt: Date.now(), outcome: "skipped", contacted: false, format: null, upstreamModel: null, reportedModel: null, usage: null, readyMs: null, failure: describe(error), durationMs: 0,
            ...(record.mcpCheck ? { mcpCheck: record.mcpCheck } : {}),
          }),
        ),
      withdrawn: ({ modelId }) => combos.withdrawn(key.id, route.id, modelId),
    });
  };

  /**
   * Everything up to the answer. The request and its parsed form are counted
   * here, once for all attempts, and not referenced after it returns.
   */
  const open = async (req: IncomingMessage, dialect: Dialect, beta: boolean, signal: AbortSignal, record: RequestRecord): Promise<Running> => {
    const reservation = work.reservation();
    const modified = work.reservation();
    const decoded = work.reservation();
    const translated = work.reservation();
    const parsed = new JsonWork(limits, work, "request");
    try {
      const text = await readBody(req, limits.maxRequestBytes, (size) => {
        if (!reservation.hold(size * BODY_COST)) throw busy();
      });
      // The key may have been revoked while a slow body was still arriving.
      const key = authenticate(keys, req);
      record.keyId = key.id;
      const body = parsed.parse(text);
      if (!body) throw new GatewayError(400, "invalid_json", "The request body is not a valid JSON object.");
      let capture: DetailCapture | null = null;
      notify(() => {
        capture = hooks.capture?.(record.traceId, req.headers, body) ?? null;
        capture?.original(body, Buffer.byteLength(text));
      });
      const { model, stream = null } = body;
      if (typeof model !== "string") throw invalidParameter("model", "must be a string");
      if (stream !== null && typeof stream !== "boolean") throw invalidParameter("stream", "must be a boolean");

      const request: ClientRequest = { dialect, body, model, stream: stream === true, headers: req.headers, beta, signal, keyId: key.id };
      record.stream = request.stream;
      const resolved = providers.resolveAlias(model);
      if (resolved) {
        const { modelId, target } = resolved;
        record.route = { kind: "model", id: modelId };
        record.alias = model;
        const session = tryFindSession(req.rawHeaders, dialect.protocol, body);
        return await run(record, { position: 0, modelId, providerId: target.id }, () => resolved, { ...request, session, core: memoize(() => dialect.decodeRequest(body, decoded)) }, signal, capture);
      }
      const combo = combos.resolve(model);
      if (!combo) throw unknownModel(model);
      record.route = { kind: "combo", id: combo.id };
      record.alias = model;
      return await openCombo(combo, key, req, request, modified, decoded, translated, record, capture);
    } finally {
      translated.release();
      decoded.release();
      modified.release();
      parsed.release();
      reservation.release();
    }
  };

  return async ({ req, res, path, search }: RequestContext, transport: Transport): Promise<void> => {
    const routePath = normalizeInferencePath(path);
    const dialect = ROUTES[routePath] ?? (req.headers["anthropic-version"] === undefined ? openaiChat : anthropicMessages);
    const canceled = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) canceled.abort();
    });
    let counted = false;
    // The model list uses no model, and other paths and methods are no requests for one.
    const isInference = routePath in ROUTES && req.method === "POST";
    const started = performance.now();
    const record: RequestRecord = {
      traceId: randomUUID(), startedAt: Date.now(), protocol: dialect.protocol, stream: false, keyId: null, route: null, alias: null, session: null, modifier: null, attempts: 0, outcome: "failed", status: null, code: null, durationMs: 0,
    };
    try {
      // First of all, so that a key is never evaluated if the TLS proxy does not say that it was encrypted.
      if (!transport.trusted) {
        throw new GatewayError(403, "insecure_transport", "This port is for a TLS proxy only. The proxy must state that the client used HTTPS, and an HTTPS public URL must be configured.", { headers: NO_RETRY });
      }
      assertRoute(routePath, req, res);
      record.keyId = authenticate(keys, req).id;
      if (routePath === "/v1/models") return sendModels(res, providers, req, search);
      const beta = assertProtocolOptions(dialect, req, search);

      if (active >= limits.maxActive) throw busy();
      active += 1;
      counted = true;
      const { answer, report } = await open(req, dialect, beta, canceled.signal, record);
      let broken: GatewayError | null;
      try {
        broken = await deliver(res, answer, dialect, canceled.signal, limits.stallTimeoutMs);
      } catch (error) {
        // Only the client's side throws here: it left, or it takes no more data.
        report({ ending: "canceled", failure: null });
        throw error;
      }
      const end: AnswerEnd = broken ? { ending: "failed", failure: describe(broken) } : answer.end();
      report(end, broken ?? undefined);
      record.outcome = broken ? "interrupted" : end.ending;
      record.code = end.failure?.code ?? null;
    } catch (error) {
      if (canceled.signal.aborted || res.headersSent) {
        record.outcome = canceled.signal.aborted ? "canceled" : "interrupted";
        return void res.destroy();
      }
      const failure = toGatewayError(error);
      if (!counted) record.outcome = "denied";
      record.status = failure.status;
      record.code = failure.category;
      sendFailure(res, dialect, failure);
    } finally {
      if (counted) active -= 1;
      if (isInference) {
        record.durationMs = performance.now() - started;
        notify(() => hooks.request?.(record));
      }
    }
  };
}

/**
 * One request to one provider. It either returns an answer or throws, always
 * before the client received anything, so that a Combo can try another
 * provider at this point without repeating output. When it throws, the call is
 * already closed. Its errors are safe to show.
 */
export async function attempt(egress: Egress, { target, upstreamModel }: ResolvedModel, request: ClientRequest, limits: InferenceLimits, work: WorkBudget, observed = new Observation()): Promise<Answer> {
  const guard = new CredentialGuard(target);
  const state = new StreamState(limits, work);
  const memory = work.reservation();
  const parsedArguments = new JsonWork(limits, work, "request");
  let passage: Passage | null = null;
  const giveBack = () => {
    passage?.release();
    parsedArguments.release();
    memory.release();
    state.release();
  };
  let response: ProviderResponse | null = null;
  try {
    const provider = DIALECTS[target.format];
    const { stream, signal } = request;
    const route = target.route ?? null;
    if (route === "google-ai-ultra" || route === "google-antigravity") {
      const isUltra = route === "google-ai-ultra";
      const encoded = translate(request, TARGETS[isUltra ? "google-interactions" : "google-cloudcode"], parsedArguments, (core) =>
        isUltra ? encodeInteractionsBody(core, upstreamModel) : encodeCloudCodeBody(core, upstreamModel, { projectId: target.account?.meta?.googleProjectId, antigravity: true }),
      );
      const endpoint = isUltra ? INTERACTIONS_ENDPOINT : stream ? CLOUDCODE_STREAM_ENDPOINT : CLOUDCODE_GENERATE_ENDPOINT;
      const search = !isUltra && stream ? "?alt=sse" : undefined;
      parsedArguments.release();
      observed.begin(provider, request, upstreamModel);
      response = await callProvider(egress, target, {
        endpoint,
        ...(search ? { search } : {}),
        body: JSON.stringify(encoded),
        stream: isUltra || stream,
        signal,
        headersTimeoutMs: limits.headersTimeoutMs,
        idleTimeoutMs: limits.idleTimeoutMs,
      });
      if (response.statusCode !== 200) throw await failureOf(response, (body) => observed.see("body", body, guard));
      const headers = answerHeaders(response, guard);
      if (!stream) {
        assertPlainEncoding(response);
        let result: CoreResult;
        if (isUltra) {
          result = await collectInteractionsResult(response, state);
        } else {
          const text = await readBounded(response.body, limits.maxResponseBytes, (size) => {
            if (!memory.hold(size * BODY_COST)) throw busy({ billed: true });
          });
          const body = state.json.parse(text);
          if (!body) throw invalidResponse();
          result = decodeCloudCodeResult(body);
        }
        const answer = request.dialect.encodeResult(result, request.model, request.body, state.json);
        guard.check(answer);
        notify(() => observed.capture?.answer(answer));
        const content = Buffer.from(JSON.stringify(answer));
        state.json.release();
        if (!memory.hold(content.length)) throw busy({ billed: true });
        const ending: Ending = result.finish === "length" || result.finish === "refusal" ? "incomplete" : "completed";
        return { kind: "json", headers, content, end: () => ({ ending, failure: null }), close: async () => giveBack() };
      }
      const decoder = isUltra ? new InteractionsEventDecoder() : new CloudCodeEventDecoder();
      const processor = customTranslatedStream(decoder, request, guard, state);
      const rest = relay(response, processor, guard, state);
      const first = await rest.next();
      if (first.done) throw invalidResponse();
      return {
        kind: "stream",
        headers,
        first: first.value,
        rest: visibleFailures(rest, guard),
        end: () => processor.outcome(),
        close: async () => {
          await rest.return(undefined);
          giveBack();
        },
      };
    }
    const native = provider === request.dialect;
    const encoded = encodeBody(provider, request, upstreamModel, parsedArguments, { thinkingCompat: target.thinkingCompat === true, baseUrl: target.baseUrl.href });
    // After every change of the content. The adaptations below add no cache marker and move none.
    const checkMarkers = (body: JsonObject) => {
      if (provider.protocol === "anthropic-messages" && hasClaudeCache(target)) checkCacheMarkers(body);
      return body;
    };
    const isPlan = route === "chatgpt-plan";
    const isStreamedUpstream = stream || isPlan || route === "codex" || route === "xai-grok";
    const search = route === "claude-oauth" || (native && request.beta) ? "?beta=true" : undefined;
    const prepare = (from: JsonObject): Prepared => {
      let effectiveTarget = target;
      let final: JsonObject | null = from;
      let body: string | null = null;
      if (isPlan) {
        final = planBody(from);
      } else if (route === "codex") {
        final = codexBody(from);
        if (target.account?.id && request.keyId && request.session?.digest && !target.vendorHeaders?.session_id) {
          const sessionId = stableOAuthSessionId("codex", target.account.id, request.keyId, request.session.digest);
          effectiveTarget = { ...target, vendorHeaders: { ...target.vendorHeaders, session_id: sessionId } };
        }
      } else if (route === "xai-grok") {
        final = xaiGrokBody(from);
      } else if (route === "claude-oauth") {
        const claude = claudeOAuthBody(from, target.account?.meta, { accountId: target.account?.id, keyId: request.keyId, sessionDigest: request.session?.digest });
        body = claude.serialized;
        final = null;
        effectiveTarget = { ...target, vendorHeaders: { ...target.vendorHeaders, "x-claude-code-session-id": claude.sessionId } };
      }
      const call = prepareCall(effectiveTarget, {
        endpoint: provider.endpoint,
        ...(search ? { search } : {}),
        body: body ?? JSON.stringify(final),
        stream: isStreamedUpstream,
        client: native ? request.headers : undefined,
        signal,
        headersTimeoutMs: limits.headersTimeoutMs,
        idleTimeoutMs: limits.idleTimeoutMs,
      });
      return { call, final };
    };
    const { protocol } = provider;
    let call: PreparedCall;
    if (request.combo && native && hasOpaqueParts(protocol)) {
      const { id: comboId, store, continuity } = request.combo;
      // The prompt of a Claude account begins with a checksum over all of it, so no two turns have the same prompt before any part.
      const session = route === "claude-oauth" ? undefined : request.session?.digest;
      ({ call, passage } = await continuity.admit({ keyId: request.keyId, comboId, session, store, upstreamModel, protocol, signal }, encoded, { finish: (body) => checkMarkers(finishNative(protocol, body)), prepare }));
    } else {
      ({ call } = prepare(checkMarkers(encoded)));
    }
    parsedArguments.release();
    observed.begin(provider, request, upstreamModel);
    response = await sendCall(egress, call);
    passage?.sent();
    if (response.statusCode !== 200) throw await failureOf(response, (body) => observed.see("body", body, guard));
    const headers = answerHeaders(response, guard);
    if (!stream) {
      const { content, end } = await readAnswer(response, provider, request, guard, limits, memory, state, observed, isStreamedUpstream, passage);
      return { kind: "json", headers, content, end: () => end, close: async () => giveBack() };
    }
    const processor = native ? nativeStream(provider, request.model, guard, state, observed, passage) : translatedStream(provider, request, guard, state, observed);
    const rest = relay(response, processor, guard, state, passage);
    // Waiting for the first message turns an early failure into a proper error response.
    const first = await rest.next();
    if (first.done) throw invalidResponse();
    return {
      kind: "stream",
      headers,
      first: first.value,
      rest: visibleFailures(rest, guard, passage),
      end: () => processor.outcome(),
      close: async () => {
        await rest.return(undefined);
        giveBack();
      },
    };
  } catch (error) {
    const failure = toGatewayError(error);
    passage?.failed(failure, response?.statusCode);
    if (response) await closeBody(response.body);
    giveBack();
    const visible = visibleError(failure, guard);
    // The provider can object to the translation instead of the request, so the next model is asked.
    throw request.combo && failure.untrusted && !failure.refused && isTranslated(target, request) ? asCandidateProblem(visible) : visible;
  }
}

/** The routes of Google have a protocol of their own, whatever format they are listed with. */
function isTranslated({ format, route }: ResolvedModel["target"], { dialect }: ClientRequest): boolean {
  return DIALECTS[format] !== dialect || route === "google-ai-ultra" || route === "google-antigravity";
}

/** Runs the function at most once and repeats its result or its error. */
function memoize<T>(run: () => T): () => T {
  let settled: { value: T } | { error: unknown } | null = null;
  return () => {
    if (settled === null) {
      try {
        settled = { value: run() };
      } catch (error) {
        settled = { error };
      }
    }
    if ("error" in settled) throw settled.error;
    return settled.value;
  };
}

/**
 * Refuses what no candidate may get, before a session is pinned or a provider
 * asked, and whatever protocol the candidates speak. Account state is refused
 * even if there is one provider: its address, key or headers can have changed
 * since, and nothing here records which account issued what. The exception are
 * signed thinking and encrypted reasoning, about which each attempt decides.
 */
function assertPortable(dialect: Dialect, body: JsonObject): void {
  dialect.checkNative(body);
  const reference = accountReference(dialect.protocol, body);
  if (reference !== null) throw accountBound(reference);
  dialect.checkInput(body);
}

/** For records only. Clients get the error itself. */
function describe({ kind, status, category }: GatewayError): Failure {
  return { kind, status, code: category };
}

function encodeBody(provider: Dialect, request: ClientRequest, upstreamModel: string, json: JsonWork, options?: EncodeOptions): JsonObject {
  const { dialect, body, headers, beta, combo } = request;
  if (provider === dialect) {
    dialect.checkNative(body);
    const encoded = isForwarded(provider, request) ? { ...body, model: upstreamModel } : provider.encodeRequest(coreOf(request), upstreamModel, json, options);
    if (!combo) return encoded;
    try {
      if (provider.protocol === "openai-chat" && options?.thinkingCompat === true) checkNativeThinkingCompat(encoded, upstreamModel, options?.baseUrl);
      return encoded;
    } catch (error) {
      throw asCandidateProblem(error);
    }
  }
  // Neither reaches a provider of another protocol. Only a direct model has to say so.
  if (!combo && headers["anthropic-beta"] !== undefined) throw unsupportedParameter("anthropic-beta");
  if (!combo && beta) throw unsupportedParameter("beta");
  return translate(request, TARGETS[provider.protocol], json, (core) => {
    const encoded = provider.encodeRequest(core, upstreamModel, json, options);
    if (combo && provider === anthropicMessages && lacksSignedThinking(encoded)) throw invalidForProvider("thinking", "needs the signed thinking of this provider before a tool call");
    return encoded;
  });
}

/** The last changes and checks for a Combo's provider of the client's own protocol, after its opaque parts are settled. */
function finishNative(protocol: Protocol, body: JsonObject): JsonObject {
  try {
    if (protocol === "anthropic-messages") return stripUnsignedThinkingBlocks(body);
    if (Array.isArray(body.input) && body.input.length === 0) throw invalidForProvider("input", "contains only encrypted reasoning that cannot be sent to the provider of this model");
    return body;
  } catch (error) {
    throw asCandidateProblem(error);
  }
}

async function readAnswer(response: ProviderResponse, provider: Dialect, { dialect, model, body: clientBody, combo }: ClientRequest, guard: CredentialGuard, limits: InferenceLimits, memory: Reservation, state: StreamState, observed: Observation, isStreamed: boolean, passage: Passage | null): Promise<{ content: Buffer; end: AnswerEnd }> {
  assertPlainEncoding(response);
  const { json } = state;
  const hold = (size: number) => {
    if (!memory.hold(size * BODY_COST)) throw busy({ billed: true });
  };
  const text = isStreamed ? await collectResponse(response, provider, state) : await readBounded(response.body, limits.maxResponseBytes, hold);
  if (isStreamed) hold(text.length);
  const body = json.parse(text);
  if (!body) throw invalidResponse();
  observed.see("body", body, guard);
  if (!provider.isResult(body)) {
    if (body.error !== undefined && body.error !== null) throw providerFailure(null, body.error);
    throw invalidResponse();
  }
  const native = provider === dialect;
  const ending = provider.endingOf(body);
  // Status 200 does not prove success. Only a direct model of the same protocol passes on what the provider says about that.
  if (ending === "invalid" || (ending === "missing" && combo)) throw invalidResponse("The provider did not finish its answer.");
  const failure = ending === "failed" ? providerFailure(null, failureIn(body)) : null;
  if (combo || !native) {
    if (failure) throw failure;
    if (ending === "canceled") throw canceledByProvider();
  }
  const end: AnswerEnd = { ending: ending === "missing" ? "unknown" : ending, failure: failure && describe(visibleError(failure, guard)) };
  // A failed answer of the Responses protocol is a regular body with an error inside.
  if (native) shapeError(body, guard);
  guard.check(native || !isObject(body.error) ? body : { ...body, error: null });
  passage?.see("body", body);
  let answer = body;
  if (native) renameModel(body, model);
  else answer = dialect.encodeResult(provider.decodeResult(body, json), model, clientBody, json);
  notify(() => observed.capture?.answer(answer));
  const content = Buffer.from(JSON.stringify(answer));
  // Only the finished bytes outlive this function.
  json.release();
  if (!memory.hold(content.length)) throw busy({ billed: true });
  passage?.complete(end.ending);
  return { content, end };
}

/** The error of an answer, or of one of its choices. */
function failureIn(body: JsonObject): unknown {
  const holders = [body, ...(Array.isArray(body.choices) ? (body.choices as unknown[]) : [])];
  return holders.map(errorIn).find((error) => error !== null) ?? null;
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
  /** Valid after the message that completes the answer, or after end(). */
  outcome(): AnswerEnd;
}

function nativeStream(dialect: Dialect, model: string, guard: CredentialGuard, state: StreamState, observed: Observation, passage: Passage | null): StreamProcessor {
  const monitor = dialect.createMonitor(state);
  let failure: Failure | null = null;
  return {
    step(message) {
      const value = state.json.parse(message.data);
      observed.see("event", value, guard);
      const phase = monitor.step(message, value);
      passage?.see("event", value);
      if (phase === "done" && monitor.ending() === "failed") {
        const reported = providerFailure(null, errorIn(value?.response));
        passage?.failed(reported);
        failure = describe(visibleError(reported, guard));
      }
      const renamed = value !== null && renameModel(value, model);
      const shaped = isObject(value?.response) && shapeError(value.response, guard);
      const data = renamed || shaped ? JSON.stringify(value) : message.data;
      const hold = guard.inspect(message.event, data, value);
      return { output: sseMessage(data, message.event ?? undefined), phase, hold };
    },
    end: () => monitor.end(),
    outcome: () => ({ ending: monitor.ending(), failure }),
  };
}

function customTranslatedStream(
  decoder: { step(message: StreamMessage, value: JsonObject | null): CoreEvent[]; end(): CoreEvent[] },
  { dialect, model, body }: ClientRequest,
  guard: CredentialGuard,
  state: StreamState,
): StreamProcessor {
  const encode = dialect.createEncoder(model, body, state);
  let started = false;
  let ending: Ending = "unknown";
  const write = (events: CoreEvent[]) => {
    const last = events.at(-1);
    if (last?.type === "finish") ending = last.finish === "length" || last.finish === "refusal" ? "incomplete" : "completed";
    return events.map(encode).join("");
  };
  return {
    step(message) {
      const value = state.json.parse(message.data);
      const events = decoder.step(message, value);
      const hold = guard.inspect(null, "", value);
      started ||= events.length > 0;
      return { output: write(events), phase: events.at(-1)?.type === "finish" ? "done" : started ? "open" : "waiting", hold };
    },
    end: () => write(decoder.end()),
    outcome: () => ({ ending, failure: null }),
  };
}

function translatedStream(provider: Dialect, { dialect, model, body }: ClientRequest, guard: CredentialGuard, state: StreamState, observed: Observation): StreamProcessor {
  const decoder = provider.createDecoder(state);
  const encode = dialect.createEncoder(model, body, state);
  let started = false;
  let ending: Ending = "unknown";
  const write = (events: CoreEvent[]) => {
    const last = events.at(-1);
    if (last?.type === "finish") ending = last.finish === "length" || last.finish === "refusal" ? "incomplete" : "completed";
    return events.map(encode).join("");
  };
  return {
    step(message) {
      const value = state.json.parse(message.data);
      observed.see("event", value, guard);
      const events = decoder.step(message, value);
      const hold = guard.inspect(null, "", value);
      started ||= events.length > 0;
      return { output: write(events), phase: events.at(-1)?.type === "finish" ? "done" : started ? "open" : "waiting", hold };
    },
    end: () => write(decoder.end()),
    outcome: () => ({ ending, failure: null }),
  };
}

async function* relay(response: ProviderResponse, processor: StreamProcessor, guard: CredentialGuard, state: StreamState, passage: Passage | null = null): AsyncGenerator<string> {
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
      if (complete) passage?.complete(processor.outcome().ending);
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
async function* visibleFailures(source: AsyncGenerator<string>, guard: CredentialGuard, passage: Passage | null = null): AsyncGenerator<string> {
  try {
    yield* source;
  } catch (error) {
    const failure = toGatewayError(error);
    passage?.failed(failure);
    throw visibleError(failure, guard);
  }
}

/**
 * Returns the error with which the provider's stream broke off, or null if the
 * answer reached its regular end. Throws when the client left or stopped reading.
 */
async function deliver(res: ServerResponse, answer: Answer, dialect: Dialect, signal: AbortSignal, stallTimeoutMs: number): Promise<GatewayError | null> {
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
      await end();
      return null;
    }
    res.writeHead(200, { ...answer.headers, "Content-Type": "text/event-stream; charset=utf-8", "X-Accel-Buffering": "no" });
    const { rest } = answer;
    const read = async (): Promise<IteratorResult<string, unknown> | GatewayError> => {
      try {
        return await rest.next();
      } catch (error) {
        if (signal.aborted) throw error;
        return toGatewayError(error);
      }
    };
    await write(answer.first);
    let item = await read();
    while (!(item instanceof GatewayError) && !item.done) {
      await write(item.value);
      item = await read();
    }
    const broken = item instanceof GatewayError ? item : null;
    // The status is already sent. An error event is the only honest ending.
    if (broken) res.write(dialect.streamError(broken));
    await answer.close();
    await end();
    return broken;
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

/**
 * Collapses one redundant /v1 prefix (for example /v1/v1/messages -> /v1/messages)
 * so clients configured with <public URL>/v1 work whether their SDK appends
 * /chat/completions, /responses, /models, /v1/messages, or /v1/models.
 */
function normalizeInferencePath(path: string): string {
  return path.startsWith("/v1/v1/") ? path.slice(3) : path;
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
function authenticate(keys: ApiKeys, req: IncomingMessage): ApiKey {
  const names = req.rawHeaders.filter((_, index) => index % 2 === 0).map((name) => name.toLowerCase());
  if (["authorization", "x-api-key"].some((name) => names.indexOf(name) !== names.lastIndexOf(name))) {
    throw new GatewayError(401, "invalid_api_key", "Authorization or X-API-Key is present more than once. Send one credential.");
  }
  const { authorization, "x-api-key": header } = req.headers;
  const bearer = authorization === undefined ? undefined : (/^Bearer +(\S+)$/i.exec(authorization)?.[1] ?? "");
  const presented = [...new Set([bearer, header].filter((value) => value !== undefined))];
  const [secret] = presented;
  if (presented.length > 1) throw new GatewayError(401, "invalid_api_key", "Authorization and X-API-Key contain different credentials. Send one.");
  const key = typeof secret === "string" && secret !== "" ? keys.authenticate(secret) : null;
  if (key === null) throw unknownKey();
  return key;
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
  if (Number(req.headers["content-length"] ?? 0) > limit) throw requestTooLarge(limit);
  const chunks: Buffer[] = [];
  let size = 0;
  // Keep the socket usable after an early exit so the error can be delivered.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += (chunk as Buffer).length;
    if (size > limit) throw requestTooLarge(limit);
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
  if (TRANSPORT_CODES.has(code)) return new GatewayError(code.endsWith("timeout") ? 504 : 502, code, message, { kind: "transient" });
  // A cancellation, or a defect of this server, is no reason to ask somebody else.
  return providerUnavailable(code === "aborted" || code === "internal_error" ? "terminal" : "candidate");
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
