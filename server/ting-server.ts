import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { LOGIN_PATH, PAGES, type PageContext } from "../shared/pages.ts";
import { createAdminApi, publicUrlState, type Services } from "./admin-api.ts";
import { AdminAuth } from "./admin-auth.ts";
import { ApiKeys } from "./api-keys.ts";
import type { Config } from "./config.ts";
import { createBoundary, sendError, type RequestContext } from "./http-boundary.ts";
import { PublicUrlSetting } from "./public-url.ts";
import { sendRecoveryPage } from "./recovery-page.ts";
import { presentedSessions } from "./session-cookie.ts";
import { classifyTransport, type Ingress } from "./transport.ts";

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
}

const PAGE_PATHS = new Set([LOGIN_PATH, ...PAGES.map((page) => page.path)]);

export interface TingServers {
  /** For TING_HOST and TING_PORT. */
  direct: Server;
  /** For a TLS reverse proxy on this machine. Must listen on loopback only. */
  tlsProxy: Server;
}

export function createTingServer({ config, db, renderer, extraRoutes }: TingServerOptions): TingServers {
  const services: Services = {
    port: config.port,
    auth: new AdminAuth(db),
    keys: new ApiKeys(db),
    publicUrl: new PublicUrlSetting(db),
  };
  const api = createAdminApi(services);
  const transportOf = (req: IncomingMessage, ingress: Ingress) => classifyTransport(req, ingress, services.publicUrl.get(), config.port);

  const app = async (context: RequestContext, ingress: Ingress): Promise<void> => {
    const { req, res, path, search, basePath } = context;
    if (extraRoutes && (await extraRoutes(context))) return;
    const transport = transportOf(req, ingress);
    if (path.startsWith("/api/")) return api(context, transport);

    const isAsset = path.startsWith("/_next/static/");
    if (!isAsset && !PAGE_PATHS.has(path)) return sendError(res, 404, "not_found", "Not found.");
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      return sendError(res, 405, "method_not_allowed", "Method not allowed.");
    }
    if (isAsset) return renderer.asset(req, res, path);

    // Untrusted transports still get the login page, which then only explains how to connect.
    const signedIn = transport.trusted && services.auth.findSession(presentedSessions(req)) !== null;
    if (signedIn === (path === LOGIN_PATH)) {
      res.writeHead(303, { Location: basePath + (signedIn ? "/" : LOGIN_PATH) }).end();
      return;
    }
    const page = {
      path,
      signInAllowed: transport.trusted,
      initialized: services.auth.isInitialized(),
      publicUrl: publicUrlState(services),
    };
    await renderer.page(req, res, page, search);
  };

  const recovery = async (context: RequestContext, ingress: Ingress): Promise<void> => {
    const { req, res, path } = context;
    const transport = transportOf(req, ingress);
    if (path.startsWith("/api/")) return api(context, transport);
    if (path === "/" && (req.method === "GET" || req.method === "HEAD")) return sendRecoveryPage(res, transport.trusted);
    sendError(res, 404, "not_found", "Not found.");
  };

  const createServer = (ingress: Ingress): Server => {
    const server = http.createServer(
      { maxHeaderSize: 16 * 1024, headersTimeout: 20_000, requestTimeout: 60_000 },
      createBoundary({
        getMountPath: () => services.publicUrl.get()?.mountPath ?? "",
        app: (context) => app(context, ingress),
        recovery: (context) => recovery(context, ingress),
      }),
    );
    server.maxConnections = 1_024;
    return server;
  };
  return { direct: createServer("direct"), tlsProxy: createServer("tls-proxy") };
}
