import type { IncomingMessage } from "node:http";
import type { PublicBaseUrl } from "../shared/mount.ts";

/** The listener that accepted a connection. Clients cannot influence this. */
export type Ingress = "direct" | "tls-proxy";

/**
 * How a request reached this server. Passwords, bootstrap tokens and admin
 * sessions are used only on a trusted transport. `origin` is the only browser
 * origin that may change state over it.
 */
export type Transport = { trusted: false } | { trusted: true; origin: string };

const UNTRUSTED: Transport = { trusted: false };
const PROXY_HEADERS = new Set(["forwarded", "via", "x-real-ip"]);

/**
 * Two transports are trusted:
 *
 * - The loopback-only TLS proxy listener, when the proxy states that the
 *   client used HTTPS. The operator's proxy must overwrite that header.
 * - The direct listener, when both socket ends are loopback, the browser asked
 *   for a local address, and nothing indicates a proxy. Headers can only
 *   remove trust here, never add it.
 */
export function classifyTransport(req: IncomingMessage, ingress: Ingress, publicUrl: PublicBaseUrl | null, port: number): Transport {
  if (!isLoopback(req.socket.remoteAddress) || !isLoopback(req.socket.localAddress)) return UNTRUSTED;
  const publicIsHttps = publicUrl?.origin.startsWith("https:") ?? false;

  if (ingress === "tls-proxy") {
    if (!publicUrl || !publicIsHttps || req.headers["x-forwarded-proto"] !== "https") return UNTRUSTED;
    return { trusted: true, origin: publicUrl.origin };
  }

  if (Object.keys(req.headers).some((name) => PROXY_HEADERS.has(name) || name.startsWith("x-forwarded-"))) return UNTRUSTED;
  const suffix = port === 80 ? "" : `:${port}`;
  const origins = [`http://127.0.0.1${suffix}`, `http://localhost${suffix}`, `http://[::1]${suffix}`];
  // Plain HTTP public URLs are always loopback, for example a tunnel on another port.
  if (publicUrl && !publicIsHttps) origins.push(publicUrl.origin);
  const origin = `http://${req.headers.host ?? ""}`;
  return origins.includes(origin) ? { trusted: true, origin } : UNTRUSTED;
}

function isLoopback(address: string | undefined): boolean {
  return address !== undefined && (address === "::1" || /^(?:::ffff:)?127\.\d+\.\d+\.\d+$/.test(address));
}
