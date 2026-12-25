import { routeAccounts } from "./account-api.ts";
import type { Accounts } from "./accounts/accounts.ts";
import type { Authorizations } from "./accounts/authorizations.ts";
import type { Quotas } from "./accounts/quota.ts";
import type { VendorAdapter } from "./accounts/vendor.ts";
import type { AdminAuth } from "./admin-auth.ts";
import type { ApiKeys } from "./api-keys.ts";
import { routeCombos } from "./combo-api.ts";
import type { Combos } from "./combos.ts";
import type { Egress } from "./egress.ts";
import { AppError } from "./errors.ts";
import type { History } from "./history/history.ts";
import { sendError, sendJson, type RequestContext } from "./http-boundary.ts";
import type { Modifiers } from "./modifiers.ts";
import type { Pricing } from "./pricing.ts";
import { routeProviders } from "./provider-api.ts";
import type { Providers } from "./providers.ts";
import type { PublicUrlSetting } from "./public-url.ts";
import { AttemptLimiter } from "./rate-limit.ts";
import { originRejected, readJsonObject, requireString, requireOrigin } from "./request-guards.ts";
import type { SecretStore } from "./secret-store.ts";
import type { SessionBindings } from "./session-bindings.ts";
import { clearedCookies, presentedSessions, sessionCookie } from "./session-cookie.ts";
import { allowsAdmin, type Transport } from "./transport.ts";
import { routeUsage } from "./usage-api.ts";
import type { PublicUrlState } from "../shared/api-types.ts";

export interface Services {
  port: number;
  auth: AdminAuth;
  keys: ApiKeys;
  publicUrl: PublicUrlSetting;
  secrets: SecretStore;
  providers: Providers;
  egress: Egress;
  combos: Combos;
  modifiers: Modifiers;
  sessions: SessionBindings;
  pricing: Pricing;
  history: History;
  /** The vendors whose sign-in can be used, by ID. */
  vendors: ReadonlyMap<string, VendorAdapter>;
  accounts: Accounts;
  authorizations: Authorizations;
  quotas: Quotas;
}

const LIMITS = { perClient: 10, overall: 60, refillMs: 30_000, maxClients: 1_000 };
const RECOVERY_PATHS = new Set(["/api/session", "/api/bootstrap", "/api/login", "/api/logout", "/api/public-url"]);

export function publicUrlState(services: Services): PublicUrlState {
  const configured = services.publicUrl.get()?.href ?? null;
  return { configured, effective: configured ?? `http://127.0.0.1:${services.port}` };
}

/** Admin operations, shared by the mounted app and the smaller recovery surface. */
export function createAdminApi(services: Services) {
  // Separate limits: noise on the public mount cannot lock the owner out of /setup.
  const limiters = { app: new AttemptLimiter(LIMITS), recovery: new AttemptLimiter(LIMITS) };

  return async (context: RequestContext, transport: Transport): Promise<void> => {
    const method = context.req.method ?? "";
    /** Which part of the console is concerned. Paths of the API consist of fixed names and IDs. */
    const area = /^\/api\/([a-z-]{1,32})(?:\/|$)/.exec(context.path)?.[1] ?? "unknown";
    try {
      await route(services, limiters[context.surface], context, transport);
      if (area === "login") services.history.log("admin.signed_in");
      else if (method !== "GET") services.history.log("admin.changed", { method, area });
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      // Only what passed the attempt limit or a sign-in, so that nobody else can fill the log.
      if (["invalid_credentials", "bootstrap_rejected"].includes(error.code) || (method !== "GET" && auditable(services, context, transport, error))) services.history.log("admin.refused", { method, area, code: error.code });
      if (error.status === 413) context.res.setHeader("Connection", "close");
      sendError(context.res, error.status, error.code, error.message);
    }
  };
}

function auditable({ auth }: Services, { req }: RequestContext, transport: Transport, error: AppError): boolean {
  return allowsAdmin(transport) && error.code !== "too_many_attempts" && auth.findSession(presentedSessions(req)) !== null;
}

async function route(services: Services, limiter: AttemptLimiter, context: RequestContext, transport: Transport): Promise<void> {
  if (!transport.trusted) {
    throw new AppError(403, "insecure_transport", "This port is for a TLS proxy only. The proxy must state that the client used HTTPS, and an HTTPS public URL must be configured.");
  }
  const [opened] = transport.origins;
  if (opened === undefined) throw originRejected();
  const { req, res, path, basePath, surface } = context;
  const { auth, keys, publicUrl } = services;
  if (surface === "recovery" && !RECOVERY_PATHS.has(path)) throw notFound();

  const method = req.method ?? "";
  // Browsers send no Origin with a GET request, which changes nothing.
  const origin = method === "GET" ? opened : requireOrigin(req, transport.origins);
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
        token: requireString(body, "token"),
        initialPassword: requireString(body, "initialPassword"),
        newPassword: requireString(body, "newPassword"),
      };
      limitAttempts();
      await auth.bootstrap(input);
      return sendJson(res, 200, { ok: true });
    }

    case "POST /api/login": {
      const password = requireString(await readJsonObject(req), "password");
      limitAttempts();
      const { token } = await auth.login(password, presented);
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
      const { token } = await auth.changePassword(session, current, next);
      services.authorizations.sweep();
      res.setHeader("Set-Cookie", sessionCookie(token, basePath, origin));
      return sendJson(res, 200, { ok: true });
    }

    case "GET /api/public-url":
      return sendJson(res, 200, publicUrlState(services));

    case "PUT /api/public-url": {
      const body = await readJsonObject(req);
      assertSession(auth, session);
      const { changed } = publicUrl.set(body.url === null ? null : requireString(body, "url"));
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
  if (await routeCombos(services, context, recheck)) return;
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
