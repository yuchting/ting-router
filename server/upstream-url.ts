import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { AppError } from "./errors.ts";

export interface UpstreamUrl {
  origin: string;
  hostname: string;
  /** Origin and path without a trailing slash; endpoint paths are appended to it. */
  href: string;
  /** Set only by this server, never parsed from input. */
  search?: string;
}

const MAX_URL_LENGTH = 512;
const PATH = /^(?:\/[A-Za-z0-9._~-]+)*$/;

/** Accepts one spelling only, so what the admin sees is where credentials go. */
export function parseUpstreamUrl(input: unknown): UpstreamUrl {
  if (typeof input !== "string" || input.length > MAX_URL_LENGTH) throw invalid("Enter a full URL such as https://api.example.com/v1.");
  const match = /^(https?):\/\/([^/?#\\@\s%]+)(\/[^?#\s]*)?$/.exec(input);
  if (!match || !URL.canParse(input)) throw invalid("Use only a scheme, host, optional port and path; no credentials, query or fragment.");
  const url = new URL(input);
  const rawHost = match[2]!.toLowerCase().replace(match[1] === "https" ? /:443$/ : /:80$/, "");
  if (rawHost !== url.host) throw invalid("Write the host in canonical form (punycode for international names).");
  const path = (match[3] ?? "").replace(/\/$/, "");
  if (!PATH.test(path) || path.split("/").some((part) => part === "." || part === "..")) {
    throw invalid("Path segments may contain only letters, digits, '.', '_', '~' and '-'.");
  }
  return { origin: url.origin, hostname: url.hostname.replace(/^\[|\]$/g, ""), href: url.origin + path };
}

/** An endpoint below a base URL. The endpoint and the search come from this server, never from input. */
export function endpointUrl(base: UpstreamUrl, endpoint: string, search?: string): UpstreamUrl {
  return { ...base, href: base.href + endpoint, ...(search ? { search } : {}) };
}

/** Where a request goes: the origin to connect to, and the path with the query to ask it for. */
export function requestTarget({ origin, href, search = "" }: UpstreamUrl): { origin: string; path: string } {
  return { origin, path: new URL(href).pathname + search };
}

/**
 * Checks what can be decided without DNS. An origin the operator listed in
 * TING_PRIVATE_UPSTREAMS is exempt; the match is on scheme, host and port.
 */
export function assertReachable(url: UpstreamUrl, privateOrigins: ReadonlySet<string>): void {
  if (privateOrigins.has(url.origin)) return;
  if (url.origin.startsWith("http:")) throw notAllowed("Plain HTTP is allowed only for origins listed in TING_PRIVATE_UPSTREAMS.");
  const internal = isIP(url.hostname)
    ? !isPublicAddress(url.hostname)
    : !url.hostname.includes(".") || /\.(?:localhost|local|internal|)$/.test(url.hostname);
  if (internal) throw notAllowed();
}

const special = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) special.addSubnet(network, prefix, "ipv4");
// Inside 2000::/3: protocol assignments and Teredo, documentation, 6to4.
for (const [network, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) special.addSubnet(network, prefix, "ipv6");
const globalUnicast = new BlockList();
globalUnicast.addSubnet("2000::", 3, "ipv6");

export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !special.check(address, "ipv4");
    case 6:
      // Also refuses IPv4-mapped and NAT64 forms, which are outside 2000::/3.
      return globalUnicast.check(address, "ipv6") && !special.check(address, "ipv6");
    default:
      return false;
  }
}

export type ResolveAll = (
  hostname: string,
  options: LookupOptions & { all: true },
  callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void;

/**
 * A lookup for net.connect. The socket connects to the very addresses that
 * were checked, so a second DNS answer cannot redirect it.
 */
export function publicLookup(resolve: ResolveAll = dnsLookup): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error, "", 0);
      const [first] = addresses;
      if (!first || !addresses.every(({ address }) => isPublicAddress(address))) return callback(notAllowed(), "", 0);
      if (options.all) return callback(null, addresses);
      callback(null, first.address, first.family);
    });
  };
}

export interface ProxyUrl {
  kind: "socks5" | "https";
  hostname: string;
  port: number;
  href: string;
}

export function parseProxyUrl(input: unknown): ProxyUrl {
  const match = typeof input === "string" ? /^(socks5|https):\/\/([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::(\d{1,5}))?\/?$/.exec(input) : null;
  const kind = match?.[1] as ProxyUrl["kind"] | undefined;
  const port = Number(match?.[3] ?? (kind === "https" ? 443 : 1080));
  // Parsed as https so that the host gets the same canonical form for both kinds.
  if (!match || !kind || port < 1 || port > 65_535 || !URL.canParse(`https://${match[2]}`)) {
    throw new AppError(422, "invalid_proxy_url", "Use socks5://host:port or https://host:port. Enter credentials in their own fields.");
  }
  const { hostname } = new URL(`https://${match[2]}`);
  return { kind, hostname: hostname.replace(/^\[|\]$/g, ""), port, href: `${kind}://${hostname}:${port}` };
}

function invalid(message: string): AppError {
  return new AppError(422, "invalid_upstream_url", message);
}

function notAllowed(message = "This address is not public. The server operator can allow its exact origin in TING_PRIVATE_UPSTREAMS."): AppError {
  return new AppError(422, "upstream_not_allowed", message);
}
