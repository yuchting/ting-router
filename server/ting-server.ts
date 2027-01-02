import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { HOME_PATH, LOGIN_PATH, movedPage, MOVED_PATHS, PAGES, type PageContext } from "../shared/pages.ts";
import { Accounts } from "./accounts/accounts.ts";
import { Authorizations, CALLBACK_PATH, type AuthorizationOptions } from "./accounts/authorizations.ts";
import { sendCallbackPage } from "./accounts/callback-page.ts";
import { hostId } from "./accounts/host-id.ts";
import { OAuthClient } from "./accounts/oauth-client.ts";
import { createOAuthLogger, type OAuthLogSink } from "./accounts/oauth-log.ts";
import { PRODUCTION_VENDORS } from "./accounts/providers.ts";
import { Quotas } from "./accounts/quota.ts";
import type { VendorAdapter } from "./accounts/vendor.ts";
import { readAccessState, type AccessState } from "./access-state.ts";
import { createAdminApi, publicUrlState, type Services } from "./admin-api.ts";
import { AdminAuth } from "./admin-auth.ts";
import { ApiKeys } from "./api-keys.ts";
import { CcrEntryStore, PersistentCcrStore, VolatileCcrStore } from "./ccr-store.ts";
import { Combos } from "./combos.ts";
import type { Config } from "./config.ts";
import { ContextAccess } from "./context-access.ts";
import { ContextAdmin } from "./context-admin.ts";
import { holdsContext } from "./context-format.ts";
import { ContextPruner } from "./context-pruner.ts";
import { DraftTests, type DraftLimits } from "./draft-tests.ts";
import { Egress } from "./egress.ts";
import { HISTORY_FILE } from "./history/format.ts";
import { History, type HistoryConfig } from "./history/history.ts";
import { createRecorder } from "./history/recorder.ts";
import { createBoundary, sendError, type RequestContext } from "./http-boundary.ts";
import { WorkBudget } from "./inference/budget.ts";
import { createInference, DEFAULT_LIMITS, type InferenceLimits } from "./inference/gateway.ts";
import { combineHooks, type InferenceHooks } from "./inference/telemetry.ts";
import { CcrRetrieveContextBackend, type RetrieveContextBackend } from "./mcp/context.ts";
import { createMcpHandler } from "./mcp/server.ts";
import { AVAILABLE_RULES, type Rule } from "./modifier-rules.ts";
import { Modifiers } from "./modifiers.ts";
import { PersistentPrefixLedger, PrefixLedger, VolatilePrefixLedger } from "./prefix-ledger.ts";
import { Pricing } from "./pricing.ts";
import { PromptPacks } from "./prompt-packs.ts";
import { Providers } from "./providers.ts";
import { PublicUrlSetting } from "./public-url.ts";
import { sendRecoveryPage } from "./recovery-page.ts";
import { SecretStore } from "./secret-store.ts";
import { SessionBindings } from "./session-bindings.ts";
import { HeadroomOperations } from "./sidecar-api.ts";
import { HeadroomSidecarManager, type HeadroomSidecarManagerOptions } from "./sidecars/headroom-manager.ts";
import { TokenVerifier } from "./token-verifier.ts";
import { TokenizerService } from "./tokenizers/service.ts";
import { presentedSessions } from "./session-cookie.ts";
import { allowsAdmin, allowsLoginPage, classifyTransport, type Ingress } from "./transport.ts";

export interface Renderer {
  page(req: IncomingMessage, res: ServerResponse, context: PageContext, search: string): Promise<void>;
  asset(req: IncomingMessage, res: ServerResponse, path: string): Promise<void>;
}

export interface TingServerOptions {
  config: Config;
  db: DatabaseSync;
  renderer: Renderer;
  /** Tests add synthetic endpoints here. server/main.ts never does. */
  extraRoutes?: ((context: RequestContext) => Promise<boolean>) | undefined;
  inferenceLimits?: Partial<InferenceLimits> | undefined;
  inferenceHooks?: InferenceHooks | undefined;
  /** The rules that profiles can contain. Defaults to those of this release; tests pass their own. */
  modifierRules?: readonly Rule[] | undefined;
  sessionLimits?: { perKey: number; total: number } | undefined;
  historyConfig?: HistoryConfig | undefined;
  /**
   * Vendors whose accounts can be used. Defaults to all 7 production OAuth
   * vendors; tests may pass [] or synthetic adapters.
   */
  vendorAdapters?: readonly VendorAdapter[] | undefined;
  authorizationOptions?: AuthorizationOptions | undefined;
  draftLimits?: Partial<DraftLimits> | undefined;
  oauthLogSink?: OAuthLogSink | undefined;
  /** Optional override for the built-in MCP `ting_router_retrieve_context` backend (returns `not_found` until Phase 2). */
  mcpContextBackend?: RetrieveContextBackend | undefined;
  /** Optional overrides for the managed Headroom sidecar (used in tests). */
  headroomOptions?: Partial<HeadroomSidecarManagerOptions> | undefined;
}

const PAGE_PATHS = new Set(["/", LOGIN_PATH, ...MOVED_PATHS, ...PAGES.map((page) => page.path)]);

export interface TingServers {
  /** For TING_HOST and TING_PORT. */
  direct: Server;
  /** Optional, for a TLS reverse proxy on this machine that states the protocol. Must listen on loopback only. */
  tlsProxy: Server;
  history: History;
  /** Ends provider connections and stores the last history entries. Call it after both servers were closed. */
  close(): Promise<void>;
}

export function createTingServer({ config, db, renderer, extraRoutes, inferenceLimits, inferenceHooks, modifierRules = AVAILABLE_RULES, sessionLimits, historyConfig, vendorAdapters = PRODUCTION_VENDORS, authorizationOptions, draftLimits, oauthLogSink, mcpContextBackend, headroomOptions }: TingServerOptions): TingServers {
  const secrets = new SecretStore(db, config.keyFile, () => holdsContext(config));
  const pruner = new ContextPruner(config);
  const context = new ContextAccess(config);
  const vendors = new Map(vendorAdapters.map((vendor) => [vendor.info.id, vendor]));
  const providers = new Providers(db, secrets, config.privateUpstreams, new Set(vendorAdapters.filter(({ inference }) => inference !== null).map(({ info }) => info.id)));
  const history = new History(join(config.historyDir, HISTORY_FILE), historyConfig);
  const pricing = new Pricing(db);
  const egress = new Egress(db, secrets, config.privateUpstreams);
  const oauthLog = createOAuthLogger({ ...(oauthLogSink ? { sink: oauthLogSink } : {}), history: (name, fields) => history.log(name, fields) });
  const oauth = new OAuthClient(egress, oauthLog);
  const accounts = new Accounts(db, secrets, providers, oauth, vendors, { logger: oauthLog });
  const authorizations = new Authorizations(accounts, oauth, () => hostId(config.dataDir), { ...authorizationOptions, logger: oauthLog });
  const work = new WorkBudget(inferenceLimits?.maxWorkBytes ?? DEFAULT_LIMITS.maxWorkBytes);
  const volatileMaxBytes = Math.min(config.context.maxBytes, 64 * 1024 * 1024);
  const volatileTtlMs = Math.min(config.context.ttlMs, 24 * 60 * 60 * 1000);
  const volatileCcr = new VolatileCcrStore({ maxBytes: volatileMaxBytes, ttlMs: volatileTtlMs, work });
  const ccrStore = new CcrEntryStore(new PersistentCcrStore(context, work), volatileCcr);
  const volatileLedger = new VolatilePrefixLedger({ maxBytes: volatileMaxBytes, ttlMs: volatileTtlMs, work, ccr: volatileCcr });
  const prefixLedger = new PrefixLedger(new PersistentPrefixLedger(context, { work }), volatileLedger);
  const headroomOps = new HeadroomOperations(config.dataDir);
  const tokenizers = new TokenizerService();
  const tokenVerifier = new TokenVerifier(egress, providers);
  const services: Services = {
    port: config.port,
    auth: new AdminAuth(db),
    keys: new ApiKeys(db),
    publicUrl: new PublicUrlSetting(db),
    secrets,
    providers,
    drafts: new DraftTests(draftLimits),
    egress,
    combos: new Combos(db, providers),
    modifiers: new Modifiers(db, modifierRules),
    packs: new PromptPacks(db),
    availableRules: modifierRules,
    work,
    tokenizers,
    tokenVerifier,
    contextAdmin: new ContextAdmin(config),
    sessions: new SessionBindings(db, sessionLimits),
    pricing,
    history,
    vendors,
    accounts,
    authorizations,
    quotas: new Quotas(egress, accounts, vendors, Date.now, oauthLog),
    headroom: new HeadroomSidecarManager({
      dataDir: config.dataDir,
      egress,
      onLog: (name, fields) => {
        if (name.endsWith("_failed") || name === "headroom.crashed" || name === "headroom.restart_exhausted") {
          console.warn(`[${name}]`, fields ?? {});
        }
      },
      ...headroomOptions,
    }),
    headroomOps,
    oauthLog,
  };
  const api = createAdminApi(services);
  services.headroom.boot();
  const mcp = createMcpHandler({
    db,
    keys: services.keys,
    packs: services.packs,
    work,
    contextBackend: mcpContextBackend ?? new CcrRetrieveContextBackend(ccrStore),
  });
  const inference = createInference({ ...services, context, headroom: services.headroom, prefixLedger, ccrStore, mcpUrl: () => `${publicUrlState(services).effective}/mcp` }, { limits: inferenceLimits, rules: modifierRules, hooks: combineHooks(createRecorder(db, pricing, history), inferenceHooks ?? {}), work });
  /** Requests for a model that have not ended here, whether or not their connection is still open. */
  const running = new Set<Promise<void>>();
  const transportOf = (req: IncomingMessage, ingress: Ingress, { publicUrl, initialized }: AccessState) =>
    classifyTransport(req, ingress, publicUrl, config.port, publicUrl === null && !initialized);
  const callApi = (context: RequestContext, ingress: Ingress, state: AccessState) =>
    api(context, { revision: state.revision, transport: transportOf(context.req, ingress, state), currentTransport: () => transportOf(context.req, ingress, readAccessState(db)) });

  const app = async (context: RequestContext, ingress: Ingress, state: AccessState): Promise<void> => {
    const { req, res, path, search, basePath } = context;
    if (extraRoutes && (await extraRoutes(context))) return;
    if (path.startsWith("/api/")) return callApi(context, ingress, state);
    const transport = transportOf(req, ingress, state);
    if (path === "/mcp") {
      const request = mcp(context, transport).finally(() => running.delete(request));
      running.add(request);
      return request;
    }
    if (path.startsWith("/v1/")) {
      const request = inference(context, transport).finally(() => running.delete(request));
      running.add(request);
      return request;
    }

    const isAsset = path.startsWith("/_next/static/");
    const isCallback = path === CALLBACK_PATH && vendors.size > 0;
    if (!isAsset && !isCallback && !PAGE_PATHS.has(path)) return sendError(res, 404, "not_found", "Not found.");
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      return sendError(res, 405, "method_not_allowed", "Method not allowed.");
    }
    if (isAsset) return renderer.asset(req, res, path);
    // Without a check of the session, which the browser leaves out after a visit to another site.
    if (isCallback) return sendCallbackPage(res, allowsAdmin(transport));

    // Without admin access there is still the login page, which then only explains how to connect.
    const signInAllowed = allowsLoginPage(transport);
    const signedIn = allowsAdmin(transport) && services.auth.findSession(presentedSessions(req)) !== null;
    if (path === "/" || signedIn === (path === LOGIN_PATH)) {
      res.writeHead(303, { Location: basePath + (signedIn ? HOME_PATH : LOGIN_PATH) }).end();
      return;
    }
    const moved = movedPage(path, search);
    if (moved !== null) {
      res.writeHead(303, { Location: basePath + moved }).end();
      return;
    }
    const page = {
      path,
      signInAllowed,
      initialized: state.initialized,
      publicUrl: publicUrlState(services),
    };
    await renderer.page(req, res, page, search);
  };

  const recovery = async (context: RequestContext, ingress: Ingress, state: AccessState): Promise<void> => {
    const { req, res, path } = context;
    if (path.startsWith("/api/")) return callApi(context, ingress, state);
    if (path === "/" && (req.method === "GET" || req.method === "HEAD")) return sendRecoveryPage(res, allowsLoginPage(transportOf(req, ingress, state)));
    sendError(res, 404, "not_found", "Not found.");
  };

  const createServer = (ingress: Ingress): Server => {
    const server = http.createServer(
      { maxHeaderSize: 16 * 1024, headersTimeout: 20_000, requestTimeout: 60_000 },
      (req, res) => {
        // Read once, before anything else, so that the path, the origin and the revision belong together.
        let state: AccessState;
        createBoundary({
          getMountPath: () => (state = readAccessState(db)).publicUrl?.mountPath ?? null,
          app: (context) => app(context, ingress, state),
          recovery: (context) => recovery(context, ingress, state),
        })(req, res);
      },
    );
    server.maxConnections = 1_024;
    // Without a limit on the number, which would hide later duplicates. The size limit remains.
    server.maxHeadersCount = 0;
    return server;
  };
  return {
    direct: createServer("direct"),
    tlsProxy: createServer("tls-proxy"),
    history,
    close: async () => {
      // What a vendor has already issued is stored or given back, but a stop does not wait for a slow vendor.
      await Promise.race([Promise.all([authorizations.close(), accounts.close()]), delay(5_000, undefined, { ref: false })]);
      await services.egress.close();
      // Their connections are closed, but each is recorded only when it has ended.
      await Promise.race([Promise.allSettled(running), delay(5_000, undefined, { ref: false })]);
      await Promise.all([history.close(), pruner.close(), context.close(), services.contextAdmin.close(), tokenizers.close(), services.headroom.close()]);
      volatileLedger.close();
      volatileCcr.close();
    },
  };
}
