import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { AdminAuth, INITIAL_PASSWORD } from "../../server/admin-auth.ts";
import { ApiKeys } from "../../server/api-keys.ts";
import { backupDatabase, restoreDatabase } from "../../server/backup.ts";
import { EPHEMERAL_TABLES, openDatabase, RESTORED_TABLES } from "../../server/database.ts";
import { digest } from "../../server/secrets.ts";
import { tempDir } from "../support/temp.ts";

const PASSWORD = "synthetic-password-1";
const NEXT_PASSWORD = "synthetic-password-2";
const ACCEPT = { acceptCredentialRollback: true };
let dir: ReturnType<typeof tempDir>;
let file: string;
let copy: string;
let db: DatabaseSync;
let auth: AdminAuth;

beforeEach(async () => {
  dir = tempDir();
  file = join(dir.path, "ting.db");
  copy = join(dir.path, "backup.db");
  db = openDatabase(file);
  auth = new AdminAuth(db);
  await auth.bootstrap({ initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD });
});
afterEach(() => {
  if (db.isOpen) db.close();
  dir.remove();
});

const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;

/** Every file in the data directory with its content hash. */
const fingerprint = () =>
  readdirSync(dir.path).sort().filter((name) => !name.endsWith("-shm")).map((name) => {
    const path = join(dir.path, name);
    return [name, statSync(path).isFile() ? createHash("sha256").update(readFileSync(path)).digest("hex") : "directory"];
  });

/** Edits a database file the way damage or another program would. */
function tamper(path: string, sql: string): void {
  const raw = new DatabaseSync(path, { enableForeignKeyConstraints: false });
  raw.exec(sql);
  raw.close();
}

const STRUCTURE_DAMAGE: Record<string, [sql: string, message: RegExp]> = {
  "wrong application ID": ["PRAGMA application_id = 1", /not a ting-router/],
  "newer schema": ["PRAGMA user_version = 999", /newer/],
  "missing schema version": ["PRAGMA user_version = 0", /schema/],
  "missing index": ["DROP INDEX api_keys_by_age", /schema/],
  "extra table": ["CREATE TABLE extra (x)", /schema/],
  "extra trigger": ["CREATE TRIGGER t AFTER INSERT ON settings BEGIN DELETE FROM api_keys; END", /schema/],
  "changed column": ["ALTER TABLE api_keys RENAME COLUMN hint TO tail", /schema/],
  "orphaned foreign key": ["DELETE FROM admin; INSERT INTO sessions VALUES (randomblob(32), 1, 1, 1)", /foreign key/],
  "constraint violation": ["PRAGMA ignore_check_constraints = ON; INSERT INTO settings VALUES ('x', 'not json', 1)", /integrity/],
};
const CONTENT_DAMAGE: Record<string, string> = {
  "unusable password hash": "UPDATE admin SET password_hash = 'plain'",
  "wrong digest size": "INSERT INTO api_keys VALUES ('id', 'n', x'00', 'abcd', 'active', 1, 1)",
  "invalid public URL": `INSERT INTO settings VALUES ('public_base_url', '"http://example.com/setup"', 1)`,
};

test("restore rejects inconsistent data and leaves the destination unchanged", async () => {
  const cases = [...Object.entries(STRUCTURE_DAMAGE), ...Object.entries(CONTENT_DAMAGE).map(([name, sql]) => [name, [sql, /content/]] as const)];
  for (const [name, [sql, message]] of cases) {
    const path = join(dir.path, `${name}.db`);
    await backupDatabase(file, path);
    tamper(path, sql);
    const before = fingerprint();
    await assert.rejects(restoreDatabase(path, file, ACCEPT), message, name);
    assert.deepEqual(fingerprint(), before, name);
  }
  assert.ok((await auth.login(PASSWORD)).token);
});

test("startup refuses inconsistent or foreign databases without changing them", () => {
  db.close();
  for (const [name, [sql, message]] of Object.entries(STRUCTURE_DAMAGE)) {
    const path = join(dir.path, `${name}.db`);
    openDatabase(path).close();
    tamper(path, sql);
    const before = fingerprint();
    assert.throws(() => openDatabase(path), message, name);
    assert.deepEqual(fingerprint(), before, name);
  }
  const foreign = join(dir.path, "foreign.db");
  tamper(foreign, "CREATE TABLE notes (x); INSERT INTO notes VALUES (1)");
  const before = fingerprint();
  assert.throws(() => openDatabase(foreign), /not a ting-router/);
  assert.deepEqual(fingerprint(), before);
});

test("restore needs an explicit acknowledgment because it brings old credentials back", async () => {
  const keys = new ApiKeys(db);
  const { secret, key } = keys.create("laptop");
  await backupDatabase(file, copy);
  keys.revoke(key.id);
  const session = (await auth.login(PASSWORD)).token;
  await auth.changePassword(session, PASSWORD, NEXT_PASSWORD);

  const before = fingerprint();
  await assert.rejects(restoreDatabase(copy, file, { acceptCredentialRollback: false }), /revoked API keys.*older admin password/s);
  assert.deepEqual(fingerprint(), before);
  assert.equal(keys.authenticate(secret), null);

  await restoreDatabase(copy, file, ACCEPT);
  assert.ok(keys.authenticate(secret), "the revoked key is active again");
  await assert.rejects(auth.login(NEXT_PASSWORD), code("invalid_credentials"));
  assert.ok((await auth.login(PASSWORD)).token);
});

test("restore creates a missing private data directory", async () => {
  await backupDatabase(file, copy);
  const target = join(dir.path, "new", "nested", "ting.db");
  assert.deepEqual(await restoreDatabase(copy, target, ACCEPT), { previous: null, proxy: { before: null, after: null } });
  assert.equal(statSync(join(dir.path, "new", "nested")).mode & 0o077, 0);
  assert.equal(statSync(target).mode & 0o077, 0);
  assert.deepEqual(readdirSync(join(dir.path, "new", "nested")).filter((name) => !/-(wal|shm)$/.test(name)), ["ting.db"]);
  const restored = openDatabase(target);
  try {
    assert.ok((await new AdminAuth(restored).login(PASSWORD)).token);
  } finally {
    restored.close();
  }
});

test("a rejected restore publishes nothing in a new directory", async () => {
  await backupDatabase(file, copy);
  tamper(copy, "CREATE TABLE extra (x)");
  const target = join(dir.path, "new", "ting.db");
  await assert.rejects(restoreDatabase(copy, target, ACCEPT), /schema/);
  assert.equal(existsSync(target), false);
});

test("sessions and bootstrap tokens never return, even from an edited backup", async () => {
  await backupDatabase(file, copy);
  const session = "s".repeat(43);
  const raw = new DatabaseSync(copy);
  raw.prepare("INSERT INTO sessions VALUES (?, 1, ?, ?)").run(digest(session), Date.now(), Date.now());
  raw.prepare("INSERT INTO bootstrap_token VALUES (1, ?, ?)").run(digest("synthetic-token"), Date.now() + 60_000);
  raw.close();
  const live = (await auth.login(PASSWORD)).token;
  const { previous } = await restoreDatabase(copy, file, ACCEPT);
  assert.equal(auth.findSession([session, live]), null);
  const safety = new DatabaseSync(previous!, { readOnly: true });
  try {
    for (const database of [db, safety]) {
      for (const table of ["sessions", "bootstrap_token"]) {
        assert.equal(database.prepare(`SELECT count(*) n FROM ${table}`).get()?.n, 0, table);
      }
    }
  } finally {
    safety.close();
  }
});

test("restore removes the pending bootstrap token of an earlier release from an uninitialized server", async () => {
  await backupDatabase(file, copy);
  const target = join(dir.path, "fresh.db");
  const fresh = openDatabase(target);
  try {
    const pending = new AdminAuth(fresh);
    fresh.prepare("INSERT INTO bootstrap_token VALUES (1, ?, ?)").run(digest("synthetic-token"), Date.now() + 60_000);
    await restoreDatabase(copy, target, ACCEPT);
    assert.equal(fresh.prepare("SELECT count(*) n FROM bootstrap_token").get()?.n, 0);
    assert.ok((await pending.login(PASSWORD)).token);
  } finally {
    fresh.close();
  }
});

test("every table is classified as restored or ephemeral", () => {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((row) => row.name);
  assert.deepEqual([...RESTORED_TABLES, ...EPHEMERAL_TABLES].sort(), tables);
});

test("writes acknowledged by another process are in the safety copy or in the restored data", async () => {
  await backupDatabase(file, copy);
  const writer = spawn(process.execPath, [fileURLToPath(new URL("../support/key-writer.ts", import.meta.url)), file], { stdio: ["pipe", "pipe", "inherit"] });
  const exited = once(writer, "exit");
  let output = "";
  writer.stdout.setEncoding("utf8").on("data", (text: string) => (output += text));
  const written = () => output.split("\n").slice(0, -1);
  const waitFor = async (count: number) => {
    for (let i = 0; i < 1_000 && written().length < count; i++) await delay(10);
    assert.ok(written().length >= count, "the writer must make progress");
  };
  const covered = new Set<string>();
  try {
    for (let round = 0; round < 5; round++) {
      await waitFor(written().length + 10);
      // The last round's survivors are captured by this round's safety copy.
      const { previous } = await restoreDatabase(copy, file, ACCEPT);
      const safety = new DatabaseSync(previous!, { readOnly: true });
      for (const row of safety.prepare("SELECT id FROM api_keys").all()) covered.add(String(row.id));
      safety.close();
    }
    await waitFor(written().length + 10);
  } finally {
    writer.stdin.end();
    assert.deepEqual(await exited, [0, null]);
  }
  for (const key of new ApiKeys(db).list()) covered.add(key.id);
  assert.deepEqual(written().filter((id) => !covered.has(id)), []);
});
