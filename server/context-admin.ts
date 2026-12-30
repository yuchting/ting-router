import { stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import type { Config } from "./config.ts";
import type { ContextOutcome, ContextTask } from "./context-admin-worker.ts";
import type { Deleted } from "./context-store.ts";
import { AppError } from "./errors.ts";
import type { ContextStats, ContextStoreState } from "../shared/context-types.ts";

const CLOSE_MS = 5_000;

const PROBLEMS = {
  stats: "The context store could not be read. Run context-stats on the server to see why.",
  clear: "The context store could not be cleared completely. Some entries may be deleted already. Run context-stats on the server to see why.",
} as const;

/**
 * What an admin can do with the context store: count and clear. Both happen in
 * short-lived threads of their own, at most one that counts and one that
 * clears, so neither the requests of clients nor their line to the store
 * (ContextAccess) wait for them. Neither ever makes a store or a key.
 */
export class ContextAdmin {
  private readonly config: Config;
  private readonly workers = new Set<Worker>();
  /** Shared by those who ask at the same time. */
  private counting: Promise<ContextStats | null> | null = null;
  private clearing = false;
  private closed = false;

  constructor(config: Config) {
    this.config = config;
  }

  async state(): Promise<ContextStoreState> {
    const { maxBytes, ttlMs } = this.config.context;
    return { stats: await this.stats(), maxBytes, ttlMs };
  }

  /**
   * Deletes all entries, step by step. Requests go on meanwhile, so one of them
   * can store a new entry before this ends or right after it. It does not stop
   * when the admin leaves: half of it would be of no use to anybody.
   */
  async clear(): Promise<Deleted | null> {
    if (this.clearing) throw new AppError(409, "context_clear_running", "The context store is being cleared already. Wait a moment, and then refresh the numbers.");
    this.clearing = true;
    try {
      return await this.run<Deleted>("clear");
    } finally {
      this.clearing = false;
      // Numbers that are still being counted can be from before.
      this.counting = null;
    }
  }

  /** Lets a step that has begun end, so that the file is closed properly. */
  async close(): Promise<void> {
    this.closed = true;
    await Promise.all(
      [...this.workers].map(async (worker) => {
        const ended = new Promise((resolve) => worker.once("exit", resolve));
        worker.postMessage("stop");
        await Promise.race([ended, delay(CLOSE_MS, undefined, { ref: false })]);
        await worker.terminate();
      }),
    );
  }

  private stats(): Promise<ContextStats | null> {
    if (this.counting) return this.counting;
    const counting = this.run<ContextStats>("stats").finally(() => {
      if (this.counting === counting) this.counting = null;
    });
    return (this.counting = counting);
  }

  /** Null if there is no store, which needs no thread to find out. */
  private async run<Value>(call: ContextTask["call"]): Promise<Value | null> {
    if (await isMissing(this.config.context.path)) return null;
    if (this.closed) throw failure(call, "failed");
    const worker = new Worker(new URL("./context-admin-worker.ts", import.meta.url), { workerData: { config: this.config, call } satisfies ContextTask });
    this.workers.add(worker);
    // Only somebody who waits keeps the process alive.
    worker.unref();
    return new Promise((resolve, reject) => {
      worker.once("message", (outcome: ContextOutcome) => ("value" in outcome ? resolve(outcome.value as Value | null) : reject(failure(call, outcome.problem))));
      worker.on("error", () => reject(failure(call, "failed")));
      worker.once("exit", () => {
        this.workers.delete(worker);
        // Without an effect if there was an answer.
        reject(failure(call, "failed"));
      });
    });
  }
}

function failure(call: ContextTask["call"], problem: "busy" | "failed"): AppError {
  return problem === "busy" ? new AppError(503, "context_busy", "Something else is using the context store at the moment. Try again shortly.") : new AppError(503, "context_unavailable", PROBLEMS[call]);
}

async function isMissing(path: string): Promise<boolean> {
  try {
    await stat(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}
