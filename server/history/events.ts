import type { NewEvent } from "./store.ts";
import type { EventLevel } from "../../shared/usage-types.ts";

/** How a field may look. Anything else is shown as "?", so no event can carry a text of a client or provider. */
const FIELDS = {
  code: /^[\w.-]{1,64}$/,
  outcome: /^[a-z]{1,16}$/,
  area: /^[a-z-]{1,32}$/,
  method: /^[A-Z]{1,8}$/,
  number: /^\d{1,16}$/,
};

type Fields = Record<string, string | number | null>;

interface EventKind {
  level: EventLevel;
  source: "server" | "inference" | "admin" | "history";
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
  "attempt.failed": { level: "warn", source: "inference", text: "Attempt {position:number} {outcome:outcome}: {code:code}, status {status:number}." },
  "admin.signed_in": { level: "info", source: "admin", text: "An admin signed in." },
  "admin.refused": { level: "warn", source: "admin", text: "{method:method} {area:area} was refused: {code:code}." },
  "admin.changed": { level: "info", source: "admin", text: "{method:method} {area:area} succeeded." },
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
