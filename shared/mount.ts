// The single owner of public URL validation and mount-path matching.
// Every other module receives an already normalized mount path: "" for the
// origin root, otherwise "/segment[/segment...]" without a trailing slash.

export interface PublicBaseUrl {
  origin: string;
  mountPath: string;
  href: string;
}

export type Target =
  | { kind: "app"; path: string; search: string }
  | { kind: "recovery"; path: string; search: string }
  | { kind: "outside" }
  | { kind: "malformed" };

export const RECOVERY_PATH = "/setup";

export const RESERVED_SEGMENTS: ReadonlySet<string> = new Set(["_next", "api", "v1", "setup"]);

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._~-]*$/;
const MAX_URL_LENGTH = 512;
const MAX_PATH_LENGTH = 200;
const MAX_SEGMENTS = 8;

export class InvalidPublicUrlError extends Error {
  override name = "InvalidPublicUrlError";
}

export function parsePublicBaseUrl(input: unknown): PublicBaseUrl {
  if (typeof input !== "string" || input.length === 0 || input.length > MAX_URL_LENGTH) {
    throw new InvalidPublicUrlError("Enter a full URL such as https://example.com/ting.");
  }
  // Validate the raw text: URL() would silently collapse dot segments,
  // convert backslashes and rewrite unusual host spellings.
  const match = /^(https?):\/\/([^/?#\\@\s%]+)(\/[^?#]*)?$/.exec(input);
  if (!match || !URL.canParse(input)) {
    throw new InvalidPublicUrlError("Use only a scheme, host, optional port and path; no credentials, query or fragment.");
  }
  const url = new URL(input);
  const rawHost = (match[2] ?? "").toLowerCase().replace(match[1] === "https" ? /:443$/ : /:80$/, "");
  if (rawHost !== url.host) {
    throw new InvalidPublicUrlError("Write the host in canonical form (punycode for international names).");
  }
  if (url.protocol === "http:" && !LOOPBACK_HOSTNAMES.has(url.hostname)) {
    throw new InvalidPublicUrlError("Plain HTTP is allowed only for localhost, 127.0.0.1 or [::1]. Use HTTPS.");
  }
  const mountPath = normalizeMountPath(match[3] ?? "");
  return { origin: url.origin, mountPath, href: url.origin + mountPath };
}

function normalizeMountPath(rawPath: string): string {
  const path = rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
  if (path === "") return "";
  const segments = path.split("/").slice(1);
  if (path.length > MAX_PATH_LENGTH || segments.length > MAX_SEGMENTS || !segments.every((part) => SEGMENT.test(part))) {
    throw new InvalidPublicUrlError("Path segments may contain only letters, digits, '.', '_', '~' and '-', and must start with a letter or digit.");
  }
  const reserved = segments.find((part) => RESERVED_SEGMENTS.has(part.toLowerCase()));
  if (reserved) {
    throw new InvalidPublicUrlError(`The path segment "${reserved}" is reserved by ting-router.`);
  }
  return path;
}

export function resolveTarget(rawTarget: string, mountPath: string): Target {
  const queryAt = rawTarget.indexOf("?");
  const pathname = queryAt === -1 ? rawTarget : rawTarget.slice(0, queryAt);
  const search = queryAt === -1 ? "" : rawTarget.slice(queryAt);
  // Encoded paths are refused rather than decoded, so a proxy and this server
  // can never disagree about which mount a request belongs to.
  if (!pathname.startsWith("/") || /[%\\#\s]|\/\/|\/\.{1,2}(?:\/|$)/.test(pathname)) {
    return { kind: "malformed" };
  }
  const recovery = stripPrefix(pathname, RECOVERY_PATH);
  if (recovery !== null) return { kind: "recovery", path: recovery, search };
  const path = stripPrefix(pathname, mountPath);
  return path === null ? { kind: "outside" } : { kind: "app", path, search };
}

function stripPrefix(pathname: string, prefix: string): string | null {
  if (pathname === prefix) return "/";
  return pathname.startsWith(`${prefix}/`) ? pathname.slice(prefix.length) : null;
}
