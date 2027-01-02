import type { PriceRates } from "./pricing-types.ts";
import type { Protocol } from "./provider-types.ts";

/** Token counts of one attempt. Null is unknown: the provider did not report it. It never means zero. */
export interface TokenCounts {
  /** Everything the model read, cached or not. */
  input: number | null;
  /** The part that was neither read from a cache nor reported as written to one. */
  uncachedInput: number | null;
  cacheRead: number | null;
  /** All cache writes. The two below are its parts, if the provider reports them. */
  cacheWrite: number | null;
  cacheWrite5m: number | null;
  cacheWrite1h: number | null;
  /** Includes reasoning. */
  output: number | null;
  /** A part of output. Never added to it. */
  reasoning: number | null;
}

export const TOKEN_CLASSES = ["input", "uncachedInput", "cacheRead", "cacheWrite", "cacheWrite5m", "cacheWrite1h", "output", "reasoning"] as const satisfies readonly (keyof TokenCounts)[];

/**
 * - complete: every reported token class has a rate.
 * - assumed: complete only because the price says to count unreported cache use as none.
 * - partial: some classes or rates are unknown; the amount covers the others only.
 * - unknown: no part could be calculated.
 */
export const COST_STATES = ["complete", "assumed", "partial", "unknown"] as const;
export type CostState = (typeof COST_STATES)[number];

export const REQUEST_OUTCOMES = ["completed", "incomplete", "failed", "canceled", "interrupted", "unknown", "denied"] as const;
export type RequestOutcome = (typeof REQUEST_OUTCOMES)[number];
export const ATTEMPT_OUTCOMES = ["completed", "incomplete", "failed", "canceled", "unknown", "skipped"] as const;
export type AttemptOutcome = (typeof ATTEMPT_OUTCOMES)[number];
export type McpCheckStatus = "passed" | "warned" | "not_required";
export const MODIFIER_SKIP_REASONS = ["no_session", "no_tools"] as const;
export type ModifierSkipReason = (typeof MODIFIER_SKIP_REASONS)[number];
export const MODIFIER_PIPELINE_STATES = ["applied", "no_session", "no_tools"] as const;
export type ModifierPipelineState = (typeof MODIFIER_PIPELINE_STATES)[number];

/** Sums can exceed what a number holds exactly, so they are decimal strings. */
export interface UsageTotals {
  requests: number;
  /** Attempts in which a provider was contacted. Only these can have used tokens. */
  attempts: number;
  tokens: Record<keyof TokenCounts, { known: string; unknownAttempts: number }>;
  cost: {
    /** USD. The sum of the known amounts only. */
    known: string;
    attempts: Record<CostState, number>;
  };
}

export interface UsageBucket {
  from: number;
  requests: number;
  /** Requests that did not end regularly. */
  problems: number;
  /** As in the totals, so that a period without any known amount does not look like one without cost. */
  attempts: number;
  tokens: Pick<UsageTotals["tokens"], "input" | "output">;
  cost: UsageTotals["cost"];
}

/**
 * Which attempts the amounts cover. "all": every attempt of the selected
 * requests. "matching": only those that match the filter for a provider or
 * model. The number of requests and their outcomes always describe whole requests.
 */
export type UsageScope = "all" | "matching";

export const USAGE_GROUPS = ["model", "provider", "key"] as const;
export type UsageGroup = (typeof USAGE_GROUPS)[number];

export interface UsageGroupRow extends UsageTotals {
  /** Null collects requests without one, for example refused ones. */
  id: string | null;
  label: string | null;
}

export interface UsageReport {
  from: number;
  to: number;
  bucketMs: number;
  scope: UsageScope;
  totals: UsageTotals;
  outcomes: Partial<Record<RequestOutcome, number>>;
  buckets: UsageBucket[];
  groups: Record<UsageGroup, { rows: UsageGroupRow[]; more: boolean }>;
}

/** "none": not collected. "dropped": it was to be collected, but got lost. "expired": deleted since. */
export type DetailState = "none" | "stored" | "dropped" | "expired";

export interface UsageRequest {
  traceId: string;
  at: number;
  durationMs: number;
  protocol: Protocol;
  stream: boolean;
  keyId: string | null;
  keyName: string | null;
  route: { kind: "model" | "combo"; id: string; alias: string } | null;
  /** Kind of the client's session ID, never the ID. */
  session: string | null;
  modifier: { profileId: string | null; revision: number | null; binding: string } | null;
  modifierSkipReason?: ModifierSkipReason | null;
  modifierPipeline?: ModifierPipelineState | null;
  mcpCheck?: McpCheckStatus | null;
  outcome: RequestOutcome;
  /** Of an error response of this server. */
  status: number | null;
  code: string | null;
  attempts: number;
  detail: DetailState;
}

export interface UsageRequestRow extends UsageRequest {
  /** Provider and model of the last attempt. */
  provider: string | null;
  model: string | null;
  /** Attempts within the scope of the query. The amounts below are theirs. */
  matching: number;
  /** Sums of the known counts. Null if no attempt has one. */
  input: string | null;
  output: string | null;
  /** Attempts at a provider whose input or output is unknown, so that the sums do not cover them. */
  unknownAttempts: number;
  cost: { usd: string | null; state: CostState | null };
}

export interface UsageAttempt extends TokenCounts {
  position: number;
  at: number;
  durationMs: number;
  readyMs: number | null;
  providerId: string | null;
  provider: string | null;
  /** The configured name. */
  upstreamModel: string | null;
  /** The name in the provider's answer. */
  reportedModel: string | null;
  contacted: boolean;
  outcome: AttemptOutcome;
  status: number | null;
  code: string | null;
  /** "partial": there was no final count of the output. */
  usage: "final" | "partial" | null;
  price: { versionId: string; version: number; model: string; rates: PriceRates; assumeUncached: boolean } | null;
  cost: { usd: string | null; state: CostState | null };
  mcpCheck?: McpCheckStatus | null;
}

export interface UsageRequestDetail {
  request: UsageRequest;
  attempts: UsageAttempt[];
  /** Redacted and shortened, see docs/usage.md. */
  detail: unknown;
}

export const EVENT_LEVELS = ["info", "warn", "error"] as const;
export type EventLevel = (typeof EVENT_LEVELS)[number];

export interface ConsoleEvent {
  id: number;
  at: number;
  level: EventLevel;
  source: string;
  event: string;
  summary: string;
  traceId: string | null;
}

export const CONSOLE_PAGE = 200;

/** Null: no limit in time. The limits in number and size still hold. */
export const RETENTION_DAYS = [7, 30, 180, null] as const;
export type RetentionDays = (typeof RETENTION_DAYS)[number];

export interface HistorySettings {
  detailEnabled: boolean;
  detailDays: RetentionDays;
  consoleDays: RetentionDays;
}

export const HISTORY_LIMITS = {
  requests: 500_000,
  /** Requests that were refused before a key was accepted. Counted in "requests" as well. */
  refused: 10_000,
  events: 100_000,
  detailBytes: 512 * 1024 * 1024,
  /** Backstop for the main file of the history. The files that SQLite keeps beside it are not part of it. */
  fileBytes: 4 * 1024 * 1024 * 1024,
  /** With a larger -wal file, no details are taken in until it was written back. */
  walBytes: 256 * 1024 * 1024,
  /** With less free space on the file system, no details are taken in. The main database may need it. */
  minFreeBytes: 256 * 1024 * 1024,
} as const;

interface Amounts {
  requests: number;
  details: number;
  events: number;
}

/** Lack of space on the file system, or a -wal file that cannot be written back. */
export type StoragePressure = "disk" | "wal";

export interface HistoryStatus {
  state: "starting" | "ok" | "failing" | "unavailable";
  problem: string | null;
  /** Whether details of new requests are being recorded right now. */
  detailActive: boolean;
  /** Details were turned off, but the file could not store that yet. "marked": a restart keeps them off all the same. */
  pendingOff: "marked" | "unmarked" | null;
  /** Counters below begin at this time. */
  since: number;
  /** Not recorded, because storage failed or could not keep up. */
  lost: Amounts;
  /** Refused requests beyond the rate at which they are recorded. */
  suppressed: number;
  /** Details that were stored in a shortened form. */
  shortened: number;
  /** Deleted because of their age or a limit. */
  purged: Amounts;
  /** Null while the storage does not answer. */
  stored: (Amounts & { detailBytes: number; fileBytes: number; walBytes: number; pressure: StoragePressure | null }) | null;
}
