import http from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { AuthorizationOptions } from "../../server/accounts/authorizations.ts";
import type { OAuthLogSink } from "../../server/accounts/oauth-log.ts";
import type { VendorAdapter } from "../../server/accounts/vendor.ts";
import { AdminAuth, INITIAL_PASSWORD } from "../../server/admin-auth.ts";
import { openDatabase } from "../../server/database.ts";
import type { History, HistoryConfig } from "../../server/history/history.ts";
import type { DraftLimits } from "../../server/draft-tests.ts";
import type { RequestContext } from "../../server/http-boundary.ts";
import type { InferenceLimits } from "../../server/inference/gateway.ts";
import type { InferenceHooks } from "../../server/inference/telemetry.ts";
import type { Rule } from "../../server/modifier-rules.ts";
import type { HeadroomSidecarManagerOptions } from "../../server/sidecars/headroom-manager.ts";
import { PublicUrlSetting } from "../../server/public-url.ts";
import { createTingServer, type Renderer } from "../../server/ting-server.ts";
import { listenLoopback } from "./proxy.ts";
import { tempDir } from "./temp.ts";

export const PASSWORD = "synthetic-password-1";

/**
 * A free port below the range from which the system takes ports for outgoing
 * connections. One of those could be in use again before the server listens.
 */
export async function freePort(): Promise<number> {
  for (;;) {
    const port = 12_000 + Math.floor(Math.random() * 20_000);
    const probe = createServer();
    const isFree = await new Promise<boolean>((resolve) => probe.once("error", () => resolve(false)).listen(port, "127.0.0.1", () => resolve(true)));
    if (!isFree) continue;
    await new Promise((resolve) => probe.close(resolve));
    return port;
  }
}

export interface TestInstance {
  /** The direct listener. */
  origin: string;
  port: number;
  /** The listener reserved for a TLS proxy. Speaks plain HTTP. */
  tlsOrigin: string;
  dataDir: string;
  db: DatabaseSync;
  auth: AdminAuth;
  publicUrl: PublicUrlSetting;
  history: History;
  stop(): Promise<void>;
}

export interface StartOptions {
  renderer?: Renderer;
  extraRoutes?: (context: RequestContext) => Promise<boolean>;
  bootstrapped?: boolean;
  /** The directory of a server that still runs, for a second one on the same files. It is not removed. */
  dataDir?: string;
  /** Exact origins of local fixtures that providers may use. */
  privateUpstreams?: ReadonlySet<string>;
  limits?: Partial<InferenceLimits>;
  hooks?: InferenceHooks;
  rules?: readonly Rule[];
  sessionLimits?: { perKey: number; total: number };
  history?: HistoryConfig;
  /** Without them the server is as in production, which has none. */
  vendors?: readonly VendorAdapter[];
  authorization?: AuthorizationOptions;
  draftLimits?: Partial<DraftLimits>;
  /** Pretends every connection comes from this address, without an external listener. */
  peerAddress?: string;
  /** Overrides OAuth diagnostic log sink (silent by default in tests). */
  oauthLogSink?: OAuthLogSink;
  /** Optional overrides for the managed Headroom sidecar. */
  headroomOptions?: Partial<HeadroomSidecarManagerOptions>;
  /** Optional override for `context.maxBytes` (for testing size-cap behavior). */
  contextMaxBytes?: number;
}

export async function startTing(options: StartOptions = {}): Promise<TestInstance> {
  const dir = options.dataDir === undefined ? tempDir() : { path: options.dataDir, remove: () => undefined };
  const port = await freePort();
  const db = openDatabase(join(dir.path, "ting.db"));
  const auth = new AdminAuth(db);
  if (options.bootstrapped ?? true) {
    await auth.bootstrap({ initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD });
  }
  const renderer: Renderer = options.renderer ?? {
    page: async (_req, res, page) => void res.end(`page ${page.path}`),
    asset: async (_req, res) => void res.end("asset"),
  };
  const servers = createTingServer({
    config: { host: "127.0.0.1", port, tlsProxyPort: null, dataDir: dir.path, historyDir: dir.path, keyFile: join(dir.path, "provider.key"), privateUpstreams: options.privateUpstreams ?? new Set(), context: { path: join(dir.path, "context.db"), maxBytes: options.contextMaxBytes ?? 512 * 1024 * 1024, ttlMs: 7 * 24 * 60 * 60 * 1000 } }, db, renderer, extraRoutes: options.extraRoutes, inferenceLimits: options.limits,
    inferenceHooks: options.hooks, modifierRules: options.rules, sessionLimits: options.sessionLimits, historyConfig: options.history, vendorAdapters: options.vendors, authorizationOptions: options.authorization, draftLimits: options.draftLimits, oauthLogSink: options.oauthLogSink ?? (() => undefined), headroomOptions: options.headroomOptions,
  });
  if (options.peerAddress) {
    for (const server of [servers.direct, servers.tlsProxy]) {
      server.on("connection", (socket) => Object.defineProperty(socket, "remoteAddress", { value: options.peerAddress }));
    }
  }
  const direct = await listenLoopback(servers.direct, { port });
  const tlsProxy = await listenLoopback(servers.tlsProxy);
  return {
    origin: direct.origin,
    port,
    dataDir: dir.path,
    tlsOrigin: tlsProxy.origin,
    db,
    auth,
    publicUrl: new PublicUrlSetting(db),
    history: servers.history,
    stop: async () => {
      await Promise.all([direct.close(), tlsProxy.close()]);
      await servers.close();
      db.close();
      dir.remove();
    },
  };
}

/** A tiny cookie-aware client that can present any browser origin. */
export class Client {
  cookie = "";
  readonly base: string;
  readonly browserOrigin: string;
  readonly proxyHeaders: Record<string, string>;

  constructor(base: string, browserOrigin = new URL(base).origin, proxyHeaders: Record<string, string> = {}) {
    this.base = base;
    this.browserOrigin = browserOrigin;
    this.proxyHeaders = proxyHeaders;
  }

  async send(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const response = await fetch(this.base + path, {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
      headers: {
        ...(method === "GET" ? {} : { origin: this.browserOrigin }),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...this.proxyHeaders,
        ...headers,
      },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    const setCookies = response.headers.getSetCookie();
    const live = setCookies.find((cookie) => !cookie.includes("Max-Age=0"));
    if (live) this.cookie = live.split(";")[0]!;
    const text = await response.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      // Not every response is JSON.
    }
    return { status: response.status, headers: response.headers, setCookies, text, json };
  }

  login(password = PASSWORD) {
    return this.send("POST", "/api/login", { password });
  }
}

/** Sends a request target verbatim; fetch() would normalize it first. */
export function rawRequest(origin: string, options: http.RequestOptions, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(origin, options, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (chunk) => (text += chunk)).on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}
