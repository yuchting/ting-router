import type { NewEvent } from "./store.ts";
import type { EventLevel } from "../../shared/usage-types.ts";

/** How a field may look. Anything else is shown as "?", so no event can carry a text of a client or provider. */
const FIELDS = {
  code: /^[\w.-]{1,64}$/,
  outcome: /^[a-z]{1,16}$/,
  area: /^[a-z-]{1,32}$/,
  method: /^[A-Z]{1,8}$/,
  number: /^\d{1,16}$/,
  protocol: /^(?:openai-chat|openai-responses|anthropic-messages)$/,
  ua: /^[\x20-\x7e]{1,128}$/,
};

type Fields = Record<string, string | number | null>;

interface EventKind {
  level: EventLevel;
  source: "server" | "inference" | "admin" | "history" | "oauth";
  /** Placeholders name a field and its form: {status:number}. */
  text: string;
}

/** Every event of the console log. */
const EVENTS = {
  "server.started": { level: "info", source: "server", text: "The server started." },
  "server.stopping": { level: "info", source: "server", text: "The server is stopping." },
  "request.finished": { level: "info", source: "inference", text: "Request {outcome:outcome} after {ms:number} ms and {attempts:number} attempts." },
  "request.problem": { level: "warn", source: "inference", text: "Request {outcome:outcome} after {ms:number} ms and {attempts:number} attempts: {code:code}, status {status:number}." },
  "request.denied": { level: "warn", source: "inference", text: "Request refused: {code:code}, status {status:number}." },
  "request.mcp_warned": { level: "warn", source: "inference", text: "Request proceeded without required MCP tools ({outcome:outcome}, {missing:number} missing)." },
  "request.modifier_skipped": { level: "warn", source: "inference", text: "Context modifier pipeline skipped ({reason:code}) for {protocol:protocol} request (User-Agent: {ua:ua})." },
  "request.modifier_applied": { level: "info", source: "inference", text: "Context modifier pipeline ran for {protocol:protocol} request (revision {revision:number}, {binding:outcome})." },
  "request.headroom_degraded": { level: "warn", source: "inference", text: "Headroom compression degraded ({reason:code}) for {protocol:protocol} request; uncompressed live turn forwarded." },
  "attempt.failed": { level: "warn", source: "inference", text: "Attempt {position:number} {outcome:outcome}: {code:code}, status {status:number}." },
  "admin.signed_in": { level: "info", source: "admin", text: "An admin signed in." },
  "admin.refused": { level: "warn", source: "admin", text: "{method:method} {area:area} was refused: {code:code}." },
  "admin.changed": { level: "info", source: "admin", text: "{method:method} {area:area} succeeded." },
  "oauth.started": { level: "info", source: "oauth", text: "OAuth sign-in started for {vendor:area} ({flow:outcome})." },
  "oauth.completed": { level: "info", source: "oauth", text: "OAuth sign-in completed for {vendor:area} ({flow:outcome})." },
  "oauth.failed": { level: "warn", source: "oauth", text: "OAuth sign-in failed for {vendor:area} ({flow:outcome}): {code:code}." },
  "oauth.ended": { level: "info", source: "oauth", text: "OAuth sign-in {outcome:outcome} for {vendor:area} ({flow:outcome})." },
  "oauth.refreshed": { level: "info", source: "oauth", text: "OAuth token refreshed for {vendor:area}." },
  "oauth.refresh_failed": { level: "warn", source: "oauth", text: "OAuth token refresh failed for {vendor:area}: {code:code}." },
  "oauth.disconnected": { level: "info", source: "oauth", text: "OAuth account disconnected for {vendor:area} (revocation: {revocation:outcome})." },
  "oauth.quota_failed": { level: "warn", source: "oauth", text: "OAuth quota check failed for {vendor:area}: {code:code}, status {status:number}." },
  "history.purged": { level: "info", source: "history", text: "Deleted because of age or limits: {requests:number} requests, {details:number} details, {events:number} log entries." },
  "history.lost": { level: "error", source: "history", text: "Not recorded: {requests:number} requests, {details:number} details, {events:number} log entries." },
} as const satisfies Record<string, EventKind>;

export type EventName = keyof typeof EVENTS;

export function describeEvent(name: EventName, at: number, fields: Fields = {}, traceId: string | null = null): NewEvent {
  const { level, source, text } = EVENTS[name];
  const summary = text.replace(/\{(\w+):(\w+)\}/g, (_, field: string, form: keyof typeof FIELDS) => {
    const value = fields[field] ?? null;
    if (value === null) return "none";
    const shown = String(typeof value === "number" ? Math.round(value) : value);
    return FIELDS[form].test(shown) ? shown : "?";
  });
  return { at, level, source, event: name, summary, traceId };
}
