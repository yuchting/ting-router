// One question or one clear of an admin, in a thread of its own: SQLite calls
// are synchronous, and the thread of the server must not wait for them.
import { setTimeout as delay } from "node:timers/promises";
import { parentPort, workerData } from "node:worker_threads";
import type { Config } from "./config.ts";
import { contextStats, purging, type Deleted } from "./context-store.ts";
import type { ContextStats } from "../shared/context-types.ts";

export interface ContextTask {
  config: Config;
  call: "stats" | "clear";
}

/** A failure has only a kind, because messages of SQLite and Node can contain paths and values. */
export type ContextOutcome = { value: ContextStats | Deleted | null } | { problem: "busy" | "failed" };

const SQLITE_BUSY = 5;
/** About as long as a step, so that a request that wants to store something finds the lock free after a few tries. */
const PAUSE_MS = 5;
const { config, call } = workerData as ContextTask;
const port = parentPort!;
let stopping = false;
port.once("message", () => (stopping = true));

async function clear(): Promise<ContextOutcome> {
  const steps = purging(config, Infinity);
  try {
    for (let step = steps.next(); ; step = steps.next()) {
      if (step.done) return { value: step.value };
      await delay(PAUSE_MS);
      if (stopping) return { problem: "failed" };
    }
  } finally {
    // Closes the file, also after a stop.
    steps.return(null);
  }
}

let outcome: ContextOutcome;
try {
  outcome = call === "stats" ? { value: contextStats(config) } : await clear();
} catch (error) {
  // The upper bits of the code tell apart the kinds of a lock.
  outcome = { problem: (Number((error as { errcode?: unknown }).errcode) & 0xff) === SQLITE_BUSY ? "busy" : "failed" };
}
port.postMessage(outcome);
// Nothing keeps the thread alive after this.
port.close();
