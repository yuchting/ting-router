import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { CONTEXT_HEADER } from "../shared/pages.ts";
import type { Renderer } from "./ting-server.ts";

type ClosableRenderer = Renderer & { close(): Promise<void> };

const ASSET_REQUEST_HEADERS = ["accept-encoding", "if-none-match", "if-modified-since", "range"] as const;

/** Without a usable frontend build, /setup and the admin API must still start. */
export async function loadRenderer(): Promise<ClosableRenderer> {
  try {
    return await createNextRenderer();
  } catch (error) {
    console.error(`The console frontend could not start: ${error instanceof Error ? error.message : "unknown error"}`);
    console.error("Only /setup and the admin API are available. Run npm run build, then restart.");
    const unavailable = async (_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("The console frontend is not available. Use /setup on the server, or rebuild and restart ting-router.\n");
    };
    return { page: unavailable, asset: unavailable, close: async () => undefined };
  }
}

/** Runs the production build in-process. Next only sees mount-relative paths and headers chosen here. */
export async function createNextRenderer(): Promise<ClosableRenderer> {
  // Imported here so that a broken Next installation is also survivable.
  const { default: next } = await import("next");
  const app = next({
    dev: false,
    dir: fileURLToPath(new URL("..", import.meta.url)),
    // Next attaches a WebSocket upgrade listener to this server. Giving it one
    // that never listens keeps upgrade requests inside our own boundary.
    httpServer: http.createServer(),
  });
  await app.prepare();
  const handle = app.getRequestHandler();

  return {
    async page(req, res, context, search) {
      const nonce = randomBytes(16).toString("base64");
      const policy = [
        "default-src 'self'",
        `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`,
        `style-src 'self' 'nonce-${nonce}'`,
        "img-src 'self' data:",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join("; ");
      res.setHeader("Content-Security-Policy", policy);
      replaceHeaders(req, ["accept-encoding"], {
        accept: "text/html",
        // Next reads the nonce for its own scripts from this request header.
        "content-security-policy": policy,
        [CONTEXT_HEADER]: JSON.stringify(context),
      });
      req.url = context.path + search;
      await handle(req, res);
    },
    async asset(req, res, path) {
      res.removeHeader("Cache-Control");
      replaceHeaders(req, ASSET_REQUEST_HEADERS, {});
      req.url = path;
      await handle(req, res);
    },
    close: () => app.close(),
  };
}

function replaceHeaders(req: IncomingMessage, keep: readonly string[], extra: Record<string, string>): void {
  const kept = Object.entries(req.headers).filter(([name]) => keep.includes(name));
  req.headers = { host: "localhost", ...Object.fromEntries(kept), ...extra };
}
