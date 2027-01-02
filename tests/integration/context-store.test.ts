import assert from "node:assert/strict";
import { chmodSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import type { Config } from "../../server/config.ts";
import { holdsContext, openContext } from "../../server/context-format.ts";
import { contextStats, ContextStore, MAX_ENTRY_BYTES, pruning, purgeContext, type ContextKeys, type IssuerScope } from "../../server/context-store.ts";
import { openDatabase } from "../../server/database.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { configIn, totalOf } from "../support/context.ts";
import { tempDir } from "../support/temp.ts";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** What the encryption adds to each payload. */
const SEAL = 37;
const PLAIN = "synthetic private thinking";
const DIGEST = "0123456789abcdef".repeat(4);

let dir: ReturnType<typeof tempDir>;
let config: Config;
let main: DatabaseSync;
let clock: number;
let store: ContextStore;
let opened: { close(): void }[];

const at = (name: string) => join(dir.path, name);
const secretsOf = (settings = config) => new SecretStore(main, settings.keyFile, () => holdsContext(settings));
const open = (settings = config, secrets = secretsOf(settings)) => {
  const made = new ContextStore(settings, secrets, () => clock);
  opened.push(made);
  return made;
};
/** Another connection to the same file, to look at it and to damage it. */
const raw = () => {
  const db = openContext(config);
  opened.push(db);
  return db;
};
const limited = (maxBytes: number, ttlMs = 7 * DAY) => configIn(dir.path, { maxBytes, ttlMs });

beforeEach(() => {
  dir = tempDir();
  config = configIn(dir.path);
  main = openDatabase(at("ting.db"));
  clock = 1_800_000_000_000;
  opened = [];
  store = open();
});
afterEach(() => {
  for (const each of opened.reverse()) each.close();
  main.close();
  dir.remove();
});

const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;
const signatureKey = (over: Partial<ContextKeys["signature_sidecar"]> = {}): ContextKeys["signature_sidecar"] => ({
  key_id: "key-1", combo_id: "combo-1", session_digest: "session-1", provider_id: "provider-1", credential_fingerprint: "fingerprint-1", issued_endpoint_url: "https://api.example.com/v1/messages",
  upstream_model: "model-1", protocol: "anthropic-messages", block_position: 0, block_prefix_hash: "prefix-1", turn_hash: "turn-1", ...over,
});
const chainKey = (response_id: string, over: Partial<ContextKeys["response_chains"]> = {}) => ({ key_id: "key-1", route_id: "route-1", response_id, ...over });
const bytes = (size: number) => Buffer.alloc(size, 0x61);
const putSignature = (target: ContextStore, position: number, payload: Buffer | string = PLAIN) => target.put("signature_sidecar", signatureKey({ block_position: position }), { blob_digest: DIGEST, rejected: 0 }, Buffer.from(payload));
const putChain = (target: ContextStore, id: string, payload: Buffer | string = PLAIN, key: Partial<ContextKeys["response_chains"]> = {}) => target.put("response_chains", chainKey(id, key), { parent_response_id: null, turn_count: 1 }, Buffer.from(payload));
const putSnapshot = (target: ContextStore, id: string, turn: number, payload: Buffer | string = PLAIN) => target.put("prefix_snapshots", { lineage_id: id, turn_seq: turn }, { prefix_hash: "hash", forwarded_count: 1 }, Buffer.from(payload));
const readChain = (target: ContextStore, id: string, key: Partial<ContextKeys["response_chains"]> = {}) => target.get("response_chains", chainKey(id, key))?.payload.toString();
/** Lineages belong to the prefix ledger, which does not exist yet. */
const addLineage = (db: DatabaseSync, id: string, key = "key-1") =>
  db.prepare("INSERT INTO prefix_lineages (lineage_id, key_id, combo_id, session_digest, modifier_revision, cache_affinity_hash, head_hash, item_count, created_at, last_used_at, expires_at) VALUES (?, ?, 'c', 's', 'p@1', 'a', 'h', 1, ?, ?, ?)").run(id, key, clock, clock, clock + DAY);
const ccrKey = (ccr_hash: string, key_id = "key-1") => ({ key_id, ccr_hash });
const putCcr = (target: ContextStore, hash: string, payload: Buffer | string = PLAIN, key_id = "key-1") => target.put("ccr_entries", ccrKey(hash, key_id), { combo_id: "combo-1", tool_name: "read_file", original_tokens: 10, original_item_count: 1, compressed_item_count: 1 }, Buffer.from(payload));
const rows = (db: DatabaseSync) => ({
  signatures: db.prepare("SELECT block_position AS id FROM signature_sidecar ORDER BY id").all().map(({ id }) => id),
  chains: db.prepare("SELECT response_id AS id FROM response_chains ORDER BY id").all().map(({ id }) => id),
  snapshots: db.prepare("SELECT lineage_id || '/' || turn_seq AS id FROM prefix_snapshots ORDER BY id").all().map(({ id }) => id),
  ccr: db.prepare("SELECT key_id || '/' || ccr_hash AS id FROM ccr_entries ORDER BY id").all().map(({ id }) => id),
});
/** Counted from the entries themselves. */
const assertCounted = (db: DatabaseSync) => {
  const sum = Number(db.prepare("SELECT (SELECT coalesce(sum(length(payload_enc)), 0) FROM signature_sidecar) + (SELECT coalesce(sum(length(payload_enc)), 0) FROM response_chains) + (SELECT coalesce(sum(length(payload_enc)), 0) FROM prefix_snapshots) + (SELECT coalesce(sum(length(payload_enc)), 0) FROM ccr_entries) AS total").get()?.total);
  assert.equal(totalOf(db), sum);
  assert.equal(db.prepare("SELECT count(*) AS n FROM prefix_lineages l WHERE size_bytes <> (SELECT coalesce(sum(size_bytes), 0) FROM prefix_snapshots s WHERE s.lineage_id = l.lineage_id)").get()?.n, 0);
};
const prune = (db: DatabaseSync, until: number, maxBytes = Infinity) => {
  const steps = pruning(db, { until, maxBytes });
  for (let count = 0; ; count++) {
    const { done, value } = steps.next();
    if (done) return { ...(value as { entries: number; bytes: number }), steps: count };
  }
};

test("nothing is created before the first entry, neither a file nor a key", () => {
  assert.equal(store.get("response_chains", chainKey("r1")), null);
  assert.equal(contextStats(config), null);
  assert.equal(purgeContext(config, Infinity), null);
  store.close();
  assert.deepEqual(readdirSync(dir.path).filter((name) => !name.startsWith("ting.db")), []);
  store = open();
  assert.equal(putChain(store, "r1"), true);
  assert.deepEqual([existsSync(config.context.path), existsSync(config.keyFile)], [true, true]);
});

test("every kind of entry comes back exactly, also after a restart, and none of it can be read from the files", () => {
  const db = raw();
  addLineage(db, "l1");
  const binary = Buffer.from([0, 255, 254, 10, 128]);
  assert.deepEqual([putSignature(store, 0), putChain(store, "r1", `${PLAIN} two`), putSnapshot(store, "l1", 3, binary)], [true, true, true]);
  store.close();
  store = open();
  assert.deepEqual(store.get("signature_sidecar", signatureKey()), { fields: { blob_digest: DIGEST, rejected: 0 }, payload: Buffer.from(PLAIN) });
  assert.deepEqual(store.get("response_chains", chainKey("r1")), { fields: { parent_response_id: null, turn_count: 1 }, payload: Buffer.from(`${PLAIN} two`) });
  assert.deepEqual(store.get("prefix_snapshots", { lineage_id: "l1", turn_seq: 3 }), { fields: { prefix_hash: "hash", forwarded_count: 1 }, payload: binary });
  assert.equal(putSnapshot(store, "unknown", 1), false, "a snapshot needs its lineage");
  assertCounted(db);
  for (const each of opened.reverse()) each.close();
  opened = [];
  for (const name of readdirSync(dir.path)) assert.equal(readFileSync(at(name)).includes(PLAIN), false, name);
});

test("each write has its own nonce, and an entry is found only under its complete key", () => {
  const db = raw();
  const payload = () => Buffer.from(db.prepare("SELECT payload_enc FROM response_chains WHERE response_id = 'r1'").get()!.payload_enc as Uint8Array);
  putChain(store, "r1");
  const first = payload();
  putChain(store, "r1");
  assert.notDeepEqual(payload().subarray(9, 21), first.subarray(9, 21));
  assert.equal(readChain(store, "r1", { key_id: "key-2" }), undefined);
  assert.equal(readChain(store, "r1", { route_id: "route-2" }), undefined);
  putSignature(store, 0);
  for (const [name, value] of Object.entries(signatureKey())) {
    const other = typeof value === "number" ? value + 1 : `${value}x`;
    assert.equal(store.get("signature_sidecar", signatureKey({ [name]: other })), null, name);
  }
});

test("an entry that was moved, extended or altered is never decrypted", () => {
  const db = raw();
  addLineage(db, "l1");
  addLineage(db, "l2", "key-2");
  const reset = () => {
    db.exec("DELETE FROM response_chains; DELETE FROM signature_sidecar; DELETE FROM prefix_snapshots");
    putChain(store, "bc", "first", { route_id: "a" });
    putChain(store, "c", "other", { route_id: "ab" });
    putSignature(store, 0, "first");
    putSignature(store, 1, "other");
    putSnapshot(store, "l1", 1, "first");
  };
  const chain = (response_id: string, route_id: string, key_id = "key-1") => () => store.get("response_chains", { key_id, route_id, response_id });
  const block = (over: Partial<ContextKeys["signature_sidecar"]>) => () => store.get("signature_sidecar", signatureKey(over));
  const turn = (lineage_id: string, turn_seq: number) => () => store.get("prefix_snapshots", { lineage_id, turn_seq });
  const swap = "UPDATE response_chains SET payload_enc = (SELECT payload_enc FROM response_chains WHERE response_id = 'bc') WHERE response_id = 'c'";
  const cases: [string, string, () => unknown][] = [
    ["a payload of another row, whose names join to the same text", swap, chain("c", "ab")],
    ["a payload of another table", "UPDATE response_chains SET payload_enc = (SELECT payload_enc FROM signature_sidecar WHERE block_position = 0) WHERE response_id = 'bc'", chain("bc", "a")],
    ["another API key", "UPDATE response_chains SET key_id = 'key-2' WHERE response_id = 'bc'", chain("bc", "a", "key-2")],
    ["a later expiry", "UPDATE response_chains SET expires_at = expires_at + 1 WHERE response_id = 'bc'", chain("bc", "a")],
    ["another position", "UPDATE signature_sidecar SET block_position = 7 WHERE block_position = 0", block({ block_position: 7 })],
    ["another session", "UPDATE signature_sidecar SET session_digest = 'session-2' WHERE block_position = 0", block({ session_digest: "session-2" })],
    ["another endpoint", "UPDATE signature_sidecar SET issued_endpoint_url = 'https://evil.example/' WHERE block_position = 0", block({ issued_endpoint_url: "https://evil.example/" })],
    ["another turn", "UPDATE prefix_snapshots SET turn_seq = 2", turn("l1", 2)],
    ["a lineage of another API key", "UPDATE prefix_snapshots SET lineage_id = 'l2'", turn("l2", 1)],
    ["the owner of the lineage", "UPDATE prefix_lineages SET key_id = 'key-3' WHERE lineage_id = 'l1'", turn("l1", 1)],
  ];
  for (const [name, sql, read] of cases) {
    reset();
    db.exec(sql);
    assert.throws(read, code("context_unavailable"), name);
    db.exec("UPDATE prefix_lineages SET key_id = 'key-1' WHERE lineage_id = 'l1'");
  }
  // Format, nonce, tag and text. The key ID is checked by the database already.
  for (const byte of [9, 25, 37, 41]) {
    reset();
    const sealed = Buffer.from(db.prepare("SELECT payload_enc FROM response_chains WHERE response_id = 'bc'").get()!.payload_enc as Uint8Array);
    sealed[byte]! ^= 1;
    db.prepare("UPDATE response_chains SET payload_enc = ? WHERE response_id = 'bc'").run(sealed);
    assert.throws(chain("bc", "a"), (error: Error) => code("context_unavailable")(error) && !error.message.includes("first"), `byte ${byte}`);
    assert.equal(readChain(store, "c", { route_id: "ab" }), "other", "the others can still be read");
  }
});

test("without the right key nothing is read, written or replaced, and putting it back is enough", () => {
  const db = raw();
  putChain(store, "r1");
  const before = JSON.stringify(db.prepare("SELECT * FROM response_chains").all());
  const away = at("away.key");
  const refused = (state: string) => {
    assert.throws(() => readChain(store, "r1"), code("context_unavailable"), state);
    // Also not if it would replace the only entry of the other key.
    for (const id of ["r1", "r2"]) assert.throws(() => putChain(store, id), code(`context_key_${state}`), state);
    assert.equal(contextStats(config)?.key, state);
    assert.equal(JSON.stringify(db.prepare("SELECT * FROM response_chains").all()), before);
  };
  renameSync(config.keyFile, away);
  refused("missing");
  assert.throws(() => secretsOf().seal("credential", "c"), code("secret_key_missing"), "nor do the credentials get a new key");
  assert.deepEqual(readdirSync(dir.path).filter((name) => name.startsWith("provider.key")), []);
  // Another key, as after a restore of the wrong file.
  const second = openDatabase(at("second.db"));
  new SecretStore(second, config.keyFile).seal("x", "c");
  second.close();
  refused("mismatch");
  assert.equal(secretsOf().open(secretsOf().seal("credential", "c"), "c"), "credential", "disposable entries do not stop the credentials from using a key that is there");
  rmSync(config.keyFile);
  writeFileSync(config.keyFile, "short\n", { mode: 0o600 });
  refused("unusable");
  rmSync(config.keyFile);
  renameSync(away, config.keyFile);
  chmodSync(config.keyFile, 0o640);
  refused("unusable");
  chmodSync(config.keyFile, 0o600);
  assert.equal(readChain(store, "r1"), PLAIN);
});

test("the store creates no key that stored credentials contradict", () => {
  const secrets = secretsOf();
  const provider = (secret: Uint8Array) => main.prepare("INSERT INTO providers (id, name, enabled, format, base_url, secret, headers, created_at, updated_at) VALUES ('p', 'p', 1, 'openai-chat', 'https://api.example.com/v1', ?, NULL, 1, 1)").run(secret);
  const sealed = secrets.seal("credential", "c");
  provider(sealed);
  const original = readFileSync(config.keyFile);
  rmSync(config.keyFile);
  assert.throws(() => putChain(store, "r1"), code("secret_key_missing"));
  assert.equal(existsSync(config.keyFile), false);
  const second = openDatabase(at("second.db"));
  new SecretStore(second, config.keyFile).seal("x", "c");
  second.close();
  assert.throws(() => putChain(store, "r1"), code("secret_key_mismatch"));
  assert.equal(contextStats(config)?.payloadBytes, 0);
  writeFileSync(config.keyFile, original);
  assert.equal(putChain(store, "r1"), true);
  assert.equal(secrets.open(sealed, "c"), "credential");
});

test("credentials and context that need the first key at the same moment share it", () => {
  let credential: Uint8Array | undefined;
  /** The admin saves a credential after the store has found no key. */
  class Late extends SecretStore {
    override state() {
      const state = super.state();
      credential ??= new SecretStore(main, config.keyFile).seal("credential", "c");
      return state;
    }
  }
  const late = open(config, new Late(main, config.keyFile));
  putChain(late, "r1");
  assert.equal(readChain(late, "r1"), PLAIN);
  assert.equal(secretsOf().open(credential!, "c"), "credential");
});

test("an entry beyond its limit, or beyond the whole quota, is not stored and costs no other entry", () => {
  const db = raw();
  putChain(store, "kept");
  assert.equal(MAX_ENTRY_BYTES, 32 * 1024 * 1024);
  assert.equal(putChain(store, "large", bytes(MAX_ENTRY_BYTES - SEAL + 1)), false);
  assert.equal(putChain(store, "large", bytes(MAX_ENTRY_BYTES - SEAL)), true);
  assert.equal(store.get("response_chains", chainKey("large"))?.payload.length, MAX_ENTRY_BYTES - SEAL);
  assert.equal(putChain(store, "empty", ""), false);
  const small = open(limited(1_000));
  assert.equal(putChain(small, "whole", bytes(1_001 - SEAL)), false);
  assert.deepEqual(rows(db).chains, ["kept", "large"]);
  assert.equal(putChain(small, "whole", bytes(1_000 - SEAL)), true);
  assert.deepEqual([rows(db).chains, totalOf(db)], [["whole"], 1_000]);
});

test("over the quota, the entries go in the order of their last use, whatever table they are in", () => {
  const small = open(limited(500));
  const db = raw();
  addLineage(db, "l1");
  const payload = bytes(100 - SEAL);
  const fill = [() => putChain(small, "r1", payload), () => putSignature(small, 1, payload), () => putSnapshot(small, "l1", 1, payload), () => putSnapshot(small, "l1", 2, payload), () => putChain(small, "r2", payload)];
  for (const put of fill) {
    clock += 1;
    assert.equal(put(), true);
  }
  assert.equal(totalOf(db), 500);
  clock += 1;
  assert.ok(small.get("response_chains", chainKey("r1")), "a use makes it the newest");
  clock += 1;
  putChain(small, "r3", payload);
  assert.deepEqual(rows(db), { signatures: [], chains: ["r1", "r2", "r3"], snapshots: ["l1/1", "l1/2"], ccr: [] });
  clock += 1;
  putChain(small, "r4", bytes(150 - SEAL));
  assert.deepEqual(rows(db), { signatures: [], chains: ["r1", "r2", "r3", "r4"], snapshots: [], ccr: [] }, "no more than needed, and whole entries only");
  assert.equal(db.prepare("SELECT count(*) AS n FROM prefix_lineages").get()?.n, 0, "a lineage without snapshots is of no use");
  assert.equal(totalOf(db), 450);
  assertCounted(db);
});

test("of entries with the same time, the order of the tables and then of the entries decides", () => {
  const run = () => {
    const small = open(limited(400));
    const db = raw();
    db.exec("DELETE FROM response_chains; DELETE FROM signature_sidecar; DELETE FROM prefix_lineages");
    addLineage(db, "l1");
    const payload = bytes(100 - SEAL);
    putSnapshot(small, "l1", 1, payload);
    putChain(small, "r2", payload);
    putChain(small, "r1", payload);
    putSignature(small, 1, payload);
    return ["n1", "n2", "n3", "n4"].map((id) => {
      putChain(small, id, payload);
      const { signatures, chains, snapshots } = rows(db);
      return [signatures.length, chains.join(), snapshots.length];
    });
  };
  const first = run();
  assert.deepEqual(first, [[0, "n1,r1,r2", 1], [0, "n1,n2,r1", 1], [0, "n1,n2,n3", 1], [0, "n2,n3,n4", 1]]);
  assert.deepEqual(run(), first);
});

test("replacing an entry frees its own space first, and a snapshot keeps its lineage", () => {
  const small = open(limited(300));
  const db = raw();
  addLineage(db, "l1");
  putChain(small, "r1", bytes(100 - SEAL));
  clock += 1;
  putSnapshot(small, "l1", 1, bytes(200 - SEAL));
  clock += 1;
  putChain(small, "r1", bytes(90 - SEAL));
  assert.deepEqual([rows(db).chains, rows(db).snapshots, totalOf(db)], [["r1"], ["l1/1"], 290]);
  clock += 1;
  assert.equal(putSnapshot(small, "l1", 1, bytes(300 - SEAL)), true);
  assert.deepEqual([rows(db).chains, rows(db).snapshots, totalOf(db)], [[], ["l1/1"], 300]);
  assert.equal(putSnapshot(small, "l1", 2, bytes(300 - SEAL)), true, "also if all its other snapshots had to go");
  assert.deepEqual(rows(db).snapshots, ["l1/2"]);
  assertCounted(db);
});

test("a write that fails brings back everything that was deleted for it", () => {
  const small = open(limited(300));
  const db = raw();
  putChain(small, "r1", bytes(150 - SEAL));
  putSignature(small, 1, bytes(150 - SEAL));
  const before = JSON.stringify([rows(db), totalOf(db)]);
  assert.throws(() => small.put("signature_sidecar", signatureKey({ block_position: 1 }), { blob_digest: "invalid", rejected: 0 }, bytes(300 - SEAL)), /CHECK/);
  class Broken extends SecretStore {
    override seal(): Buffer {
      throw new Error("synthetic");
    }
  }
  assert.throws(() => putChain(open(limited(300), new Broken(main, config.keyFile)), "r1", bytes(300 - SEAL)), /synthetic/);
  assert.equal(JSON.stringify([rows(db), totalOf(db)]), before);
  assert.equal(readChain(small, "r1"), "a".repeat(150 - SEAL));
});

test("an entry expires a while after its last use, and each use extends that under the authentication", () => {
  const db = raw();
  const expiry = () => Number(db.prepare("SELECT expires_at FROM response_chains").get()?.expires_at) - clock;
  putChain(store, "r1");
  assert.equal(expiry(), 7 * DAY);
  clock += 7 * DAY - 1;
  assert.equal(readChain(store, "r1"), PLAIN);
  assert.equal(expiry(), 7 * DAY);
  assert.equal(readChain(store, "r1"), PLAIN, "it was sealed again with the new expiry");
  clock += HOUR / 2;
  assert.equal(readChain(store, "r1"), PLAIN);
  assert.equal(expiry(), 7 * DAY - HOUR / 2, "small steps are not worth a rewrite");
  assert.equal(db.prepare("SELECT last_used_at FROM response_chains").get()?.last_used_at, clock, "but they count for the order");
  clock += 7 * DAY - HOUR / 2;
  assert.equal(readChain(store, "r1"), undefined, "it ends at that moment, also before it is deleted");
  assert.equal(rows(db).chains.length, 1);
  assertCounted(db);
});

test("a shorter period applies from the next use on, and a use of a snapshot keeps its lineage alive", () => {
  const db = raw();
  addLineage(db, "l1");
  putChain(store, "r1");
  putSnapshot(store, "l1", 1);
  const brief = open(limited(config.context.maxBytes, DAY));
  assert.equal(readChain(brief, "r1"), PLAIN);
  assert.equal(Number(db.prepare("SELECT expires_at FROM response_chains").get()?.expires_at), clock + DAY);
  clock += 6 * DAY;
  assert.ok(store.get("prefix_snapshots", { lineage_id: "l1", turn_seq: 1 }));
  assert.equal(prune(db, clock).entries, 1);
  clock += 6 * DAY;
  assert.equal(prune(db, clock).entries, 0);
  assert.ok(store.get("prefix_snapshots", { lineage_id: "l1", turn_seq: 1 }));
});

test("the cleanup deletes what has expired, then what is over the quota, in steps with short locks", () => {
  const db = raw();
  addLineage(db, "l1");
  for (let i = 0; i < 450; i++) db.prepare("INSERT INTO response_chains (key_id, route_id, response_id, turn_count, size_bytes, created_at, last_used_at, expires_at, payload_enc) VALUES ('k', 'r', ?, 1, 40, 1, 1, ?, ?)").run(`old-${i}`, clock, Buffer.concat([Buffer.from([1]), Buffer.alloc(39)]));
  db.exec(`UPDATE prefix_lineages SET expires_at = ${clock}`);
  db.prepare("INSERT INTO response_chains (key_id, route_id, response_id, turn_count, size_bytes, created_at, last_used_at, expires_at, payload_enc) VALUES ('k', 'r', 'later', 1, 40, 1, 1, ?, ?)").run(clock + 1, Buffer.concat([Buffer.from([1]), Buffer.alloc(39)]));
  const steps = pruning(db, { until: clock, maxBytes: Infinity });
  steps.next();
  const left = rows(db).chains.length;
  assert.ok(left > 1 && left < 451, `${left} are left after one step`);
  assert.equal(db.isTransaction, false, "others can write between two steps");
  assertCounted(db);
  let result = steps.next();
  while (!result.done) result = steps.next();
  assert.deepEqual(result.value, { entries: 451, bytes: 450 * 40 });
  assert.deepEqual(rows(db).chains, ["later"]);
  assert.deepEqual({ ...prune(db, clock, 39), steps: 0 }, { entries: 1, bytes: 40, steps: 0 }, "after the quota was lowered");
  assert.equal(totalOf(db), 0);
});

test("one step also ends early if the entries are large", () => {
  const db = raw();
  for (const id of ["r1", "r2", "r3"]) putChain(store, id, bytes(16 * 1024 * 1024));
  const steps = pruning(db, { until: Infinity, maxBytes: Infinity });
  steps.next();
  assert.equal(rows(db).chains.length, 2);
});

test("purging works without the key, gives the space back, and ends the need for the old key", () => {
  putChain(store, "r1", bytes(2_000_000));
  clock += 8 * DAY;
  putSignature(store, 1);
  rmSync(config.keyFile);
  const size = contextStats(config, clock)!.fileBytes;
  assert.deepEqual(purgeContext(config, clock), { entries: 1, bytes: 2_000_000 + SEAL });
  assert.ok(contextStats(config, clock)!.fileBytes < size / 4);
  assert.deepEqual(purgeContext(config, clock), { entries: 0, bytes: 0 });
  assert.deepEqual(purgeContext(config, Infinity), { entries: 1, bytes: PLAIN.length + SEAL });
  assert.equal(existsSync(config.keyFile), false);
  assert.deepEqual([contextStats(config)?.key, holdsContext(config)], ["unused", false]);
  assert.equal(putChain(store, "new"), true);
  assert.equal(readChain(store, "new"), PLAIN);
});

test("statistics count without decrypting, and change nothing", () => {
  const db = raw();
  addLineage(db, "l1");
  putSnapshot(store, "l1", 1);
  putSnapshot(store, "l1", 2);
  putSignature(store, 1);
  clock += 8 * DAY;
  putChain(store, "r1");
  const total = 4 * (PLAIN.length + SEAL);
  const stats = contextStats(config, clock)!;
  assert.deepEqual({ ...stats, fileBytes: 0 }, { payloadBytes: total, fileBytes: 0, rows: { signature_sidecar: 1, response_chains: 1, prefix_snapshots: 2, prefix_lineages: 1, ccr_entries: 0 }, expired: 4, key: "ready" });
  assert.ok(stats.fileBytes >= total);
  assert.deepEqual([totalOf(db), rows(db).signatures.length], [total, 1]);
});

test("a look at an entry is no use of it: neither the entry nor its lineage changes, and no file is made", () => {
  assert.equal(store.peek("response_chains", chainKey("r1")), null);
  assert.equal(existsSync(config.context.path), false);
  const db = raw();
  addLineage(db, "l1");
  putChain(store, "r1");
  putSignature(store, 1);
  putSnapshot(store, "l1", 1);
  const everything = () => JSON.stringify(["response_chains", "signature_sidecar", "prefix_snapshots", "prefix_lineages", "ccr_entries", "context_meta"].map((table) => db.prepare(`SELECT * FROM ${table}`).all()));
  const before = everything();
  clock += 3 * DAY;
  assert.deepEqual(store.peek("response_chains", chainKey("r1")), { fields: { parent_response_id: null, turn_count: 1 }, payload: Buffer.from(PLAIN) });
  assert.deepEqual(store.peek("signature_sidecar", signatureKey({ block_position: 1 })), { fields: { blob_digest: DIGEST, rejected: 0 }, payload: Buffer.from(PLAIN) });
  assert.equal(store.peek("prefix_snapshots", { lineage_id: "l1", turn_seq: 1 })?.payload.toString(), PLAIN);
  assert.equal(store.peek("response_chains", chainKey("r1", { key_id: "key-2" })), null);
  assert.equal(everything(), before);
  putChain(store, "r2");
  assert.ok(store.peek("response_chains", chainKey("r2")), "it sees what was stored since");
  db.exec("UPDATE response_chains SET expires_at = expires_at + 1 WHERE response_id = 'r2'");
  assert.throws(() => store.peek("response_chains", chainKey("r2")), code("context_unavailable"), "what was altered is refused here too");
  assert.ok(store.peek("response_chains", chainKey("r1")), "and the next look works");
  clock += 5 * DAY;
  assert.equal(store.peek("response_chains", chainKey("r1")), null, "it has expired");
  store.close();
  assert.throws(() => store.peek("response_chains", chainKey("r2")), code("context_unavailable"));
});

test("a look with a ceiling finds out the size without reading or decrypting what is larger", (t) => {
  const db = raw();
  addLineage(db, "l1");
  for (const put of [() => putChain(store, "r1", bytes(1_000)), () => putSignature(store, 1, bytes(1_000)), () => putSnapshot(store, "l1", 1, bytes(1_000))]) assert.equal(put(), true);
  const looks = [
    (max?: number) => store.peek("response_chains", chainKey("r1"), max),
    (max?: number) => store.peek("signature_sidecar", signatureKey({ block_position: 1 }), max),
    (max?: number) => store.peek("prefix_snapshots", { lineage_id: "l1", turn_seq: 1 }, max),
  ];
  for (const look of looks) for (const max of [1_000, 1_001, undefined]) assert.equal(look(max)?.payload.length, 1_000);
  const opened = t.mock.method(SecretStore.prototype, "openBytes");
  const prepared = t.mock.method(DatabaseSync.prototype, "prepare");
  for (const look of looks) for (const max of [1, 999]) assert.throws(() => look(max), code("context_too_large"));
  const asked = prepared.mock.calls.map(({ arguments: [sql] }) => String(sql));
  assert.equal(asked.length, 6);
  for (const sql of asked) assert.equal(sql.replace("length(payload_enc)", "").includes("payload_enc"), false, sql);
  assert.equal(opened.mock.callCount(), 0);
  assert.equal(store.peek("response_chains", chainKey("r9"), 1), null, "what is not there is not too large");
  clock += 8 * DAY;
  assert.equal(store.peek("response_chains", chainKey("r1"), 1), null, "nor what has expired");
});

test("a look works while another connection holds the lock for writing", () => {
  putChain(store, "r1");
  const db = raw();
  db.exec("BEGIN IMMEDIATE");
  const started = performance.now();
  assert.equal(store.peek("response_chains", chainKey("r1"))?.payload.toString(), PLAIN);
  assert.ok(performance.now() - started < 2_000);
  db.exec("ROLLBACK");
});

test("a closed store stays closed, and closing twice is harmless", () => {
  putChain(store, "r1");
  store.close();
  store.close();
  assert.throws(() => readChain(store, "r1"), code("context_unavailable"));
  assert.throws(() => putChain(store, "r2"), code("context_unavailable"));
});

test("a file that is not a store does not become one through an entry", () => {
  const other = new DatabaseSync(config.context.path);
  other.exec("CREATE TABLE notes (x)");
  other.close();
  const before = readFileSync(config.context.path);
  assert.throws(() => putChain(store, "r1"), /not a ting-router context store/);
  assert.throws(() => readChain(store, "r1"), /not a ting-router context store/);
  assert.deepEqual(readFileSync(config.context.path), before);
  assert.throws(() => secretsOf().seal("credential", "c"), code("secret_key_missing"), "nobody knows whether it needs the missing key");
  assert.equal(existsSync(config.keyFile), false);
});

const PLACE = ["block_position", "block_prefix_hash", "turn_hash"];
const scopeOf = (over: Partial<IssuerScope> = {}) => Object.fromEntries(Object.entries(signatureKey(over)).filter(([name]) => !PLACE.includes(name))) as unknown as IssuerScope;
const OTHER = "f".repeat(64);

test("the list of one issuer and session has the newest entries first, no payload, and nothing of anybody else", () => {
  assert.deepEqual(store.issued(scopeOf(), 10), []);
  assert.equal(existsSync(config.context.path), false, "asking makes no file");
  for (const position of [3, 1, 2]) putSignature(store, position);
  const names = Object.keys(scopeOf()) as (keyof IssuerScope)[];
  assert.equal(names.length, 8);
  for (const name of names) store.put("signature_sidecar", signatureKey({ block_position: 9, [name]: "other" }), { blob_digest: DIGEST, rejected: 0 }, Buffer.from(PLAIN));
  const before = JSON.stringify(raw().prepare("SELECT * FROM signature_sidecar").all());
  const entry = (position: number) => ({ block_position: position, block_prefix_hash: "prefix-1", turn_hash: "turn-1", blob_digest: DIGEST, rejected: 0, size_bytes: PLAIN.length + SEAL });
  assert.deepEqual(store.issued(scopeOf(), 10).map((row) => ({ ...row })), [entry(2), entry(1), entry(3)]);
  assert.deepEqual(store.issued(scopeOf(), 2).map(({ block_position }) => block_position), [2, 1]);
  for (const name of names) assert.deepEqual(store.issued(scopeOf({ [name]: "other" }), 10).map(({ block_position }) => block_position), [9], name);
  putSignature(store, 3);
  assert.deepEqual(store.issued(scopeOf(), 10).map(({ block_position }) => block_position), [3, 2, 1], "stored anew");
  assert.equal(JSON.parse(before).length, 11);
  clock += 7 * DAY;
  assert.deepEqual(store.issued(scopeOf(), 10), []);
});

test("the list is found through the key, whatever else is stored", () => {
  putSignature(store, 0);
  const db = raw();
  const where = Object.keys(scopeOf()).map((name) => `${name} = ?`).join(" AND ");
  const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT blob_digest FROM signature_sidecar WHERE ${where} AND expires_at > ? ORDER BY +rowid DESC LIMIT ?`).all(...Object.values(scopeOf()).map(String), 0, 1).map(({ detail }) => String(detail));
  assert.match(plan[0]!, /^SEARCH signature_sidecar USING INDEX sqlite_autoindex_signature_sidecar_1 \(key_id=\? AND .* AND protocol=\?\)$/);
});

test("a rejected part stays rejected, also when it is stored again, until another one takes its place", () => {
  store.reject([{ key: signatureKey(), digest: DIGEST }]);
  assert.equal(existsSync(config.context.path), false, "rejecting makes no file");
  for (const position of [0, 1, 2]) putSignature(store, position);
  store.reject([{ key: signatureKey(), digest: DIGEST }, { key: signatureKey({ block_position: 1 }), digest: OTHER }, { key: signatureKey({ block_position: 7 }), digest: DIGEST }]);
  const marks = () => Object.fromEntries(store.issued(scopeOf(), 10).map(({ block_position, rejected }) => [block_position, rejected]));
  assert.deepEqual(marks(), { 0: 1, 1: 0, 2: 0 }, "only the very part");
  assert.equal(putSignature(store, 0), false);
  assert.deepEqual(marks(), { 0: 1, 1: 0, 2: 0 });
  assert.equal(store.get("signature_sidecar", signatureKey())?.fields.rejected, 1);
  assert.equal(store.put("signature_sidecar", signatureKey(), { blob_digest: OTHER, rejected: 0 }, Buffer.from(PLAIN)), true);
  assert.deepEqual(marks(), { 0: 0, 1: 0, 2: 0 });
  assertCounted(raw());
  // It needs no key, because a rejection must not be lost with it.
  const away = at("away.key");
  renameSync(config.keyFile, away);
  assert.deepEqual(store.reject([{ key: signatureKey({ block_position: 2 }), digest: DIGEST }]), [true]);
  assert.equal(marks()[2], 1);
  renameSync(away, config.keyFile);
  raw().exec("UPDATE signature_sidecar SET rejected = 0");
  assert.throws(() => store.get("signature_sidecar", signatureKey({ block_position: 2 })), code("context_unavailable"));
  assert.equal(putSignature(store, 2), false);
  assert.equal(putSignature(store, 1), true, "the others can be stored anew");
  assertCounted(raw());
});

test("the digest and the mark of a part are authenticated with it, and a damaged entry is not replaced", () => {
  const db = raw();
  const part = { key: signatureKey(), digest: DIGEST };
  const read = () => store.get("signature_sidecar", signatureKey());
  const cases: [string, () => void, string][] = [
    ["a rejection that was taken back", () => store.reject([part]), "UPDATE signature_sidecar SET rejected = 0"],
    ["a mark that nobody has made", () => undefined, "UPDATE signature_sidecar SET rejected = 1"],
    ["another digest", () => undefined, `UPDATE signature_sidecar SET blob_digest = '${OTHER}'`],
  ];
  for (const [name, prepare, sql] of cases) {
    db.exec("DELETE FROM signature_sidecar");
    assert.equal(putSignature(store, 0), true);
    prepare();
    assert.ok(read(), "until then it can be read");
    db.exec(sql);
    assert.throws(read, code("context_unavailable"), name);
    // Nobody knows whether it was rejected, so it stays in the way until it expires.
    for (const digest of [DIGEST, OTHER]) assert.equal(store.put("signature_sidecar", signatureKey(), { blob_digest: digest, rejected: 0 }, Buffer.from(PLAIN)), false, name);
  }
  assertCounted(db);
});

test("a rejection reaches its entry although the digest in the index was changed", () => {
  const db = raw();
  putSignature(store, 0);
  db.exec(`UPDATE signature_sidecar SET blob_digest = '${OTHER}'`);
  store.reject([{ key: signatureKey(), digest: DIGEST }]);
  db.exec(`UPDATE signature_sidecar SET blob_digest = '${DIGEST}', rejected = 0`);
  assert.throws(() => store.get("signature_sidecar", signatureKey()), code("context_unavailable"));
  assertCounted(db);
});

test("a rejection says which parts it has marked, and removes their payloads", () => {
  const part = (position: number, digest = DIGEST) => ({ key: signatureKey({ block_position: position }), digest });
  assert.deepEqual(store.reject([part(0)]), [false], "there is no store");
  for (const position of [0, 1]) putSignature(store, position);
  assert.deepEqual(store.reject([part(0), part(1, OTHER), part(2)]), [true, false, false]);
  assert.deepEqual(store.get("signature_sidecar", signatureKey()), { fields: { blob_digest: DIGEST, rejected: 1 }, payload: Buffer.alloc(1) });
  assert.equal(store.get("signature_sidecar", signatureKey({ block_position: 1 }))?.payload.toString(), PLAIN);
  assert.deepEqual(store.reject([part(0)]), [true], "again");
  assertCounted(raw());
});

test("of a list, only entries that are still there, unchanged and not rejected are verified, and that is no use of them", () => {
  assert.deepEqual(store.verified(scopeOf(), []), []);
  assert.equal(existsSync(config.context.path), false, "asking makes no file");
  const db = raw();
  const positions = (entries: { block_position: number }[]) => entries.map(({ block_position }) => block_position);
  for (const position of [0, 1, 2, 3, 4, 5, 6]) putSignature(store, position);
  const list = store.issued(scopeOf(), 10);
  const before = JSON.stringify(db.prepare("SELECT * FROM signature_sidecar").all());
  assert.deepEqual(positions(store.verified(scopeOf(), list)), [6, 5, 4, 3, 2, 1, 0]);
  assert.deepEqual(store.verified(scopeOf({ session_digest: "other" }), list), []);
  assert.equal(JSON.stringify(db.prepare("SELECT * FROM signature_sidecar").all()), before);
  const sealed = "CAST(substr(payload_enc, 1, 21) || zeroblob(16) || substr(payload_enc, 38) AS BLOB)";
  db.exec(`
    DELETE FROM signature_sidecar WHERE block_position = 0;
    UPDATE signature_sidecar SET payload_enc = ${sealed} WHERE block_position = 1;
    UPDATE signature_sidecar SET rejected = 1 WHERE block_position = 2;
    UPDATE signature_sidecar SET blob_digest = '${OTHER}' WHERE block_position = 3;
    UPDATE signature_sidecar SET payload_enc = (SELECT payload_enc FROM signature_sidecar WHERE block_position = 6) WHERE block_position = 4;
  `);
  store.reject([{ key: signatureKey({ block_position: 5 }), digest: DIGEST }]);
  // By the list as it was, and as it is now.
  assert.deepEqual([positions(store.verified(scopeOf(), list)), positions(store.verified(scopeOf(), store.issued(scopeOf(), 10)))], [[6], [6]]);
  const away = at("away.key");
  renameSync(config.keyFile, away);
  assert.deepEqual(store.verified(scopeOf(), list), [], "without the key nothing is proven");
  renameSync(away, config.keyFile);
  assert.deepEqual(positions(store.verified(scopeOf(), list)), [6]);
  clock += 7 * DAY;
  assert.deepEqual(store.verified(scopeOf(), list), [], "nor what has expired");
  store.close();
  assert.throws(() => store.verified(scopeOf(), list), code("context_unavailable"));
});

test("an entry that has another size than in the list is not verified, because nobody has reserved for it", () => {
  putSignature(store, 0);
  const list = store.issued(scopeOf(), 10);
  assert.equal(store.put("signature_sidecar", signatureKey(), { blob_digest: DIGEST, rejected: 0 }, bytes(1_000)), true);
  assert.deepEqual(store.verified(scopeOf(), list), []);
  assert.equal(store.verified(scopeOf(), store.issued(scopeOf(), 10)).length, 1);
});

test("ccr_entries round-trips encrypted, isolates by key_id, refreshes identical content, and refuses conflicting content", () => {
  const hash = "c".repeat(64);
  assert.equal(putCcr(store, hash, "original content A", "key-1"), true);
  assert.equal(putCcr(store, hash, "original content B", "key-2"), true, "same hash under another API key is independent");
  const db = raw();
  assert.equal(rows(db).ccr.length, 2);
  assertCounted(db);

  // Restart recovery and zero plaintext on disk.
  store.close();
  for (const name of readdirSync(dir.path)) {
    assert.equal(readFileSync(at(name)).includes("original content A"), false, name);
    assert.equal(readFileSync(at(name)).includes("original content B"), false, name);
  }
  store = open();
  assert.equal(store.get("ccr_entries", ccrKey(hash, "key-1"))?.payload.toString(), "original content A");
  assert.equal(store.get("ccr_entries", ccrKey(hash, "key-2"))?.payload.toString(), "original content B");
  assert.equal(store.get("ccr_entries", ccrKey(hash, "key-3")), null);

  // Same content refreshes last_used_at and expires_at without duplicating or changing size.
  const beforeRow = db.prepare("SELECT last_used_at, expires_at FROM ccr_entries WHERE key_id = 'key-1' AND ccr_hash = ?").get(hash)!;
  clock += 2 * DAY;
  assert.equal(putCcr(store, hash, "original content A", "key-1"), true);
  const refreshedRow = db.prepare("SELECT last_used_at, expires_at FROM ccr_entries WHERE key_id = 'key-1' AND ccr_hash = ?").get(hash)!;
  assert.equal(Number(refreshedRow.last_used_at), clock);
  assert.ok(Number(refreshedRow.expires_at) > Number(beforeRow.expires_at));

  // Different content under an existing live hash is refused without modifying or evicting anything.
  const snapshotBefore = JSON.stringify(db.prepare("SELECT * FROM ccr_entries WHERE key_id = 'key-1'").all());
  clock += 1;
  assert.equal(putCcr(store, hash, "conflicting content", "key-1"), false);
  assert.equal(JSON.stringify(db.prepare("SELECT * FROM ccr_entries WHERE key_id = 'key-1'").all()), snapshotBefore);
  assert.equal(store.peek("ccr_entries", ccrKey(hash, "key-1"))?.payload.toString(), "original content A");

  // Once expired, a new value can be stored under that hash.
  clock += 8 * DAY;
  assert.equal(store.peek("ccr_entries", ccrKey(hash, "key-1")), null);
  assert.equal(putCcr(store, hash, "replacement after expiry", "key-1"), true);
  assert.equal(store.get("ccr_entries", ccrKey(hash, "key-1"))?.payload.toString(), "replacement after expiry");
  assertCounted(db);
});

test("ccr_entries rejects tampered rows and refuses overwriting a damaged live entry", () => {
  const hash1 = "1".repeat(64);
  const hash2 = "2".repeat(64);
  const db = raw();
  const reset = () => {
    db.exec("DELETE FROM ccr_entries; DELETE FROM response_chains");
    assert.equal(putCcr(store, hash1, "first", "key-1"), true);
    assert.equal(putCcr(store, hash2, "second", "key-1"), true);
    assert.equal(putChain(store, "r1", "chain"), true);
  };
  const cases: [string, string, () => unknown][] = [
    ["swapped key_id", `UPDATE ccr_entries SET key_id = 'key-2' WHERE ccr_hash = '${hash1}'`, () => store.get("ccr_entries", ccrKey(hash1, "key-2"))],
    ["swapped hash", `UPDATE ccr_entries SET ccr_hash = '${"3".repeat(64)}' WHERE ccr_hash = '${hash1}'`, () => store.get("ccr_entries", ccrKey("3".repeat(64), "key-1"))],
    ["altered expiry", `UPDATE ccr_entries SET expires_at = expires_at + 1 WHERE ccr_hash = '${hash1}'`, () => store.get("ccr_entries", ccrKey(hash1, "key-1"))],
    ["transplanted payload", `UPDATE ccr_entries SET payload_enc = (SELECT payload_enc FROM response_chains WHERE response_id = 'r1') WHERE ccr_hash = '${hash1}'`, () => store.get("ccr_entries", ccrKey(hash1, "key-1"))],
  ];
  for (const [name, sql, read] of cases) {
    reset();
    db.exec(sql);
    assert.throws(read, code("context_unavailable"), name);
  }
  reset();
  const sealed = Buffer.from(db.prepare("SELECT payload_enc FROM ccr_entries WHERE ccr_hash = ?").get(hash1)!.payload_enc as Uint8Array);
  sealed[25]! ^= 1;
  db.prepare("UPDATE ccr_entries SET payload_enc = ? WHERE ccr_hash = ?").run(sealed, hash1);
  assert.throws(() => store.get("ccr_entries", ccrKey(hash1, "key-1")), code("context_unavailable"));
  assert.equal(putCcr(store, hash1, "first", "key-1"), false, "damaged live row is never overwritten");
  assert.equal(putCcr(store, hash1, "other", "key-1"), false, "damaged live row is never overwritten");
  assert.equal(store.get("ccr_entries", ccrKey(hash2, "key-1"))?.payload.toString(), "second");
});

test("ccr_entries participates in quota eviction, key mismatch fail-closed, pruning, and refreshCcr", () => {
  const hash1 = "a".repeat(64);
  const hash2 = "b".repeat(64);
  const db = raw();
  // Quota eviction across tables.
  const small = open(limited(300));
  assert.equal(putCcr(small, hash1, bytes(100 - SEAL)), true);
  clock += 1;
  assert.equal(putChain(small, "r1", bytes(100 - SEAL)), true);
  clock += 1;
  assert.equal(putCcr(small, hash2, bytes(100 - SEAL)), true);
  clock += 1;
  assert.equal(putChain(small, "r2", bytes(100 - SEAL)), true);
  assert.deepEqual(rows(db).ccr, [`key-1/${hash2}`]);
  assert.equal(totalOf(db), 300);

  // refreshCcr extends expiry cleanly and skips missing/expired hashes.
  const beforeExp = Number(db.prepare("SELECT expires_at FROM ccr_entries WHERE ccr_hash = ?").get(hash2)!.expires_at);
  clock += 4 * DAY;
  const refreshed = small.refreshCcr("key-1", [hash1, hash2, hash2], beforeExp + 10 * DAY);
  assert.equal(refreshed, 1);
  const afterExp = Number(db.prepare("SELECT expires_at FROM ccr_entries WHERE ccr_hash = ?").get(hash2)!.expires_at);
  assert.equal(afterExp, beforeExp + 10 * DAY);
  assert.equal(small.peek("ccr_entries", ccrKey(hash2))?.payload.length, 100 - SEAL);

  // Key mismatch fails closed on put and get.
  const away = at("away.key");
  renameSync(config.keyFile, away);
  assert.throws(() => putCcr(small, "d".repeat(64), "x"), code("context_key_missing"));
  assert.throws(() => small.get("ccr_entries", ccrKey(hash2)), code("context_unavailable"));
  renameSync(away, config.keyFile);

  // Stats include ccr_entries.
  assert.equal(contextStats(config, clock)?.rows.ccr_entries, 1);
  assertCounted(db);
});

test("commitPrefix probes key state without encrypting the payload redundantly", (t) => {
  const sealSpy = t.mock.method(SecretStore.prototype, "seal");
  const prefixScope = {
    keyId: "key-1",
    comboId: "combo-1",
    sessionDigest: "a".repeat(64),
    modifierRevision: "prof@1",
    cacheAffinityHash: "b".repeat(64),
  };
  const prefixHash = "c".repeat(64);
  const payload = Buffer.from(JSON.stringify({
    v: 1,
    protocol: "anthropic-messages",
    scope: prefixScope,
    prefixHash,
    forwardedCount: 1,
    items: ['{"role":"user","content":"hi"}'],
    ccrHashes: [],
  }));
  const input = {
    scope: prefixScope,
    baseLineageId: null,
    basePrefixHash: null,
    prefixHash,
    itemCount: 1,
    forwardedCount: 1,
    ccrHashes: [] as string[],
    payload,
    maxLineagesPerScope: 32,
    maxSnapshotsPerLineage: 8,
  };

  // Fresh commit seals exactly once (no throwaway probe seal).
  const first = store.commitPrefix(input);
  assert.equal(first.committed, true);
  assert.equal(sealSpy.mock.callCount(), 1, "fresh commitPrefix must seal payload exactly once");

  // Deduplicated commit within REFRESH_MS seals zero times.
  sealSpy.mock.resetCalls();
  const dup = store.commitPrefix(input);
  assert.equal(dup.committed, true);
  assert.equal(dup.deduplicated, true);
  assert.equal(sealSpy.mock.callCount(), 0, "deduplicated commitPrefix within refresh window must not seal");

  // Missing key fails closed without calling seal().
  const away = at("away.key");
  renameSync(config.keyFile, away);
  sealSpy.mock.resetCalls();
  assert.throws(() => store.commitPrefix({ ...input, prefixHash: "d".repeat(64) }), code("context_key_missing"));
  assert.equal(sealSpy.mock.callCount(), 0);
  renameSync(away, config.keyFile);

  // Mismatched key fails closed without calling seal().
  const otherDb = openDatabase(at("other.db"));
  const origKey = readFileSync(config.keyFile);
  rmSync(config.keyFile);
  new SecretStore(otherDb, config.keyFile).seal("x", "c");
  otherDb.close();
  sealSpy.mock.resetCalls();
  assert.throws(() => store.commitPrefix({ ...input, prefixHash: "e".repeat(64) }), code("context_key_mismatch"));
  assert.equal(sealSpy.mock.callCount(), 0);
  writeFileSync(config.keyFile, origKey, { mode: 0o600 });
});
