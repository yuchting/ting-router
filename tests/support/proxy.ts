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
 * TLS it follows the contract of TING_TLS_PROXY_PORT and overwrites
 * X-Forwarded-Proto, unless other headers to overwrite are given.
 *
 * With `strip` it removes the prefix and names it in X-Forwarded-Prefix instead,
 * with the original target in X-Ting-Original-Uri, as in the README.
 * It does not repair redirects, so a test sees what the server itself answers.
 */
export async function startProxy(upstream: () => string, prefix: () => string, tls?: { key: string; cert: string }, overwrite: Record<string, string> = tls ? { "x-forwarded-proto": "https" } : {}, strip = false): Promise<ProxyFixture> {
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
    if (strip && path === mount) {
      res.writeHead(308, { location: `${mount}/${target.slice(mount.length)}` }).end();
      return;
    }
    const forwarded = strip ? { "x-forwarded-host": req.headers.host, "x-forwarded-proto": tls ? "https" : "http", "x-forwarded-prefix": mount, "x-ting-original-uri": target } : {};
    const headers = { ...req.headers, ...forwarded, ...overwrite };
    const outgoing = http.request(upstream() + (strip ? target.slice(mount.length) : target), { method: req.method ?? "GET", headers }, (incoming) => {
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
