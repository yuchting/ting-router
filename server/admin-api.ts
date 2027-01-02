import { routeAccounts } from "./account-api.ts";
import type { Accounts } from "./accounts/accounts.ts";
import type { Authorizations } from "./accounts/authorizations.ts";
import type { OAuthLogger } from "./accounts/oauth-log.ts";
import type { Quotas } from "./accounts/quota.ts";
import type { VendorAdapter } from "./accounts/vendor.ts";
import type { AdminAuth, Admission } from "./admin-auth.ts";
import type { ApiKeys } from "./api-keys.ts";
import { routeCombos } from "./combo-api.ts";
import { routeModifierPreview } from "./modifier-preview-api.ts";
import type { Rule } from "./modifier-rules.ts";
import type { WorkBudget } from "./inference/budget.ts";
import type { TokenVerifier } from "./token-verifier.ts";
import type { TokenizerService } from "./tokenizers/service.ts";
import type { Combos } from "./combos.ts";
import type { ContextAdmin } from "./context-admin.ts";
import { routeContextStore } from "./context-api.ts";
import { HeadroomOperations, routeHeadroomSidecar } from "./sidecar-api.ts";
import type { DraftTests } from "./draft-tests.ts";
import type { Egress } from "./egress.ts";
import { AppError } from "./errors.ts";
import type { History } from "./history/history.ts";
import { sendError, sendJson, type RequestContext } from "./http-boundary.ts";
import type { Modifiers } from "./modifiers.ts";
import type { Pricing } from "./pricing.ts";
import { routePromptPacks } from "./prompt-pack-api.ts";
import type { PromptPacks } from "./prompt-packs.ts";
import { routeProviders } from "./provider-api.ts";
import type { Providers } from "./providers.ts";
import { parsePublicUrl, type PublicUrlSetting } from "./public-url.ts";
import { AttemptLimiter } from "./rate-limit.ts";
import { originRejected, readJsonObject, requireString, requireOrigin } from "./request-guards.ts";
import type { SecretStore } from "./secret-store.ts";
import type { SessionBindings } from "./session-bindings.ts";
import { clearedCookies, presentedSessions, sessionCookie } from "./session-cookie.ts";
import { allowsAdmin, LOOPBACK_HOSTNAMES, type Transport } from "./transport.ts";
import { routeUsage } from "./usage-api.ts";
import type { HeadroomSidecarService } from "../shared/sidecar-types.ts";
import type { PublicUrlState } from "../shared/api-types.ts";
import type { PublicBaseUrl } from "../shared/mount.ts";

export interface Services {
  port: number;
  auth: AdminAuth;
  keys: ApiKeys;
  publicUrl: PublicUrlSetting;
  secrets: SecretStore;
  providers: Providers;
  drafts: DraftTests;
  egress: Egress;
  combos: Combos;
  modifiers: Modifiers;
  packs: PromptPacks;
  availableRules: readonly Rule[];
  work: WorkBudget;
  tokenizers: TokenizerService;
  tokenVerifier: TokenVerifier;
  contextAdmin: ContextAdmin;
  sessions: SessionBindings;
  pricing: Pricing;
  history: History;
  /** The vendors whose sign-in can be used, by ID. */
  vendors: ReadonlyMap<string, VendorAdapter>;
  accounts: Accounts;
  authorizations: Authorizations;
  quotas: Quotas;
  headroom: HeadroomSidecarService;
  headroomOps: HeadroomOperations;
  oauthLog?: OAuthLogger | undefined;
}

const LIMITS = { perClient: 10, overall: 60, refillMs: 30_000, maxClients: 1_000 };
/** All that an origin may do that is accepted for the first setup only. */
const SETUP_ROUTES = new Set(["GET /api/session", "POST /api/bootstrap"]);
const RECOVERY_PATHS = new Set(["/api/session", "/api/bootstrap", "/api/login", "/api/logout", "/api/public-url"]);

/** The state that a request was received in, and how to judge the request by the present one. */
export interface Access {
  revision: string;
  transport: Transport;
  currentTransport(): Transport;
}

export function publicUrlState(services: Services): PublicUrlState {
  const configured = services.publicUrl.get()?.href ?? null;
  return { configured, effective: configured ?? `http://127.0.0.1:${services.port}` };
}

/** Where the console is without a public URL. Storing it as one would only shut out the other addresses of the server. */
function isLocalDefault({ origin, mountPath }: PublicBaseUrl, port: number): boolean {
  const url = new URL(origin);
  return url.protocol === "http:" && LOOPBACK_HOSTNAMES.has(url.hostname) && Number(url.port || 80) === port && mountPath === "";
}

/** Admin operations, shared by the mounted app and the smaller recovery surface. */
export function createAdminApi(services: Services) {
  // Separate limits: noise on the public mount cannot lock the owner out of /setup.
  const limiters = { app: new AttemptLimiter(LIMITS), recovery: new AttemptLimiter(LIMITS) };

  return async (context: RequestContext, access: Access): Promise<void> => {
    const method = context.req.method ?? "";
    /** Which part of the console is concerned. Paths of the API consist of fixed names and IDs. */
    const area = /^\/api\/([a-z-]{1,32})(?:\/|$)/.exec(context.path)?.[1] ?? "unknown";
    try {
      await route(services, limiters[context.surface], context, access);
      if (area === "login") services.history.log("admin.signed_in");
      else if (method !== "GET") services.history.log("admin.changed", { method, area });
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      // Only what passed the attempt limit or a sign-in, so that nobody else can fill the log.
      if (["invalid_credentials", "bootstrap_rejected"].includes(error.code) || (method !== "GET" && auditable(services, context, access.transport, error))) services.history.log("admin.refused", { method, area, code: error.code });
      if (error.status === 408 || error.status === 413) context.res.setHeader("Connection", "close");
      sendError(context.res, error.status, error.code, error.message);
    }
  };
}

function auditable({ auth }: Services, { req }: RequestContext, transport: Transport, error: AppError): boolean {
  return allowsAdmin(transport) && error.code !== "too_many_attempts" && auth.findSession(presentedSessions(req)) !== null;
}

/** Returns the browser origin of an admin request. */
function acceptedOrigin({ req, path }: RequestContext, transport: Transport): string {
  if (!transport.trusted) {
    throw new AppError(403, "insecure_transport", "This port is for a TLS proxy only. The proxy must state that the client used HTTPS, and an HTTPS public URL must be configured.");
  }
  const origins = SETUP_ROUTES.has(`${req.method} ${path}`) ? transport.setupOrigins : transport.origins;
  const [opened] = origins;
  if (opened === undefined) throw originRejected();
  // Browsers send no Origin with a GET request, which changes nothing.
  return req.method === "GET" ? opened : requireOrigin(req, origins);
}

async function route(services: Services, limiter: AttemptLimiter, context: RequestContext, access: Access): Promise<void> {
  let origin = acceptedOrigin(context, access.transport);
  const admission: Admission = { revision: access.revision, confirm: () => void (origin = acceptedOrigin(context, access.currentTransport())) };
  const { req, res, path, basePath, surface } = context;
  const { auth, keys, publicUrl } = services;
  if (surface === "recovery" && !RECOVERY_PATHS.has(path)) throw notFound();

  const method = req.method ?? "";
  const presented = presentedSessions(req);
  const client = req.socket.remoteAddress ?? "unknown";
  const limitAttempts = () => {
    const wait = limiter.take(client);
    if (wait === 0) return;
    res.setHeader("Retry-After", Math.ceil(wait / 1000));
    throw new AppError(429, "too_many_attempts", "Too many attempts. Wait a moment and try again.");
  };

  switch (`${method} ${path}`) {
    case "GET /api/session":
      return sendJson(res, 200, { initialized: auth.isInitialized(), authenticated: auth.findSession(presented) !== null });

    case "POST /api/bootstrap": {
      const body = await readJsonObject(req);
      const input = {
        initialPassword: requireString(body, "initialPassword"),
        newPassword: requireString(body, "newPassword"),
      };
      // Left out by the recovery page, which has a form of its own for it.
      const url = body.publicUrl === undefined ? null : parsePublicUrl(requireString(body, "publicUrl"));
      limitAttempts();
      await auth.bootstrap(input, admission, () => {
        if (url) publicUrl.store(isLocalDefault(url, services.port) ? null : url);
      });
      return sendJson(res, 200, publicUrlState(services));
    }

    case "POST /api/login": {
      const password = requireString(await readJsonObject(req), "password");
      limitAttempts();
      const { token } = await auth.login(password, presented, admission);
      limiter.reset(client);
      res.setHeader("Set-Cookie", sessionCookie(token, basePath, origin));
      return sendJson(res, 200, { ok: true });
    }
  }

  const session = auth.findSession(presented);
  if (session === null) throw new AppError(401, "unauthenticated", "Sign in to continue.");

  switch (`${method} ${path}`) {
    case "POST /api/logout":
      for (const token of presented) auth.logout(token);
      services.authorizations.sweep();
      res.setHeader("Set-Cookie", clearedCookies(basePath));
      return sendJson(res, 200, { ok: true });

    case "POST /api/password": {
      const body = await readJsonObject(req);
      const current = requireString(body, "currentPassword");
      const next = requireString(body, "newPassword");
      limitAttempts();
      const { token } = await auth.changePassword(session, current, next, admission);
      services.authorizations.sweep();
      res.setHeader("Set-Cookie", sessionCookie(token, basePath, origin));
      return sendJson(res, 200, { ok: true });
    }

    case "GET /api/public-url":
      return sendJson(res, 200, publicUrlState(services));

    case "PUT /api/public-url": {
      const body = await readJsonObject(req);
      const { changed } = publicUrl.set(body.url === null ? null : requireString(body, "url"), () => assertSession(auth, session));
      if (changed) services.authorizations.sweep();
      if (changed) res.setHeader("Set-Cookie", clearedCookies(basePath));
      return sendJson(res, 200, { ...publicUrlState(services), changed });
    }

    case "GET /api/keys":
      return sendJson(res, 200, { keys: keys.list() });

    case "POST /api/keys": {
      const body = await readJsonObject(req);
      assertSession(auth, session);
      return sendJson(res, 201, keys.create(body.name));
    }
  }

  const id = /^\/api\/keys\/([\w-]{1,64})$/.exec(path)?.[1];
  if (id && method === "PATCH") {
    const { name, enabled } = await readJsonObject(req);
    if (enabled !== undefined && typeof enabled !== "boolean") throw new AppError(400, "invalid_field", '"enabled" must be a boolean.');
    assertSession(auth, session);
    return sendJson(res, 200, { key: keys.update(id, { name, ...(enabled === undefined ? {} : { enabled }) }) });
  }
  if (id && method === "DELETE") return sendJson(res, 200, { key: keys.revoke(id) });
  const recheck = () => assertSession(auth, session);
  const requester = { session, isLive: () => auth.findSession([session]) !== null, origin, basePath };
  if (await routeAccounts(services, context, requester, recheck)) return;
  if (await routeProviders(services, context, recheck)) return;
  if (await routeModifierPreview(services, context, recheck)) return;
  if (await routeCombos(services, context, recheck)) return;
  if (await routePromptPacks(services, context, recheck)) return;
  if (await routeContextStore(services, context, recheck)) return;
  if (await routeHeadroomSidecar(services, context, recheck)) return;
  if (await routeUsage(services, context, recheck)) return;
  throw notFound();
}

/** The session may have been revoked while a slow body was still arriving. */
function assertSession(auth: AdminAuth, session: string): void {
  if (auth.findSession([session]) === null) throw new AppError(401, "unauthenticated", "Sign in to continue.");
}

function notFound(): AppError {
  return new AppError(404, "not_found", "Not found.");
}
