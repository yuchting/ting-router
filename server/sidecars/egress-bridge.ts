import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { Duplex } from "node:stream";
import { EgressError, type Egress } from "../egress.ts";
import { parseUpstreamUrl } from "../upstream-url.ts";

export interface EgressProxyBridge {
  /** Loopback HTTP proxy URL carrying a random per-run credential. Never log or expose in argv/status. */
  readonly proxyUrl: string;
  readonly host: string;
  readonly port: number;
  /** Redacts bridge credentials and URL userinfo from text before logging or returning errors. */
  scrub(text: string): string;
  close(): Promise<void>;
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
]);

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function parseConnectAuthority(raw: string | undefined): { host: string; port: number } | null {
  if (!raw || raw.length > 520 || /[\s/?#\\@\x00-\x1f\x7f]/.test(raw)) return null;
  if (raw.startsWith("[")) {
    const close = raw.indexOf("]:");
    if (close <= 1) return null;
    const host = raw.slice(1, close);
    const portStr = raw.slice(close + 2);
    if (!/^\d{1,5}$/.test(portStr)) return null;
    const port = Number(portStr);
    return port >= 1 && port <= 65_535 ? { host, port } : null;
  }
  const colon = raw.lastIndexOf(":");
  if (colon <= 0) return null;
  const host = raw.slice(0, colon);
  const portStr = raw.slice(colon + 1);
  if (!host || host.includes(":") || !/^\d{1,5}$/.test(portStr)) return null;
  const port = Number(portStr);
  return port >= 1 && port <= 65_535 ? { host, port } : null;
}

function isAuthorized(headerValue: string | string[] | undefined, expectedDigest: Buffer): boolean {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (typeof raw !== "string") return false;
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/.exec(raw.trim());
  if (!match) return false;
  const decoded = Buffer.from(match[1]!, "base64").toString("utf8");
  return timingSafeEqual(sha256(decoded), expectedDigest);
}

function statusForEgressError(error: unknown): { code: number; reason: string } {
  if (error instanceof EgressError) {
    if (error.code === "upstream_not_allowed") return { code: 403, reason: "Forbidden" };
    if (error.code === "proxy_credential_required") return { code: 503, reason: "Service Unavailable" };
  }
  return { code: 502, reason: "Bad Gateway" };
}

function writeConnectError(socket: Duplex, code: number, reason: string, extraHeaders = ""): void {
  if (socket.destroyed) return;
  socket.end(`HTTP/1.1 ${code} ${reason}\r\nConnection: close\r\n${extraHeaders}\r\n`);
}

function pipeSockets(client: Duplex, upstream: Socket): void {
  const teardown = () => {
    if (!client.destroyed) client.destroy();
    if (!upstream.destroyed) upstream.destroy();
  };
  client.on("error", teardown).once("close", teardown);
  upstream.on("error", teardown).once("close", teardown);
  client.pipe(upstream).pipe(client);
}

function collectForwardHeaders(req: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower) || value === undefined) continue;
    headers[lower] = Array.isArray(value) ? value.join(", ") : value;
  }
  return headers;
}

/**
 * Loopback-only HTTP CONNECT (and plain HTTP GET) proxy bridge that dials every
 * outbound destination strictly through `Egress`. Protected by a random per-run
 * Basic credential so unrelated local processes cannot reuse it.
 */
export async function startEgressProxyBridge(egress: Egress): Promise<EgressProxyBridge> {
  const username = `ting-${randomBytes(12).toString("hex")}`;
  const password = randomBytes(24).toString("hex");
  const expectedAuthDigest = sha256(`${username}:${password}`);
  const basicToken = Buffer.from(`${username}:${password}`).toString("base64");
  const secrets = [
    basicToken,
    `${username}:${password}`,
    password,
    username,
    encodeURIComponent(password),
    encodeURIComponent(username),
  ].filter((value) => value.length > 0);

  const sockets = new Set<Duplex>();
  const pending = new Set<AbortController>();
  let closing = false;

  const track = (socket: Duplex): void => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
  };

  const server = http.createServer({ maxHeaderSize: 16 * 1024, requestTimeout: 60_000 }, (req, res) => {
    void handleHttpRequest(req, res);
  });

  async function handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isAuthorized(req.headers["proxy-authorization"], expectedAuthDigest)) {
      res.writeHead(407, {
        "proxy-authenticate": 'Basic realm="ting-router"',
        "connection": "close",
      }).end();
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405, { allow: "GET", connection: "close" }).end();
      return;
    }
    let parsedUrl;
    try {
      const rawUrl = req.url ?? "";
      if (!rawUrl.startsWith("http://")) {
        res.writeHead(400, { connection: "close" }).end();
        return;
      }
      parsedUrl = parseUpstreamUrl(rawUrl);
    } catch {
      res.writeHead(400, { connection: "close" }).end();
      return;
    }

    const controller = new AbortController();
    pending.add(controller);
    res.once("close", () => controller.abort());
    try {
      const response = await egress.request({
        url: parsedUrl,
        method: "GET",
        headers: collectForwardHeaders(req),
        signal: controller.signal,
      });
      const outHeaders: Record<string, string | string[]> = {};
      for (const [key, value] of Object.entries(response.headers)) {
        if (value === undefined || HOP_BY_HOP.has(key.toLowerCase())) continue;
        outHeaders[key] = value;
      }
      res.writeHead(response.statusCode, outHeaders);
      response.body.on("error", () => res.destroy());
      response.body.pipe(res);
    } catch (error) {
      if (!res.headersSent) {
        const { code, reason } = statusForEgressError(error);
        res.writeHead(code, { connection: "close" }).end(reason);
      } else {
        res.destroy();
      }
    } finally {
      pending.delete(controller);
    }
  }

  server.on("connection", (socket) => track(socket));
  server.on("connect", (req, clientSocket, head) => {
    track(clientSocket);
    if (closing) {
      writeConnectError(clientSocket, 503, "Service Unavailable");
      return;
    }
    if (!isAuthorized(req.headers["proxy-authorization"], expectedAuthDigest)) {
      writeConnectError(clientSocket, 407, "Proxy Authentication Required", 'Proxy-Authenticate: Basic realm="ting-router"\r\n');
      return;
    }
    const target = parseConnectAuthority(req.url);
    if (!target) {
      writeConnectError(clientSocket, 400, "Bad Request");
      return;
    }
    const controller = new AbortController();
    pending.add(controller);
    const onClientClose = () => controller.abort();
    clientSocket.once("close", onClientClose);
    void egress.openTunnel(target, controller.signal).then(
      (upstream) => {
        pending.delete(controller);
        clientSocket.off("close", onClientClose);
        if (closing || clientSocket.destroyed) {
          upstream.destroy();
          return;
        }
        track(upstream);
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstream.write(head);
        pipeSockets(clientSocket, upstream);
      },
      (error: unknown) => {
        pending.delete(controller);
        clientSocket.off("close", onClientClose);
        const { code, reason } = statusForEgressError(error);
        writeConnectError(clientSocket, code, reason);
      },
    );
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const { port } = server.address() as AddressInfo;
  const host = "127.0.0.1";
  const proxyUrl = `http://${username}:${password}@${host}:${port}`;

  const scrub = (text: string): string => {
    let out = text;
    for (const secret of secrets) {
      if (out.includes(secret)) out = out.replaceAll(secret, "[REDACTED]");
    }
    out = out.replace(/((?:https?|socks5h?):\/\/)[^\s/@]+@/gi, "$1[REDACTED]@");
    return out;
  };

  return {
    proxyUrl,
    host,
    port,
    scrub,
    close: async () => {
      closing = true;
      for (const controller of pending) controller.abort();
      pending.clear();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
