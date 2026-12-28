import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { openDatabase } from "../../server/database.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { tempDir } from "../support/temp.ts";

const SECRET = "sk-synthetic-upstream-secret";
let dir: ReturnType<typeof tempDir>;
let db: DatabaseSync;
let keyFile: string;
let secrets: SecretStore;

beforeEach(() => {
  dir = tempDir();
  db = openDatabase(join(dir.path, "ting.db"));
  keyFile = join(dir.path, "provider.key");
  secrets = new SecretStore(db, keyFile);
});
afterEach(() => {
  if (db.isOpen) db.close();
  dir.remove();
});

const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;
const store = (id: string, secret: Uint8Array) =>
  db.prepare("INSERT INTO providers (id, name, enabled, format, base_url, secret, headers, created_at, updated_at) VALUES (?, ?, 1, 'openai-chat', 'https://api.example.com/v1', ?, NULL, 1, 1)").run(id, id, secret);

test("the key file is private, created on first use, and separate from the database", () => {
  assert.equal(existsSync(keyFile), false);
  assert.equal(secrets.state(), "unused");
  const sealed = secrets.seal(SECRET, "context");
  store("p1", sealed);
  assert.equal(statSync(keyFile).mode & 0o777, 0o600);
  assert.equal(secrets.state(), "ready");
  assert.equal(secrets.open(sealed, "context"), SECRET);
  assert.equal(new SecretStore(db, keyFile).open(sealed, "context"), SECRET, "a restart reads the same key");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const file = readFileSync(join(dir.path, "ting.db"));
  assert.equal(file.includes(SECRET), false);
  assert.equal(file.includes(Buffer.from(readFileSync(keyFile, "utf8").trim().split(":")[1]!, "base64url")), false);
});

test("equal secrets encrypt differently and values cannot be moved or altered", () => {
  const sealed = secrets.seal(SECRET, "provider-1");
  assert.notDeepEqual(secrets.seal(SECRET, "provider-1"), sealed);
  assert.throws(() => secrets.open(sealed, "provider-2"), code("secret_unavailable"));
  for (const at of [0, 5, 12, 25, sealed.length - 1]) {
    const damaged = Buffer.from(sealed);
    damaged[at]! ^= 1;
    assert.throws(() => secrets.open(damaged, "provider-1"), code("secret_unavailable"), `byte ${at}`);
  }
  assert.throws(() => secrets.open(sealed.subarray(0, 20), "provider-1"), code("secret_unavailable"));
});

test("a missing key is never replaced while encrypted values exist", () => {
  const sealed = secrets.seal(SECRET, "c");
  store("p1", sealed);
  const original = readFileSync(keyFile);
  rmSync(keyFile);
  assert.equal(secrets.state(), "missing");
  assert.throws(() => secrets.open(sealed, "c"), code("secret_unavailable"));
  assert.throws(() => secrets.seal("other", "c"), code("secret_key_missing"));
  assert.equal(existsSync(keyFile), false, "no new key may appear");
  writeFileSync(keyFile, original, { mode: 0o600 });
  assert.equal(secrets.open(sealed, "c"), SECRET, "putting the key back is enough");

  rmSync(keyFile);
  db.exec("UPDATE providers SET secret = NULL");
  assert.equal(secrets.state(), "unused");
  assert.equal(secrets.open(secrets.seal("other", "c"), "c"), "other");
});

test("a different key is reported and cannot be mixed with existing values", () => {
  const sealed = secrets.seal(SECRET, "c");
  store("p1", sealed);
  const other = join(dir.path, "other.key");
  const db2 = openDatabase(join(dir.path, "second.db"));
  new SecretStore(db2, other).seal("x", "c");
  db2.close();
  const wrong = new SecretStore(db, other);
  assert.equal(wrong.state(), "mismatch");
  assert.throws(() => wrong.open(sealed, "c"), code("secret_unavailable"));
  assert.throws(() => wrong.seal("y", "c"), code("secret_key_mismatch"));
});

test("one damaged value does not block other credentials", () => {
  store("p1", secrets.seal(SECRET, "c"));
  store("p2", Buffer.from("damaged"));
  assert.equal(secrets.state(), "ready");
  assert.equal(secrets.open(secrets.seal("other", "c"), "c"), "other");
});

test("a readable, damaged or indirect key file is refused", () => {
  const sealed = secrets.seal(SECRET, "c");
  store("p1", sealed);
  chmodSync(keyFile, 0o640);
  assert.equal(secrets.state(), "unusable");
  assert.throws(() => secrets.open(sealed, "c"), code("secret_unavailable"));
  assert.throws(() => secrets.seal("y", "c"), code("secret_key_unusable"));
  chmodSync(keyFile, 0o600);
  const link = join(dir.path, "link.key");
  symlinkSync(keyFile, link);
  assert.equal(new SecretStore(db, link).state(), "unusable");
  writeFileSync(keyFile, "short\n");
  assert.equal(secrets.state(), "unusable");
  assert.throws(() => secrets.seal("y", "c"), code("secret_key_unusable"));
});
