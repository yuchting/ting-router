import { existsSync, rmSync, writeFileSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { AppError } from "../errors.ts";
import { WorkBudget, type Reservation } from "../inference/budget.ts";
import { RETENTION_DAYS, type ConsoleEvent, type HistorySettings, type HistoryStatus, type RetentionDays, type UsageReport, type UsageRequestDetail, type UsageRequestRow } from "../../shared/usage-types.ts";
import { describeEvent, type EventName } from "./events.ts";
import type { Cursor, EventQuery, HistoryEntry, HistoryLimits, NewEvent, Page, UsageFilter } from "./store.ts";
import type { HistoryCall, HistoryMessage, HistoryNews, HistoryOptions, HistoryReply } from "./worker.ts";

export interface HistoryConfig {
  /** Limits of the file. */
  limits?: Partial<HistoryLimits>;
  /** Pause between two cleanups. */
  purgeMs?: number;
  /** Pause before a thread that ended is started again, and before settings that could not be stored or read are tried again. */
  restartMs?: number;
  /** Entries that wait for the thread. */
  maxWaiting?: number;
  /** Memory for details, both while a request runs and until they are stored. */
  detailMemory?: number;
  /** Longest wait for an answer about settings and status. */
  controlMs?: number;
}

/** SQLite waits up to 5 seconds for a lock, so an answer can take a little longer. */
const DEFAULTS = { limits: {}, purgeMs: 60_000, restartMs: 10_000, maxWaiting: 5_000, detailMemory: 32 * 1024 * 1024, controlMs: 8_000 } satisfies HistoryConfig;
const CLOSE_MS = 5_000;
/** Queries that wait at the same time. Each can read the whole file. */
const MAX_QUERIES = 16;
/** Calls about settings and status that the writing thread has not answered, whether or not somebody still waits for them. */
const MAX_CONTROLS = 16;

type Kind = "requests" | "events";

/** Something that holds content for a detail and has to drop it at once. */
interface Capture {
  revoke(): void;
}

interface Call {
  resolve(value: unknown): void;
  reject(error: Error): void;
  isControl: boolean;
}

/** One thread and the calls that wait for its answers. */
class Thread {
  private readonly worker: Worker;
  private readonly waiting = new Map<number, Call>();
  private lastId = 0;
  private controls = 0;
  private ended = false;

  constructor(options: HistoryOptions, onNews: (news: HistoryNews) => void, onExit: () => void) {
    this.worker = new Worker(new URL("./worker.ts", import.meta.url), { workerData: options });
    // An idle history never keeps the process alive.
    this.worker.unref();
    this.worker.on("message", (reply: HistoryReply) => {
      if (reply.id === null) return onNews(reply);
      const call = this.waiting.get(reply.id);
      this.waiting.delete(reply.id);
      if (call?.isControl) this.controls -= 1;
      if ("problem" in reply) call?.reject(unavailable(reply.problem));
      else call?.resolve(reply.value);
    });
    this.worker.on("error", (error) => console.error("history thread failed:", error.name));
    this.worker.on("exit", () => {
      this.ended = true;
      for (const { reject } of this.waiting.values()) reject(unavailable(null));
      this.waiting.clear();
      onExit();
    });
  }

  call(call: HistoryCall, input: unknown[] = []): Promise<unknown> {
    return this.send(call, input, null);
  }

  /** Limited in number and in time. After the time the caller is told so, and the thread skips the call if it has not begun with it. */
  control(call: HistoryCall, input: unknown[], ms: number): Promise<unknown> {
    if (this.controls >= MAX_CONTROLS) return Promise.reject(new AppError(503, "history_busy", "The history file does not answer at the moment. Try again shortly."));
    this.controls += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new AppError(503, "history_timeout", "The history file did not answer in time.")), ms);
      // A late answer changes nothing here any more.
      this.send(call, input, Date.now() + ms).then(resolve, reject).finally(() => clearTimeout(timer));
    });
  }

  private send(call: HistoryCall, input: unknown[], expires: number | null): Promise<unknown> {
    if (this.ended) return Promise.reject(unavailable(null));
    const id = ++this.lastId;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject, isControl: expires !== null });
      this.worker.postMessage({ id, call, input, expires } satisfies HistoryMessage);
    });
  }

  async close(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise((resolve) => (timer = setTimeout(resolve, CLOSE_MS)));
    await Promise.race([this.call("close").catch(() => undefined), timeout]);
    clearTimeout(timer);
    await this.worker.terminate();
  }
}

/**
 * The server's side of the history threads. Recording never waits, never
 * throws, and holds a limited number of entries: when storage is slow or
 * broken, entries are lost and counted, while requests go on as usual.
 *
 * Details are recorded only while the file has confirmed that they are on, and
 * storage works. Everything else means off: before the settings were read, after
 * an admin asked to turn them off, and after the writing thread ended. Each of
 * these also starts a new generation, which revokes what was collected before.
 */
export class History {
  /** Of details that are being collected or on their way to the file. */
  readonly detailMemory: WorkBudget;
  /** Resolves when the settings are known or the file turned out to be unusable. */
  readonly ready: Promise<void>;
  private readonly options: HistoryOptions;
  private readonly restartMs: number;
  private readonly maxWaiting: number;
  private readonly controlMs: number;
  /** Its presence keeps details off after a restart, although the file may still say otherwise. */
  private readonly marker: string;
  private writer: Thread | null = null;
  /** Started with the first query. */
  private reader: Thread | null = null;
  private closing = false;
  private entries = 0;
  private queries = 0;

  /** As the file has confirmed them last. */
  private settings: HistorySettings | null = null;
  private allowed = false;
  /** Counts the changes that admins asked for. An answer that belongs to an earlier one decides nothing. */
  private change = 0;
  private changing = 0;
  /** Details have to be turned off in the file, and that is not confirmed yet. */
  private pendingOff: boolean;
  /** The settings have to be read again. */
  private stale = false;
  private retry: NodeJS.Timeout | null = null;
  /** The first value is the generation. The writing thread compares it before it stores a detail. */
  private readonly generation = new Int32Array(new SharedArrayBuffer(4));
  private readonly captures = new Set<Capture>();

  private isStarting = true;
  /** What does not work at the moment, and why. */
  private readonly failures = new Map<Kind | "file", string | null>();
  private readonly since = Date.now();
  private readonly lost = { requests: 0, details: 0, events: 0 };
  /** The part of "lost" that the console log has mentioned. */
  private reported = { requests: 0, details: 0, events: 0 };
  private purged = { requests: 0, details: 0, events: 0 };
  suppressed = 0;
  shortened = 0;

  constructor(path: string, config: HistoryConfig = {}) {
    const { limits, purgeMs, restartMs, maxWaiting, detailMemory, controlMs } = { ...DEFAULTS, ...config };
    this.options = { path, limits, purgeMs, generation: this.generation.buffer as SharedArrayBuffer };
    this.restartMs = restartMs;
    this.maxWaiting = maxWaiting;
    this.controlMs = controlMs;
    this.detailMemory = new WorkBudget(detailMemory);
    this.marker = `${path}.details-off`;
    this.pendingOff = existsSync(this.marker);
    this.ready = this.start();
  }

  get detailEnabled(): boolean {
    return this.allowed && this.state === "ok";
  }

  private get state(): HistoryStatus["state"] {
    if (this.writer && this.settings) return this.failures.size > 0 ? "failing" : "ok";
    return this.isStarting ? "starting" : "unavailable";
  }

  private get problem(): string | null {
    return [...this.failures.values()].find((text) => text !== null) ?? null;
  }

  /** Begins to collect a detail, if that is wanted. It is revoked as soon as it is not any more. */
  capture<T extends Capture>(begin: (memory: Reservation) => T): T | null {
    if (!this.detailEnabled) return null;
    const memory = this.detailMemory.reservation();
    try {
      const capture = begin(memory);
      this.captures.add(capture);
      return capture;
    } catch (error) {
      memory.release();
      throw error;
    }
  }

  /** Takes over the capture that the detail came from. Its memory covers the detail until it is stored or lost. */
  record(entry: HistoryEntry, capture: (Capture & { memory: Reservation }) | null = null): void {
    if (capture) this.captures.delete(capture);
    if (entry.detail === "dropped") this.lost.details += 1;
    const hasDetail = entry.detail !== null && entry.detail !== "dropped";
    // What was revoked never gets here, so the detail belongs to the present generation.
    this.write("requests", "record", entry, this.generation[0]).then(
      (result) => {
        if (hasDetail && (result as { detail: string }).detail === "dropped") this.lost.details += 1;
      },
      () => {
        if (hasDetail) this.lost.details += 1;
      },
    ).finally(() => {
      capture?.memory.release();
      this.reportLosses();
    }).catch(() => undefined);
  }

  log(name: EventName, fields: Record<string, string | number | null> = {}, traceId: string | null = null): void {
    this.write("events", "log", describeEvent(name, Date.now(), fields, traceId)).catch(() => undefined);
  }

  private async write(kind: Kind, call: HistoryCall, ...input: [HistoryEntry | NewEvent, ...unknown[]]): Promise<unknown> {
    // Requests matter more than events, so events leave some room for them.
    if (this.entries >= (kind === "events" ? this.maxWaiting * 0.8 : this.maxWaiting)) {
      this.lost[kind] += 1;
      throw new Error("too many waiting entries");
    }
    this.entries += 1;
    try {
      if (!this.writer || this.closing) throw unavailable(this.problem);
      const result = await this.writer.call(call, input);
      this.failures.delete(kind);
      return result;
    } catch (error) {
      this.lost[kind] += 1;
      this.failures.set(kind, error instanceof AppError ? error.message : null);
      throw error;
    } finally {
      this.entries -= 1;
    }
  }

  /** Once storage works again, the log itself says what is missing in it. */
  private reportLosses(): void {
    if (this.state !== "ok" || this.entries > this.maxWaiting / 2) return;
    const { requests, details, events } = this.lost;
    const news = { requests: requests - this.reported.requests, details: details - this.reported.details, events: events - this.reported.events };
    if (news.requests + news.details + news.events === 0) return;
    this.reported = { requests, details, events };
    this.log("history.lost", news);
  }

  usage(filter: UsageFilter): Promise<UsageReport> {
    return this.query("usage", filter);
  }

  requests(filter: UsageFilter, before: Cursor | null, limit: number): Promise<Page<UsageRequestRow>> {
    return this.query("requests", filter, before, limit);
  }

  find(traceId: string): Promise<UsageRequestDetail | null> {
    return this.query("find", traceId);
  }

  events(query: EventQuery): Promise<{ events: ConsoleEvent[]; more: boolean }> {
    return this.query("events", query);
  }

  /** Null while the file cannot be used. Details that are only waiting to be turned off in the file count as off. */
  currentSettings(): HistorySettings | null {
    return this.settings && { ...this.settings, detailEnabled: this.settings.detailEnabled && !this.pendingOff };
  }

  /**
   * Call it only for an authorized admin. Turning details off holds from this
   * call on, whatever happens to the file. Turning them on holds from the
   * moment at which the file has confirmed it, and only if nobody has asked for
   * another change since.
   */
  async saveSettings(input: Record<string, unknown>): Promise<HistorySettings> {
    const next = parseSettings(input);
    const change = ++this.change;
    const wasAllowed = this.allowed && next.detailEnabled;
    if (!next.detailEnabled) {
      const isOff = this.settings?.detailEnabled === false && !this.pendingOff && this.changing === 0;
      this.stopDetails();
      if (!isOff) this.requireOff();
    }
    this.changing += 1;
    try {
      const stored = (await this.control("saveSettings", next)) as HistorySettings;
      if (change === this.change) {
        // Without this, details would be off again after a restart.
        if (stored.detailEnabled) rmSync(this.marker, { force: true });
        this.adopt(stored);
        return stored;
      }
    } catch (error) {
      if (change === this.change) throw this.unconfirmed(next, wasAllowed, error);
    } finally {
      this.changing -= 1;
    }
    throw new AppError(409, "history_changed", "The settings were changed again in the meantime. Reload the page to see the current ones.");
  }

  /** Nobody knows what the file says now, so it is asked, or told, until it answers. */
  private unconfirmed(next: HistorySettings, wasAllowed: boolean, error: unknown): AppError {
    const reason = error instanceof AppError ? error.message : "The history file could not be used.";
    this.stale = true;
    // The thread may still carry out what it had begun. Details that were not on before must not begin with that.
    if (!wasAllowed) this.requireOff();
    this.retryLater();
    if (next.detailEnabled) return new AppError(503, "history_unconfirmed", `${reason} The change is not confirmed. ${wasAllowed ? "Check the periods before you repeat it." : "Details are not recorded."}`);
    const restart = existsSync(this.marker) ? "They also stay off after a restart of the server." : "But this could not be stored anywhere: after a restart of the server they can be on again until it is.";
    return new AppError(503, "history_unconfirmed", `${reason} Recording of details has stopped, and the server keeps trying to store that. ${restart} Check the periods later: whether they were changed is not confirmed.`);
  }

  async status(): Promise<HistoryStatus> {
    const stored = (await this.control("status").catch(() => null)) as HistoryStatus["stored"];
    const { state, problem, since, lost, suppressed, shortened, purged, detailEnabled: detailActive } = this;
    const pendingOff = !this.pendingOff ? null : existsSync(this.marker) ? "marked" : "unmarked";
    return { state, problem, detailActive, pendingOff, since, lost: { ...lost }, suppressed, shortened, purged, stored };
  }

  /** Stores what is waiting, as far as that is possible within a few seconds. Call it after the last request has ended. */
  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    if (this.retry) clearTimeout(this.retry);
    await Promise.all([this.writer?.close(), this.reader?.close()]);
    if (this.lost.requests > 0) console.error(`history: ${this.lost.requests} requests were not recorded since the start.`);
  }

  private async query<T>(call: HistoryCall, ...input: unknown[]): Promise<T> {
    if (this.queries >= MAX_QUERIES) throw new AppError(503, "history_busy", "Too many queries are in progress. Try again shortly.");
    this.queries += 1;
    try {
      // The other thread creates or upgrades the file. This one only reads.
      await this.ready;
      if (this.closing) throw unavailable(null);
      this.reader ??= new Thread({ ...this.options, purgeMs: null }, () => undefined, () => (this.reader = null));
      return (await this.reader.call(call, input)) as T;
    } finally {
      this.queries -= 1;
    }
  }

  private control(call: HistoryCall, ...input: unknown[]): Promise<unknown> {
    if (!this.writer || this.closing) return Promise.reject(unavailable(this.problem));
    return this.writer.control(call, input, this.controlMs);
  }

  private async start(): Promise<void> {
    this.writer = new Thread(this.options, (news) => this.receive(news), () => {
      this.writer = null;
      this.isStarting = false;
      this.stopDetails();
      if (this.closing) return;
      this.failures.set("file", "The history thread ended. It is started again shortly.");
      setTimeout(() => void (this.closing || void this.start()), this.restartMs).unref();
    });
    await this.loadSettings();
    this.isStarting = false;
  }

  /** Asks the file, or turns details off in it if that is still to be done. */
  private async loadSettings(): Promise<void> {
    const { change, pendingOff } = this;
    try {
      const stored = (await this.control(pendingOff ? "disableDetails" : "settings")) as HistorySettings;
      // Otherwise the answer to the later change decides.
      if (change === this.change && pendingOff === this.pendingOff) this.adopt(stored);
      // The file answers again. If something still fails, the next entry shows it.
      this.failures.clear();
    } catch (error) {
      if (this.failures.size === 0) this.failures.set("file", error instanceof AppError ? error.message : null);
      this.stale = true;
      this.retryLater();
    }
  }

  /** One attempt at a time, with a pause before each, until the file and this server agree. */
  private retryLater(): void {
    if (this.retry || this.closing || !(this.pendingOff || this.stale)) return;
    this.retry = setTimeout(() => {
      this.retry = null;
      // While the thread is gone, its start does the same.
      if (this.changing > 0 || !this.writer) this.retryLater();
      else void this.loadSettings();
    }, this.restartMs);
    this.retry.unref();
  }

  /** What the file has confirmed, for the last change that was asked for. */
  private adopt(stored: HistorySettings): void {
    this.settings = stored;
    this.stale = false;
    this.pendingOff = false;
    this.allowed = stored.detailEnabled;
    if (stored.detailEnabled) return;
    try {
      // It is only needed until the file says the same.
      rmSync(this.marker, { force: true });
    } catch {
      // Harmless: turning details on again fails until it can be removed.
    }
  }

  /** From now on nothing is collected, and nothing that was collected so far can still be stored. */
  private stopDetails(): void {
    this.allowed = false;
    Atomics.add(this.generation, 0, 1);
    for (const capture of this.captures) capture.revoke();
    this.captures.clear();
  }

  private requireOff(): void {
    this.pendingOff = true;
    try {
      writeFileSync(this.marker, "", { mode: 0o600, flush: true });
    } catch {
      // status() and the answer to the admin say so.
    }
  }

  private receive({ problem, purged, opened }: HistoryNews): void {
    if (purged) this.purged = purged;
    if (problem === null) {
      this.failures.delete("file");
    } else {
      if (this.failures.get("file") !== problem) console.error(`history: ${problem}`);
      this.failures.set("file", problem);
    }
    // At a later attempt than the first one. It can be another file.
    if (opened && !this.isStarting && this.changing === 0) void this.loadSettings();
  }
}

function unavailable(problem: string | null): AppError {
  return new AppError(503, "history_unavailable", problem ?? "Usage and logs are not available at the moment.");
}

function parseSettings({ detailEnabled, detailDays, consoleDays }: Record<string, unknown>): HistorySettings {
  if (typeof detailEnabled !== "boolean") throw new AppError(400, "invalid_field", '"detailEnabled" must be a boolean.');
  const days = (value: unknown): RetentionDays => {
    const known = RETENTION_DAYS.find((choice) => choice === value);
    if (known === undefined) throw new AppError(422, "invalid_retention", "Choose 7, 30 or 180 days, or null for no limit in time.");
    return known;
  };
  return { detailEnabled, detailDays: days(detailDays), consoleDays: days(consoleDays) };
}
