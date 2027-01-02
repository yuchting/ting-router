import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { backupDatabase, restoreDatabase } from "../../server/backup.ts";
import type { Config } from "../../server/config.ts";
import { ContextPruner } from "../../server/context-pruner.ts";
import { contextStats, ContextStore, purgeContext } from "../../server/context-store.ts";
import { openDatabase } from "../../server/database.ts";
import { backupUsage } from "../../server/history/transfer.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { configIn } from "../support/context.ts";
import { tempDir } from "../support/temp.ts";
import { Client, startTing, type TestInstance } from "../support/ting.ts";

const DAY = 24 * 60 * 60 * 1000;
const PLAIN = "synthetic private thinking";
const FAST = { firstMs: 1, everyMs: 20 };

let dir: ReturnType<typeof tempDir>;
let config: Config;
let main: DatabaseSync;
let ting: TestInstance | null;

beforeEach(() => {
  dir = tempDir();
  config = configIn(dir.path);
  main = openDatabase(join(dir.path, "ting.db"));
  ting = null;
});
afterEach(async () => {
  await ting?.stop();
  main.close();
  dir.remove();
});

const add = (settings: Config, ids: string[], { now = Date.now(), db = main, payload = PLAIN } = {}) => {
  const store = new ContextStore(settings, new SecretStore(db, settings.keyFile), () => now);
  for (const id of ids) assert.equal(store.put("response_chains", { key_id: "k", route_id: "r", response_id: id }, { parent_response_id: null, turn_count: 1 }, Buffer.from(payload)), true);
  store.close();
};
const count = (settings = config) => contextStats(settings)?.rows.response_chains;
const until = async (isDone: () => boolean) => {
  for (let i = 0; i < 500 && !isDone(); i++) await delay(10);
  assert.ok(isDone());
};
const signedIn = async (instance: TestInstance) => {
  const admin = new Client(instance.origin);
  assert.equal((await admin.login()).status, 200);
  return admin;
};
const provider = { name: "n", format: "openai-chat", baseUrl: "https://api.example.com/v1", apiKey: "sk-synthetic" };

test("the server starts, serves and stops without making a context store", async () => {
  ting = await startTing();
  const admin = await signedIn(ting);
  assert.equal((await admin.send("GET", "/v1/models")).status, 401);
  assert.equal((await admin.send("POST", "/api/providers", provider)).status, 201);
  assert.deepEqual(readdirSync(ting.dataDir).filter((name) => name.startsWith("context")), []);
});

test("the server never makes a new key while the context store still needs the lost one, and goes on after a purge", async () => {
  ting = await startTing();
  const settings = configIn(ting.dataDir);
  add(settings, ["r1"], { db: ting.db });
  rmSync(settings.keyFile);
  const admin = await signedIn(ting);
  const refused = await admin.send("POST", "/api/providers", provider);
  assert.deepEqual([refused.status, refused.json.error.code], [409, "secret_key_missing"]);
  assert.match(refused.json.error.message, /purge-context --all --accept-context-loss/);
  assert.equal(existsSync(settings.keyFile), false);
  assert.equal((await admin.send("POST", "/api/providers", { ...provider, apiKey: null })).status, 201, "what needs no key goes on");
  purgeContext(settings, Infinity);
  assert.equal((await admin.send("POST", "/api/providers", { ...provider, name: "n2" })).status, 201);
  assert.equal(existsSync(settings.keyFile), true);
});

test("a damaged context store does not stop the server, nor the use of a key that is there", async () => {
  ting = await startTing();
  const settings = configIn(ting.dataDir);
  new SecretStore(ting.db, settings.keyFile).seal("x", "c");
  writeFileSync(settings.context.path, "synthetic damage ".repeat(500));
  const admin = await signedIn(ting);
  assert.equal((await admin.send("POST", "/api/providers", provider)).status, 201);
  assert.equal(readFileSync(settings.context.path, "utf8"), "synthetic damage ".repeat(500));
});

test("backup and restore of the settings and of the usage leave the context store out and alone", async () => {
  ting = await startTing();
  const settings = configIn(ting.dataDir);
  add(settings, ["r1", "r2"], { db: ting.db });
  const before = readFileSync(settings.context.path);
  const database = join(ting.dataDir, "ting.db");
  const [copy, usage] = [join(dir.path, "copy.db"), join(dir.path, "usage.db")];
  await ting.history.ready;
  await backupDatabase(database, copy);
  await backupUsage(join(ting.dataDir, "history.db"), usage);
  for (const file of [copy, usage]) {
    const db = new DatabaseSync(file, { readOnly: true });
    const tables = db.prepare("SELECT name FROM sqlite_schema").all().map(({ name }) => String(name));
    db.close();
    assert.deepEqual(tables.filter((name) => /context|sidecar|lineage|snapshot|response_chains|ccr_entries/.test(name)), []);
  }
  await restoreDatabase(copy, database, { acceptCredentialRollback: true });
  assert.deepEqual(readFileSync(settings.context.path), before);
  assert.equal(count(settings), 2);
  await assert.rejects(restoreDatabase(settings.context.path, database, { acceptCredentialRollback: true }), /not a ting-router database/);
  // Its loss changes nothing for the settings.
  for (const suffix of ["", "-wal", "-shm"]) rmSync(settings.context.path + suffix, { force: true });
  await restoreDatabase(copy, database, { acceptCredentialRollback: true });
  assert.equal((await signedIn(ting)).cookie !== "", true);
  assert.equal(existsSync(settings.context.path), false);
});

test("the cleanup runs again and again, deletes only what it should, and makes no file", async (t) => {
  const failed = t.mock.method(console, "error", () => undefined);
  const pruner = new ContextPruner(config, FAST);
  try {
    await delay(100);
    assert.deepEqual(readdirSync(dir.path).filter((name) => name.startsWith("context") || name.startsWith("provider")), []);
    add(config, ["old"], { now: Date.now() - 8 * DAY });
    add(config, ["new"]);
    await until(() => count() === 1);
    add(config, ["older"], { now: Date.now() - 9 * DAY });
    await until(() => count() === 1);
    assert.equal(failed.mock.callCount(), 0);
  } finally {
    await pruner.close();
  }
  add(config, ["old"], { now: Date.now() - 8 * DAY });
  await delay(100);
  assert.equal(count(), 2, "nothing happens after the end");
});

test("the cleanup applies a lower quota, and needs no key for that", async () => {
  add(config, ["r1"], { now: Date.now() - 2_000 });
  add(config, ["r2"], { now: Date.now() - 1_000 });
  rmSync(config.keyFile);
  const pruner = new ContextPruner(configIn(dir.path, { maxBytes: 100 }), FAST);
  try {
    await until(() => count() === 1);
  } finally {
    await pruner.close();
  }
  assert.equal(existsSync(config.keyFile), false);
});

test("the cleanup does not need the thread of the requests, and a stop in the middle leaves a sound file", async () => {
  add(config, ["seed"], { now: 0 });
  const raw = new DatabaseSync(config.context.path);
  raw.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 150000) INSERT INTO response_chains SELECT key_id, route_id, 'r' || i, NULL, 1, size_bytes, 1, 1, i, payload_enc FROM n, response_chains WHERE response_id = 'seed'");
  raw.close();
  const pruner = new ContextPruner(config, { firstMs: 1, everyMs: DAY });
  const left = () => {
    const db = new DatabaseSync(config.context.path, { readOnly: true, timeout: 5_000 });
    try {
      return Number(db.prepare("SELECT count(*) AS n FROM response_chains").get()?.n);
    } finally {
      db.close();
    }
  };
  while (left() === 150_001) await delay(5);
  // From here on, this thread runs nothing else until both numbers are there.
  const first = left();
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  const second = left();
  await pruner.close();
  assert.ok(second > 0 && second < first, `${first}, then ${second}`);
  assert.ok(left() > 0, "it did not finish first");
  const db = new DatabaseSync(config.context.path);
  assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
  assert.equal(db.prepare("SELECT total_bytes - (SELECT sum(length(payload_enc)) FROM response_chains) AS difference FROM context_meta").get()?.difference, 0);
  db.close();
});

test("a cleanup that fails is reported without details, once, and is tried again", async (t) => {
  const failed = t.mock.method(console, "error", () => undefined);
  writeFileSync(config.context.path, "synthetic damage ".repeat(500));
  const pruner = new ContextPruner(config, FAST);
  try {
    await until(() => failed.mock.callCount() > 0);
    await delay(200);
    assert.deepEqual(failed.mock.calls.map(({ arguments: said }) => said), [["context store: the cleanup failed. Run context-stats to see why."]]);
    rmSync(config.context.path);
    add(config, ["old"], { now: Date.now() - 8 * DAY });
    await until(() => count() === 0);
  } finally {
    await pruner.close();
  }
});

test("a stop while a cleanup is failing ends without an error", async (t) => {
  t.mock.method(console, "error", () => undefined);
  writeFileSync(config.context.path, "synthetic damage ".repeat(500));
  for (const wait of [2, 5, 10, 20, 40]) {
    const pruner = new ContextPruner(config, FAST);
    await delay(wait);
    await pruner.close();
  }
});

test("a waiting cleanup does not keep a process alive", () => {
  const script = `import { ContextPruner } from ${JSON.stringify(new URL("../../server/context-pruner.ts", import.meta.url).href)}; import { loadConfig } from ${JSON.stringify(new URL("../../server/config.ts", import.meta.url).href)}; new ContextPruner(loadConfig(process.env)); console.log("done");`;
  assert.equal(execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 20_000, env: { PATH: process.env.PATH, NODE_ENV: "production", TING_DATA_DIR: dir.path } }).trim(), "done");
});
