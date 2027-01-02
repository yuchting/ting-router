// What an admin can see of the context store, and how it is emptied. Every store here is made by the test and thrown away.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import type { Config } from "../../server/config.ts";
import { ContextAccess } from "../../server/context-access.ts";
import { ContextAdmin } from "../../server/context-admin.ts";
import { contextStats, ContextStore } from "../../server/context-store.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { configIn } from "../support/context.ts";
import { Client, startTing, type TestInstance } from "../support/ting.ts";

const PATH = "/api/context-store";
const CLEAR = `${PATH}/clear`;
const CONFIRMED = { acceptContextLoss: true };
const PLAIN = "synthetic private thinking";
const DIGEST = "0123456789abcdef".repeat(4);
const DAY = 24 * 60 * 60 * 1000;
const EMPTY = { signature_sidecar: 0, response_chains: 0, prefix_snapshots: 0, prefix_lineages: 0, ccr_entries: 0 };

let ting: TestInstance;
let admin: Client;
let config: Config;
/** Threads for the context store that were started since the test began. */
let threads: Worker[];
const watch = (worker: Worker) => void threads.push(worker);

beforeEach(async () => {
  ting = await startTing();
  admin = new Client(ting.origin);
  assert.equal((await admin.login()).status, 200);
  await ting.history.ready;
  config = configIn(ting.dataDir);
  threads = [];
  process.on("worker", watch);
});
afterEach(async () => {
  process.off("worker", watch);
  await ting.stop();
});

const raw = () => new DatabaseSync(config.context.path, { enableForeignKeyConstraints: true, timeout: 5_000 });
const part = (block_position: number) => ({
  key_id: "private-key-id", combo_id: "c", session_digest: "private-session", provider_id: "p", credential_fingerprint: "private-fingerprint", issued_endpoint_url: "https://private.example/v1", upstream_model: "m", protocol: "anthropic-messages",
  block_position, block_prefix_hash: "h", turn_hash: "t",
});
/** Two signatures, one of them expired, a response chain, and a snapshot with its lineage. */
const fill = () => {
  const secrets = new SecretStore(ting.db, config.keyFile);
  const put = (now: number, work: (store: ContextStore) => boolean) => {
    const store = new ContextStore(config, secrets, () => now);
    assert.equal(work(store), true);
    store.close();
  };
  put(Date.now(), (store) => store.put("signature_sidecar", part(1), { blob_digest: DIGEST, rejected: 0 }, Buffer.from(PLAIN)));
  put(Date.now() - 8 * DAY, (store) => store.put("signature_sidecar", part(2), { blob_digest: DIGEST, rejected: 0 }, Buffer.from(PLAIN)));
  put(Date.now(), (store) => store.put("response_chains", { key_id: "k", route_id: "r", response_id: "private-response" }, { parent_response_id: null, turn_count: 1 }, Buffer.from(PLAIN)));
  const db = raw();
  db.prepare("INSERT INTO prefix_lineages (lineage_id, key_id, combo_id, session_digest, modifier_revision, cache_affinity_hash, head_hash, item_count, created_at, last_used_at, expires_at) VALUES ('l', 'k', 'c', 's', 'p@1', 'a', 'h', 1, 1, 1, ?)").run(Date.now() + DAY);
  db.close();
  put(Date.now(), (store) => store.put("prefix_snapshots", { lineage_id: "l", turn_seq: 1 }, { prefix_hash: "h", forwarded_count: 1 }, Buffer.from(PLAIN)));
};
const FILLED = { signature_sidecar: 2, response_chains: 1, prefix_snapshots: 1, prefix_lineages: 1, ccr_entries: 0 };
const rows = () => contextStats(config)?.rows;
const contextFiles = () => readdirSync(ting.dataDir).filter((name) => name.startsWith("context"));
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

test("without a store there is nothing to count or to clear, and nothing is made to find that out", async () => {
  const { status, json } = await admin.send("GET", PATH);
  assert.deepEqual([status, json], [200, { stats: null, maxBytes: 512 * 1024 * 1024, ttlMs: 7 * DAY }]);
  const cleared = await admin.send("POST", CLEAR, CONFIRMED);
  assert.deepEqual([cleared.status, cleared.json], [200, { deleted: null }]);
  assert.deepEqual([contextFiles(), existsSync(config.keyFile), threads.length], [[], false, 0]);
});

test("the answer has sizes and counts, and no content, no identifier and no path", async () => {
  fill();
  const { status, json, text } = await admin.send("GET", PATH);
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(json).sort(), ["maxBytes", "stats", "ttlMs"]);
  assert.deepEqual({ ...json.stats, fileBytes: 0 }, { payloadBytes: 4 * (PLAIN.length + 37), fileBytes: 0, rows: FILLED, expired: 1, key: "ready" });
  assert.ok(json.stats.fileBytes > 0);
  assert.doesNotMatch(text, /private|synthetic|\.db|0123456789abcdef/);
  assert.equal(text.includes(ting.dataDir), false);
  assert.deepEqual(rows(), FILLED, "it only looks");
});

test("only the exact confirmation clears, and then the entries go and everything else stays", async () => {
  fill();
  assert.equal((await admin.send("POST", "/api/providers", { name: "n", format: "openai-chat", baseUrl: "https://api.example.com/v1", apiKey: "sk-synthetic" })).status, 201);
  const { key } = (await admin.send("POST", "/api/keys", { name: "client" })).json;
  await admin.send("POST", "/api/modifiers", { name: "P", rules: [{ type: "prompt-pack", version: 1, options: { pack: "caveman" } }] });
  const keyFile = readFileSync(config.keyFile);
  for (const body of [{}, { acceptContextLoss: "true" }, { acceptContextLoss: 1 }, { acceptContextLoss: false }, { confirm: true }]) {
    const { status, json } = await admin.send("POST", CLEAR, body);
    assert.deepEqual([status, json.error.code], [422, "confirmation_required"], JSON.stringify(body));
  }
  assert.equal((await admin.send("POST", CLEAR)).status, 415);
  assert.deepEqual([(await admin.send("GET", CLEAR)).status, (await admin.send("DELETE", PATH)).status], [404, 404]);
  assert.deepEqual(rows(), FILLED);

  const settings = async () => Promise.all(["/api/providers", "/api/keys", "/api/combos", "/api/modifiers", "/api/prompt-packs", "/api/usage"].map(async (path) => ({ ...(await admin.send("GET", path)).json, from: 0, to: 0 })));
  const before = await settings();
  const { status, json } = await admin.send("POST", CLEAR, CONFIRMED);
  assert.deepEqual([status, json], [200, { deleted: { entries: 5, bytes: 4 * (PLAIN.length + 37) } }]);
  const { stats } = (await admin.send("GET", PATH)).json;
  assert.deepEqual([stats.rows, stats.payloadBytes, stats.expired], [EMPTY, 0, 0]);
  assert.deepEqual(await settings(), before);
  assert.equal(before[1]!.keys[0].id, key.id);
  assert.deepEqual(readFileSync(config.keyFile), keyFile);
  assert.deepEqual((await admin.send("POST", CLEAR, CONFIRMED)).json, { deleted: { entries: 0, bytes: 0 } }, "a second time is no error");

  const log = await admin.send("GET", "/api/console");
  assert.match(log.text, /POST context-store succeeded/);
  assert.match(log.text, /POST context-store was refused: confirmation_required/);
  assert.doesNotMatch(log.text, /private|context\.db/);
});

test("only a signed-in admin at the right origin gets the numbers or clears", async () => {
  fill();
  const anonymous = new Client(ting.origin);
  const recovery = new Client(`${ting.origin}/setup`);
  await recovery.login();
  const { secret } = (await admin.send("POST", "/api/keys", { name: "k" })).json;
  for (const [method, path, body] of [["GET", PATH], ["POST", CLEAR, CONFIRMED]] as [string, string, object?][]) {
    assert.equal((await anonymous.send(method, path, body)).status, 401);
    assert.equal((await anonymous.send(method, path, body, { authorization: `Bearer ${secret}` })).status, 401);
    assert.equal((await recovery.send(method, path, body)).status, 404);
  }
  for (const headers of [{ origin: "https://evil.example" }, { origin: "null" }, { "sec-fetch-site": "cross-site" }]) {
    const { status, json } = await admin.send("POST", CLEAR, CONFIRMED, headers as Record<string, string>);
    assert.deepEqual([status, json.error.code], [403, "origin_rejected"]);
  }
  const proxied = new Client(ting.tlsOrigin, ting.origin);
  proxied.cookie = admin.cookie;
  assert.equal((await proxied.send("POST", CLEAR, CONFIRMED)).status, 403, "the port for a TLS proxy, without one");
  assert.deepEqual([rows(), threads.length], [FILLED, 0]);
});

test("a session that ends while the confirmation is still arriving clears nothing", async () => {
  fill();
  const body = JSON.stringify(CONFIRMED);
  const answer = new Promise<number>((resolve, reject) => {
    const req = http.request(ting.origin + CLEAR, { method: "POST", headers: { origin: ting.origin, cookie: admin.cookie, "content-type": "application/json", "content-length": body.length } }, (res) => (res.resume(), resolve(res.statusCode!)));
    req.on("error", reject);
    req.write(body.slice(0, 5));
    void delay(100).then(async () => {
      await admin.send("POST", "/api/logout", {});
      req.end(body.slice(5));
    });
  });
  assert.equal(await answer, 401);
  assert.deepEqual([rows(), threads.length], [FILLED, 0]);
});

test("a clear waits for a writer in a thread of its own, a second one is refused, and numbers are still there", async () => {
  fill();
  const release = lock();
  const first = admin.send("POST", CLEAR, CONFIRMED);
  await until(() => threads.length === 1);
  const started = performance.now();
  const second = await admin.send("POST", CLEAR, CONFIRMED);
  assert.deepEqual([second.status, second.json.error.code], [409, "context_clear_running"]);
  assert.equal((await admin.send("GET", "/api/session")).status, 200);
  const counted = await Promise.all([admin.send("GET", PATH), admin.send("GET", PATH), admin.send("GET", PATH)]);
  for (const { status, json } of counted) assert.deepEqual([status, json.stats.rows], [200, FILLED]);
  assert.ok(performance.now() - started < 4_000, "nobody waited for the lock");
  release();
  assert.deepEqual((await first).json, { deleted: { entries: 5, bytes: 4 * (PLAIN.length + 37) } });
  assert.deepEqual((await admin.send("GET", PATH)).json.stats.rows, EMPTY);
  assert.equal((await admin.send("POST", CLEAR, CONFIRMED)).status, 200, "the place is free again");
});

test("questions at the same time share one thread and one answer", async () => {
  fill();
  const own = new ContextAdmin(config);
  const answers = await Promise.all([own.state(), own.state(), own.state()]);
  await delay(0);
  assert.equal(threads.length, 1);
  for (const { stats } of answers) assert.deepEqual(stats?.rows, FILLED);
  await own.close();
  await assert.rejects(own.state(), { code: "context_unavailable" });
});

test("numbers that were asked for after a clear never come from before it", async (t) => {
  fill();
  // The first answer is held back, so that its question is still open when the clear has ended.
  const { once } = Worker.prototype;
  const held: Worker[] = [];
  t.mock.method(Worker.prototype, "once", function (this: Worker, name: string, listener: (...values: unknown[]) => void) {
    if (held.length === 0) held.push(this);
    return Reflect.apply(once, this, [name, held[0] === this ? (...values: unknown[]) => void setTimeout(() => listener(...values), 2_000) : listener]) as Worker;
  });
  const early = admin.send("GET", PATH);
  await until(() => threads.length === 1);
  await new Promise((resolve) => threads[0]!.on("message", resolve));
  assert.equal((await admin.send("POST", CLEAR, CONFIRMED)).status, 200);
  assert.deepEqual((await admin.send("GET", PATH)).json.stats.rows, EMPTY);
  const { status, json } = await early;
  assert.deepEqual([status, json.stats.rows], [200, FILLED]);
});

test("a lock that never ends, and a file that is no store, are reported without a path, and the next try is free", async () => {
  fill();
  const release = lock();
  const refused = await admin.send("POST", CLEAR, CONFIRMED);
  assert.deepEqual([refused.status, refused.json.error.code], [503, "context_busy"]);
  assert.equal(refused.text.includes(ting.dataDir), false);
  release();
  assert.deepEqual(rows(), FILLED);
  assert.equal((await admin.send("POST", CLEAR, CONFIRMED)).status, 200);

  for (const suffix of ["", "-wal", "-shm"]) rmSync(config.context.path + suffix, { force: true });
  const damage = "synthetic damage ".repeat(500);
  writeFileSync(config.context.path, damage);
  for (const { status, json, text } of [await admin.send("GET", PATH), await admin.send("POST", CLEAR, CONFIRMED)]) {
    assert.deepEqual([status, json.error.code], [503, "context_unavailable"]);
    assert.match(json.error.message, /context-stats/);
    assert.equal(text.includes(ting.dataDir), false);
    assert.doesNotMatch(text, /synthetic|TING_/);
  }
  assert.equal(readFileSync(config.context.path, "utf8"), damage);
});

test("a clear needs no key and makes none, and says before that the entries cannot be used", async () => {
  fill();
  rmSync(config.keyFile);
  assert.equal((await admin.send("GET", PATH)).json.stats.key, "missing");
  assert.equal((await admin.send("POST", CLEAR, CONFIRMED)).json.deleted.entries, 5);
  assert.deepEqual([(await admin.send("GET", PATH)).json.stats.key, existsSync(config.keyFile)], ["unused", false]);
});

test("the connection that requests use stays valid over a clear", async () => {
  fill();
  const access = new ContextAccess(config, { readMs: 10_000 });
  try {
    const key = { key_id: "k", route_id: "r", response_id: "live" };
    const fields = { parent_response_id: null, turn_count: 1 };
    assert.equal(await access.put("response_chains", key, fields, Buffer.from(PLAIN), { store: true }), true);
    assert.ok(await access.peek("response_chains", key, { store: true }));
    assert.equal((await admin.send("POST", CLEAR, CONFIRMED)).json.deleted.entries, 6);
    assert.equal(await access.peek("response_chains", key, { store: true }), null, "it is taken for missing");
    assert.equal(await access.put("response_chains", key, fields, Buffer.from(PLAIN), { store: true }), true);
    assert.equal((await access.peek("response_chains", key, { store: true }))?.payload.toString(), PLAIN);
  } finally {
    await access.close();
  }
});

test("a large clear does not stop this thread, and a stop of the server in the middle leaves a sound file", async () => {
  fill();
  const db = raw();
  db.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 150000) INSERT INTO response_chains SELECT key_id, route_id, 'r' || i, NULL, 1, size_bytes, 1, 1, i, payload_enc FROM n, response_chains WHERE response_id = 'private-response'");
  db.close();
  const stopped = await startTing({ dataDir: ting.dataDir, bootstrapped: false });
  const client = new Client(stopped.origin);
  await client.login();
  let longest = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    longest = Math.max(longest, performance.now() - last);
    last = performance.now();
  }, 5);
  const clearing = client.send("POST", CLEAR, CONFIRMED).then(({ status }) => status, () => "closed");
  const left = () => {
    const reader = new DatabaseSync(config.context.path, { readOnly: true, timeout: 5_000 });
    try {
      return Number(reader.prepare("SELECT count(*) AS n FROM response_chains").get()?.n);
    } finally {
      reader.close();
    }
  };
  await until(() => threads.length > 0);
  await delay(100);
  clearInterval(timer);
  assert.ok(longest < 1_000, `${longest} ms`);
  while (left() === 150_001) await delay(5);
  const stopping = performance.now();
  await stopped.stop();
  assert.ok(performance.now() - stopping < 4_000, "it stops between two steps, and is not ended by force");
  assert.notEqual(await clearing, 200);
  assert.ok(left() > 0, "it did not finish first");
  const after = raw();
  assert.equal(after.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
  assert.equal(after.prepare("SELECT total_bytes - (SELECT sum(length(payload_enc)) FROM (SELECT payload_enc FROM response_chains UNION ALL SELECT payload_enc FROM signature_sidecar UNION ALL SELECT payload_enc FROM prefix_snapshots UNION ALL SELECT payload_enc FROM ccr_entries)) AS difference FROM context_meta").get()?.difference, 0);
  after.close();
  assert.equal((await admin.send("POST", CLEAR, CONFIRMED)).status, 200, "another try finishes it");
  assert.deepEqual(rows(), EMPTY);
});
