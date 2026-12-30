import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import type { Config } from "./config.ts";

const CLOSE_MS = 5_000;

/**
 * Cleans up the context store from time to time, while it exists. Entries that
 * have expired are not used in any case, and every write keeps to the quota
 * itself, so nothing depends on when this runs. It never creates a file.
 */
export class ContextPruner {
  private readonly config: Config;
  private readonly everyMs: number;
  private timer: NodeJS.Timeout | undefined;
  private worker: Worker | null = null;
  private hasFailed = false;
  private closed = false;

  constructor(config: Config, { firstMs = 60_000, everyMs = 60 * 60 * 1000 }: { firstMs?: number; everyMs?: number } = {}) {
    this.config = config;
    this.everyMs = everyMs;
    this.wait(firstMs);
  }

  /** Lets a step that has begun end, so that the file is closed properly. */
  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    const { worker } = this;
    if (!worker) return;
    const ended = new Promise((resolve) => worker.once("exit", resolve));
    worker.postMessage("stop");
    await Promise.race([ended, delay(CLOSE_MS, undefined, { ref: false })]);
    await worker.terminate();
  }

  private wait(ms: number): void {
    this.timer = setTimeout(() => this.run(), ms).unref();
  }

  private run(): void {
    if (!existsSync(this.config.context.path)) return this.wait(this.everyMs);
    const worker = new Worker(new URL("./context-worker.ts", import.meta.url), { workerData: this.config });
    this.worker = worker;
    worker.unref();
    let failed = false;
    worker.on("error", () => {
      failed = true;
      // A fixed text, because messages of SQLite can contain values. The same problem is mentioned once.
      if (!this.hasFailed) console.error("context store: the cleanup failed. Run context-stats to see why.");
    });
    worker.on("exit", () => {
      this.worker = null;
      this.hasFailed = failed;
      if (!this.closed) this.wait(this.everyMs);
    });
  }
}
