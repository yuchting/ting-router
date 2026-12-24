import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";

export interface Listening {
  origin: string;
  close(): Promise<void>;
}

export async function listenLoopback(server: http.Server, { scheme = "http", port = 0 } = {}): Promise<Listening> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return {
    origin: `${scheme}://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}

export interface ProxyFixture extends Listening {
  strayRequests: string[];
}

/**
 * A prefix-preserving reverse proxy sharing its origin with another service.
 * Anything outside the prefix is answered by that service and recorded, so a
 * test can prove the application never leaks a request out of its mount. With
 * TLS it follows the documented contract and overwrites X-Forwarded-Proto.
 */
export async function startProxy(upstream: () => string, prefix: () => string, tls?: { key: string; cert: string }): Promise<ProxyFixture> {
  const strayRequests: string[] = [];
  const forward = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const target = req.url ?? "/";
    const mount = prefix();
    const path = target.split("?")[0] ?? "";
    if (path !== mount && !path.startsWith(`${mount}/`)) {
      strayRequests.push(target);
      res.writeHead(418, { "content-type": "text/plain" }).end("other service");
      return;
    }
    const headers = tls ? { ...req.headers, "x-forwarded-proto": "https" } : req.headers;
    const outgoing = http.request(upstream() + target, { method: req.method ?? "GET", headers }, (incoming) => {
      res.writeHead(incoming.statusCode ?? 502, incoming.headers);
      res.flushHeaders();
      incoming.pipe(res);
      incoming.on("error", () => res.destroy());
    });
    outgoing.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
    res.on("close", () => outgoing.destroy());
    req.pipe(outgoing);
  };
  const server = tls ? https.createServer(tls, forward) : http.createServer(forward);
  return { ...(await listenLoopback(server, { scheme: tls ? "https" : "http" })), strayRequests };
}
