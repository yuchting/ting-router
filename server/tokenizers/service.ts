import { Worker } from "node:worker_threads";
import type { VendorTokenCounts } from "../../shared/modifier-preview-types.ts";
import { AppError } from "../errors.ts";

const DEFAULT_WORKER_URL = new URL("./worker.ts", import.meta.url);
const DEFAULT_MAX_PENDING = 16;
const DEFAULT_TIMEOUT_MS = 15_000;

export interface TokenizerServiceOptions {
  maxPending?: number;
  timeoutMs?: number;
  workerUrl?: URL;
}

export interface CountBatchOptions {
  signal?: AbortSignal | undefined;
  /**
   * Called exactly once when the worker no longer holds references to the
   * texts (immediately when a queued job is canceled, on worker reply for an
   * active or abandoned in-flight job, or after terminating a timed-out worker).
   */
  onWorkDone?: (() => void) | undefined;
}

interface WorkerReply {
  id: number;
  ok: boolean;
  counts?: VendorTokenCounts[];
  error?: string;
}

interface ManagedJob {
  id: number;
  texts: string[];
  abandoned: boolean;
  settled: boolean;
  workReleased: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  signal: AbortSignal | undefined;
  onAbort: (() => void) | null;
  onWorkDone: (() => void) | undefined;
  resolve(counts: VendorTokenCounts[]): void;
  reject(error: Error): void;
}

/**
 * Lazy single-worker service for offline 3-vendor token counting.
 *
 * At most ONE job is posted to the worker at a time; additional admitted jobs
 * wait on the main thread in a bounded queue (`inFlight + queue.length <= maxPending`).
 * Canceled queued jobs are removed before ever reaching the worker. Abandoned
 * in-flight jobs keep their slot (and caller `WorkBudget` reservation) until
 * the worker replies or is terminated on timeout.
 */
export class TokenizerService {
  private readonly maxPending: number;
  private readonly timeoutMs: number;
  private readonly workerUrl: URL;
  private worker: Worker | null = null;
  private nextId = 1;
  private inFlight: ManagedJob | null = null;
  private readonly queue: ManagedJob[] = [];
  private closed = false;

  constructor(options: TokenizerServiceOptions = {}) {
    this.maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.workerUrl = options.workerUrl ?? DEFAULT_WORKER_URL;
  }

  get isRunning(): boolean {
    return this.worker !== null;
  }

  get activeCount(): number {
    return (this.inFlight ? 1 : 0) + this.queue.length;
  }

  async countBatch(
    texts: readonly string[],
    signalOrOptions?: AbortSignal | CountBatchOptions,
  ): Promise<VendorTokenCounts[]> {
    const options: CountBatchOptions = signalOrOptions instanceof AbortSignal
      ? { signal: signalOrOptions }
      : (signalOrOptions ?? {});
    const { signal, onWorkDone } = options;
    const releaseOnce = createOnce(onWorkDone);

    if (this.closed) {
      releaseOnce();
      throw new AppError(503, "server_busy", "The tokenizer service is shutting down.");
    }
    if (texts.length === 0) {
      releaseOnce();
      return [];
    }
    if (signal?.aborted) {
      releaseOnce();
      throw abortError(signal);
    }
    if (this.activeCount >= this.maxPending) {
      releaseOnce();
      throw new AppError(503, "server_busy", "Too many token counting requests are running. Try again shortly.");
    }

    const id = this.nextId++;
    return new Promise<VendorTokenCounts[]>((resolve, reject) => {
      const job: ManagedJob = {
        id,
        texts: [...texts],
        abandoned: false,
        settled: false,
        workReleased: false,
        timer: null,
        signal,
        onAbort: null,
        onWorkDone: releaseOnce,
        resolve,
        reject,
      };

      const onAbort = () => {
        if (job.settled) return;
        const reason = abortError(signal!);
        if (this.inFlight === job) {
          // Worker is already running this job: reject caller now, but keep
          // slot and WorkBudget reservation occupied until the worker replies.
          job.abandoned = true;
          this.settleJob(job, () => job.reject(reason));
        } else {
          const idx = this.queue.indexOf(job);
          if (idx !== -1) this.queue.splice(idx, 1);
          this.releaseWork(job);
          this.settleJob(job, () => job.reject(reason));
        }
      };
      job.onAbort = onAbort;
      signal?.addEventListener("abort", onAbort, { once: true });

      this.queue.push(job);
      this.pump();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const worker = this.worker;
    this.worker = null;
    this.failAll(new AppError(503, "server_busy", "The tokenizer service was closed."));
    if (worker) {
      await worker.terminate();
    }
  }

  private pump(): void {
    if (this.closed || this.inFlight !== null || this.queue.length === 0) return;
    const next = this.queue.shift()!;
    const worker = this.ensureWorker();
    this.inFlight = next;

    const timer = setTimeout(() => {
      if (this.inFlight !== next) return;
      this.inFlight = null;
      const deadWorker = this.worker;
      this.worker = null;
      if (deadWorker) {
        void deadWorker.terminate();
      }
      this.releaseWork(next);
      this.settleJob(next, () => next.reject(new AppError(503, "tokenizer_timeout", "Local token counting took too long.")));
      this.pump();
    }, this.timeoutMs);
    timer.unref();
    next.timer = timer;

    try {
      worker.postMessage({ id: next.id, texts: next.texts });
    } catch (error) {
      if (this.inFlight === next) this.inFlight = null;
      this.releaseWork(next);
      this.settleJob(next, () => next.reject(error instanceof Error ? error : new AppError(503, "tokenizer_failed", "Local token counting failed.")));
      this.pump();
    }
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(this.workerUrl, {
      resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 64 },
    });
    worker.unref();
    worker.on("message", (reply: WorkerReply) => {
      if (this.worker !== worker) return;
      const job = this.inFlight;
      if (!job || job.id !== reply.id) return;
      this.inFlight = null;
      this.releaseWork(job);
      if (!job.settled) {
        if (reply.ok && Array.isArray(reply.counts)) {
          this.settleJob(job, () => job.resolve(reply.counts!));
        } else {
          this.settleJob(job, () => job.reject(new AppError(503, "tokenizer_failed", reply.error ?? "Local token counting failed.")));
        }
      }
      this.pump();
    });
    worker.on("error", () => {
      if (this.worker !== worker) return;
      this.worker = null;
      this.failInFlight(new AppError(503, "tokenizer_failed", "The local tokenizer worker encountered an error."));
      this.pump();
    });
    worker.on("exit", () => {
      if (this.worker !== worker) return;
      this.worker = null;
      this.failInFlight(new AppError(503, "tokenizer_failed", "The local tokenizer worker exited unexpectedly."));
      this.pump();
    });
    this.worker = worker;
    return worker;
  }

  private settleJob(job: ManagedJob, action: () => void): void {
    if (job.settled) return;
    job.settled = true;
    if (job.signal && job.onAbort) {
      job.signal.removeEventListener("abort", job.onAbort);
      job.onAbort = null;
    }
    action();
  }

  private releaseWork(job: ManagedJob): void {
    if (job.workReleased) return;
    job.workReleased = true;
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = null;
    }
    job.onWorkDone?.();
  }

  private failInFlight(error: Error): void {
    const job = this.inFlight;
    if (!job) return;
    this.inFlight = null;
    this.releaseWork(job);
    this.settleJob(job, () => job.reject(error));
  }

  private failAll(error: Error): void {
    this.failInFlight(error);
    while (this.queue.length > 0) {
      const job = this.queue.shift()!;
      this.releaseWork(job);
      this.settleJob(job, () => job.reject(error));
    }
  }
}

function createOnce(fn: (() => void) | undefined): () => void {
  let called = false;
  return () => {
    if (called) return;
    called = true;
    fn?.();
  };
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("Token counting was canceled.");
}
