import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import type { Config } from "../../server/config.ts";
import { CONTEXT_ID, holdsContext, openContext, openContextReader } from "../../server/context-format.ts";
import { APPLICATION_ID, openDatabase } from "../../server/database.ts";
import { HISTORY_ID, openHistory } from "../../server/history/format.ts";
import { configIn, totalOf } from "../support/context.ts";
import { tempDir } from "../support/temp.ts";

let dir: ReturnType<typeof tempDir>;
let config: Config;
const umask = process.umask();

beforeEach(() => {
  dir = tempDir();
  config = configIn(dir.path);
});
afterEach(() => {
  process.umask(umask);
  dir.remove();
});

const at = (...names: string[]) => join(dir.path, ...names);
const using = (path: string): Config => ({ ...config, context: { ...config.context, path } });
const mode = (path: string) => statSync(path).mode & 0o777;
/** Everything in the directory that an accidental change would show. */
const state = (directory = dir.path): unknown[] =>
  readdirSync(directory).sort().map((name) => {
    const path = join(directory, name);
    const stat = lstatSync(path);
    return [name, stat.mode, stat.mtimeMs, stat.ino, stat.size, stat.isFile() ? readFileSync(path, "base64") : stat.isDirectory() ? state(path) : null];
  });
const raw = (path: string, sql: string) => {
  const db = new DatabaseSync(path);
  db.exec(sql);
  db.close();
};
/** A well-formed payload for the constraints of the schema. Nothing can decrypt it. */
const sealed = (size = 40, key = "00") => `x'01${key.repeat(8)}${"00".repeat(size - 9)}'`;
const HASH = "a".repeat(64);
const lineage = (id: string) => `INSERT INTO prefix_lineages (lineage_id, key_id, combo_id, session_digest, modifier_revision, cache_affinity_hash, head_hash, item_count, created_at, last_used_at, expires_at) VALUES ('${id}', 'k', 'c', 's', 'p@1', 'a', 'h', 1, 1, 1, 9)`;
const snapshot = (id: string, turn: number, size = 40, key = "00") => `INSERT INTO prefix_snapshots (lineage_id, turn_seq, prefix_hash, forwarded_count, size_bytes, last_used_at, expires_at, payload_enc) VALUES ('${id}', ${turn}, 'h', 1, ${size}, 1, 9, ${sealed(size, key)})`;
const signature = (position: number, size = 40, key = "00") => `INSERT INTO signature_sidecar (key_id, combo_id, session_digest, provider_id, credential_fingerprint, issued_endpoint_url, upstream_model, protocol, block_position, block_prefix_hash, turn_hash, blob_digest, rejected, size_bytes, created_at, last_used_at, expires_at, payload_enc)
  VALUES ('k', 'c', 's', 'p', 'f', 'https://api.example.com/v1/messages', 'm', 'anthropic-messages', ${position}, 'h', 't', '${HASH}', 0, ${size}, 1, 1, 9, ${sealed(size, key)})`;
const chain = (id: string, size = 40, key = "00") => `INSERT INTO response_chains (key_id, route_id, response_id, parent_response_id, turn_count, size_bytes, created_at, last_used_at, expires_at, payload_enc) VALUES ('k', 'r', '${id}', NULL, 1, ${size}, 1, 1, 9, ${sealed(size, key)})`;

test("a new store is a private file of its own kind, in WAL mode, whatever the umask", () => {
  process.umask(0);
  const path = at("new", "nested", "context.db");
  const db = openContext(using(path));
  try {
    db.exec(chain("r1"));
    assert.deepEqual([path, `${path}-wal`, `${path}-shm`].map(mode), [0o600, 0o600, 0o600]);
    assert.deepEqual([at("new"), at("new", "nested")].map(mode), [0o700, 0o700]);
    assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
    assert.equal(db.prepare("PRAGMA application_id").get()?.application_id, CONTEXT_ID);
    assert.equal(new Set([CONTEXT_ID, APPLICATION_ID, HISTORY_ID]).size, 3);
    assert.deepEqual({ ...db.prepare("SELECT schema_version, total_bytes FROM context_meta").get() }, { schema_version: Number(db.prepare("PRAGMA user_version").get()?.user_version), total_bytes: 40 });
  } finally {
    db.close();
  }
  assert.deepEqual(readdirSync(dir.path), ["new"], "nothing else is made");
});

test("an existing store whose files others could read becomes private again", () => {
  process.umask(0);
  const first = openContext(config);
  first.exec(chain("r1"));
  const files = ["context.db", "context.db-wal", "context.db-shm"].map((name) => at(name));
  for (const file of files) chmodSync(file, 0o644);
  const second = openContext(config);
  assert.deepEqual(files.map(mode), [0o600, 0o600, 0o600]);
  second.close();
  first.close();
});

test("the schema has the tables, the keys per block, and an index for every order of deletion", () => {
  const db = openContext(config);
  try {
    const tables = db.prepare("SELECT name, strict FROM pragma_table_list WHERE schema = 'main' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    assert.deepEqual(tables.map((row) => [row.name, row.strict]), ["context_meta", "prefix_lineages", "prefix_snapshots", "response_chains", "signature_sidecar"].map((name) => [name, 1]));
    const key = (table: string) => db.prepare("SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk").all(table).map(({ name }) => name);
    assert.deepEqual(key("signature_sidecar"), ["key_id", "combo_id", "session_digest", "provider_id", "credential_fingerprint", "issued_endpoint_url", "upstream_model", "protocol", "block_position", "block_prefix_hash", "turn_hash"]);
    assert.deepEqual(key("response_chains"), ["key_id", "route_id", "response_id"]);
    assert.deepEqual([key("prefix_lineages"), key("prefix_snapshots")], [["lineage_id"], ["lineage_id", "turn_seq"]]);
    const plan = (sql: string) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(({ detail }) => String(detail)).join("; ");
    for (const table of ["signature_sidecar", "response_chains", "prefix_snapshots"]) {
      const oldest = plan(`SELECT rowid, size_bytes FROM ${table} ORDER BY last_used_at, rowid LIMIT 1`);
      assert.match(oldest, /USING INDEX \w+_by_use/);
      assert.doesNotMatch(oldest, /TEMP B-TREE/);
    }
    for (const table of ["signature_sidecar", "response_chains", "prefix_snapshots", "prefix_lineages"]) {
      const expired = plan(`SELECT rowid FROM ${table} WHERE expires_at <= 5 ORDER BY expires_at, rowid LIMIT 1`);
      assert.match(expired, /SEARCH .* INDEX \w+_by_expiry/);
      assert.doesNotMatch(expired, /TEMP B-TREE/);
    }
    assert.match(plan("SELECT lineage_id FROM prefix_lineages WHERE key_id = 'k' AND combo_id = 'c' AND session_digest = 's' AND modifier_revision = 'p@1' ORDER BY last_used_at"), /INDEX prefix_lineages_by_scope/);
  } finally {
    db.close();
  }
});

test("the byte count follows every insert, change, delete and cascade, and a transaction that fails changes nothing", () => {
  const db = openContext(config);
  const sizeOf = (id: string) => db.prepare("SELECT size_bytes FROM prefix_lineages WHERE lineage_id = ?").get(id)?.size_bytes;
  try {
    db.exec([lineage("l1"), lineage("l2"), snapshot("l1", 1, 50), snapshot("l1", 2, 60), snapshot("l2", 1, 70), signature(0, 80), signature(1, 90), chain("r1", 100)].join(";"));
    assert.deepEqual([totalOf(db), sizeOf("l1"), sizeOf("l2")], [450, 110, 70]);
    db.exec(`UPDATE response_chains SET size_bytes = 130, payload_enc = ${sealed(130)}`);
    assert.equal(totalOf(db), 480);
    db.exec("UPDATE signature_sidecar SET rejected = 1, last_used_at = 5");
    assert.equal(totalOf(db), 480);
    assert.throws(() => db.exec(`BEGIN; ${chain("r2")}; ${chain("r1")}; COMMIT`), /UNIQUE/);
    db.exec("ROLLBACK");
    assert.equal(totalOf(db), 480);
    db.exec("DELETE FROM prefix_lineages WHERE lineage_id = 'l1'");
    assert.equal(totalOf(db), 370, "the snapshots went with their lineage");
    db.exec("DELETE FROM prefix_lineages; DELETE FROM signature_sidecar; DELETE FROM response_chains");
    assert.deepEqual({ ...db.prepare("SELECT total_bytes, secret_key_id FROM context_meta").get() }, { total_bytes: 0, secret_key_id: null });
  } finally {
    db.close();
  }
});

test("the schema refuses wrong sizes, plain payloads, entries of a second key, and references to nothing", () => {
  const db = openContext(config);
  try {
    assert.throws(() => db.exec(chain("r1").replace("NULL, 1, 40", "NULL, 1, 39")), /CHECK/);
    assert.throws(() => db.exec(chain("r1").replace("x'01", "x'7b")), /CHECK/);
    assert.throws(() => db.exec(signature(0).replace(HASH, "A".repeat(64))), /CHECK/);
    assert.throws(() => db.exec(signature(0).replace("'s', 'p'", "'', 'p'")), /CHECK/, "a block without a session is never stored");
    assert.throws(() => db.exec(snapshot("none", 1)), /FOREIGN KEY/);
    assert.equal(holdsContext(config), false);
    db.exec(chain("r1", 40, "ab"));
    assert.equal(db.prepare("SELECT secret_key_id FROM context_meta").get()?.secret_key_id, "ab".repeat(8));
    assert.throws(() => db.exec(chain("r2", 40, "cd")), /another key/);
    assert.throws(() => db.exec(`UPDATE response_chains SET payload_enc = ${sealed(40, "cd")}`), /another key/);
    assert.throws(() => db.exec("INSERT INTO context_meta VALUES (2, 1, 0, NULL)"), /CHECK/);
    assert.equal(holdsContext(config), true);
    db.exec("DELETE FROM response_chains");
    db.exec(chain("r2", 40, "cd"));
  } finally {
    db.close();
  }
});

/** Fails unless the database is locked for other processes. */
const assertLocked = (path: string) =>
  assert.equal(
    execFileSync(process.execPath, ["-e", `const db = new (require("node:sqlite").DatabaseSync)(process.argv[1], { timeout: 0 }); try { db.exec("BEGIN IMMEDIATE"); console.log("free"); } catch (error) { console.log(error.message); }`, path], { encoding: "utf8" }).trim(),
    "database is locked",
  );

test("the store is never one of the other files, by whatever name, and leaves them and their locks alone", () => {
  openDatabase(at("ting.db")).close();
  openHistory(at("history.db")).close();
  writeFileSync(at("provider.key"), "synthetic key", { mode: 0o600 });
  mkdirSync(at("links"));
  symlinkSync(dir.path, at("links", "same"));
  symlinkSync(at("links", "nothing"), at("links", "dangling"));
  const names = ["ting.db", "history.db", "provider.key"];
  for (const name of names) {
    symlinkSync(at(name), at("links", `soft-${name}`));
    linkSync(at(name), at("links", `hard-${name}`));
  }
  const paths = [
    ...names.flatMap((name) => [at(name), at("links", "..", name), at("links", "same", name), at("links", `soft-${name}`), at("links", `hard-${name}`)]),
    ...["ting.db-wal", "ting.db-shm", "ting.db-journal", "history.db-wal", "provider.key-wal"].map((name) => at(name)), at("links", "dangling"),
  ];
  const refuseAll = () => {
    for (const path of paths) {
      for (const open of [openContext, openContextReader, holdsContext]) assert.throws(() => open(using(path)), /TING_CONTEXT_DB/, `${open.name} ${relative(dir.path, path)}`);
    }
  };
  const before = state();
  refuseAll();
  assert.deepEqual(state(), before);
  // Closing a file drops all locks that this process has on it, unless SQLite itself does it. From here on, the test must not read one either.
  const main = openDatabase(at("ting.db"));
  try {
    main.exec("BEGIN IMMEDIATE");
    refuseAll();
    assertLocked(at("ting.db"));
    main.exec("ROLLBACK");
  } finally {
    main.close();
  }
});

test("a file of another module is refused even before it exists", () => {
  symlinkSync(dir.path, at("same"));
  for (const path of [at("ting.db"), at("same", "ting.db"), at("history.db"), at("provider.key"), at("ting.db-wal")]) assert.throws(() => openContext(using(path)), /TING_CONTEXT_DB/, path);
  assert.throws(() => openContext({ ...using(at("own", "x.db")), historyDir: at("own"), keyFile: at("own", "x.db-wal") }), /TING_CONTEXT_DB/, "nor may its -wal file be one");
  assert.deepEqual(readdirSync(dir.path), ["same"]);
});

test("unrelated files are refused and stay exactly as they are", () => {
  const file = at("other.db");
  const cases: [string, () => void, RegExp][] = [
    ["text", () => writeFileSync(file, "synthetic text ".repeat(100)), /not a ting-router context store/],
    ["short text", () => writeFileSync(file, "x"), /not a ting-router context store/],
    ["another application", () => raw(file, "CREATE TABLE notes (x); INSERT INTO notes VALUES (1)"), /not a ting-router context store/],
    ["another application in WAL mode", () => raw(file, "PRAGMA journal_mode = WAL; CREATE TABLE notes (x)"), /not a ting-router context store/],
    ["an application with an ID", () => raw(file, "PRAGMA application_id = 5; CREATE TABLE context_meta (x)"), /not a ting-router context store/],
    ["a copy of the main database", () => (openDatabase(at("ting.db")).close(), copyFileSync(at("ting.db"), file)), /not a ting-router context store/],
    ["a directory", () => mkdirSync(file), /regular file/],
    ["a link to a store", () => (openContext(using(at("real.db"))).close(), symlinkSync(at("real.db"), file)), /regular file/],
    ["a store with two names", () => (openContext(using(at("real.db"))).close(), linkSync(at("real.db"), file)), /regular file/],
    ["a store with a side file that leads elsewhere", () => (openContext(using(file)).close(), writeFileSync(at("victim"), "synthetic"), symlinkSync(at("victim"), `${file}-wal`)), /regular file/],
  ];
  for (const [name, prepare, expected] of cases) {
    dir.remove();
    mkdirSync(dir.path);
    prepare();
    if (statSync(file).isFile()) chmodSync(file, 0o640);
    const before = state();
    for (const open of [openContext, openContextReader, holdsContext]) assert.throws(() => open(using(file)), expected, `${open.name}: ${name}`);
    assert.deepEqual(state(), before, name);
  }
});

test("a store of a newer release, or with another structure, is refused", () => {
  for (const [sql, expected] of [["PRAGMA user_version = 99", /newer/], ["DROP TABLE response_chains", /does not match/], ["CREATE TRIGGER t AFTER DELETE ON response_chains BEGIN DELETE FROM signature_sidecar; END", /does not match/], ["DELETE FROM context_meta", /context_meta/]] as const) {
    dir.remove();
    openContext(config).close();
    raw(config.context.path, sql);
    for (const open of [openContext, openContextReader]) assert.throws(() => open(config), expected, `${open.name}: ${sql}`);
  }
});

test("reading makes nothing, and an empty file counts as no store", () => {
  const missing = using(at("none", "context.db"));
  assert.deepEqual([openContextReader(missing), holdsContext(missing), existsSync(at("none"))], [null, false, false]);
  writeFileSync(config.context.path, "", { mode: 0o600 });
  assert.deepEqual([openContextReader(config), holdsContext(config), statSync(config.context.path).size], [null, false, 0]);
  openContext(config).close();
  const reader = openContextReader(config)!;
  assert.throws(() => reader.exec(chain("r1")), /readonly/);
  reader.close();
});

test("a second look at the store does not end the lock of the first", () => {
  const db = openContext(config);
  try {
    db.exec(`BEGIN IMMEDIATE; ${chain("r1")}`);
    assert.equal(holdsContext(config), false, "only what was committed counts");
    assertLocked(config.context.path);
    db.exec("COMMIT");
    assert.equal(holdsContext(config), true);
  } finally {
    db.close();
  }
});
