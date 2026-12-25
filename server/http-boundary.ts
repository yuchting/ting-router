import type { IncomingMessage, ServerResponse } from "node:http";
import { externalTarget, resolveTarget, RECOVERY_PATH } from "../shared/mount.ts";

export interface RequestContext {
  req: IncomingMessage;
  res: ServerResponse;
  /** Path below the surface root; always starts with "/". */
  path: string;
  search: string;
  /** Externally visible prefix of this surface: the mount path or "/setup". */
  basePath: string;
  surface: "app" | "recovery";
}

export type Handler = (context: RequestContext) => void | Promise<void>;

export interface BoundaryOptions {
  /** From the public URL. Null while none is configured. */
  getMountPath(): string | null;
  app: Handler;
  recovery: Handler;
}

/** Turns raw request targets into mount-relative contexts. Nothing downstream parses prefixes. */
export function createBoundary(options: BoundaryOptions) {
  return (req: IncomingMessage, res: ServerResponse): void => {
    void handle(options, req, res).catch((error: unknown) => {
      console.error("request failed:", error instanceof Error ? error.name : "unknown error");
      if (res.headersSent) res.destroy();
      else sendError(res, 500, "internal_error", "Internal server error.");
    });
  };
}

async function handle(options: BoundaryOptions, req: IncomingMessage, res: ServerResponse): Promise<void> {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("Cache-Control", "no-store");

  // Repeated headers are joined, so that they are refused like any other wrong value.
  const header = (name: string) => req.headersDistinct[name]?.join();
  const external = externalTarget(req.url ?? "", options.getMountPath(), { prefix: header("x-forwarded-prefix"), originalUri: header("x-ting-original-uri") });
  if (external === "bad_prefix") return sendError(res, 400, external, "X-Forwarded-Prefix must be one path such as /ting, and not a reserved name.");
  if (external === "bad_original_uri") return sendError(res, 400, external, "X-Ting-Original-Uri does not fit the received path and X-Forwarded-Prefix. The path must be spelled in its plain form.");
  const { mountPath } = external;
  const target = resolveTarget(external.target, mountPath);
  if (target.kind === "malformed") return sendError(res, 400, "bad_path", "Malformed or encoded request path.");
  if (target.kind === "outside") return sendError(res, 404, "not_found", "Not found.");

  const { kind: surface, path, search } = target;
  const basePath = surface === "recovery" ? RECOVERY_PATH : mountPath;
  const externalPath = external.target.split("?", 1)[0] ?? "";

  // Documents use relative URLs, so each page needs exactly one spelling:
  // "/mount/" and "/setup" for the roots, no trailing slash below them.
  const canonical = path === "/" ? (surface === "recovery" ? basePath : `${basePath}/`) : basePath + path.replace(/\/$/, "");
  if (externalPath !== canonical) {
    if (req.method === "GET" || req.method === "HEAD") {
      res.writeHead(308, { Location: canonical + search }).end();
      return;
    }
    return sendError(res, 404, "not_found", "Not found.");
  }
  await options[surface]({ req, res, path, search, basePath, surface });
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(body));
}

export function sendError(res: ServerResponse, status: number, code: string, message: string): void {
  sendJson(res, status, { error: { code, message } });
}
