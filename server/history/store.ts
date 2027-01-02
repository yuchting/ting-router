import { statfsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import { transaction } from "../database.ts";
import { formatCost } from "../cost.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import {
  CONSOLE_PAGE, COST_STATES, HISTORY_LIMITS, TOKEN_CLASSES, USAGE_GROUPS,
  type ConsoleEvent, type CostState, type DetailState, type EventLevel, type HistorySettings, type HistoryStatus, type McpCheckStatus, type ModifierPipelineState, type ModifierSkipReason, type RequestOutcome, type TokenCounts, type UsageAttempt, type StoragePressure, type UsageGroup, type UsageGroupRow,
  type UsageBucket, type UsageReport, type UsageRequest, type UsageRequestDetail, type UsageRequestRow, type UsageScope, type UsageTotals,
} from "../../shared/usage-types.ts";
import { isFull, limitFile, openHistory, openHistoryReader } from "./format.ts";

type Row = Record<string, SQLOutputValue>;

export type HistoryLimits = { -readonly [Name in keyof typeof HISTORY_LIMITS]: number };

/** One finished request, ready to be stored. */
export interface HistoryEntry {
  request: Omit<UsageRequest, "attempts" | "detail">;
  attempts: (Omit<UsageAttempt, "cost"> & { modelId: string; costState: CostState | null; cost: bigint | null })[];
  /** JSON, "dropped" if it was to be collected but is lost, or null if it was not. */
  detail: { json: string } | "dropped" | null;
}

export type NewEvent = Omit<ConsoleEvent, "id">;

export interface UsageFilter {
  from: number;
  to: number;
  keyId?: string | undefined;
  alias?: string | undefined;
  providerId?: string | undefined;
  /** The model that answered. */
  model?: string | undefined;
  outcome?: string | undefined;
}

/** Position in a list that is ordered by time. The ID decides between equal times. */
export interface Cursor {
  at: number;
  id: number;
}

export interface Page<T> {
  rows: T[];
  /** Null after the last page. */
  next: Cursor | null;
}

export interface EventQuery {
  /** Older than this position. */
  before?: Cursor | undefined;
  /** Recorded after the event with this ID. */
  after?: number | undefined;
  level?: EventLevel | undefined;
}

type Amounts = HistoryStatus["purged"];

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** Rows deleted in one transaction, so that new entries never wait long. */
const PURGE_ROWS = 500;
const GROUP_ROWS = 100;
/** Free pages that are returned to the file system at once: 4 MiB. */
const VACUUM_PAGES = 1_024;
/** Cleanup makes room from this share of the file limit on, so that entries do not have to fail first. */
const HIGH_WATER = 0.9;
/** The newest log entries stay when space is needed: they may say why. */
const KEPT_EVENTS = 1_000;

/**
 * Amounts are added in two halves, because their sum can exceed 64 bits, where
 * SQLite stops with an error. A cast of the finished sum would come too late.
 */
const SPLIT = 1_000_000_000;
export const splitSum = (column: string, name: string) => `CAST(coalesce(sum(${column} / ${SPLIT}), 0) AS TEXT) AS ${name}_high, CAST(coalesce(sum(${column} % ${SPLIT}), 0) AS TEXT) AS ${name}_low`;
export const joinSum = (row: Row, name: string) => BigInt(String(row[`${name}_high`])) * BigInt(SPLIT) + BigInt(String(row[`${name}_low`]));

const MODEL = "coalesce(a.reported_model, a.upstream_model)";
export const COLUMNS: Record<keyof TokenCounts, string> = {
  input: "input", uncachedInput: "uncached_input", cacheRead: "cache_read", cacheWrite: "cache_write", cacheWrite5m: "cache_write_5m", cacheWrite1h: "cache_write_1h", output: "output", reasoning: "reasoning",
};
const TOKEN_SUM = (name: keyof TokenCounts) => `${splitSum(`a.${COLUMNS[name]}`, COLUMNS[name])}, count(a.${COLUMNS[name]}) AS ${COLUMNS[name]}_known`;
/** The known costs, and in how many attempts they are how well known. */
const COSTS = `coalesce(sum(a.contacted), 0) AS attempts, ${splitSum("a.cost", "cost")}, ${COST_STATES.map((state) => `coalesce(sum(a.cost_state = '${state}'), 0) AS cost_${state}`).join(", ")}`;
const DISTINCT = "count(DISTINCT r.id)";
/** The same, but much faster: every request with attempts has one at position 0. Not for queries that select attempts. */
const COUNTED = "coalesce(sum(coalesce(a.position, 0) = 0), 0)";
const TOTALS = `${COSTS}, ${TOKEN_CLASSES.map(TOKEN_SUM).join(", ")}`;
const JOINED = "FROM requests r LEFT JOIN attempts a ON a.request_id = r.id";

const GROUPS: Record<UsageGroup, { id: string; label: string }> = {
  model: { id: MODEL, label: MODEL },
  provider: { id: "a.provider_id", label: "a.provider_name" },
  key: { id: "r.key_id", label: "r.key_name" },
};

/**
 * Everything in the history file. All methods are synchronous and can take
 * long, so the server calls them only in the history threads.
 */
export class HistoryStore {
  private readonly db: DatabaseSync;
  private readonly limits: HistoryLimits;
  private readonly now: () => number;
  private readonly path: string;
  private readonly freeBytes: () => number;
  /** Kept here so that no write has to count rows. Another process can add requests, so recount() is called before each cleanup. */
  private stored: Amounts & { refused: number; detailBytes: number } = { requests: 0, refused: 0, details: 0, events: 0, detailBytes: 0 };
  readonly purged: Amounts = { requests: 0, details: 0, events: 0 };
  private vacuum = false;

  /** A store that is only for queries changes nothing at the file, not even when it is opened. */
  constructor(path: string, limits: Partial<HistoryLimits> = {}, { now = Date.now, readOnly = false, freeBytes = () => freeSpace(path) }: StoreOptions = {}) {
    this.limits = { ...HISTORY_LIMITS, ...limits };
    this.now = now;
    this.path = path;
    this.freeBytes = freeBytes;
    this.db = readOnly ? openHistoryReader(path) : openHistory(path);
    if (readOnly) return;
    try {
      limitFile(this.db, this.limits.fileBytes);
      this.recount();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  settings(): HistorySettings {
    const row = this.db.prepare("SELECT * FROM settings").get()!;
    return { detailEnabled: row.detail_enabled === 1, detailDays: row.detail_days as HistorySettings["detailDays"], consoleDays: row.console_days as HistorySettings["consoleDays"] };
  }

  saveSettings({ detailEnabled, detailDays, consoleDays }: HistorySettings): HistorySettings {
    this.db.prepare("UPDATE settings SET detail_enabled = ?, detail_days = ?, console_days = ?").run(detailEnabled ? 1 : 0, detailDays, consoleDays);
    return this.settings();
  }

  /** Leaves the periods alone: a shorter one would delete entries. */
  disableDetails(): HistorySettings {
    this.db.exec("UPDATE settings SET detail_enabled = 0");
    return this.settings();
  }

  status(): NonNullable<HistoryStatus["stored"]> {
    const { requests, details, events, detailBytes } = this.stored;
    return { requests, details, events, detailBytes, fileBytes: this.pragma("page_count") * this.pragma("page_size"), walBytes: this.walBytes(), pressure: this.pressure() };
  }

  /** Why no more details are taken in at the moment. Requests and log entries, which are small, are still tried. */
  private pressure(): StoragePressure | null {
    if (this.freeBytes() < this.limits.minFreeBytes) return "disk";
    if (this.walBytes() > this.limits.walBytes) return "wal";
    return null;
  }

  /** It grows beside the file while a long query, or another program, still reads an older state. */
  private walBytes(): number {
    return statSync(`${this.path}-wal`, { throwIfNoEntry: false })?.size ?? 0;
  }

  /**
   * Stores a request with its attempts as one unit. A second one with the same
   * trace ID is ignored. "isWanted" is asked under the write lock, right before
   * the detail is stored: after that, nothing can call it back.
   */
  record(entry: HistoryEntry, isWanted: () => boolean = () => true): { detail: "none" | "stored" | "dropped" } {
    if (entry.detail !== null && entry.detail !== "dropped") {
      const { json } = entry.detail;
      const bytes = Buffer.byteLength(json);
      try {
        if (!isWanted()) return this.insertFirmly({ ...entry, detail: null });
        if (this.pressure() === null && this.makeRoom(bytes)) return this.insert(entry, { json, bytes, isWanted });
      } catch {
        // The detail may be what does not fit. The record itself matters more; if that fails too, the caller learns it.
      }
      return this.insertFirmly({ ...entry, detail: isWanted() ? "dropped" : null });
    }
    return this.insertFirmly(entry);
  }

  /** In a full file, one batch of older details or log entries makes room. There is one more attempt, never a loop. */
  private insertFirmly(entry: HistoryEntry): { detail: "none" | "stored" | "dropped" } {
    try {
      return this.insert(entry, null);
    } catch (error) {
      if (!isFull(error) || !this.reclaim()) throw error;
      return this.insert(entry, null);
    }
  }

  private reclaim(): boolean {
    return this.deleteDetails("", [], 50) || (this.stored.events > KEPT_EVENTS && this.deleteRows("events", "", [], this.stored.events - KEPT_EVENTS));
  }

  private insert({ request, attempts, detail }: HistoryEntry, offered: { json: string; bytes: number; isWanted(): boolean } | null): { detail: "none" | "stored" | "dropped" } {
    const { route, modifier } = request;
    let content = offered;
    let state: "none" | "stored" | "dropped" = "none";
    const added = transaction(this.db, () => {
      // The lock may have been waited for.
      if (content && !content.isWanted()) content = null;
      state = content ? "stored" : detail === "dropped" ? "dropped" : "none";
      const skipReason = request.modifierSkipReason ?? null;
      const pipeline: ModifierPipelineState | null = request.modifierPipeline ?? skipReason ?? (modifier?.profileId !== null && modifier?.profileId !== undefined ? "applied" : null);
      const { changes, lastInsertRowid: id } = this.add("INSERT OR IGNORE INTO", "requests", {
        trace_id: request.traceId, at: request.at, duration_ms: request.durationMs, protocol: request.protocol, stream: request.stream ? 1 : 0, key_id: request.keyId, key_name: request.keyName,
        route_kind: route?.kind ?? null, route_id: route?.id ?? null, alias: route?.alias ?? null, session: request.session,
        binding: modifier?.binding ?? null, profile_id: modifier?.profileId ?? null, revision: modifier?.revision ?? null,
        modifier_skip_reason: skipReason === "no_session" ? "no_session" : null,
        modifier_pipeline: pipeline,
        mcp_check: request.mcpCheck ?? null,
        outcome: request.outcome, status: request.status, code: request.code, detail: state,
      });
      if (changes === 0) return false;
      for (const attempt of attempts) {
        this.add("INSERT INTO", "attempts", {
          request_id: id, position: attempt.position, at: attempt.at, duration_ms: attempt.durationMs, ready_ms: attempt.readyMs, model_id: attempt.modelId, provider_id: attempt.providerId, provider_name: attempt.provider,
          upstream_model: attempt.upstreamModel, reported_model: attempt.reportedModel, contacted: attempt.contacted ? 1 : 0, outcome: attempt.outcome, status: attempt.status, code: attempt.code, usage: attempt.usage,
          ...Object.fromEntries(TOKEN_CLASSES.map((name) => [COLUMNS[name], attempt[name]])),
          price: attempt.price && JSON.stringify(attempt.price), cost_state: attempt.costState, cost: attempt.cost,
          mcp_check: attempt.mcpCheck ?? null,
        });
      }
      if (content) this.db.prepare("INSERT INTO details (request_id, at, bytes, content) VALUES (?, ?, ?, ?)").run(id, request.at, content.bytes, content.json);
      return true;
    });
    if (added) {
      this.stored.requests += 1;
      if (request.keyId === null) this.stored.refused += 1;
      if (content) {
        this.stored.details += 1;
        this.stored.detailBytes += content.bytes;
      }
    }
    return { detail: state };
  }

  private add(verb: string, table: string, row: Record<string, SQLInputValue>) {
    const names = Object.keys(row);
    return this.db.prepare(`${verb} ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(...Object.values(row));
  }

  log({ at, level, source, event, summary, traceId }: NewEvent): void {
    this.db.prepare("INSERT INTO events (at, level, source, event, summary, trace_id) VALUES (?, ?, ?, ?, ?, ?)").run(at, level, source, event, summary, traceId);
    this.stored.events += 1;
  }

  /** Deletes the oldest details for a new one. Returns false if that is not enough. */
  private makeRoom(bytes: number): boolean {
    const { detailBytes: limit } = this.limits;
    if (bytes > limit) return false;
    for (let round = 0; round < 10 && this.stored.detailBytes + bytes > limit; round++) this.deleteDetails("", [], 50);
    return this.stored.detailBytes + bytes <= limit;
  }

  /**
   * One small step of the cleanup. Returns true while there may be more to do;
   * the caller lets waiting entries pass in between. Each step but the last
   * deletes something or shortens the file, so it comes to an end.
   */
  purge(): boolean {
    const { detailDays, consoleDays } = this.settings();
    const { requests, refused, events } = this.limits;
    const before = (days: number) => this.now() - days * DAY;
    const deleted =
      (detailDays !== null && this.deleteDetails("WHERE at < ?", [before(detailDays)])) ||
      (consoleDays !== null && this.deleteRows("events", "WHERE at < ?", [before(consoleDays)])) ||
      (this.stored.events > events && this.deleteRows("events", "", [], this.stored.events - events)) ||
      (this.stored.refused > refused && this.deleteRows("requests", "WHERE key_id IS NULL", [], this.stored.refused - refused)) ||
      (this.stored.requests > requests && this.deleteRows("requests", "", [], this.stored.requests - requests)) ||
      (this.isCrowded() && (this.deleteDetails("", []) || (this.stored.events > KEPT_EVENTS && this.deleteRows("events", "", [], this.stored.events - KEPT_EVENTS)) || this.deleteRows("requests", "", [])));
    this.vacuum ||= deleted;
    if (deleted) return true;
    if (!this.vacuum) return false;
    const free = this.pragma("freelist_count");
    this.db.exec(`PRAGMA incremental_vacuum(${VACUUM_PAGES})`);
    const left = this.pragma("freelist_count");
    this.vacuum = left > 0 && left < free;
    return this.vacuum;
  }

  /** Free pages inside the file can be used again, so they do not count. */
  private isCrowded(): boolean {
    return (this.pragma("page_count") - this.pragma("freelist_count")) * this.pragma("page_size") > this.limits.fileBytes * HIGH_WATER;
  }

  private deleteDetails(where: string, values: number[], limit = PURGE_ROWS): boolean {
    const rows = transaction(this.db, () => {
      const found = this.db.prepare(`SELECT request_id, bytes FROM details ${where} ORDER BY at, request_id LIMIT ?`).all(...values, limit);
      const remove = this.db.prepare("DELETE FROM details WHERE request_id = ?");
      for (const { request_id: id } of found) remove.run(id!);
      return found;
    });
    // Only what was committed counts as deleted.
    this.stored.detailBytes -= rows.reduce((sum, { bytes }) => sum + Number(bytes), 0);
    this.stored.details -= rows.length;
    this.purged.details += rows.length;
    return rows.length > 0;
  }

  /** Oldest first. Attempts and details go with their request. */
  private deleteRows(table: "events" | "requests", where: string, values: number[], limit = PURGE_ROWS): boolean {
    const { changes } = this.db.prepare(`DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} ${where} ORDER BY at, id LIMIT ?)`).run(...values, Math.min(limit, PURGE_ROWS));
    this.purged[table] += Number(changes);
    if (table === "events") this.stored.events -= Number(changes);
    // Details went as well, and not every request is a refused one.
    else if (changes > 0) this.recount();
    return Number(changes) > 0;
  }

  recount(): void {
    const total = (sql: string) => Number(this.db.prepare(`SELECT ${sql}`).get()?.total);
    this.stored = {
      requests: total("count(*) AS total FROM requests"),
      refused: total("count(*) AS total FROM requests WHERE key_id IS NULL"),
      details: total("count(*) AS total FROM details"),
      events: total("count(*) AS total FROM events"),
      detailBytes: total("coalesce(sum(bytes), 0) AS total FROM details"),
    };
  }

  private pragma(name: "page_size" | "page_count" | "freelist_count"): number {
    return Number(this.db.prepare(`PRAGMA ${name}`).get()?.[name]);
  }

  /** Newest first, or the first ones after a known event. Always in ascending order. */
  events({ before, after, level }: EventQuery): { events: ConsoleEvent[]; more: boolean } {
    const where: string[] = [];
    const values: SQLInputValue[] = [];
    const add = (sql: string, ...bound: SQLInputValue[]) => {
      where.push(sql);
      values.push(...bound);
    };
    if (level) add("level = ?", level);
    if (before) add("(at, id) < (?, ?)", before.at, before.id);
    // By ID, so that an event is found even if the clock was set back.
    if (after !== undefined) add("id > ?", after);
    const rows = this.db
      .prepare(`SELECT * FROM events ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ${after === undefined ? "at DESC, id DESC" : "id"} LIMIT ?`)
      .all(...values, CONSOLE_PAGE + 1);
    const events = rows.slice(0, CONSOLE_PAGE).map((row) => ({
      id: Number(row.id), at: Number(row.at), level: row.level as EventLevel, source: String(row.source), event: String(row.event), summary: String(row.summary), traceId: row.trace_id as string | null,
    }));
    return { events: after === undefined ? events.reverse() : events, more: rows.length > CONSOLE_PAGE };
  }

  usage(filter: UsageFilter): UsageReport {
    const { from, to } = filter;
    const bucketMs = to - from <= 3 * DAY ? HOUR : DAY;
    const { where, values } = conditions(filter, true);
    const requests = filter.providerId === undefined && filter.model === undefined ? COUNTED : DISTINCT;
    const all = (sql: string, ...more: SQLInputValue[]) => this.db.prepare(sql).all(...values, ...more);
    // One consistent state for all parts. In WAL mode it blocks no writer.
    this.db.exec("BEGIN");
    try {
      const outcomes = Object.fromEntries(all(`SELECT r.outcome, ${requests} AS total ${JOINED} ${where} GROUP BY r.outcome`).map((row) => [row.outcome, Number(row.total)])) as UsageReport["outcomes"];
      const buckets = bucketsOf(
        all(
          `SELECT r.at / ${bucketMs} AS bucket, r.outcome <> 'completed' AS problem, ${requests} AS requests,
            ${TOKEN_SUM("input")}, ${TOKEN_SUM("output")}, ${COSTS} ${JOINED} ${where} GROUP BY bucket, problem ORDER BY bucket`,
        ),
        bucketMs,
      );
      const groups = Object.fromEntries(
        USAGE_GROUPS.map((name) => {
          const { id, label } = GROUPS[name];
          // The label of the newest request: SQLite takes it from the row with the maximum.
          const rows = all(`SELECT ${id} AS group_id, ${label} AS label, max(r.id) AS newest, ${name === "key" ? requests : DISTINCT} AS requests, ${TOTALS} ${JOINED} ${where} GROUP BY ${id} ORDER BY attempts DESC, requests DESC, group_id LIMIT ?`, GROUP_ROWS + 1);
          return [name, { rows: rows.slice(0, GROUP_ROWS).map((row): UsageGroupRow => ({ id: row.group_id as string | null, label: row.label as string | null, ...totalsOf(row) })), more: rows.length > GROUP_ROWS }];
        }),
      ) as UsageReport["groups"];
      return { from, to, bucketMs, scope: scopeOf(filter), totals: totalsOf(all(`SELECT ${requests} AS requests, ${TOTALS} ${JOINED} ${where}`)[0]!), outcomes, buckets, groups };
    } finally {
      this.db.exec("COMMIT");
    }
  }

  /** Newest first. With a filter for a provider or model, the amounts are those of the matching attempts, as in usage(). */
  requests(filter: UsageFilter, before: Cursor | null, limit: number): Page<UsageRequestRow> {
    const { where, values } = conditions(filter, false);
    const rows = this.db
      .prepare(`SELECT r.* FROM requests r ${where} ${before ? "AND (r.at, r.id) < (?, ?)" : ""} ORDER BY r.at DESC, r.id DESC LIMIT ?`)
      .all(...values, ...(before ? [before.at, before.id] : []), limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      rows: page.map((row) => {
        const attempts = this.attempts(row);
        const matching = attempts.filter(({ attempt: { providerId, reportedModel, upstreamModel } }) => (filter.providerId === undefined || providerId === filter.providerId) && (filter.model === undefined || (reportedModel ?? upstreamModel) === filter.model));
        const contacted = matching.filter(({ attempt }) => attempt.contacted).map(({ attempt }) => attempt);
        const final = attempts.at(-1)?.attempt;
        const sum = (name: "input" | "output") => {
          const known = contacted.flatMap((attempt) => attempt[name] ?? []);
          return known.length === 0 ? null : known.reduce((total, count) => total + BigInt(count), 0n).toString();
        };
        return { ...this.request(row, attempts.length), matching: matching.length, provider: final?.provider ?? null, model: final?.reportedModel ?? final?.upstreamModel ?? null, input: sum("input"), output: sum("output"), unknownAttempts: contacted.filter(({ input, output }) => input === null || output === null).length, cost: costOf(matching) };
      }),
      next: rows.length > limit && last ? { at: Number(last.at), id: Number(last.id) } : null,
    };
  }

  find(traceId: string): UsageRequestDetail | null {
    const row = this.db.prepare("SELECT * FROM requests WHERE trace_id = ?").get(traceId);
    if (!row) return null;
    const attempts = this.attempts(row).map(({ attempt }) => attempt);
    const content = this.db.prepare("SELECT content FROM details WHERE request_id = ?").get(row.id!)?.content;
    return { request: this.request(row, attempts.length), attempts, detail: content === undefined ? null : (JSON.parse(String(content)) as unknown) };
  }

  private request(row: Row, attempts: number): UsageRequest {
    const missing = row.detail === "stored" && !this.db.prepare("SELECT 1 FROM details WHERE request_id = ?").get(row.id!);
    const modifierPipeline: ModifierPipelineState | null =
      (row.modifier_pipeline as ModifierPipelineState | null)
      ?? (row.modifier_skip_reason === "no_session" ? "no_session" : row.profile_id !== null ? "applied" : null);
    const modifierSkipReason: ModifierSkipReason | null =
      modifierPipeline === "no_session" || modifierPipeline === "no_tools" ? modifierPipeline : null;
    return {
      traceId: String(row.trace_id),
      at: Number(row.at),
      durationMs: Number(row.duration_ms),
      protocol: row.protocol as Protocol,
      stream: row.stream === 1,
      keyId: row.key_id as string | null,
      keyName: row.key_name as string | null,
      route: row.route_kind === null ? null : { kind: row.route_kind as "model" | "combo", id: String(row.route_id), alias: String(row.alias) },
      session: row.session as string | null,
      modifier: row.binding === null ? null : { profileId: row.profile_id as string | null, revision: row.revision as number | null, binding: String(row.binding) },
      modifierSkipReason,
      modifierPipeline,
      mcpCheck: (row.mcp_check as McpCheckStatus | null) ?? null,
      outcome: row.outcome as RequestOutcome,
      status: row.status as number | null,
      code: row.code as string | null,
      attempts,
      detail: missing ? "expired" : (row.detail as DetailState),
    };
  }

  private attempts(request: Row): { attempt: UsageAttempt; cost: bigint | null }[] {
    return this.db
      .prepare("SELECT *, CAST(cost AS TEXT) AS cost FROM attempts WHERE request_id = ? ORDER BY position")
      .all(request.id!)
      .map((row) => ({ cost: row.cost === null ? null : BigInt(String(row.cost)), attempt: {
        position: Number(row.position),
        at: Number(row.at),
        durationMs: Number(row.duration_ms),
        readyMs: row.ready_ms as number | null,
        providerId: row.provider_id as string | null,
        provider: row.provider_name as string | null,
        upstreamModel: row.upstream_model as string | null,
        reportedModel: row.reported_model as string | null,
        contacted: row.contacted === 1,
        outcome: row.outcome as UsageAttempt["outcome"],
        status: row.status as number | null,
        code: row.code as string | null,
        usage: row.usage as UsageAttempt["usage"],
        ...(Object.fromEntries(TOKEN_CLASSES.map((name) => [name, row[COLUMNS[name]]])) as unknown as TokenCounts),
        price: row.price === null ? null : (JSON.parse(String(row.price)) as UsageAttempt["price"]),
        cost: { usd: row.cost === null ? null : formatCost(BigInt(String(row.cost))), state: row.cost_state as CostState | null },
        mcpCheck: (row.mcp_check as McpCheckStatus | null) ?? null,
      } }));
  }
}

export interface StoreOptions {
  now?: () => number;
  readOnly?: boolean;
  /** Space on the file system that others can still use. */
  freeBytes?: () => number;
}

function freeSpace(path: string): number {
  const { bavail, bsize } = statfsSync(dirname(path));
  return bavail * bsize;
}

/** Which attempts the amounts of a report cover. */
export function scopeOf({ providerId, model }: UsageFilter): UsageScope {
  return providerId === undefined && model === undefined ? "all" : "matching";
}

/** The known amounts of these attempts of one request, and how much that says. */
function costOf(attempts: { attempt: UsageAttempt; cost: bigint | null }[]): UsageRequestRow["cost"] {
  const states = attempts.filter(({ attempt }) => attempt.contacted).map(({ attempt }) => attempt.cost.state);
  if (states.length === 0) return { usd: null, state: null };
  if (states.every((state) => state === "unknown")) return { usd: null, state: "unknown" };
  const usd = formatCost(attempts.reduce((sum, { cost }) => sum + (cost ?? 0n), 0n));
  return { usd, state: states.some((state) => state === "unknown" || state === "partial") ? "partial" : states.includes("assumed") ? "assumed" : "complete" };
}

/** Values are always bound. "joined" says whether the attempts are part of the query already. */
function conditions({ from, to, keyId, alias, providerId, model, outcome }: UsageFilter, joined: boolean): { where: string; values: SQLInputValue[] } {
  const parts = ["r.at >= ?", "r.at < ?"];
  const values: SQLInputValue[] = [from, to];
  const add = (sql: string, value: string) => {
    parts.push(sql);
    values.push(value);
  };
  if (keyId !== undefined) add("r.key_id = ?", keyId);
  if (alias !== undefined) add("r.alias = ?", alias);
  if (outcome !== undefined) add("r.outcome = ?", outcome);
  const attempt: string[] = [];
  const bound: string[] = [];
  for (const [sql, value] of [["a.provider_id = ?", providerId], [`${MODEL} = ?`, model]] as const) {
    if (value === undefined) continue;
    attempt.push(sql);
    bound.push(value);
  }
  if (attempt.length > 0) {
    parts.push(joined ? attempt.join(" AND ") : `EXISTS (SELECT 1 FROM attempts a WHERE a.request_id = r.id AND ${attempt.join(" AND ")})`);
    values.push(...bound);
  }
  return { where: `WHERE ${parts.join(" AND ")}`, values };
}

/** Joins the one or two rows of each period: completed requests and all others. */
function bucketsOf(rows: Row[], bucketMs: number): UsageBucket[] {
  return Object.values(Object.groupBy(rows, ({ bucket }) => String(bucket))).map((parts) => {
    const count = (name: string) => parts!.reduce((total, row) => total + Number(row[name]), 0);
    return {
      from: Number(parts![0]!.bucket) * bucketMs, requests: count("requests"), problems: parts!.reduce((total, row) => total + (row.problem === 1 ? Number(row.requests) : 0), 0),
      attempts: count("attempts"), tokens: { input: tokensOf(parts!, "input"), output: tokensOf(parts!, "output") }, cost: costsOf(parts!),
    };
  });
}

function totalsOf(row: Row): UsageTotals {
  return { requests: Number(row.requests), attempts: Number(row.attempts), tokens: Object.fromEntries(TOKEN_CLASSES.map((name) => [name, tokensOf([row], name)])) as UsageTotals["tokens"], cost: costsOf([row]) };
}

/** The sum of several rows, and how many of their attempts it does not cover. */
function tokensOf(rows: Row[], name: keyof TokenCounts): UsageTotals["tokens"]["input"] {
  const column = COLUMNS[name];
  return { known: String(rows.reduce((sum, row) => sum + joinSum(row, column), 0n)), unknownAttempts: rows.reduce((sum, row) => sum + Number(row.attempts) - Number(row[`${column}_known`]), 0) };
}

function costsOf(rows: Row[]): UsageTotals["cost"] {
  const attempts = Object.fromEntries(COST_STATES.map((state) => [state, rows.reduce((sum, row) => sum + Number(row[`cost_${state}`]), 0)])) as Record<CostState, number>;
  return { known: formatCost(rows.reduce((sum, row) => sum + joinSum(row, "cost"), 0n)), attempts };
}
