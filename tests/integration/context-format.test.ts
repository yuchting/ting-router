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
import { SecretStore } from "../../server/secret-store.ts";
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
const ccr = (hash = HASH, size = 40, key = "00") => `INSERT INTO ccr_entries (key_id, ccr_hash, combo_id, tool_name, original_tokens, original_item_count, compressed_item_count, size_bytes, created_at, last_used_at, expires_at, payload_enc) VALUES ('k', '${hash}', 'c', 'read_file', 100, 10, 2, ${size}, 1, 1, 9, ${sealed(size, key)})`;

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
    assert.deepEqual(tables.map((row) => [row.name, row.strict]), ["ccr_entries", "context_meta", "prefix_lineages", "prefix_snapshots", "response_chains", "signature_sidecar"].map((name) => [name, 1]));
    const key = (table: string) => db.prepare("SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk").all(table).map(({ name }) => name);
    assert.deepEqual(key("signature_sidecar"), ["key_id", "combo_id", "session_digest", "provider_id", "credential_fingerprint", "issued_endpoint_url", "upstream_model", "protocol", "block_position", "block_prefix_hash", "turn_hash"]);
    assert.deepEqual(key("response_chains"), ["key_id", "route_id", "response_id"]);
    assert.deepEqual(key("ccr_entries"), ["key_id", "ccr_hash"]);
    assert.deepEqual([key("prefix_lineages"), key("prefix_snapshots")], [["lineage_id"], ["lineage_id", "turn_seq"]]);
    const plan = (sql: string) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(({ detail }) => String(detail)).join("; ");
    for (const table of ["signature_sidecar", "response_chains", "prefix_snapshots", "ccr_entries"]) {
      const oldest = plan(`SELECT rowid, size_bytes FROM ${table} ORDER BY last_used_at, rowid LIMIT 1`);
      assert.match(oldest, /USING INDEX \w+_by_use/);
      assert.doesNotMatch(oldest, /TEMP B-TREE/);
    }
    for (const table of ["signature_sidecar", "response_chains", "prefix_snapshots", "prefix_lineages", "ccr_entries"]) {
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
    db.exec([lineage("l1"), lineage("l2"), snapshot("l1", 1, 50), snapshot("l1", 2, 60), snapshot("l2", 1, 70), signature(0, 80), signature(1, 90), chain("r1", 100), ccr(HASH, 110)].join(";"));
    assert.deepEqual([totalOf(db), sizeOf("l1"), sizeOf("l2")], [560, 110, 70]);
    db.exec(`UPDATE response_chains SET size_bytes = 130, payload_enc = ${sealed(130)}`);
    assert.equal(totalOf(db), 590);
    db.exec(`UPDATE ccr_entries SET size_bytes = 120, payload_enc = ${sealed(120)}`);
    assert.equal(totalOf(db), 600);
    db.exec("UPDATE signature_sidecar SET rejected = 1, last_used_at = 5");
    assert.equal(totalOf(db), 600);
    assert.throws(() => db.exec(`BEGIN; ${chain("r2")}; ${chain("r1")}; COMMIT`), /UNIQUE/);
    db.exec("ROLLBACK");
    assert.equal(totalOf(db), 600);
    db.exec("DELETE FROM prefix_lineages WHERE lineage_id = 'l1'");
    assert.equal(totalOf(db), 490, "the snapshots went with their lineage");
    db.exec("DELETE FROM prefix_lineages; DELETE FROM signature_sidecar; DELETE FROM response_chains; DELETE FROM ccr_entries");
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
    assert.throws(() => db.exec(ccr(HASH).replace("'k'", "''")), /CHECK/);
    assert.throws(() => db.exec(ccr(HASH).replace(`'${HASH}'`, "''")), /CHECK/);
    assert.throws(() => db.exec(ccr(HASH).replace("'c'", "''")), /CHECK/);
    assert.throws(() => db.exec(ccr(HASH).replace("100, 10, 2", "-1, 10, 2")), /CHECK/);
    assert.throws(() => db.exec(ccr(HASH).replace("100, 10, 2, 40", "100, 10, 2, 39")), /CHECK/);
    assert.throws(() => db.exec(ccr(HASH).replace("x'01", "x'7b")), /CHECK/);
    assert.equal(holdsContext(config), false);
    db.exec(chain("r1", 40, "ab"));
    assert.equal(db.prepare("SELECT secret_key_id FROM context_meta").get()?.secret_key_id, "ab".repeat(8));
    assert.throws(() => db.exec(chain("r2", 40, "cd")), /another key/);
    assert.throws(() => db.exec(ccr(HASH, 40, "cd")), /another key/);
    assert.throws(() => db.exec(`UPDATE response_chains SET payload_enc = ${sealed(40, "cd")}`), /another key/);
    assert.throws(() => db.exec("INSERT INTO context_meta VALUES (2, 1, 0, NULL)"), /CHECK/);
    assert.equal(holdsContext(config), true);
    db.exec("DELETE FROM response_chains");
    db.exec(chain("r2", 40, "cd"));
    db.exec(ccr(HASH, 40, "cd"));
    assert.throws(() => db.exec(`UPDATE ccr_entries SET payload_enc = ${sealed(40, "ab")}`), /another key/);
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

const V1_TABLES = ["signature_sidecar", "response_chains", "prefix_snapshots"] as const;
const v1SealedWith = (row: "NEW") => `lower(hex(substr(${row}.payload_enc, 2, 8)))`;
const v1Governed = (table: (typeof V1_TABLES)[number]) => `
  CREATE INDEX ${table}_by_use ON ${table} (last_used_at);
  CREATE INDEX ${table}_by_expiry ON ${table} (expires_at);
  ${["INSERT", "UPDATE OF payload_enc"].map((event) => `CREATE TRIGGER ${table}_key_on_${event.slice(0, 6).toLowerCase()} BEFORE ${event} ON ${table}
    WHEN EXISTS (SELECT 1 FROM context_meta WHERE secret_key_id <> ${v1SealedWith("NEW")})
    BEGIN SELECT RAISE(ABORT, 'the context store holds entries of another key'); END;`).join("\n  ")}
  CREATE TRIGGER ${table}_added AFTER INSERT ON ${table} BEGIN
    UPDATE context_meta SET total_bytes = total_bytes + NEW.size_bytes, secret_key_id = ${v1SealedWith("NEW")};
  END;
  CREATE TRIGGER ${table}_changed AFTER UPDATE OF size_bytes ON ${table} BEGIN
    UPDATE context_meta SET total_bytes = total_bytes - OLD.size_bytes + NEW.size_bytes;
  END;
  CREATE TRIGGER ${table}_deleted AFTER DELETE ON ${table} BEGIN
    UPDATE context_meta SET total_bytes = total_bytes - OLD.size_bytes, secret_key_id = CASE WHEN total_bytes > OLD.size_bytes THEN secret_key_id END;
  END;`;
const V1_SCHEMA = `
  CREATE TABLE context_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    schema_version INTEGER NOT NULL,
    total_bytes INTEGER NOT NULL CHECK (total_bytes >= 0),
    secret_key_id TEXT CHECK (length(secret_key_id) = 16),
    CHECK ((total_bytes = 0) = (secret_key_id IS NULL))
  ) STRICT;
  INSERT INTO context_meta VALUES (1, 1, 0, NULL);
  CREATE TABLE prefix_lineages (
    lineage_id TEXT PRIMARY KEY NOT NULL CHECK (lineage_id <> ''),
    key_id TEXT NOT NULL CHECK (key_id <> ''),
    combo_id TEXT NOT NULL CHECK (combo_id <> ''),
    session_digest TEXT NOT NULL CHECK (session_digest <> ''),
    modifier_revision TEXT NOT NULL CHECK (modifier_revision <> ''),
    cache_affinity_hash TEXT NOT NULL CHECK (cache_affinity_hash <> ''),
    head_hash TEXT NOT NULL CHECK (head_hash <> ''),
    item_count INTEGER NOT NULL CHECK (item_count >= 0),
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    size_bytes INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0)
  ) STRICT;
  CREATE INDEX prefix_lineages_by_scope ON prefix_lineages (key_id, combo_id, session_digest, modifier_revision, last_used_at);
  CREATE INDEX prefix_lineages_by_expiry ON prefix_lineages (expires_at);
  CREATE TABLE prefix_snapshots (
    lineage_id TEXT NOT NULL REFERENCES prefix_lineages(lineage_id) ON DELETE CASCADE,
    turn_seq INTEGER NOT NULL CHECK (turn_seq >= 0),
    prefix_hash TEXT NOT NULL CHECK (prefix_hash <> ''),
    forwarded_count INTEGER NOT NULL CHECK (forwarded_count >= 0),
    size_bytes INTEGER NOT NULL CHECK (size_bytes = length(payload_enc)),
    last_used_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    payload_enc BLOB NOT NULL CHECK (length(payload_enc) > 37 AND substr(payload_enc, 1, 1) = x'01'),
    PRIMARY KEY (lineage_id, turn_seq)
  ) STRICT;
  CREATE TABLE signature_sidecar (
    key_id TEXT NOT NULL CHECK (key_id <> ''),
    combo_id TEXT NOT NULL CHECK (combo_id <> ''),
    session_digest TEXT NOT NULL CHECK (session_digest <> ''),
    provider_id TEXT NOT NULL CHECK (provider_id <> ''),
    credential_fingerprint TEXT NOT NULL CHECK (credential_fingerprint <> ''),
    issued_endpoint_url TEXT NOT NULL CHECK (issued_endpoint_url <> ''),
    upstream_model TEXT NOT NULL CHECK (upstream_model <> ''),
    protocol TEXT NOT NULL CHECK (protocol <> ''),
    block_position INTEGER NOT NULL CHECK (block_position >= 0),
    block_prefix_hash TEXT NOT NULL CHECK (block_prefix_hash <> ''),
    turn_hash TEXT NOT NULL CHECK (turn_hash <> ''),
    blob_digest TEXT NOT NULL CHECK (length(blob_digest) = 64 AND blob_digest NOT GLOB '*[^0-9a-f]*'),
    rejected INTEGER NOT NULL CHECK (rejected IN (0, 1)),
    size_bytes INTEGER NOT NULL CHECK (size_bytes = length(payload_enc)),
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    payload_enc BLOB NOT NULL CHECK (length(payload_enc) > 37 AND substr(payload_enc, 1, 1) = x'01'),
    PRIMARY KEY (key_id, combo_id, session_digest, provider_id, credential_fingerprint, issued_endpoint_url, upstream_model, protocol, block_position, block_prefix_hash, turn_hash)
  ) STRICT;
  CREATE TABLE response_chains (
    key_id TEXT NOT NULL CHECK (key_id <> ''),
    route_id TEXT NOT NULL CHECK (route_id <> ''),
    response_id TEXT NOT NULL CHECK (response_id <> ''),
    parent_response_id TEXT CHECK (parent_response_id <> ''),
    turn_count INTEGER NOT NULL CHECK (turn_count >= 1),
    size_bytes INTEGER NOT NULL CHECK (size_bytes = length(payload_enc)),
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    payload_enc BLOB NOT NULL CHECK (length(payload_enc) > 37 AND substr(payload_enc, 1, 1) = x'01'),
    PRIMARY KEY (key_id, route_id, response_id)
  ) STRICT;
  ${V1_TABLES.map(v1Governed).join("\n  ")}
  CREATE TRIGGER prefix_lineages_grown AFTER INSERT ON prefix_snapshots BEGIN
    UPDATE prefix_lineages SET size_bytes = size_bytes + NEW.size_bytes WHERE lineage_id = NEW.lineage_id;
  END;
  CREATE TRIGGER prefix_lineages_resized AFTER UPDATE OF size_bytes, lineage_id ON prefix_snapshots BEGIN
    UPDATE prefix_lineages SET size_bytes = size_bytes - OLD.size_bytes WHERE lineage_id = OLD.lineage_id;
    UPDATE prefix_lineages SET size_bytes = size_bytes + NEW.size_bytes WHERE lineage_id = NEW.lineage_id;
  END;
  CREATE TRIGGER prefix_lineages_shrunk AFTER DELETE ON prefix_snapshots BEGIN
    UPDATE prefix_lineages SET size_bytes = size_bytes - OLD.size_bytes WHERE lineage_id = OLD.lineage_id;
  END;`;

test("a v1 context store is read safely and upgrades in place to v2 preserving encrypted entries and byte accounting", () => {
  const main = openDatabase(at("ting.db"));
  const secrets = new SecretStore(main, config.keyFile);
  const now = Date.now();
  const expiresAt = now + 86_400_000;
  const plain = Buffer.from("synthetic v1 payload");
  const chainEnc = secrets.seal(plain, JSON.stringify(["ting-context-v1", "response_chains", "k", expiresAt, "k", "r", "r1"]));
  const sigEnc = secrets.seal(plain, JSON.stringify(["ting-context-v1", "signature_sidecar", "k", expiresAt, "k", "c", "s", "p", "f", "https://api.example.com/v1/messages", "m", "anthropic-messages", 0, "h", "t", HASH, 0]));
  const snapEnc = secrets.seal(plain, JSON.stringify(["ting-context-v1", "prefix_snapshots", "k", expiresAt, "l1", 1]));
  const keyIdHex = chainEnc.subarray(1, 9).toString("hex");
  const v1 = new DatabaseSync(config.context.path, { enableForeignKeyConstraints: true });
  v1.exec(`PRAGMA auto_vacuum = INCREMENTAL; ${V1_SCHEMA} PRAGMA application_id = ${CONTEXT_ID}; PRAGMA user_version = 1;`);
  v1.prepare("INSERT INTO prefix_lineages (lineage_id, key_id, combo_id, session_digest, modifier_revision, cache_affinity_hash, head_hash, item_count, created_at, last_used_at, expires_at) VALUES ('l1', 'k', 'c', 's', 'p@1', 'a', 'h', 1, ?, ?, ?)").run(now, now, expiresAt);
  v1.prepare("INSERT INTO response_chains (key_id, route_id, response_id, parent_response_id, turn_count, size_bytes, created_at, last_used_at, expires_at, payload_enc) VALUES ('k', 'r', 'r1', NULL, 1, ?, ?, ?, ?, ?)").run(chainEnc.length, now, now, expiresAt, chainEnc);
  v1.prepare("INSERT INTO signature_sidecar (key_id, combo_id, session_digest, provider_id, credential_fingerprint, issued_endpoint_url, upstream_model, protocol, block_position, block_prefix_hash, turn_hash, blob_digest, rejected, size_bytes, created_at, last_used_at, expires_at, payload_enc) VALUES ('k', 'c', 's', 'p', 'f', 'https://api.example.com/v1/messages', 'm', 'anthropic-messages', 0, 'h', 't', ?, 0, ?, ?, ?, ?, ?)").run(HASH, sigEnc.length, now, now, expiresAt, sigEnc);
  v1.prepare("INSERT INTO prefix_snapshots (lineage_id, turn_seq, prefix_hash, forwarded_count, size_bytes, last_used_at, expires_at, payload_enc) VALUES ('l1', 1, 'h', 1, ?, ?, ?, ?)").run(snapEnc.length, now, expiresAt, snapEnc);
  v1.close();
  try {
    assert.equal(holdsContext(config), true, "holdsContext reads v1 without upgrading");
    const checkV1 = new DatabaseSync(config.context.path, { readOnly: true });
    assert.equal(checkV1.prepare("PRAGMA user_version").get()?.user_version, 1);
    checkV1.close();

    const upgraded = openContext(config);
    try {
      assert.equal(upgraded.prepare("PRAGMA user_version").get()?.user_version, 2);
      assert.deepEqual({ ...upgraded.prepare("SELECT schema_version, total_bytes, secret_key_id FROM context_meta").get() }, { schema_version: 2, total_bytes: chainEnc.length + sigEnc.length + snapEnc.length, secret_key_id: keyIdHex });
      const row = upgraded.prepare("SELECT expires_at, payload_enc FROM response_chains WHERE response_id = 'r1'").get()!;
      assert.deepEqual(secrets.openBytes(row.payload_enc as Uint8Array, JSON.stringify(["ting-context-v1", "response_chains", "k", Number(row.expires_at), "k", "r", "r1"])), plain);
      const ccrEnc = secrets.seal(plain, JSON.stringify(["ting-context-v1", "ccr_entries", "k", expiresAt, "k", HASH]));
      upgraded.prepare("INSERT INTO ccr_entries (key_id, ccr_hash, combo_id, tool_name, original_tokens, original_item_count, compressed_item_count, size_bytes, created_at, last_used_at, expires_at, payload_enc) VALUES ('k', ?, 'c', 'read_file', 10, 1, 1, ?, ?, ?, ?, ?)").run(HASH, ccrEnc.length, now, now, expiresAt, ccrEnc);
      assert.equal(totalOf(upgraded), chainEnc.length + sigEnc.length + snapEnc.length + ccrEnc.length);
    } finally {
      upgraded.close();
    }
  } finally {
    main.close();
  }
});
