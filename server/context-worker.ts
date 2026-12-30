// One cleanup of the context store, in a thread of its own: SQLite calls are
// synchronous, and the thread of the server must not wait for them.
import { setImmediate as turn } from "node:timers/promises";
import { parentPort, workerData } from "node:worker_threads";
import type { Config } from "./config.ts";
import { findContext, openContext } from "./context-format.ts";
import { pruning } from "./context-store.ts";

const config = workerData as Config;
const port = parentPort!;
let stopping = false;
port.once("message", () => (stopping = true));

try {
  if (findContext(config)) {
    const db = openContext(config);
    try {
      const steps = pruning(db, { until: Date.now(), maxBytes: config.context.maxBytes });
      // Others can take the lock between two steps, and a stop is noticed there.
      while (!stopping && !steps.next().done) await turn();
    } finally {
      db.close();
    }
  }
} finally {
  // Nothing keeps the thread alive after this.
  port.close();
}
