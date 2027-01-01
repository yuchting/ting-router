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

export const RESERVED_SEGMENTS: ReadonlySet<string> = new Set(["_next", "api", "v1", "mcp", "setup"]);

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

/** One X-Forwarded-Prefix, by the rules for the path of a public URL. Null if it is anything else. */
function parseForwardedPrefix(value: string): string | null {
  if (value !== "" && !value.startsWith("/")) return null;
  try {
    return normalizeMountPath(value);
  } catch (error) {
    if (error instanceof InvalidPublicUrlError) return null;
    throw error;
  }
}

/** What a proxy says about the path. Each is undefined if the header is missing. */
export interface ForwardedPath {
  /** X-Forwarded-Prefix */
  prefix: string | undefined;
  /** X-Ting-Original-Uri: the request target as the browser has sent it, before the proxy decoded or changed it. */
  originalUri: string | undefined;
}

/**
 * Finds the target that the browser sees. Whether the proxy has removed the
 * prefix is never concluded from what the received path looks like:
 *
 * - With the original target, that one counts, and its spelling is checked
 *   later. The received path must be the same, or the same without the prefix.
 * - With a prefix alone, the proxy has removed it, always. How the path was
 *   spelled before is then unknown here.
 * - With neither, the path is complete.
 *
 * A prefix can never replace a configured mount path (null if there is none),
 * and grants nothing. Only the path of the original target is used: the query
 * is the received one, and may be encoded in any way.
 */
export function externalTarget(rawTarget: string, configured: string | null, { prefix: header, originalUri }: ForwardedPath): { target: string; mountPath: string } | "bad_prefix" | "bad_original_uri" {
  const asReceived = { target: rawTarget, mountPath: configured ?? "" };
  if (!rawTarget.startsWith("/")) return asReceived;
  const received = pathOf(rawTarget);
  const prefix = header === undefined ? "" : parseForwardedPrefix(header);
  // API clients get no redirects, links or cookies, so without a configured prefix a wrong one does not matter to them.
  const unusable = received.startsWith("/v1/") || received === "/mcp" ? asReceived : "bad_prefix";
  if (originalUri !== undefined) {
    const original = pathOf(originalUri);
    if (original !== received && (prefix === null || original !== prefix + received)) return "bad_original_uri";
    const mountPath = configured ?? prefix;
    return mountPath === null ? unusable : { target: original + rawTarget.slice(received.length), mountPath };
  }
  if (header === undefined || (configured !== null && prefix !== configured)) return asReceived;
  return prefix === null ? unusable : { target: prefix + rawTarget, mountPath: prefix };
}

function pathOf(target: string): string {
  return target.split("?", 1)[0] ?? "";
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
