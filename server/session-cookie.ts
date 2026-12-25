import type { IncomingMessage } from "node:http";
import { SESSION_LIFETIME_MS } from "./admin-auth.ts";

const SECURE_NAME = "__Secure-ting_session";
const PLAIN_NAME = "ting_session";
const MAX_CANDIDATES = 4;

/** Secure follows the verified browser origin: over plain HTTP, a browser would drop such a cookie. */
export function sessionCookie(token: string, basePath: string, origin: string): string {
  const secure = origin.startsWith("https:");
  return serialize(secure ? SECURE_NAME : PLAIN_NAME, token, basePath, SESSION_LIFETIME_MS / 1000, secure);
}

export function clearedCookies(basePath: string): string[] {
  return [serialize(PLAIN_NAME, "", basePath, 0, false), serialize(SECURE_NAME, "", basePath, 0, true)];
}

/** Cookies from nested paths can repeat a name, so every candidate is returned. */
export function presentedSessions(req: IncomingMessage): string[] {
  const tokens: string[] = [];
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const at = part.indexOf("=");
    const name = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if ((name === SECURE_NAME || name === PLAIN_NAME) && /^[\w-]{43}$/.test(value)) tokens.push(value);
  }
  return tokens.slice(0, MAX_CANDIDATES);
}

function serialize(name: string, value: string, basePath: string, maxAge: number, secure: boolean): string {
  return `${name}=${value}; Path=${basePath || "/"}; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`;
}
