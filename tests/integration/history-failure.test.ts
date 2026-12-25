// Storage that is broken, full, slow or gone must neither hurt a request nor go unnoticed.
import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { History, type HistoryConfig } from "../../server/history/history.ts";
import { HistoryStore } from "../../server/history/store.ts";
import type { HistoryStatus } from "../../shared/usage-types.ts";
import { attemptOf, entryOf, recorded } from "../support/history.ts";
import { json, TOOL_ANSWER } from "../support/fake-upstream.ts";
import { minimal, startInference, type InferenceSetup } from "../support/inference.ts";
import { tempDir } from "../support/temp.ts";

const CHAT = "openai-chat";
const ON = { detailEnabled: true, detailDays: 7, consoleDays: 7 };
let setup: InferenceSetup | undefined;
let dir: ReturnType<typeof tempDir> | undefined;
let history: History | undefined;
afterEach(async () => {
  await setup?.stop();
  await history?.close();
  dir?.remove();
  setup = dir = history = undefined;
});
const start = async (path?: string, config: HistoryConfig = {}) => {
  dir = tempDir();
  history = new History(path ?? join(dir.path, "history.db"), config);
  await history.ready;
  return history;
};
const until = async (check: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 500; i++) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail("the condition was not met");
};
const ask = async () => {
  const response = await setup!.post(CHAT, minimal(CHAT));
  assert.equal(response.status, 200);
  return response.text();
};

test("a damaged history file is left alone and reported, while inference works; a repaired one is used again", async (t) => {
  t.mock.method(console, "error", () => undefined);
  dir = tempDir();
  const path = join(dir.path, "history.db");
  writeFileSync(path, "not a database, but private-looking content".repeat(200));
  const damaged = readFileSync(path);
  history = new History(path, { purgeMs: 50 });
  await history.ready;
  history.record(entryOf());
  history.log("server.started");
  await until(async () => (await history!.status()).lost.events === 1);
  const status: HistoryStatus = await history.status();
  assert.deepEqual([status.state, status.stored, status.lost, history.detailEnabled], ["unavailable", null, { requests: 1, details: 0, events: 1 }, false]);
  assert.match(status.problem!, /not a database/);
  await assert.rejects(history.usage({ from: 0, to: 1 }), { status: 503, code: "history_unavailable" });
  assert.ok(readFileSync(path).equals(damaged));
  rmSync(path);
  await until(async () => (await history!.status()).state === "ok");
  history.record(entryOf());
  await until(async () => (await history!.events({})).events.some(({ summary }) => summary === "Not recorded: 1 requests, 0 details, 1 log entries."));
});

test("requests are served while the history cannot be written, and the loss is visible", async (t) => {
  t.mock.method(console, "error", () => undefined);
  setup = await startInference({ history: { purgeMs: 100 } });
  setup.upstream.reply = json(TOOL_ANSWER[CHAT].body);
  const healthy = await ask();
  await recorded(setup.ting, 1);
  // Another program changes the file so that nothing can be inserted.
  const raw = new DatabaseSync(join(setup.ting.dataDir, "history.db"), { timeout: 5_000 });
  raw.exec("CREATE TRIGGER broken BEFORE INSERT ON requests BEGIN SELECT RAISE(ABORT, 'private message'); END; CREATE TRIGGER broken2 BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'x'); END");
  assert.equal(await ask(), healthy);
  await until(async () => (await setup!.ting.history.status()).lost.requests === 1);
  const status = await setup.ting.history.status();
  assert.deepEqual([status.state, status.problem], ["failing", "The history file could not be used."]);
  raw.exec("DROP TRIGGER broken; DROP TRIGGER broken2");
  raw.close();
  await ask();
  assert.equal((await recorded(setup.ting, 2)).length, 2);
  await until(async () => (await setup!.ting.history.status()).state === "ok");
});

test("a lock held by another process delays no request, and nothing is lost when it ends", async () => {
  setup = await startInference();
  setup.upstream.reply = json(TOOL_ANSWER[CHAT].body);
  await ask();
  await recorded(setup.ting, 1);
  const raw = new DatabaseSync(join(setup.ting.dataDir, "history.db"), { timeout: 5_000 });
  raw.exec("BEGIN IMMEDIATE");
  const started = performance.now();
  for (let i = 0; i < 10; i++) await ask();
  assert.ok(performance.now() - started < 1_500);
  raw.exec("COMMIT");
  raw.close();
  assert.equal((await recorded(setup.ting, 11)).length, 11);
});

test("the line of waiting entries is limited, keeps room for requests, and what does not fit is counted", async () => {
  const history = await start(undefined, { maxWaiting: 100 });
  for (let i = 0; i < 300; i++) history.log("server.started");
  for (let i = 0; i < 300; i++) history.record(entryOf());
  const { lost, stored } = await history.status();
  assert.deepEqual([lost, stored!.requests, stored!.events], [{ requests: 280, details: 0, events: 220 }, 20, 80]);
});

test("a thread that dies is replaced, and waiting queries get an answer", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const history = await start(undefined, { restartMs: 50 });
  history.record(entryOf());
  await history.status();
  await history.usage({ from: 0, to: 5 });
  type Threads = Record<"writer" | "reader", { worker: { postMessage(message: unknown): void; terminate(): Promise<number> } }>;
  const { worker } = (history as unknown as Threads).reader;
  // The thread never sees this query, so it cannot answer before it ends.
  t.mock.method(worker, "postMessage", () => undefined);
  const pending = history.usage({ from: 0, to: 5 });
  await history.ready;
  void worker.terminate();
  await assert.rejects(pending, { code: "history_unavailable" });
  assert.equal((await history.usage({ from: 0, to: 5 })).totals.requests, 1, "the next query starts another one");
  await (history as unknown as Threads).writer.worker.terminate();
  history.record(entryOf());
  assert.equal((await history.status()).lost.requests, 1);
  await until(async () => (await history.status()).state === "ok");
  await assert.doesNotReject(history.saveSettings(ON));
  assert.equal((await history.usage({ from: 0, to: 5 })).totals.requests, 1);
});

test("closing stores everything that waits, and what comes later does no harm", async () => {
  const history = await start();
  for (let i = 0; i < 500; i++) history.record(entryOf({}, [attemptOf()]));
  await history.close();
  history.record(entryOf());
  history.log("server.started");
  const store = new HistoryStore(join(dir!.path, "history.db"));
  assert.equal(store.usage({ from: 0, to: 5 }).totals.requests, 500);
  store.close();
});

test("cleanup runs at the start, repeats, goes on after a shorter retention, and is mentioned in the log", async () => {
  dir = tempDir();
  const path = join(dir.path, "history.db");
  const day = 24 * 60 * 60 * 1000;
  const store = new HistoryStore(path);
  store.saveSettings({ detailEnabled: true, detailDays: 30, consoleDays: null });
  for (let i = 0; i < 1_200; i++) store.record(entryOf({ at: Date.now() - (i < 600 ? 40 : 10) * day }, [], { json: "{}" }));
  store.close();
  history = new History(path, { purgeMs: 100 });
  await until(async () => (await history!.status()).stored?.details === 600);
  // Entries are written while a cleanup is running.
  await history.saveSettings({ ...ON, consoleDays: null });
  for (let i = 0; i < 50; i++) history.record(entryOf({ at: Date.now() }, [], { json: "{}" }));
  await until(async () => (await history!.status()).stored?.details === 50);
  const { purged, stored } = await history.status();
  assert.deepEqual([purged, stored!.requests], [{ requests: 0, details: 1_200, events: 0 }, 1_250]);
  // One entry for each run of the cleanup, however many there were.
  const mentioned = async () => (await history!.events({})).events.filter(({ event }) => event === "history.purged").reduce((sum, { summary }) => sum + Number(/(\d+) details/.exec(summary)![1]), 0);
  await until(async () => (await mentioned()) === 1_200);
});

const OFF = { ...ON, detailEnabled: false };
const lock = (path: string) => {
  const raw = new DatabaseSync(path, { timeout: 5_000 });
  raw.exec("BEGIN IMMEDIATE");
  return () => {
    raw.exec("COMMIT");
    raw.close();
  };
};
/** After the preparations, which may take longer on a busy machine. */
const answerWithin = (history: History, ms: number) => void ((history as unknown as { controlMs: number }).controlMs = ms);
const storedSetting = (path: string) => {
  const raw = new DatabaseSync(path, { readOnly: true });
  const value = raw.prepare("SELECT detail_enabled FROM settings").get()!.detail_enabled;
  raw.close();
  return value;
};
/** What a request that is still running has collected. */
const collect = (history: History) => {
  let revoked = false;
  return { capture: history.capture((memory) => ({ memory, held: memory.hold(1_000), revoke: () => { revoked = true; memory.release(); } })), isRevoked: () => revoked };
};

test("turning details on that is not confirmed in time leaves them off, also when the file carries it out later", async () => {
  const history = await start(undefined, { restartMs: 50 });
  const path = join(dir!.path, "history.db");
  const unlock = lock(path);
  answerWithin(history, 80);
  await assert.rejects(history.saveSettings(ON), (error: { status: number; code: string; message: string }) => error.status === 503 && error.code === "history_unconfirmed" && /not confirmed\. Details are not recorded/.test(error.message));
  assert.equal(history.detailEnabled, false);
  unlock();
  answerWithin(history, 8_000);
  await until(async () => (await history.status()).pendingOff === null);
  assert.deepEqual([history.detailEnabled, storedSetting(path), existsSync(`${path}.details-off`)], [false, 0, false]);
  await history.saveSettings(ON);
  assert.deepEqual([history.detailEnabled, storedSetting(path)], [true, 1], "a new, confirmed change turns them on");
});

test("turning details off holds although the file does not take it: now, after a restart, and until it is stored", async () => {
  const first = await start();
  const path = join(dir!.path, "history.db");
  await first.saveSettings(ON);
  answerWithin(first, 80);
  const running = collect(first);
  const unlock = lock(path);
  // The thread is busy with this entry, so that the change is too late when its turn comes.
  first.record(entryOf());
  await assert.rejects(first.saveSettings(OFF), (error: { code: string; message: string }) => error.code === "history_unconfirmed" && /has stopped.*also stay off after a restart/.test(error.message));
  assert.deepEqual([running.isRevoked(), first.detailMemory.reserved, first.detailEnabled, first.currentSettings()!.detailEnabled], [true, 0, false, false]);
  assert.equal(first.capture(() => assert.fail("nothing is collected any more")), null);
  unlock();
  await until(async () => (await first.status()).stored !== null);
  assert.deepEqual([(await first.status()).pendingOff, storedSetting(path)], ["marked", 1], "it is not claimed to be stored");
  await first.close();

  history = new History(path);
  await history.ready;
  assert.deepEqual([history.detailEnabled, storedSetting(path), (await history.status()).pendingOff, existsSync(`${path}.details-off`)], [false, 0, null, false]);
  await history.saveSettings(ON);
  await history.close();
  history = new History(path);
  await history.ready;
  assert.equal(history.detailEnabled, true, "what was confirmed survives a restart");
});

test("if nothing can be stored at all, the admin is told that a restart can turn details on again", async () => {
  const history = await start(undefined, { restartMs: 60_000 });
  const path = join(dir!.path, "history.db");
  await history.saveSettings(ON);
  answerWithin(history, 80);
  const unlock = lock(path);
  // In a directory that does not exist, so that it cannot be written.
  (history as unknown as { marker: string }).marker = join(dir!.path, "missing", "marker");
  await assert.rejects(history.saveSettings(OFF), { code: "history_unconfirmed", message: /could not be stored anywhere: after a restart of the server they can be on again/ });
  assert.deepEqual([history.detailEnabled, (await history.status()).pendingOff], [false, "unmarked"]);
  unlock();
});

test("when the writing thread ends, details stop, and what was collected before is not revived by the next one", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const history = await start(undefined, { restartMs: 50 });
  await history.saveSettings(ON);
  const running = collect(history);
  assert.equal(running.capture!.held, true);
  await (history as unknown as { writer: { worker: { terminate(): Promise<number> } } }).writer.worker.terminate();
  assert.deepEqual([running.isRevoked(), history.detailEnabled, history.capture(() => assert.fail())], [true, false, null]);
  await until(async () => (await history.status()).state === "ok");
  assert.equal(history.detailEnabled, true, "the stored choice was read again");
  // While it was gone, an admin turned them off: that holds after it is back.
  await (history as unknown as { writer: { worker: { terminate(): Promise<number> } } }).writer.worker.terminate();
  await assert.rejects(history.saveSettings(OFF), { code: "history_unconfirmed" });
  await until(async () => (await history.status()).pendingOff === null);
  assert.deepEqual([(await history.status()).state, history.detailEnabled, storedSetting(join(dir!.path, "history.db"))], ["ok", false, 0]);
});

test("while storage fails, no detail is begun; it goes on by itself when entries are stored again", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const history = await start();
  await history.saveSettings(ON);
  const raw = new DatabaseSync(join(dir!.path, "history.db"), { timeout: 5_000 });
  raw.exec("CREATE TRIGGER broken BEFORE INSERT ON requests BEGIN SELECT RAISE(ABORT, 'x'); END");
  history.record(entryOf());
  await until(async () => (await history.status()).state === "failing");
  history.log("server.started");
  const status = await history.status();
  assert.deepEqual([status.state, status.detailActive, history.capture(() => assert.fail())], ["failing", false, null], "an entry of the log that succeeds does not hide it");
  raw.exec("DROP TRIGGER broken");
  raw.close();
  history.record(entryOf());
  await until(async () => (await history.status()).state === "ok");
  assert.equal(history.detailEnabled, true);
});

test("questions about settings and status are limited in number and in time, and turning details off needs none of them", async () => {
  const history = await start(undefined, { restartMs: 50 });
  const path = join(dir!.path, "history.db");
  await history.saveSettings(ON);
  answerWithin(history, 100);
  const unlock = lock(path);
  history.record(entryOf());
  const started = performance.now();
  const answers = await Promise.all(Array.from({ length: 40 }, () => history.status()));
  assert.ok(performance.now() - started < 2_000);
  assert.ok(answers.every(({ stored }) => stored === null));
  // Those that nobody waits for any more still occupy their places in the line.
  await assert.rejects(history.saveSettings(OFF), { code: "history_unconfirmed", message: /^The history file does not answer at the moment/ });
  assert.equal(history.detailEnabled, false);
  unlock();
  await until(async () => (await history.status()).pendingOff === null);
  assert.equal(storedSetting(path), 0);
});

test("recovery after damage: stop, move the file and what belongs to it, start; details are then off", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const first = await start();
  const path = join(dir!.path, "history.db");
  await first.saveSettings(ON);
  first.record(entryOf());
  await first.close();
  writeFileSync(path, "damaged".repeat(2_000));
  history = new History(path);
  await history.ready;
  assert.deepEqual([(await history.status()).state, history.detailEnabled], ["unavailable", false]);
  await history.close();
  for (const suffix of ["", "-wal", "-shm"]) if (existsSync(path + suffix)) renameSync(path + suffix, `${path}.damaged${suffix}`);
  history = new History(path);
  await history.ready;
  assert.deepEqual([(await history.status()).state, history.detailEnabled, (await history.usage({ from: 0, to: 5 })).totals.requests], ["ok", false, 0]);
});

test("the thread for queries never creates a file, also if it starts when there is none", async () => {
  const history = await start();
  const path = join(dir!.path, "history.db");
  for (const suffix of ["", "-wal", "-shm"]) renameSync(path + suffix, `${path}.moved${suffix}`);
  await assert.rejects(history.usage({ from: 0, to: 5 }), { code: "history_unavailable", message: "The history file could not be opened." });
  assert.equal(existsSync(path), false);
});
