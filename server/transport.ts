import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import type { PublicBaseUrl } from "../shared/mount.ts";

/** The listener that accepted a connection. Clients cannot influence this. */
export type Ingress = "direct" | "tls-proxy";

/**
 * How a request reached this server. Without trust, neither API keys nor admin
 * access are possible. `origins` are the only browser origins that may use
 * admin access over it, first the one that was most likely opened. There can
 * be none.
 */
export type Transport = { trusted: false } | { trusted: true; origins: readonly string[] };

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The main listener accepts plain HTTP from everywhere. Whether it is reachable,
 * and whether TLS protects the way to it, is up to the operator. The origins are:
 *
 * - the origin of the configured public URL. This server cannot see whether a
 *   proxy with TLS is in front, but the browser's Origin tells https from http.
 * - always the loopback address that was opened, for recovery at /setup.
 * - without a public URL, any IP address that was opened. Names are left out,
 *   because everybody can point a name of their own at this server.
 *
 * Forwarding headers are never read here. The listener for TLS proxies keeps its
 * own contract: the proxy has to state that the client used HTTPS.
 */
export function classifyTransport(req: IncomingMessage, ingress: Ingress, publicUrl: PublicBaseUrl | null, port: number): Transport {
  if (ingress === "tls-proxy") {
    const isStated = isLoopback(req.socket.remoteAddress) && isLoopback(req.socket.localAddress) && req.headers["x-forwarded-proto"] === "https";
    return isStated && publicUrl?.origin.startsWith("https:") ? { trusted: true, origins: [publicUrl.origin] } : { trusted: false };
  }
  const opened = addressOpened(req.headers.host, port);
  const origins = opened && (!publicUrl || LOOPBACK_HOSTNAMES.has(opened.hostname)) ? [opened.origin] : [];
  if (publicUrl) origins.push(publicUrl.origin);
  return { trusted: true, origins };
}

export function allowsAdmin(transport: Transport): boolean {
  return transport.trusted && transport.origins.length > 0;
}

/** The Host header, if it is exactly an IP address or localhost with the port of this server. */
function addressOpened(host: string | undefined, port: number): URL | null {
  const address = `http://${host ?? ""}`;
  if (!URL.canParse(address)) return null;
  const url = new URL(address);
  // Refuses every spelling that a browser would not send, and anything besides host and port.
  if (url.origin !== address || Number(url.port || 80) !== port) return null;
  return url.hostname === "localhost" || isIP(url.hostname.replace(/^\[(.*)\]$/, "$1")) !== 0 ? url : null;
}

function isLoopback(address: string | undefined): boolean {
  return address !== undefined && (address === "::1" || /^(?:::ffff:)?127\.\d+\.\d+\.\d+$/.test(address));
}
