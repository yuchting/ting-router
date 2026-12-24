// The history threads: the only places in the server that open the history file.
// One writes and cleans up. The other answers queries, which can take seconds
// and must not hold up writing. SQLite's WAL mode lets both work at once.
import { parentPort, workerData } from "node:worker_threads";
import { describeEvent } from "./events.ts";
import { HistoryStore, type HistoryEntry, type HistoryLimits } from "./store.ts";

/** Calls of HistoryStore that the server can make. */
export type HistoryCall = "record" | "log" | "settings" | "saveSettings" | "disableDetails" | "status" | "events" | "usage" | "requests" | "find" | "close";

export interface HistoryMessage {
  id: number;
  call: HistoryCall;
  input: unknown[];
  /** Unix time in milliseconds. Nobody waits for the answer after it, so the call is then not carried out. */
  expires: number | null;
}

/** About the file and the cleanup, without a question. */
export interface HistoryNews {
  id: null;
  problem: string | null;
  /** The file was opened, so its settings have to be read. */
  opened?: true;
  purged?: HistoryStore["purged"];
}

export type HistoryReply = { id: number; value: unknown } | { id: number; problem: string } | HistoryNews;

export interface HistoryOptions {
  path: string;
  limits: Partial<HistoryLimits>;
  /** Null in the thread that only reads. */
  purgeMs: number | null;
  /** One Int32, shared with the server. A detail is stored only while it has the value with which the detail was sent. */
  generation: SharedArrayBuffer;
}

const { path, limits, purgeMs, generation } = workerData as HistoryOptions;
const current = new Int32Array(generation);
const port = parentPort!;
let store: HistoryStore | null = null;
/** Set while the thread waits for the next cleanup. */
let timer: NodeJS.Timeout | undefined;
let closed = false;

const send = (reply: HistoryReply) => port.postMessage(reply);

/** Fixed texts, because messages of SQLite and Node can contain paths and values. */
function describe(error: unknown): string {
  const { errcode, code, message = "" } = error as { errcode?: number; code?: string; message?: string };
  if (errcode !== undefined) {
    // The low byte is the primary code of SQLite.
    const known: Record<number, string> = { 5: "The history file is locked by another process.", 8: "The history file is read-only.", 10: "The history file could not be read or written.", 11: "The history file is damaged.", 13: "The disk or the history file is full.", 14: "The history file could not be opened.", 26: "The history file is not a database." };
    return known[errcode & 0xff] ?? "The history file could not be used.";
  }
  if (code === "ENOSPC") return "The disk or the history file is full.";
  return /^The (?:file is not|database does not match)|^Database schema/.test(message) ? message : "The history file could not be used.";
}

function open(): HistoryStore {
  if (store) return store;
  store = new HistoryStore(path, limits, { readOnly: purgeMs === null });
  if (purgeMs !== null) send({ id: null, problem: null, opened: true });
  return store;
}

/** The amounts that the console log has already mentioned. */
let reported: HistoryStore["purged"] = { requests: 0, details: 0, events: 0 };
let hasFailed = false;

/** In small steps. Messages that arrived meanwhile are handled between two of them. After a failure it waits for the next time. */
function clean(first: boolean): void {
  timer = undefined;
  if (closed) return;
  let more = false;
  try {
    const opened = open();
    if (first) opened.recount();
    more = opened.purge();
    const { requests, details, events } = opened.purged;
    if (!more && requests + details + events > reported.requests + reported.details + reported.events) {
      opened.log(describeEvent("history.purged", Date.now(), { requests: requests - reported.requests, details: details - reported.details, events: events - reported.events }));
      reported = { requests, details, events };
      send({ id: null, problem: null, purged: reported });
    } else if (hasFailed) {
      send({ id: null, problem: null });
    }
    hasFailed = false;
  } catch (error) {
    more = false;
    hasFailed = true;
    send({ id: null, problem: describe(error) });
  }
  if (more) setImmediate(clean, false);
  else timer = setTimeout(clean, purgeMs!, true);
}

function answer({ call, input, expires }: HistoryMessage): unknown {
  if (call === "close") {
    clearTimeout(timer);
    closed = true;
    store?.close();
    store = null;
    return null;
  }
  if (expires !== null && Date.now() > expires) throw new Error("expired");
  const opened = open();
  if (call === "record") {
    const [entry, sent] = input as [HistoryEntry, number];
    return opened.record(entry, () => Atomics.load(current, 0) === sent);
  }
  const value = (opened[call] as (...input: unknown[]) => unknown)(...input) ?? null;
  // A shorter retention applies at once, unless a cleanup is already running.
  if (call === "saveSettings" && timer) {
    clearTimeout(timer);
    timer = undefined;
    setImmediate(clean, true);
  }
  return value;
}

port.on("message", (message: HistoryMessage) => {
  let reply: HistoryReply;
  try {
    reply = { id: message.id, value: answer(message) };
  } catch (error) {
    reply = { id: message.id, problem: describe(error) };
  }
  send(reply);
  // Nothing keeps the thread alive after this.
  if (closed) port.close();
});
if (purgeMs !== null) clean(true);
