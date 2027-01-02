import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Worker } from "node:worker_threads";
import type { Config } from "../../server/config.ts";
import { ContextAccess, type ContextAccessOptions } from "../../server/context-access.ts";
import { contextStats, ContextStore, MAX_ENTRY_BYTES } from "../../server/context-store.ts";
import { openDatabase } from "../../server/database.ts";
import { WorkBudget } from "../../server/inference/budget.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { configIn } from "../support/context.ts";
import { tempDir } from "../support/temp.ts";

const DAY = 24 * 60 * 60 * 1000;
const PLAIN = "synthetic private thinking";
const FIELDS = { parent_response_id: null, turn_count: 1 };
const STORED = { store: undefined };

let dir: ReturnType<typeof tempDir>;
let config: Config;
let main: DatabaseSync;
let opened: ContextAccess[];
/** Every thread that was started since the test began. */
let threads: Worker[];
const watch = (worker: Worker) => void threads.push(worker);

beforeEach(() => {
  dir = tempDir();
  config = configIn(dir.path);
  main = openDatabase(join(dir.path, "ting.db"));
  opened = [];
  threads = [];
  process.on("worker", watch);
});
afterEach(async () => {
  await Promise.all(opened.map((access) => access.close()));
  process.off("worker", watch);
  main.close();
  dir.remove();
});

const open = (options?: ContextAccessOptions, settings = config) => {
  // Reading has more time than usual, because other tests can keep the machine busy.
  const access = new ContextAccess(settings, { readMs: 10_000, ...options });
  opened.push(access);
  return access;
};
const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;
const key = (response_id: string) => ({ key_id: "key-1", route_id: "route-1", response_id });
const put = (access: ContextAccess, id: string, payload: string | Uint8Array = PLAIN, request: Parameters<ContextAccess["put"]>[4] = STORED) => access.put("response_chains", key(id), FIELDS, Buffer.from(payload), request);
const text = async (access: ContextAccess, id: string) => (await access.peek("response_chains", key(id), STORED))?.payload.toString();
/** A look with a ceiling, for a reader with an allowance of its own. */
const within = (access: ContextAccess, id: string, maxBytes: number, work: WorkBudget, signal?: AbortSignal) => access.peekWithin("response_chains", key(id), { maxBytes, work }, { store: true, signal });
const makeKey = () => new SecretStore(main, config.keyFile).seal("x", "c");
/** Another connection to the file, which has to exist. */
const raw = () => new DatabaseSync(config.context.path, { timeout: 5_000 });
const rows = () => {
  const db = raw();
  try {
    return JSON.stringify([db.prepare("SELECT * FROM response_chains ORDER BY response_id").all(), db.prepare("SELECT * FROM context_meta").all()]);
  } finally {
    db.close();
  }
};
const ids = () => (JSON.parse(rows())[0] as { response_id: string }[]).map(({ response_id }) => response_id);
/** Holds the lock for writing until it is called. */
const lock = () => {
  const db = raw();
  db.exec("BEGIN IMMEDIATE");
  return () => {
    db.exec("ROLLBACK");
    db.close();
  };
};
const until = async (isDone: () => boolean) => {
  for (let i = 0; i < 500 && !isDone(); i++) await delay(10);
  assert.ok(isDone());
};
/** The longest time for which this thread did nothing else while the work was running. */
const longestStop = async (work: () => Promise<unknown>) => {
  let longest = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    longest = Math.max(longest, performance.now() - last);
    last = performance.now();
  }, 5);
  try {
    await work();
    await delay(10);
    return longest;
  } finally {
    clearInterval(timer);
  }
};
const files = () => readdirSync(dir.path).filter((name) => !name.startsWith("ting.db"));

test("neither a thread nor a file is made before something has to be stored", async () => {
  const access = open();
  assert.equal(await access.get("response_chains", key("r1"), STORED), null);
  assert.equal(await access.peek("response_chains", key("r1"), STORED), null);
  assert.deepEqual([threads.length, files()], [0, []]);
  await access.close();
  assert.deepEqual([threads.length, files()], [0, []]);
});

test("entries come back exactly, and the caller's bytes stay the caller's", async () => {
  makeKey();
  const access = open();
  const payload = Buffer.from([0, 255, 254, 10, 128]);
  const stored = put(access, "r1", payload);
  const own = Buffer.from(PLAIN);
  const second = access.put("response_chains", key("r2"), FIELDS, own, STORED);
  own.fill(0x78);
  assert.deepEqual([await stored, await second, own.toString()], [true, true, "x".repeat(PLAIN.length)]);
  assert.deepEqual(await access.get("response_chains", key("r1"), STORED), { fields: FIELDS, payload });
  assert.deepEqual(await access.peek("response_chains", key("r1"), STORED), { fields: FIELDS, payload });
  assert.equal(await text(access, "r2"), PLAIN, "it was copied when it was handed over");
  assert.equal(await text(access, "r3"), undefined);
  assert.equal(threads.length, 1);
  const direct = new ContextStore(config, new SecretStore(main, config.keyFile));
  assert.equal(direct.get("response_chains", key("r2"))?.payload.toString(), PLAIN, "the format is that of the store");
  direct.close();
});

test("an explicit store: false reaches nothing, whatever is stored", async () => {
  makeKey();
  const before = files();
  const access = open();
  const request = { store: false };
  assert.deepEqual([await put(access, "r1", PLAIN, request), await access.get("response_chains", key("r1"), request), await access.peek("response_chains", key("r1"), request)], [false, null, null]);
  assert.deepEqual([threads.length, files()], [0, before]);

  const old = new ContextStore(config, new SecretStore(main, config.keyFile), () => Date.now() - 3 * DAY);
  old.put("response_chains", key("r1"), FIELDS, Buffer.from(PLAIN));
  old.close();
  const stored = rows();
  assert.deepEqual([await put(access, "r1", "other", request), await access.get("response_chains", key("r1"), request), await access.peek("response_chains", key("r1"), request)], [false, null, null]);
  assert.deepEqual([threads.length, rows()], [0, stored]);
  for (const store of [undefined, null, true]) assert.ok(await access.peek("response_chains", key("r1"), { store }), "only false says no");
});

test("a look changes nothing, a use does", async () => {
  makeKey();
  const old = new ContextStore(config, new SecretStore(main, config.keyFile), () => Date.now() - 3 * DAY);
  old.put("response_chains", key("r1"), FIELDS, Buffer.from(PLAIN));
  old.close();
  const before = rows();
  const access = open();
  assert.equal(await text(access, "r1"), PLAIN);
  assert.equal(await text(access, "r1"), PLAIN);
  assert.equal(rows(), before);
  assert.ok(await access.get("response_chains", key("r1"), STORED));
  assert.notEqual(rows(), before);
});

test("a lock of somebody else ends the wait in time and does not stop this thread", async () => {
  makeKey();
  const access = open({ writeMs: 1_500, readMs: 1_500 });
  await put(access, "r1");
  const release = lock();
  try {
    const started = performance.now();
    const stop = await longestStop(async () => {
      const waiting = [put(access, "r2"), put(access, "r3"), access.get("response_chains", key("r1"), STORED)];
      for (const result of await Promise.allSettled(waiting)) assert.ok(result.status === "rejected" && code("context_timeout")(result.reason));
    });
    assert.ok(performance.now() - started < 4_000, "nobody waits for the 5 seconds of SQLite");
    assert.ok(stop < 1_000, `${stop} ms`);
  } finally {
    release();
  }
  const patient = open();
  await until(() => ids().includes("r2"));
  assert.equal(await text(patient, "r2"), PLAIN, "what had begun can still succeed after its time");
  assert.deepEqual(ids(), ["r1", "r2"], "what had not begun is not carried out later");
  assert.equal(await text(access, "r1"), PLAIN, "and it goes on");
});

test("the number and the size of what waits are limited, and the room comes back", async () => {
  makeKey();
  const access = open({ maxWaiting: 3, maxWaitingBytes: 1_000, writeMs: 1_500 });
  await put(access, "r0");
  const release = lock();
  const waiting = [put(access, "r1"), put(access, "r2"), put(access, "r3")].map((stored) => stored.then(() => "stored", (error) => error.code));
  await assert.rejects(put(access, "r4"), code("context_busy"));
  await assert.rejects(text(access, "r0"), code("context_busy"), "a look waits in the same line");
  await Promise.all(waiting);
  release();
  await until(() => ids().length === 2);
  await assert.rejects(put(access, "too-big", Buffer.alloc(1_001)), code("context_busy"));
  assert.equal(await put(access, "r5", Buffer.alloc(900)), true);
  // Two 900-byte writes share a 1,000-byte budget cleanly by waiting within the deadline.
  const both = await Promise.all([put(access, "r6", Buffer.alloc(900)), put(access, "r7", Buffer.alloc(900))]);
  assert.deepEqual(both, [true, true]);
  assert.equal(await put(access, "r8", Buffer.alloc(900)), true);
});

test("a canceled request is never carried out, unless it had begun", async () => {
  makeKey();
  const access = open();
  await assert.rejects(put(access, "r1", PLAIN, { store: true, signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.equal(threads.length, 0);
  // The first one waits for the thread, the second one for the first.
  for (const [first, second] of [["r2", "r3"], ["r4", "r5"]] as const) {
    const canceled = new AbortController();
    const waiting = [put(access, first, PLAIN, { store: true, signal: canceled.signal }), put(access, second, PLAIN, { store: true, signal: canceled.signal })];
    if (first === "r2") canceled.abort();
    else {
      const [stored] = waiting;
      await stored;
      canceled.abort();
    }
    await Promise.allSettled(waiting);
    if (first === "r2") for (const stored of waiting) await assert.rejects(stored, { name: "AbortError" });
  }
  await put(access, "r6");
  const stored = ids();
  assert.deepEqual([stored.includes("r2"), stored.includes("r3"), stored.includes("r4"), stored.includes("r6")], [false, false, true, true]);
  const release = lock();
  const canceled = new AbortController();
  const begun = put(access, "r7", PLAIN, { store: true, signal: canceled.signal });
  await delay(50);
  canceled.abort();
  const started = performance.now();
  await assert.rejects(begun, { name: "AbortError" });
  assert.ok(performance.now() - started < 1_000, "nobody waits for it");
  release();
});

test("the largest entry is encrypted and stored without stopping this thread", async () => {
  makeKey();
  const access = open({ writeMs: 60_000, readMs: 60_000 });
  await put(access, "r1");
  const large = Buffer.alloc(MAX_ENTRY_BYTES - 37, 0x61);
  const started = performance.now();
  const stop = await longestStop(async () => {
    assert.equal(await access.put("response_chains", key("large"), FIELDS, large, STORED), true);
    assert.equal((await access.get("response_chains", key("large"), STORED))?.payload.length, large.length);
  });
  const took = performance.now() - started;
  assert.ok(stop < took / 3, `${stop} of ${took} ms`);
  assert.equal(await access.put("response_chains", key("larger"), FIELDS, Buffer.alloc(MAX_ENTRY_BYTES - 36), STORED), false);
  assert.equal(await put(access, "empty", ""), false);
});

test("the thread ends when nobody needs it, and comes back", async () => {
  makeKey();
  const access = open({ idleMs: 50 });
  await put(access, "r1");
  const ended = new Promise((resolve) => threads[0]!.once("exit", resolve));
  await ended;
  assert.equal(existsSync(`${config.context.path}-wal`), false, "the file was closed properly");
  assert.equal(await text(access, "r1"), PLAIN);
  assert.equal(threads.length, 2);
});

test("an idle thread does not keep a process alive", () => {
  makeKey();
  const url = (name: string) => JSON.stringify(new URL(`../../server/${name}.ts`, import.meta.url).href);
  // A file, because threads inherit the option for a script on the command line, and refuse it.
  const script = join(dir.path, "script.mjs");
  writeFileSync(script, `import { ContextAccess } from ${url("context-access")}; import { loadConfig } from ${url("config")};
    const access = new ContextAccess(loadConfig(process.env)); console.log(await access.put("response_chains", { key_id: "k", route_id: "r", response_id: "r1" }, { parent_response_id: null, turn_count: 1 }, Buffer.from("x"), { store: true }));`);
  assert.equal(execFileSync(process.execPath, [script], { encoding: "utf8", timeout: 20_000, env: { PATH: process.env.PATH, NODE_ENV: "production", TING_DATA_DIR: dir.path } }).trim(), "true");
});

test("a close stores what was accepted, refuses what comes later, and can be repeated", async () => {
  makeKey();
  const access = open();
  const waiting = ["r1", "r2", "r3"].map((id) => put(access, id));
  const closing = access.close();
  await assert.rejects(put(access, "r4"), code("context_unavailable"));
  await assert.rejects(text(access, "r1"), code("context_unavailable"));
  await Promise.all([closing, access.close()]);
  assert.deepEqual(await Promise.all(waiting), [true, true, true]);
  assert.deepEqual(ids(), ["r1", "r2", "r3"]);
  assert.equal(threads.length, 1);
});

test("a close does not wait without end for a lock, and leaves nobody waiting", async () => {
  makeKey();
  const access = open({ writeMs: 60_000 });
  await put(access, "r1");
  const release = lock();
  try {
    const waiting = Promise.allSettled([put(access, "r2"), put(access, "r3"), put(access, "r4")]);
    const started = performance.now();
    await access.close();
    assert.ok(performance.now() - started < 12_000);
    for (const { status } of await waiting) assert.equal(status, "rejected");
  } finally {
    release();
  }
  assert.deepEqual(ids(), ["r1"]);
});

test("if the thread is lost, its request fails and the next one gets a new thread", async (t) => {
  t.mock.method(console, "error", () => undefined);
  makeKey();
  const access = open();
  // Before it has begun to work, and while it does.
  const early = put(access, "r1");
  await until(() => threads.length === 1);
  await threads[0]!.terminate();
  await assert.rejects(early, code("context_unavailable"));
  assert.equal(await put(access, "r2"), true);
  const release = lock();
  const late = assert.rejects(put(access, "r3"), code("context_unavailable"));
  await delay(100);
  const lost = threads[1]!.terminate();
  release();
  await Promise.all([late, lost]);
  assert.equal(await text(access, "r2"), PLAIN);
  assert.equal(threads.length, 3);
});

test("without the right key nothing is read or stored, and no key and no file are made", async () => {
  const access = open();
  const refused = async (state: string) => {
    const quiet = (error: Error) => code(`context_key_${state}`)(error) && !error.message.includes(PLAIN) && !error.message.includes(dir.path);
    await assert.rejects(put(access, "r1"), quiet, state);
    await assert.rejects(put(access, "r9"), quiet, state);
  };
  await refused("missing");
  assert.deepEqual(files(), []);
  // A key that does not fit the credentials would make entries that the right one cannot read.
  const sealed = makeKey();
  main.prepare("INSERT INTO providers (id, name, enabled, format, base_url, secret, headers, created_at, updated_at) VALUES ('p', 'p', 1, 'openai-chat', 'https://api.example.com/v1', ?, NULL, 1, 1)").run(sealed);
  const away = join(dir.path, "away.key");
  renameSync(config.keyFile, away);
  const second = openDatabase(join(dir.path, "second.db"));
  new SecretStore(second, config.keyFile).seal("x", "c");
  second.close();
  await refused("mismatch");
  assert.equal(existsSync(config.context.path), false);

  rmSync(config.keyFile);
  renameSync(away, config.keyFile);
  assert.equal(await put(access, "r1"), true);
  const before = rows();
  chmodSync(config.keyFile, 0o640);
  await refused("unusable");
  await assert.rejects(text(access, "r1"), code("context_unavailable"));
  chmodSync(config.keyFile, 0o600);
  renameSync(config.keyFile, away);
  await refused("missing");
  await assert.rejects(text(access, "r1"), code("context_unavailable"));
  await assert.rejects(access.get("response_chains", key("r1"), STORED), code("context_unavailable"));
  assert.equal(existsSync(config.keyFile), false);
  assert.equal(rows(), before);
  renameSync(away, config.keyFile);
  assert.equal(await text(access, "r1"), PLAIN, "putting it back is enough");
  assert.equal(contextStats(config)?.key, "ready");
});

test("a file that is no store is refused without a word about it, and stays as it is", async () => {
  makeKey();
  writeFileSync(config.context.path, "synthetic damage ".repeat(500));
  const access = open();
  const quiet = (error: Error) => code("context_unavailable")(error) && !error.message.includes(dir.path);
  await assert.rejects(put(access, "r1"), quiet);
  await assert.rejects(text(access, "r1"), quiet);
  await assert.rejects(access.get("response_chains", key("r1"), STORED), quiet);
  assert.equal(readFileSync(config.context.path, "utf8"), "synthetic damage ".repeat(500));
  assert.equal(threads.length, 1, "the thread itself is sound");
});

test("a look with a ceiling hands its reservation over with the payload, and touches nothing", async () => {
  const work = new WorkBudget(5_000);
  const access = open({ maxWaitingBytes: 1_000 });
  assert.equal(await within(access, "r1", 1_000, work), null);
  assert.deepEqual([threads.length, files(), work.reserved], [0, [], 0], "there is no store yet");
  makeKey();
  const old = new ContextStore(config, new SecretStore(main, config.keyFile), () => Date.now() - 3 * DAY);
  old.put("response_chains", key("r1"), FIELDS, Buffer.from(PLAIN));
  old.close();
  const before = rows();
  const reading = within(access, "r1", 1_000, work);
  assert.equal(work.reserved, 0, "reply bytes are not eagerly reserved while waiting");
  const entry = (await reading)!;
  assert.deepEqual([entry.fields, entry.payload.toString()], [FIELDS, PLAIN]);
  assert.equal(work.reserved, PLAIN.length, "what is really kept");
  assert.equal(await within(access, "r2", 1_000, work), null);
  assert.equal(work.reserved, PLAIN.length, "nothing for an entry that is not there, and the room for waiting is free again");
  await access.close();
  assert.equal(work.reserved, PLAIN.length, "it belongs to the reader, also after the end");
  entry.memory.release();
  entry.memory.release();
  assert.equal(work.reserved, 0);
  assert.equal(rows(), before);
});

test("with store: false, a look with a ceiling asks for nothing at all", async () => {
  makeKey();
  const access = open();
  await put(access, "r1");
  const sent = threads[0]!.postMessage;
  threads[0]!.postMessage = () => assert.fail("nothing is sent");
  const work = { get reservation() { return assert.fail("nothing is reserved"); } } as unknown as WorkBudget;
  assert.equal(await access.peekWithin("response_chains", key("r1"), { maxBytes: 100, work }, { store: false, signal: AbortSignal.abort() }), null);
  threads[0]!.postMessage = sent;
  await access.close();
  assert.equal(await access.peekWithin("response_chains", key("r1"), { maxBytes: 100, work }, { store: false }), null, "also not after the end");
});

test("a look that the reader or the line has no memory for is bounded and refused cleanly", async () => {
  makeKey();
  const early = open();
  const none = new WorkBudget(99);
  assert.equal(await within(early, "r1", 100, none), null);
  assert.deepEqual([threads.length, none.reserved], [0, 0]);

  const access = open({ maxWaitingBytes: 1_000, readMs: 300 });
  await put(access, "r1", Buffer.alloc(600));
  const work = new WorkBudget(1_000);
  const others = work.reservation();
  others.hold(500);
  await assert.rejects(within(access, "r1", 600, work), (error: unknown) => code("context_busy")(error) || code("context_timeout")(error));
  assert.equal(work.reserved, 500);
  others.release();
  const large = new WorkBudget(10_000);
  const both = await Promise.all([within(access, "r1", 600, large), within(access, "r1", 600, large)]);
  assert.deepEqual(both.map((e) => e?.payload.length), [600, 600]);
  assert.equal(large.reserved, 1_200);
  for (const entry of both) entry!.memory.release();
  for (const maxBytes of [0, -1, 1.5, NaN, Infinity, MAX_ENTRY_BYTES + 1]) await assert.rejects(within(access, "r1", maxBytes, large), RangeError);
  assert.equal(large.reserved, 0);
  const after = (await within(access, "r1", 1_000, large))!;
  assert.equal(after.payload.length, 600, "and the room is free again");
  after.memory.release();
  assert.equal(large.reserved, 0);
});

test("overlapping reads without a ceiling share the bounded budget cleanly", async () => {
  makeKey();
  const access = open({ maxWaitingBytes: 1_000 });
  await put(access, "r1");
  for (const read of [() => access.get("response_chains", key("r1"), STORED), () => access.peek("response_chains", key("r1"), STORED)]) {
    const results = await Promise.all(Array.from({ length: 16 }, () => read()));
    assert.equal(results.length, 16);
    assert.ok(results.every((entry) => entry?.payload.toString() === PLAIN));
  }
});

test("a payload above the ceiling never comes to this thread", async () => {
  makeKey();
  const access = open();
  const work = new WorkBudget(5_000);
  await put(access, "r1", Buffer.alloc(1_000));
  const before = rows();
  const replies: { code?: string; value?: { payload?: Uint8Array } }[] = [];
  threads[0]!.on("message", (reply) => replies.push(reply));
  await assert.rejects(within(access, "r1", 999, work), (error: Error) => code("context_too_large")(error) && !error.message.includes("999"));
  assert.deepEqual(replies, [{ code: "context_too_large" }]);
  assert.equal(work.reserved, 0);
  assert.equal((await within(access, "r1", 1_000, work))?.payload.length, 1_000);
  assert.equal(rows(), before);
});

test("a look that is given up while it waits gives everything back at once and is not carried out", async (t) => {
  makeKey();
  const access = open({ readMs: 300, writeMs: 60_000, maxWaitingBytes: 1_000 });
  await put(access, "r1");
  const work = new WorkBudget(5_000);
  await assert.rejects(within(access, "r1", 900, work, AbortSignal.abort()), { name: "AbortError" });
  assert.equal(work.reserved, 0);
  const release = lock();
  const writing = put(access, "r2");
  await delay(50);
  const sent = t.mock.method(threads[0]!, "postMessage");
  const canceled = new AbortController();
  const waiting = within(access, "r1", 900, work, canceled.signal);
  assert.equal(work.reserved, 0);
  canceled.abort();
  assert.equal(work.reserved, 0);
  await assert.rejects(waiting, { name: "AbortError" });
  const late = within(access, "r1", 900, work);
  await assert.rejects(late, code("context_timeout"));
  assert.equal(work.reserved, 0);
  release();
  assert.equal(await writing, true);
  assert.equal(sent.mock.callCount(), 0);
});

test("a look that is given up after it was sent keeps its reservations until the thread has answered", async () => {
  makeKey();
  const access = open({ maxWaitingBytes: 1_000 });
  await put(access, "r1", Buffer.alloc(900));
  const work = new WorkBudget(5_000);
  const canceled = new AbortController();
  const worker = threads[0]!;
  const { postMessage } = worker;
  worker.postMessage = (...sent) => {
    worker.postMessage = postMessage;
    worker.postMessage(...sent);
    canceled.abort();
  };
  let held = -1;
  worker.prependOnceListener("message", (reply: { value: { payload: Uint8Array } }) => (held = reply.value.payload.byteLength && work.reserved));
  await assert.rejects(within(access, "r1", 900, work, canceled.signal), { name: "AbortError" });
  assert.equal(work.reserved, 900, "the payload is still on its way");
  const next = within(access, "r1", 900, work);
  await until(() => held === 900);
  const entry = (await next)!;
  assert.deepEqual([entry.payload.length, work.reserved], [900, 900]);
  entry.memory.release();
  assert.equal(work.reserved, 0);
});

test("a look that a silent or lost thread never answers gives everything back when the thread ends", async (t) => {
  t.mock.method(console, "error", () => undefined);
  makeKey();
  const work = new WorkBudget(5_000);
  const hasty = open({ readMs: 200 });
  await put(hasty, "r1");
  t.mock.method(threads[0]!, "postMessage", () => undefined);
  await assert.rejects(within(hasty, "r1", 900, work), code("context_timeout"));
  assert.equal(work.reserved, 900, "nobody knows whether it still comes");
  await threads[0]!.terminate();
  await until(() => work.reserved === 0);

  const access = open({ maxWaitingBytes: 1_000 });
  await put(access, "r2");
  t.mock.method(threads[1]!, "postMessage", () => undefined);
  const lost = assert.rejects(within(access, "r1", 900, work), code("context_unavailable"));
  await delay(50);
  await threads[1]!.terminate();
  await lost;
  await until(() => work.reserved === 0);
  assert.equal((await within(access, "r1", 900, work))?.payload.toString(), PLAIN, "a new thread answers, and there is room for it");
});

test("a close lets looks end that were accepted, and takes back what the others have reserved", async (t) => {
  makeKey();
  const orderly = open();
  await put(orderly, "r1");
  const work = new WorkBudget(5_000);
  const reading = within(orderly, "r1", 900, work);
  await orderly.close();
  assert.deepEqual([(await reading)?.payload.toString(), work.reserved], [PLAIN, PLAIN.length]);
  await assert.rejects(within(orderly, "r1", 900, work), code("context_unavailable"));
  assert.equal(work.reserved, PLAIN.length);

  const access = open({ readMs: 60_000 });
  const own = new WorkBudget(5_000);
  (await within(access, "r1", 900, own))!.memory.release();
  t.mock.method(threads.at(-1)!, "postMessage", () => undefined);
  const waiting = Promise.allSettled([within(access, "r1", 900, own), within(access, "r1", 900, own)]);
  await until(() => own.reserved === 900);
  await access.close();
  for (const result of await waiting) assert.ok(result.status === "rejected" && code("context_unavailable")(result.reason));
  await until(() => own.reserved === 0);
});

const scope = { key_id: "k", combo_id: "c", session_digest: "s", provider_id: "p", credential_fingerprint: "f", issued_endpoint_url: "u", upstream_model: "m", protocol: "openai-responses" };
const part = { ...scope, block_position: 1, block_prefix_hash: "h", turn_hash: "t" };
const DIGEST = "0123456789abcdef".repeat(4);

test("a list is reserved for as a whole before it is asked for, and then for what it has", async () => {
  const access = open();
  const work = new WorkBudget(10_000);
  assert.equal(await access.issuedWithin(scope, { maxEntries: 10, work }, STORED), null);
  assert.deepEqual([threads.length, files(), work.reserved], [0, [], 0], "there is no store yet");
  makeKey();
  await access.put("signature_sidecar", part, { blob_digest: DIGEST, rejected: 0 }, Buffer.from(PLAIN), STORED);
  const listing = access.issuedWithin(scope, { maxEntries: 10, work }, STORED);
  const list = (await listing)!;
  assert.deepEqual(list.entries.map((entry) => ({ ...entry })), [{ block_position: 1, block_prefix_hash: "h", turn_hash: "t", blob_digest: DIGEST, rejected: 0, size_bytes: PLAIN.length + 37 }]);
  assert.equal(work.reserved, 512);
  list.memory.release();
  await assert.rejects(access.issuedWithin(scope, { maxEntries: 100, work }, STORED), code("context_busy"));
  await assert.rejects(access.issuedWithin(scope, { maxEntries: 1, work }, { store: true, signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.equal(work.reserved, 0);
});

test("a rejection is carried out in the order of the calls, and not at all with store: false", async () => {
  makeKey();
  const access = open();
  const work = new WorkBudget(100_000);
  const fields = { blob_digest: DIGEST, rejected: 0 } as const;
  await access.reject([{ key: part, digest: DIGEST }], STORED);
  assert.deepEqual([threads.length, existsSync(config.context.path)], [0, false], "nothing to mark, and nothing made");
  const [stored, , list] = await Promise.all([access.put("signature_sidecar", part, fields, Buffer.from(PLAIN), STORED), access.reject([{ key: part, digest: DIGEST }], { store: false }), access.issuedWithin(scope, { maxEntries: 1, work }, STORED)]);
  assert.deepEqual([stored, list!.entries[0]!.rejected], [true, 0]);
  const [, again, after] = await Promise.all([access.reject([{ key: part, digest: DIGEST }], STORED), access.put("signature_sidecar", part, fields, Buffer.from(PLAIN), STORED), access.issuedWithin(scope, { maxEntries: 1, work }, STORED)]);
  assert.deepEqual([again, after!.entries[0]!.rejected], [false, 1]);
  const reached = threads.length;
  assert.equal(await access.issuedWithin(scope, { maxEntries: 1, work }, { store: false }), null);
  assert.equal(threads.length, reached);
});

test("entries are verified by the thread, which sends no payload, and the largest one is reserved meanwhile", async () => {
  makeKey();
  const access = open();
  const work = new WorkBudget(10_000);
  const fields = { blob_digest: DIGEST, rejected: 0 } as const;
  for (const [position, size] of [[1, 1_000], [2, 3_000]] as const) await access.put("signature_sidecar", { ...part, block_position: position }, fields, Buffer.alloc(size), STORED);
  const list = (await access.issuedWithin(scope, { maxEntries: 10, work }, STORED))!;
  list.memory.release();
  const replies: unknown[] = [];
  threads[0]!.on("message", (reply) => replies.push(reply));
  const asking = access.verifiedWithin(scope, list.entries, work, STORED);
  const verified = (await asking)!;
  assert.deepEqual([verified.entries.map(({ block_position }) => block_position), work.reserved], [[2, 1], 1_024]);
  assert.deepEqual(JSON.parse(JSON.stringify(replies)), [{ value: JSON.parse(JSON.stringify(list.entries)) }]);
  verified.memory.release();
  // A rejection that was asked for before counts.
  const [marked, after] = await Promise.all([access.reject([{ key: { ...part, block_position: 2 }, digest: DIGEST }, { key: { ...part, block_position: 9 }, digest: DIGEST }], STORED), access.verifiedWithin(scope, list.entries, work, STORED)]);
  assert.deepEqual([marked, after!.entries.map(({ block_position }) => block_position)], [[true, false], [1]]);
  after!.memory.release();
  await assert.rejects(access.verifiedWithin(scope, list.entries, new WorkBudget(4_000), STORED), code("context_busy"));
  await assert.rejects(access.verifiedWithin(scope, list.entries, work, { store: true, signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.deepEqual([await access.verifiedWithin(scope, list.entries, work, { store: false }), await access.reject([{ key: part, digest: DIGEST }], { store: false })], [null, [false]]);
  assert.equal(work.reserved, 0);
});

const PREFIX_SCOPE = { keyId: "key-1", comboId: "combo-1", sessionDigest: "a".repeat(64), modifierRevision: "prof@1", cacheAffinityHash: "b".repeat(64) };
const prefix = (access: ContextAccess, prefixHash: string, request: Parameters<ContextAccess["commitPrefix"]>[1] = STORED) => {
  const payload = Buffer.from(JSON.stringify({ v: 1, protocol: "anthropic-messages", scope: PREFIX_SCOPE, prefixHash, forwardedCount: 1, items: ["{}"], ccrHashes: [] }));
  return access.commitPrefix({ scope: PREFIX_SCOPE, baseLineageId: null, basePrefixHash: null, prefixHash, itemCount: 1, forwardedCount: 1, ccrHashes: [], payload, maxLineagesPerScope: 32, maxSnapshotsPerLineage: 8 }, request);
};
const original = (access: ContextAccess, hash: string, request: Parameters<ContextAccess["put"]>[4] = STORED) =>
  access.put("ccr_entries", { key_id: "key-1", ccr_hash: hash }, { combo_id: "combo-1", tool_name: null, original_tokens: null, original_item_count: null, compressed_item_count: null }, Buffer.from(PLAIN), request);
const keyFiles = () => readdirSync(dir.path).filter((name) => name.startsWith("provider.key"));

for (const first of ["a prefix", "original content"] as const) {
  test(`${first} can be the first use of the key, which writes at the same moment share`, async () => {
    const access = open();
    const writes = [() => prefix(access, "c".repeat(64)), () => original(access, "d".repeat(24))];
    if (first === "original content") writes.reverse();
    assert.deepEqual(keyFiles(), []);
    const results = await Promise.all(writes.map((write) => write()));
    assert.deepEqual(results.map((result) => (typeof result === "boolean" ? result : result.committed)), [true, true]);
    assert.deepEqual([keyFiles(), statSync(config.keyFile).mode & 0o777], [["provider.key"], 0o600]);
    // Credentials stored later use the same key.
    assert.equal(new SecretStore(main, config.keyFile).open(makeKey(), "c"), "x");
    assert.equal((await access.peek("ccr_entries", { key_id: "key-1", ccr_hash: "d".repeat(24) }, STORED))?.payload.toString(), PLAIN);
    assert.equal(contextStats(config)?.rows.prefix_snapshots, 1);
  });
}

test("store: false makes no key, no thread and no file", async () => {
  const access = open();
  assert.equal(await original(access, "d".repeat(24), { store: false }), false);
  assert.equal((await prefix(access, "c".repeat(64), { store: false })).committed, false);
  assert.deepEqual([threads.length, files()], [0, []]);
});

test("no new key is made for a prefix or original content while credentials or entries need the earlier one", async () => {
  const access = open();
  const refused = async (state: string) => {
    await assert.rejects(prefix(access, "e".repeat(64)), code(`context_key_${state}`), state);
    await assert.rejects(original(access, "f".repeat(24)), code(`context_key_${state}`), state);
  };
  const otherKey = () => {
    const second = openDatabase(join(dir.path, "second.db"));
    new SecretStore(second, config.keyFile).seal("x", "c");
    second.close();
  };
  const away = join(dir.path, "away.key");

  // A stored credential, and no context store yet.
  const credential = makeKey();
  main.prepare("INSERT INTO providers (id, name, enabled, format, base_url, secret, headers, created_at, updated_at) VALUES ('p', 'p', 1, 'openai-chat', 'https://api.example.com/v1', ?, NULL, 1, 1)").run(credential);
  renameSync(config.keyFile, away);
  await refused("missing");
  assert.deepEqual([keyFiles(), existsSync(config.context.path)], [[], false]);
  otherKey();
  await refused("mismatch");
  assert.equal(existsSync(config.context.path), false);

  // Entries of the context store, and no credential.
  rmSync(config.keyFile);
  renameSync(away, config.keyFile);
  assert.equal((await prefix(access, "c".repeat(64))).committed, true);
  main.exec("DELETE FROM providers");
  renameSync(config.keyFile, away);
  await refused("missing");
  assert.deepEqual(keyFiles(), []);
  otherKey();
  await refused("mismatch");
  assert.deepEqual([contextStats(config)?.rows.prefix_snapshots, contextStats(config)?.rows.ccr_entries], [1, 0]);
});

test("20 overlapping resolvePrefixWithin, commitPrefixWithin, getWithin, and put calls succeed and release all memory", async () => {
  const access = open({ maxWaiting: 64, maxWaitingBytes: 64 * 1024 });
  const work = new WorkBudget(256 * 1024);
  const payload = Buffer.from(JSON.stringify({ v: 1, protocol: "anthropic-messages", scope: PREFIX_SCOPE, prefixHash: "1".repeat(64), forwardedCount: 1, items: ["{}"], ccrHashes: [] }));
  const committed = await Promise.all(
    Array.from({ length: 20 }, (_, i) => {
      const hash = String(i).padStart(64, "a");
      const snap = Buffer.from(JSON.stringify({ v: 1, protocol: "anthropic-messages", scope: { ...PREFIX_SCOPE, sessionDigest: hash }, prefixHash: hash, forwardedCount: 1, items: ["{}"], ccrHashes: [] }));
      return access.commitPrefixWithin(
        { scope: { ...PREFIX_SCOPE, sessionDigest: hash }, baseLineageId: null, basePrefixHash: null, prefixHash: hash, itemCount: 1, forwardedCount: 1, ccrHashes: [], payload: snap, maxLineagesPerScope: 32, maxSnapshotsPerLineage: 8 },
        { maxBytes: 32 * 1024, work },
        STORED,
      );
    }),
  );
  for (const res of committed) {
    assert.equal(res.committed, true);
    res.memory?.release();
  }
  assert.equal(work.reserved, 0);

  // Deduplicating concurrent commits for the same prefix hash.
  const sameCommits = await Promise.all(
    Array.from({ length: 20 }, () =>
      access.commitPrefixWithin(
        { scope: PREFIX_SCOPE, baseLineageId: null, basePrefixHash: null, prefixHash: "1".repeat(64), itemCount: 1, forwardedCount: 1, ccrHashes: [], payload, maxLineagesPerScope: 32, maxSnapshotsPerLineage: 8 },
        { maxBytes: 32 * 1024, work },
        STORED,
      ),
    ),
  );
  for (const res of sameCommits) {
    assert.equal(res.committed, true);
    res.memory?.release();
  }
  assert.equal(work.reserved, 0);

  const resolved = await Promise.all(
    Array.from({ length: 20 }, () =>
      access.resolvePrefixWithin(PREFIX_SCOPE, ["1".repeat(64)], { maxBytes: 32 * 1024, work }, STORED),
    ),
  );
  for (const res of resolved) {
    assert.equal(res?.kind, "EXACT");
    res!.memory.release();
  }
  assert.equal(work.reserved, 0);

  assert.deepEqual(await Promise.all(Array.from({ length: 20 }, (_, i) => put(access, `par-${i}`, PLAIN))), Array(20).fill(true));
  const reads = await Promise.all(Array.from({ length: 20 }, (_, i) => access.getWithin("response_chains", key(`par-${i}`), { maxBytes: 32 * 1024, work }, STORED)));
  for (const res of reads) {
    assert.equal(res?.payload.toString(), PLAIN);
    res!.memory.release();
  }
  assert.equal(work.reserved, 0);
});
