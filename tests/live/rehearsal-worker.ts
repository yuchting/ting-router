// A fixture-only worker for the real-client rehearsal. Egress is patched by
// runCases within this worker only; independent fixture plans may overlap.
import { parentPort, workerData } from "node:worker_threads";
import { runCases } from "./cases.ts";
import type { Client } from "./clients.ts";
import { fixtureTransport } from "./gate.ts";
import type { HeadroomFault } from "./headroom.ts";
import { openJournal } from "./journal.ts";
import { parseCommand, planOf, type ClientName, type Vendor } from "./plan.ts";

export interface RehearsalWork {
  vendor: Vendor["id"];
  ids: string[];
  origin: string;
  file: string;
  timeoutMs: number;
  clients: Map<ClientName, Client>;
  headroomCache?: string | null;
  headroomFault?: HeadroomFault | null;
}

export interface RehearsalOutput {
  said: string;
  credential: string;
}

if (!parentPort) throw new Error("The real-client rehearsal worker must run in a worker thread.");
const { vendor, ids, origin, file, timeoutMs, clients, headroomCache = null, headroomFault = null } = workerData as RehearsalWork;
const available = parseCommand(vendor, []).plan;
const plan = planOf(available.vendor, available.cases.filter(({ id }) => ids.includes(id)));
const transport = fixtureTransport(plan, origin, "c0de".repeat(16));
// Leave the journal's secret check off so the test can catch a runner leak.
const journal = openJournal(file, []);
let said = "";
try {
  await runCases(plan, { transport, clients, journal, signal: new AbortController().signal, say: (line) => void (said += `${line}\n`), caseTimeoutMs: timeoutMs, headroomCache, headroomFault });
} finally {
  journal.close();
}
parentPort.postMessage({ said, credential: transport.credential } satisfies RehearsalOutput);
