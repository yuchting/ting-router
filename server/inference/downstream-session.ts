import { createHash } from "node:crypto";
import { invalidParameter } from "./errors.ts";
import { isObject, type JsonObject } from "./json.ts";
import type { Protocol } from "../../shared/provider-types.ts";

/** The client family that an ID comes from. Equal IDs of two families are two sessions. Stored, so none may be removed. */
export const SESSION_SOURCES = ["claude-code", "codex", "opencode", "ting"] as const;
export type SessionSource = (typeof SESSION_SOURCES)[number];

export interface DownstreamSession {
  source: SessionSource;
  /** Of the source and the ID. The ID itself is neither stored nor logged. */
  digest: Buffer;
}

export const SESSION_HEADER = "X-Ting-Session-Id";

/** Case counts, and spaces are refused: Node joins repeated headers with ", ". */
const ID = /^[\x21-\x7e]{1,256}$/;
const UUID = "[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}";
/** The older form in which Claude Code fills metadata.user_id. */
const CLAUDE_USER = new RegExp(`^user_[0-9a-f]{64}_account_(?:${UUID})?_session_(${UUID})$`);
const CLAUDE_FIELDS = ["account_uuid", "device_id", "session_id"];
const MAX_USER_ID = 1_024;

/**
 * Finds the ID that a client itself gives its session. It looks only at fields
 * known for that purpose, in the request as it arrived, and never derives one
 * from content, addresses, users, request IDs, or cache keys.
 *
 * An ID of a known client is used if it is the only one. Contradicting or
 * malformed ones are ignored, because a wrong guess would mix two sessions.
 * Then X-Ting-Session-Id counts, which has to be valid whenever it is present,
 * also if it is empty: the client meant to name a session.
 */
export function findSession(rawHeaders: readonly string[], protocol: Protocol, body: JsonObject): DownstreamSession | null {
  const sent = (name: string) => rawHeaders.flatMap((value, index) => (index % 2 === 1 && rawHeaders[index - 1]!.toLowerCase() === name ? [value.trim()] : []));
  const header = (name: string) => sent(name).filter((value) => value !== "");
  const claims: [SessionSource, string[]][] = [
    ["claude-code", [...header("x-claude-code-session-id"), ...(protocol === "anthropic-messages" ? claudeMetadata(body.metadata) : [])]],
    // The name is generic, so it counts only with the one protocol that Codex speaks.
    ["codex", protocol === "openai-responses" ? [...header("session-id"), ...header("session_id")] : []],
    ["opencode", header("x-session-affinity")],
  ];
  const present = claims.map(([source, values]) => [source, new Set(values)] as const).filter(([, values]) => values.size > 0);
  const explicit = new Set(sent(SESSION_HEADER.toLowerCase()));
  const [own] = explicit;
  if (explicit.size > 1 || (own !== undefined && !ID.test(own))) throw invalidParameter(SESSION_HEADER, "header must be one value of 1 to 256 visible ASCII characters without spaces");

  if (present.length === 1) {
    const [source, values] = present[0]!;
    const [id] = values;
    if (values.size === 1 && ID.test(id!)) return session(source, id!);
  }
  return own === undefined ? null : session("ting", own);
}

function session(source: SessionSource, id: string): DownstreamSession {
  return { source, digest: createHash("sha256").update(JSON.stringify([source, id])).digest() };
}

/** Only the two exact forms of Claude Code. Any other user_id identifies a user, not a session. */
function claudeMetadata(metadata: unknown): string[] {
  const user = isObject(metadata) ? metadata.user_id : undefined;
  if (typeof user !== "string" || user.length > MAX_USER_ID) return [];
  const older = CLAUDE_USER.exec(user)?.[1];
  if (older) return [older];
  // Three members with plain strings have exactly twelve quotes. Any further member, and any escaped
  // spelling of a name, would need more quotes or a backslash. So no repeated name can hide one of two IDs.
  if (!user.startsWith("{") || user.includes("\\") || user.split('"').length !== 13) return [];
  let fields: unknown;
  try {
    fields = JSON.parse(user);
  } catch {
    return [];
  }
  const exact = isObject(fields) && JSON.stringify(Object.keys(fields).sort()) === JSON.stringify(CLAUDE_FIELDS) && Object.values(fields).every((value) => typeof value === "string");
  if (!exact) return [];
  const { session_id: id, device_id: device } = fields as Record<string, string>;
  return device !== "" && new RegExp(`^${UUID}$`).test(id!) ? [id!] : [];
}
