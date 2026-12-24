import assert from "node:assert/strict";
import { copyFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { AdminAuth } from "../../server/admin-auth.ts";
import { ApiKeys } from "../../server/api-keys.ts";
import { backupDatabase, restoreDatabase } from "../../server/backup.ts";
import { openDatabase, RESTORED_TABLES } from "../../server/database.ts";
import { PublicUrlSetting } from "../../server/public-url.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { createPhase1Database, PHASE_1, SCHEMA_2 } from "../support/phase1-database.ts";
import { tempDir } from "../support/temp.ts";

const ACCEPT = { acceptCredentialRollback: true };
let dir: ReturnType<typeof tempDir>;
let file: string;

beforeEach(() => {
  dir = tempDir();
  file = join(dir.path, "ting.db");
});
afterEach(() => dir.remove());

async function assertPhase1Data(db: DatabaseSync): Promise<void> {
  assert.equal(new PublicUrlSetting(db).get()?.href, PHASE_1.publicUrl);
  assert.equal(new ApiKeys(db).authenticate(PHASE_1.key)?.name, "laptop");
  assert.equal(new ApiKeys(db).authenticate(PHASE_1.revokedKey), null);
  assert.ok((await new AdminAuth(db).login(PHASE_1.password)).token);
}

/** Has the form of an encrypted value. */
const SEALED = `x'01${"00".repeat(40)}'`;

const addProvider = (db: DatabaseSync, secret: Uint8Array | null = null) => {
  db.prepare("INSERT INTO providers VALUES ('p1', 'one', 1, 'openai-chat', 'https://api.example.com/v1', ?, NULL, 1, 1)").run(secret);
  db.exec("INSERT INTO provider_models VALUES ('fast', 'p1', 'model-a', 1), ('slow', 'p1', 'model-b', 1)");
};

test("a phase 1 database is upgraded in place and keeps its data", async () => {
  await createPhase1Database(file);
  const db = openDatabase(file);
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 3);
    assert.equal(new AdminAuth(db).findSession([PHASE_1.session]), PHASE_1.session, "an in-place upgrade keeps sessions");
    await assertPhase1Data(db);
    addProvider(db);
  } finally {
    db.close();
  }
  openDatabase(file).close();
});

test("a phase 1 backup restores over a phase 2 database without its sessions", async () => {
  const old = join(dir.path, "phase1.db");
  await createPhase1Database(old);
  const before = readFileSync(old);
  const db = openDatabase(file);
  try {
    addProvider(db);
    const { previous } = await restoreDatabase(old, file, ACCEPT);
    assert.equal(db.prepare("SELECT count(*) n FROM providers").get()?.n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM provider_models").get()?.n, 0);
    assert.equal(new AdminAuth(db).findSession([PHASE_1.session]), null);
    await assertPhase1Data(db);
    assert.deepEqual(readFileSync(old), before, "the backup file itself is not modified");
    await restoreDatabase(previous!, file, ACCEPT);
    assert.equal(db.prepare("SELECT count(*) n FROM provider_models").get()?.n, 2, "the safety copy contains providers and models");
  } finally {
    db.close();
  }
});

test("a restore replaces the proxy settings and says so; a phase 1 backup has none", async () => {
  const old = join(dir.path, "phase1.db");
  await createPhase1Database(old);
  const db = openDatabase(file);
  try {
    const proxy = "socks5://127.0.0.1:1080";
    db.prepare("INSERT INTO egress VALUES (1, 1, ?, NULL, 'https://www.google.com', 1, 1)").run(proxy);
    const { previous, proxy: used } = await restoreDatabase(old, file, ACCEPT);
    assert.deepEqual(used, { before: proxy, after: null });
    assert.equal(db.prepare("SELECT count(*) n FROM egress").get()?.n, 0);
    assert.deepEqual((await restoreDatabase(previous!, file, ACCEPT)).proxy, { before: null, after: proxy });
    assert.equal(db.prepare("SELECT credential_required FROM egress").get()?.credential_required, 1, "a blocked proxy stays blocked");
  } finally {
    db.close();
  }
});

test("a database of schema version 2 is upgraded with its proxy settings", async () => {
  await createPhase1Database(file);
  const raw = new DatabaseSync(file);
  raw.exec(SCHEMA_2);
  raw.exec("INSERT INTO egress VALUES (1, 1, 'socks5://127.0.0.1:1080', NULL, 'https://www.google.com', 1); PRAGMA user_version = 2;");
  raw.close();
  const db = openDatabase(file);
  try {
    assert.deepEqual({ ...db.prepare("SELECT enabled, proxy_url, credential_required FROM egress").get() }, { enabled: 1, proxy_url: "socks5://127.0.0.1:1080", credential_required: 0 });
    await assertPhase1Data(db);
  } finally {
    db.close();
  }
});

test("a phase 1 backup also restores over a phase 1 database", async () => {
  const old = join(dir.path, "phase1.db");
  await createPhase1Database(old);
  copyFileSync(old, file);
  await restoreDatabase(old, file, ACCEPT);
  const db = openDatabase(file);
  try {
    await assertPhase1Data(db);
  } finally {
    db.close();
  }
});

test("restored tables list parents before the tables that reference them", () => {
  const db = openDatabase(file);
  try {
    for (const [index, table] of RESTORED_TABLES.entries()) {
      for (const row of db.prepare(`PRAGMA foreign_key_list(${table})`).all()) {
        assert.ok(RESTORED_TABLES.slice(0, index).includes(row.table as never), `${table} references ${row.table}`);
      }
    }
  } finally {
    db.close();
  }
});

test("backups carry only ciphertext and need the separately kept key", async () => {
  const secret = "sk-synthetic-upstream-secret";
  const keyFile = join(dir.path, "provider.key");
  const backup = join(dir.path, "backup.db");
  const db = openDatabase(file);
  try {
    const secrets = new SecretStore(db, keyFile);
    const sealed = secrets.seal(secret, "c");
    addProvider(db, sealed);
    await backupDatabase(file, backup);
    assert.equal(readFileSync(backup).includes(secret), false);
    db.exec("DELETE FROM providers");
    await restoreDatabase(backup, file, ACCEPT);
    const restored = () => db.prepare("SELECT secret FROM providers").get()!.secret as Uint8Array;
    assert.equal(secrets.open(restored(), "c"), secret);
    rmSync(keyFile);
    assert.equal(secrets.state(), "missing");
  } finally {
    db.close();
  }
});

test("restore rejects provider content the application could not have written", async () => {
  const db = openDatabase(file);
  addProvider(db);
  db.close();
  const cases = [
    "UPDATE providers SET base_url = 'https://user:pass@api.example.com'",
    "UPDATE providers SET secret = x'00'",
    "UPDATE providers SET headers = x'00'",
    "UPDATE provider_models SET alias = 'bad alias' WHERE alias = 'fast'",
    "UPDATE provider_models SET upstream_model = '' WHERE alias = 'fast'",
    "UPDATE provider_models SET upstream_model = 'a' || char(10) || 'b' WHERE alias = 'fast'",
    "INSERT INTO egress VALUES (1, 1, 'http://proxy.example', NULL, 'https://www.google.com', 1, 0)",
    "INSERT INTO egress VALUES (1, 1, 'socks5://127.0.0.1:1080', x'00', 'https://www.google.com', 1, 0)",
    "INSERT INTO egress VALUES (1, 0, NULL, NULL, 'https://a@b', 1, 0)",
    `INSERT INTO egress VALUES (1, 0, NULL, ${SEALED}, 'https://www.google.com', 1, 0)`,
    "INSERT INTO egress VALUES (1, 0, NULL, NULL, 'https://www.google.com', 1, 1)",
    `INSERT INTO egress VALUES (1, 1, 'socks5://127.0.0.1:1080', ${SEALED}, 'https://www.google.com', 1, 1)`,
  ];
  for (const [index, sql] of cases.entries()) {
    const path = join(dir.path, `damaged-${index}.db`);
    await backupDatabase(file, path);
    const raw = new DatabaseSync(path);
    raw.exec(sql);
    raw.close();
    await assert.rejects(restoreDatabase(path, file, ACCEPT), /content is invalid/, sql);
  }
});
