import http, { type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { STANDALONE_PAGE_CSS } from "../../shared/design-tokens.ts";
import { AppError } from "../errors.ts";
import { safeUrl, summarizeError, type OAuthLogger } from "./oauth-log.ts";
import type { FixedRedirect } from "./vendor.ts";

export interface LoopbackListener {
  redirectUri: string;
  close(): Promise<void>;
}

export interface LoopbackListenerLogger {
  vendor: string;
  log: OAuthLogger;
}

function sendResult(res: ServerResponse, status: number, ok: boolean, message: string): void {
  const title = ok ? "Sign-in complete" : "Sign-in not completed";
  const escaped = message.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "Referrer-Policy": "no-referrer",
    Connection: "close",
  });
  res.end(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} - ting-router</title>
<style>${STANDALONE_PAGE_CSS}</style>
</head>
<body><main><h1>${title}</h1><p>${escaped}</p><p>You can close this tab and return to ting-router.</p></main></body>
</html>`);
}

function listenOn(server: http.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => reject(error);
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", onError);
      const address = server.address() as AddressInfo | null;
      if (!address) return reject(new Error("Loopback listener did not bind a port."));
      resolve(address.port);
    });
  });
}

/**
 * Temporary loopback-only HTTP listener started on demand when an admin picks
 * the automatic localhost callback flow. Never binds non-loopback interfaces.
 */
export async function startLoopbackListener(
  redirect: FixedRedirect,
  onCallback: (params: URLSearchParams) => Promise<{ ok: boolean; status?: number; message: string }>,
  logger?: LoopbackListenerLogger,
): Promise<LoopbackListener> {
  const server = http.createServer((req, res) => {
    const rawUrl = req.url ?? "/";
    const url = URL.canParse(rawUrl, "http://127.0.0.1") ? new URL(rawUrl, "http://127.0.0.1") : null;
    if (!url || url.pathname !== redirect.path) {
      logger?.log.warn("loopback.ignored", { vendor: logger.vendor, method: req.method ?? "UNKNOWN", path: url?.pathname, status: 404 });
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Referrer-Policy": "no-referrer" }).end("Not found.");
      return;
    }
    if (req.method !== "GET") {
      logger?.log.warn("loopback.ignored", { vendor: logger.vendor, method: req.method ?? "UNKNOWN", path: url.pathname, status: 405 });
      res.writeHead(405, { Allow: "GET", "Content-Type": "text/plain; charset=utf-8", "Referrer-Policy": "no-referrer" }).end("Method not allowed.");
      return;
    }
    void onCallback(url.searchParams).then(
      (result) => sendResult(res, result.status ?? (result.ok ? 200 : 400), result.ok, result.message),
      (error: unknown) => {
        logger?.log.error("loopback.callback_error", { vendor: logger.vendor, ...summarizeError(error) });
        sendResult(res, 500, false, "The sign-in could not be processed. Return to ting-router and try again.");
      },
    );
  });

  let actualPort: number;
  try {
    actualPort = await listenOn(server, redirect.port);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    logger?.log.warn("loopback.bind_failed", { vendor: logger.vendor, port: redirect.port, errCode: code, fallbackEphemeral: Boolean(redirect.fallbackEphemeral) });
    if (code === "EADDRINUSE" && redirect.fallbackEphemeral) {
      actualPort = await listenOn(server, 0);
    } else if (code === "EADDRINUSE") {
      server.close();
      throw new AppError(409, "callback_port_in_use", `Port ${redirect.port} is already in use on this machine. Use the copy/paste sign-in flow instead.`);
    } else {
      server.close();
      throw error;
    }
  }

  const redirectUri = `http://${redirect.host}:${actualPort}${redirect.path}`;
  logger?.log.info("loopback.listening", { vendor: logger.vendor, redirect: safeUrl(redirectUri) });
  let closed = false;
  return {
    redirectUri,
    close: async () => {
      if (closed) return;
      closed = true;
      // Allow any in-flight callback response to finish writing before forcing shutdown.
      server.closeIdleConnections();
      const forceTimer = setTimeout(() => server.closeAllConnections(), 500).unref();
      await new Promise<void>((resolve) =>
        server.close(() => {
          clearTimeout(forceTimer);
          resolve();
        }),
      );
    },
  };
}
