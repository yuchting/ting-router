import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { describeEvent } from "../../server/history/events.ts";
import { HistoryStore, joinSum, splitSum, type Cursor, type HistoryLimits } from "../../server/history/store.ts";
import { backupUsage, copyUsage, restoreUsage } from "../../server/history/transfer.ts";
import { openDatabase } from "../../server/database.ts";
import { attemptOf, entryOf } from "../support/history.ts";
import { tempDir } from "../support/temp.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_000 * DAY;
let dir: ReturnType<typeof tempDir>;
let file: string;
let store: HistoryStore;
let now = NOW;

const open = (limits: Partial<HistoryLimits> = {}) => {
  store?.close();
  store = new HistoryStore(file, limits, { now: () => now });
};
beforeEach(() => {
  dir = tempDir();
  file = join(dir.path, "history.db");
  now = NOW;
  store = new HistoryStore(file, {}, { now: () => now });
});
afterEach(() => {
  store.close();
  dir.remove();
});
const ALL = { from: 0, to: 2 * NOW };
const event = (at: number) => describeEvent("server.started", at);
const purgeAll = () => {
  store.recount();
  let steps = 0;
  while (store.purge()) steps += 1;
  return steps;
};
const detail = (text = "x") => ({ json: JSON.stringify({ text }) });

test("a request is stored once with its attempts, whatever is repeated", () => {
  const entry = entryOf({ outcome: "completed" }, [attemptOf({ outcome: "failed", cost: 5n }), attemptOf({ position: 1, cost: 7n })]);
  store.record(entry);
  store.record(entry);
  const { totals } = store.usage(ALL);
  assert.deepEqual([totals.requests, totals.attempts, totals.tokens.output.known, totals.cost.known], [1, 2, "6", "0.000000000012"]);
  assert.equal(store.find(entry.request.traceId)!.attempts.length, 2);
  assert.equal(store.find(randomUUID()), null);
});

test("sums keep every digit beyond 53 and 64 bits, and unknown counts are listed apart", () => {
  const huge = 2n ** 63n - 1n;
  for (let i = 0; i < 3; i++) store.record(entryOf({ at: i }, [attemptOf({ cost: huge, output: 1e12, input: 999_999_999_999 })]));
  store.record(entryOf({}, [attemptOf({ cost: null, costState: "unknown", usage: null, input: null, uncachedInput: null, cacheRead: null, output: null })]));
  store.record(entryOf({}, [attemptOf({ cost: 1n, costState: "partial", output: null }), attemptOf({ position: 1, contacted: false, outcome: "skipped", costState: null, cost: null, usage: null, output: null })]));
  const { totals, groups } = store.usage(ALL);
  const digits = (3n * huge + 1n).toString().padStart(13, "0");
  assert.equal(totals.cost.known, `${digits.slice(0, -12)}.${digits.slice(-12)}`.replace(/0+$/, ""));
  assert.deepEqual(totals.cost.attempts, { complete: 3, assumed: 0, partial: 1, unknown: 1 });
  assert.deepEqual([totals.requests, totals.attempts, totals.tokens.output, totals.tokens.cacheWrite], [5, 5, { known: "3000000000000", unknownAttempts: 2 }, { known: "0", unknownAttempts: 5 }]);
  assert.equal(groups.key.rows[0]!.cost.known, totals.cost.known);
});

test("token sums keep every digit beyond 64 bits, in the totals, groups, periods and parts", () => {
  const huge = 2n ** 63n - 1n;
  const names = ["input", "uncached_input", "cache_read", "cache_write", "cache_write_5m", "cache_write_1h", "output", "reasoning"];
  // No provider can report as much: the arithmetic is tested, not the limit of the counts.
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE a (x INTEGER)");
  const sum = () => joinSum(db.prepare(`SELECT ${splitSum("x", "x")} FROM a`).get()!, "x");
  assert.equal(sum(), 0n);
  for (let i = 0; i < 3; i++) db.prepare("INSERT INTO a VALUES (?)").run(huge);
  assert.throws(() => db.prepare("SELECT CAST(sum(x) AS TEXT) FROM a").get(), /overflow/, "a cast comes too late");
  db.exec("INSERT INTO a VALUES (NULL), (1)");
  assert.equal(sum(), 3n * huge + 1n);
  db.close();

  for (let i = 0; i < 3; i++) store.record(entryOf({ at: i, outcome: i === 0 ? "failed" : "completed" }));
  const raw = new DatabaseSync(file);
  raw.prepare(`UPDATE attempts SET ${names.map((name) => `${name} = ?1`).join(", ")}`).run(huge);
  raw.close();
  const { totals, groups, buckets } = store.usage(ALL);
  const expected = { known: (3n * huge).toString(), unknownAttempts: 0 };
  for (const sums of [totals, ...Object.values(groups).map(({ rows }) => rows[0]!)]) assert.deepEqual(Object.values(sums.tokens), names.map(() => expected));
  assert.deepEqual([buckets.length, buckets[0]!.tokens, buckets[0]!.requests, buckets[0]!.problems], [1, { input: expected, output: expected }, 3, 1]);
});

test("each period says what its amounts do not cover, so that unknown never looks like zero", () => {
  const unknown = { cost: null, costState: "unknown" as const, usage: null, input: null, output: null };
  store.record(entryOf({ at: 0 }, [attemptOf(unknown)]));
  store.record(entryOf({ at: DAY, outcome: "failed" }, [attemptOf(unknown)]));
  store.record(entryOf({ at: DAY }, [attemptOf({ cost: 0n, output: 0 })]));
  store.record(entryOf({ at: 2 * DAY, outcome: "denied", keyId: null }, []));
  const { buckets } = store.usage(ALL);
  const states = (counts: object) => ({ complete: 0, assumed: 0, partial: 0, unknown: 0, ...counts });
  assert.deepEqual(buckets.map(({ attempts, tokens, cost }) => [attempts, tokens.input, tokens.output, cost]), [
    [1, { known: "0", unknownAttempts: 1 }, { known: "0", unknownAttempts: 1 }, { known: "0", attempts: states({ unknown: 1 }) }],
    [2, { known: "10", unknownAttempts: 1 }, { known: "0", unknownAttempts: 1 }, { known: "0", attempts: states({ complete: 1, unknown: 1 }) }],
    [0, { known: "0", unknownAttempts: 0 }, { known: "0", unknownAttempts: 0 }, { known: "0", attempts: states({}) }],
  ]);
});

test("with a filter for a provider or model, rows and report cover the same attempts and say so", () => {
  store.record(entryOf({}, [
    attemptOf({ outcome: "failed", providerId: "p1", input: 100, output: null, cost: 5n, costState: "partial" }),
    attemptOf({ position: 1, providerId: "p2", provider: "two", reportedModel: "served", input: 20, output: 7, cost: 9n }),
    attemptOf({ position: 2, providerId: "p3", contacted: false, outcome: "skipped", usage: null, input: null, output: null, cost: null, costState: null }),
  ]));
  const view = (filter: object) => {
    const report = store.usage({ ...ALL, ...filter });
    const [row] = store.requests({ ...ALL, ...filter }, null, 5).rows;
    assert.deepEqual([row!.input ?? "0", row!.output ?? "0"], [report.totals.tokens.input.known, report.totals.tokens.output.known]);
    assert.equal(row!.cost.usd ?? "0", report.totals.cost.known);
    return [report.scope, row!.attempts, row!.matching, row!.input, row!.output, row!.unknownAttempts, row!.cost.state];
  };
  assert.deepEqual(view({}), ["all", 3, 3, "120", "7", 1, "partial"]);
  assert.deepEqual(view({ alias: "fast", outcome: "completed" }), ["all", 3, 3, "120", "7", 1, "partial"]);
  assert.deepEqual(view({ providerId: "p1" }), ["matching", 3, 1, "100", null, 1, "partial"]);
  assert.deepEqual(view({ providerId: "p2" }), ["matching", 3, 1, "20", "7", 0, "complete"]);
  assert.deepEqual(view({ model: "served" }), ["matching", 3, 1, "20", "7", 0, "complete"]);
  assert.deepEqual(view({ providerId: "p3" }), ["matching", 3, 1, null, null, 0, null]);
});

test("pages follow each other without gaps or repetition, also for equal times and while new requests arrive", () => {
  const expected: string[] = [];
  for (let i = 0; i < 95; i++) {
    const entry = entryOf({ at: Math.floor(i / 40) });
    store.record(entry);
    expected.unshift(entry.request.traceId);
  }
  const seen: string[] = [];
  let before: Cursor | null = null;
  do {
    const page = store.requests(ALL, before, 10);
    seen.push(...page.rows.map(({ traceId }) => traceId));
    before = page.next;
    store.record(entryOf({ at: 500 }));
  } while (before);
  assert.deepEqual(seen, expected);
});

test("console pages follow (time, ID), and new events are found by ID even if the clock was set back", () => {
  for (let i = 0; i < 450; i++) store.log(event(Math.floor(i / 300)));
  const first = store.events({});
  assert.deepEqual([first.events.length, first.more, first.events.at(-1)!.id, first.events[0]!.id], [200, true, 450, 251]);
  const second = store.events({ before: first.events[0] });
  const third = store.events({ before: second.events[0] });
  assert.deepEqual([second.events.length, third.events.length, third.more], [200, 50, false]);
  assert.deepEqual([...third.events, ...second.events, ...first.events].map(({ id }) => id), Array.from({ length: 450 }, (_, index) => index + 1));
  store.log(event(0));
  assert.deepEqual(store.events({ after: 450 }).events.map(({ id, at }) => [id, at]), [[451, 0]]);
  assert.equal(store.events({ after: 0 }).more, true);
  store.log(describeEvent("history.lost", 9));
  assert.deepEqual(store.events({ level: "error" }).events.map(({ event }) => event), ["history.lost"]);
});

test("filters are bound values and select requests by what their attempts did", () => {
  store.record(entryOf({ keyId: "k2", route: { kind: "combo", id: "c", alias: "best" } }, [attemptOf({ outcome: "failed", providerId: "p1" }), attemptOf({ position: 1, providerId: "p2", provider: "two", reportedModel: "served" })]));
  store.record(entryOf({ outcome: "denied", keyId: null, keyName: null, route: null, status: 401, code: "invalid_api_key" }, []));
  store.record(entryOf());
  const count = (filter: object) => {
    const { totals } = store.usage({ ...ALL, ...filter });
    assert.equal(store.requests({ ...ALL, ...filter }, null, 50).rows.length, totals.requests);
    return [totals.requests, totals.attempts];
  };
  assert.deepEqual([count({}), count({ keyId: "k2" }), count({ alias: "best" }), count({ providerId: "p1" }), count({ model: "served" }), count({ providerId: "p1", model: "served" }), count({ outcome: "denied" })], [[3, 3], [1, 2], [1, 2], [2, 2], [1, 1], [0, 0], [1, 0]]);
  assert.deepEqual(count({ keyId: "' OR 1=1 --" }), [0, 0]);
  const { groups } = store.usage(ALL);
  assert.deepEqual(groups.model.rows.map(({ id, requests, attempts }) => [id, requests, attempts]), [["real", 2, 2], ["served", 1, 1], [null, 1, 0]]);
  assert.deepEqual(groups.key.rows.map(({ id, label }) => [id, label]).sort(), [[null, null], ["k1", "laptop"], ["k2", "laptop"]]);
});

test("details and events end by age for each choice; usage and permanent entries stay", () => {
  for (const [days, left] of [[7, [1, 6]], [30, [1, 6, 8, 29]], [180, [1, 6, 8, 29, 31, 179]], [null, [1, 6, 8, 29, 31, 179, 181, 900]]] as const) {
    store.close();
    dir.remove();
    dir = tempDir();
    file = join(dir.path, "history.db");
    store = new HistoryStore(file, {}, { now: () => now });
    for (const age of [1, 6, 8, 29, 31, 179, 181, 900]) {
      store.record(entryOf({ at: NOW - age * DAY }, [], detail()));
      store.log(event(NOW - age * DAY));
    }
    store.saveSettings({ detailEnabled: false, detailDays: days, consoleDays: days });
    purgeAll();
    const { rows } = store.requests(ALL, null, 50);
    assert.equal(rows.length, 8);
    assert.deepEqual(rows.filter((row) => row.detail === "stored").map(({ at }) => (NOW - at) / DAY), [...left]);
    assert.equal(rows.filter((row) => row.detail === "expired").length, 8 - left.length);
    assert.equal(store.events({}).events.length, left.length);
    assert.deepEqual(store.purged, { requests: 0, details: 8 - left.length, events: 8 - left.length });
  }
});

test("without a limit in time the limits in number and size still hold, oldest first and in small steps", () => {
  open({ requests: 1_200, refused: 5, events: 700 });
  store.saveSettings({ detailEnabled: true, detailDays: null, consoleDays: null });
  for (let i = 0; i < 2_300; i++) store.record(entryOf({ at: i }, []));
  for (let i = 0; i < 20; i++) store.record(entryOf({ at: 5_000 + i, keyId: null }, []));
  for (let i = 0; i < 1_500; i++) store.log(event(i));
  assert.ok(purgeAll() >= 5, "no transaction deletes everything at once");
  const { requests, events } = store.status();
  assert.deepEqual([requests, events, store.events({}).events.at(-1)!.at], [1_200, 700, 1_499]);
  assert.equal(store.usage({ ...ALL, outcome: "completed" }).groups.key.rows.find(({ id }) => id === null)!.requests, 5);
});

test("the size limit of details holds for every single write, and a detail that never fits is reported as dropped", () => {
  open({ detailBytes: 1_000 });
  store.saveSettings({ detailEnabled: true, detailDays: null, consoleDays: null });
  const ids: string[] = [];
  for (let i = 0; i < 30; i++) {
    const entry = entryOf({ at: i }, [], detail("y".repeat(200)));
    assert.equal(store.record(entry).detail, "stored");
    ids.push(entry.request.traceId);
    assert.ok(store.status().detailBytes <= 1_000);
  }
  assert.equal(store.find(ids.at(-1)!)!.request.detail, "stored");
  assert.equal(store.find(ids[0]!)!.request.detail, "expired");
  const large = entryOf({ at: 99 }, [], detail("z".repeat(2_000)));
  assert.equal(store.record(large).detail, "dropped");
  assert.equal(store.find(large.request.traceId)!.request.detail, "dropped");
});

test("in a full file older details and log entries make room; when only requests are left, new ones fail with an error", () => {
  open({ fileBytes: 300 * 1024 });
  store.saveSettings({ detailEnabled: true, detailDays: null, consoleDays: null });
  const count = { none: 0, stored: 0, dropped: 0 };
  assert.throws(() => {
    for (let i = 0; i < 5_000; i++) count[store.record(entryOf({ at: i }, [attemptOf()], detail("w".repeat(3_000)))).detail] += 1;
  }, /full/);
  const { requests, details } = store.status();
  assert.equal(requests, count.stored + count.dropped, "what was confirmed is there, and what failed is not");
  assert.ok(details < 50 && store.purged.details >= count.stored - details && count.stored > 60, `${details} left of ${count.stored}`);
  assert.throws(() => {
    // A short row can still find a gap.
    for (let i = 0; i < 100; i++) store.record(entryOf());
  }, /full/);
  // The cleanup goes below the limit, oldest first, and then stops.
  assert.ok(purgeAll() < 20);
  assert.equal(store.purge(), false);
  const left = store.status().requests;
  assert.ok(left > 100 && left < requests);
  assert.equal(store.usage(ALL).totals.requests, left);
  assert.equal(store.record(entryOf({ at: 9_000 }, [], detail())).detail, "stored");
});

test("details wait outside when the file system is almost full or changes cannot be written back; requests do not", () => {
  let free = 1_000;
  store.close();
  store = new HistoryStore(file, { minFreeBytes: 1_000, walBytes: 200_000 }, { now: () => now, freeBytes: () => free });
  const record = () => store.record(entryOf({ at: NOW }, [attemptOf()], detail("v".repeat(20_000)))).detail;
  assert.equal(record(), "stored");
  free = 999;
  assert.deepEqual([record(), store.status().pressure], ["dropped", "disk"]);
  free = 1_000;
  assert.deepEqual([record(), store.status().pressure], ["stored", null]);
  // Another program still reads an old state, so that SQLite cannot shorten the -wal file.
  const reader = new DatabaseSync(file, { readOnly: true });
  reader.exec("BEGIN; SELECT count(*) FROM requests");
  reader.prepare("SELECT count(*) FROM requests").get();
  const results = Array.from({ length: 30 }, record);
  assert.ok(results.includes("stored") && results.at(-1) === "dropped", results.join());
  const { pressure, walBytes, requests } = store.status();
  assert.deepEqual([pressure, requests, walBytes > 200_000 && walBytes < 1_500_000], ["wal", 33, true], String(walBytes));
  reader.close();
});

test("a store for queries neither creates, upgrades nor changes a file", () => {
  const missing = join(dir.path, "missing.db");
  assert.throws(() => new HistoryStore(missing, {}, { readOnly: true }));
  assert.equal(existsSync(missing), false);
  store.record(entryOf());
  const reader = new HistoryStore(file, {}, { readOnly: true });
  assert.equal(reader.usage(ALL).totals.requests, 1);
  assert.throws(() => reader.record(entryOf()), /readonly/);
  assert.throws(() => reader.disableDetails(), /readonly/);
  reader.close();
  const empty = join(dir.path, "empty.db");
  writeFileSync(empty, "");
  assert.throws(() => new HistoryStore(empty, {}, { readOnly: true }), /has to be upgraded/);
  assert.equal(statSync(empty).size, 0);
});

test("a detail is asked for under the write lock, and one that is not wanted any more leaves the request", () => {
  const entry = entryOf({}, [attemptOf()], detail("private"));
  const answers = [true, false];
  assert.deepEqual(store.record(entry, () => answers.shift()!), { detail: "none" });
  assert.deepEqual([answers.length, store.find(entry.request.traceId)!.request.detail, store.status().details], [0, "none", 0]);
  assert.deepEqual(store.record(entryOf({}, [], detail()), () => false), { detail: "none" });
});

test("deleted texts do not stay in the file, and the file shrinks", () => {
  store.saveSettings({ detailEnabled: true, detailDays: 7, consoleDays: 7 });
  for (let i = 0; i < 300; i++) store.record(entryOf({ at: NOW - 10 * DAY }, [], detail(`private-text ${"v".repeat(20_000)}`)));
  open();
  const before = statSync(file).size;
  assert.ok(readFileSync(file).includes("private-text"));
  purgeAll();
  open();
  assert.ok(statSync(file).size < before / 4);
  assert.equal(readFileSync(file).includes("private-text"), false);
  assert.equal(statSync(file).mode & 0o077, 0);
});

test("a foreign, changed or main database is refused and left alone", () => {
  const main = join(dir.path, "ting.db");
  openDatabase(main).close();
  assert.throws(() => new HistoryStore(main), /not a ting-router history file/);
  assert.throws(() => openDatabase(file), /not a ting-router database/);
  store.close();
  const raw = new DatabaseSync(file);
  raw.exec("DROP INDEX events_by_time");
  raw.close();
  assert.throws(() => new HistoryStore(file), /does not match schema/);
  file = join(dir.path, "other.db");
  store = new HistoryStore(file);
});

test("usage backups contain no details and no log; restoring adds what is missing and keeps every live record", async () => {
  const backup = join(dir.path, "usage.db");
  store.saveSettings({ detailEnabled: true, detailDays: null, consoleDays: null });
  const saved = [0, 1, 2].map((at) => entryOf({ at }, [attemptOf()], detail("private-text")));
  for (const entry of saved) store.record(entry);
  store.log(event(1));
  await backupUsage(file, backup);
  assert.equal(readFileSync(backup).includes("private-text"), false);
  await assert.rejects(backupUsage(file, backup), /already exists/);
  await assert.rejects(backupUsage(join(dir.path, "none.db"), join(dir.path, "x.db")), /no history file/);

  // Another file, whose IDs overlap with those of the backup and which is in use.
  file = join(dir.path, "live.db");
  open();
  const live = entryOf({ at: 7 }, [attemptOf({ output: 100 })], detail("live"));
  store.record(live);
  store.record(saved[1]!);
  store.log(event(5));
  assert.deepEqual(await restoreUsage(backup, file), { added: 2, skipped: 1 });
  assert.deepEqual(await restoreUsage(backup, file), { added: 0, skipped: 3 });
  assert.deepEqual([store.requests(ALL, null, 9).rows.map(({ at }) => at), store.usage(ALL).totals.tokens.output.known], [[7, 2, 1, 0], "109"]);
  assert.deepEqual([store.find(live.request.traceId)!.detail, store.find(saved[0]!.request.traceId)!.request.detail, store.events({}).events.length, store.settings().detailEnabled], [{ text: "live" }, "none", 1, false]);

  const raw = new DatabaseSync(backup);
  raw.exec("PRAGMA ignore_check_constraints = ON; UPDATE attempts SET output = -5");
  raw.close();
  await assert.rejects(restoreUsage(backup, file), /integrity/);
  const main = join(dir.path, "ting.db");
  openDatabase(main).close();
  await assert.rejects(restoreUsage(main, file), /not a ting-router history file/);
  await assert.rejects(restoreUsage(join(dir.path, "none.db"), file), /does not exist/);
  assert.equal(existsSync(join(dir.path, "none.db")), false);
  assert.equal(store.usage(ALL).totals.requests, 4);
});

test("the working copy of a backup or restore has never held details, log entries or settings", () => {
  store.saveSettings({ detailEnabled: true, detailDays: null, consoleDays: 180 });
  const entry = entryOf({}, [attemptOf()], detail("private-text"));
  store.record(entry);
  store.log(describeEvent("request.denied", 1, { code: "private-code" }));
  const copy = join(dir.path, "copy.db");
  copyUsage(file, copy);
  // As if the command had been killed here: every file that it made is looked at.
  const made = readdirSync(dir.path).filter((name) => name.startsWith("copy.db"));
  assert.deepEqual(made, ["copy.db"]);
  assert.doesNotMatch(readFileSync(copy, "latin1"), /private/);
  assert.equal(statSync(copy).mode & 0o077, 0);
  const copied = new HistoryStore(copy);
  assert.deepEqual([copied.settings(), copied.status().events, copied.find(entry.request.traceId)!.request], [{ detailEnabled: false, detailDays: 7, consoleDays: 7 }, 0, { ...store.find(entry.request.traceId)!.request, detail: "none" }]);
  copied.close();
  assert.equal(store.find(entry.request.traceId)!.request.detail, "stored", "the source is not changed");
});

test("a restore keeps to the limit of the file, says what it did, and can be repeated", async () => {
  for (let i = 0; i < 3_000; i++) store.record(entryOf({ at: i }));
  const backup = join(dir.path, "usage.db");
  await backupUsage(file, backup);
  const other = join(dir.path, "other.db");
  const limit = 600 * 1024;
  await assert.rejects(restoreUsage(backup, other, limit), /incomplete.* 1000 requests were added before/);
  assert.ok(statSync(other).size <= limit);
  assert.deepEqual(readdirSync(dir.path).filter((name) => name.startsWith(".ting-snapshot")), []);
  assert.deepEqual(await restoreUsage(backup, other), { added: 2_000, skipped: 1_000 });
  const raw = new DatabaseSync(backup);
  raw.exec("UPDATE attempts SET output = 4000000000000000000 WHERE request_id = 1");
  raw.close();
  await assert.rejects(restoreUsage(backup, other), /counts that this server never records/);
});
