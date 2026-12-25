import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { AdminAuth, INITIAL_PASSWORD } from "../../server/admin-auth.ts";
import { ApiKeys } from "../../server/api-keys.ts";
import { backupDatabase, restoreDatabase } from "../../server/backup.ts";
import { assertUsable, LATEST_VERSION, openDatabase, openExistingDatabase } from "../../server/database.ts";
import { PublicUrlSetting } from "../../server/public-url.ts";
import { canonicalPassword, digest, hashPassword } from "../../server/secrets.ts";
import { tempDir } from "../support/temp.ts";

const PASSWORD = "synthetic-password-1";
const NEXT_PASSWORD = "synthetic-password-2";
const ACCEPT = { acceptCredentialRollback: true };
let dir: ReturnType<typeof tempDir>;
let file: string;
let db: DatabaseSync;
let clock: number;
let auth: AdminAuth;

beforeEach(() => {
  dir = tempDir();
  file = join(dir.path, "ting.db");
  db = openDatabase(file);
  clock = 1_800_000_000_000;
  auth = new AdminAuth(db, () => clock);
});
afterEach(() => {
  if (db.isOpen) db.close();
  dir.remove();
});

const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;
const bootstrap = async () => {
  await auth.bootstrap({ initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD });
};

test("database uses WAL, foreign keys, strict JSON and private permissions", () => {
  assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  assert.equal(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
  assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, LATEST_VERSION);
  assert.equal(statSync(file).mode & 0o077, 0);
  assert.throws(() => db.prepare("INSERT INTO settings VALUES ('x', 'not json', 1)").run(), /constraint/i);
});

test("migrations are idempotent and a newer schema is refused", () => {
  db.close();
  db = openDatabase(file);
  db.exec(`PRAGMA user_version = ${LATEST_VERSION + 1}`);
  db.close();
  assert.throws(() => openDatabase(file), /newer/);
});

test("bootstrap needs the initial password and yields no session", async () => {
  await assert.rejects(auth.login(INITIAL_PASSWORD), code("bootstrap_required"));
  const attempt = (over: object) => auth.bootstrap({ initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD, ...over });
  await assert.rejects(attempt({ initialPassword: "wrong" }), code("bootstrap_rejected"));
  await assert.rejects(attempt({ newPassword: INITIAL_PASSWORD }), code("weak_password"));
  await assert.rejects(attempt({ newPassword: "short" }), code("weak_password"));
  assert.equal(await attempt({}), undefined);
  assert.equal(db.prepare("SELECT count(*) n FROM sessions").get()?.n, 0);
  await assert.rejects(attempt({}), code("already_initialized"));
  await assert.rejects(auth.login(INITIAL_PASSWORD), code("invalid_credentials"));
  assert.ok((await auth.login(PASSWORD)).token);
});

test("a reset that fails in the middle changes nothing, and one that finds another schema by then does not begin", async () => {
  await bootstrap();
  const { token } = await auth.login(PASSWORD);
  const existing = openExistingDatabase(file);
  try {
    // The time is asked for by the last write.
    const failing = new AdminAuth(existing, () => {
      throw new Error("synthetic");
    });
    assert.throws(() => failing.reset(), /synthetic/);
    assert.equal(auth.findSession([token]), token);
    db.exec(`PRAGMA user_version = ${LATEST_VERSION + 1}`);
    assert.throws(() => new AdminAuth(existing).reset(() => assertUsable(existing)), /newer/);
    assert.equal(auth.findSession([token]), token);
    db.exec(`PRAGMA user_version = ${LATEST_VERSION}`);
    new AdminAuth(existing).reset(() => assertUsable(existing));
    assert.deepEqual([auth.isInitialized(), auth.findSession([token])], [false, null]);
  } finally {
    existing.close();
  }
});

test("an existing database is opened by its exact path, and a missing one is not created", () => {
  const odd = join(dir.path, "a %41?mode=rwc#b.db");
  assert.throws(() => openExistingDatabase(odd), /There is no database/);
  assert.deepEqual(readdirSync(dir.path).filter((name) => !name.startsWith("ting.db")), []);
  openDatabase(odd).close();
  openExistingDatabase(odd).close();
});

test("bootstrap removes the token of an earlier release", async () => {
  db.prepare("INSERT INTO bootstrap_token VALUES (1, ?, ?)").run(digest("synthetic-token"), clock + 60_000);
  await bootstrap();
  assert.equal(db.prepare("SELECT count(*) n FROM bootstrap_token").get()?.n, 0);
});

test("concurrent bootstrap has exactly one winner", async () => {
  const other = openDatabase(file);
  const second = new AdminAuth(other, () => clock);
  const results = await Promise.allSettled([
    auth.bootstrap({ initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD }),
    second.bootstrap({ initialPassword: INITIAL_PASSWORD, newPassword: NEXT_PASSWORD }),
  ]);
  other.close();
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const logins = await Promise.allSettled([auth.login(PASSWORD), auth.login(NEXT_PASSWORD)]);
  assert.equal(logins.filter((r) => r.status === "fulfilled").length, 1);
});

test("bootstrap stays closed after restart", async () => {
  await bootstrap();
  db.close();
  db = openDatabase(file);
  auth = new AdminAuth(db, () => clock);
  assert.equal(auth.isInitialized(), true);
  await assert.rejects(bootstrap(), code("already_initialized"));
  assert.ok((await auth.login(PASSWORD)).token);
});

test("sessions rotate, idle out, expire absolutely and can be revoked", async () => {
  await bootstrap();
  const first = (await auth.login(PASSWORD)).token;
  const second = (await auth.login(PASSWORD, [first])).token;
  assert.equal(auth.findSession([first]), null);
  assert.equal(auth.findSession(["junk", second]), second);
  auth.logout(second);
  assert.equal(auth.findSession([second]), null);

  const idle = (await auth.login(PASSWORD)).token;
  clock += 2 * 3_600_000 + 1;
  assert.equal(auth.findSession([idle]), null);

  const busy = (await auth.login(PASSWORD)).token;
  for (let hour = 0; hour < 11; hour++) {
    clock += 3_600_000;
    assert.equal(auth.findSession([busy]), busy);
  }
  clock += 3_600_001;
  assert.equal(auth.findSession([busy]), null);
});

test("password change revokes every old session and is atomic", async () => {
  await bootstrap();
  const session = (await auth.login(PASSWORD)).token;
  const bystander = (await auth.login(PASSWORD)).token;
  await assert.rejects(auth.changePassword(session, "wrong", NEXT_PASSWORD), code("invalid_credentials"));
  await assert.rejects(auth.changePassword(session, PASSWORD, INITIAL_PASSWORD), code("weak_password"));
  await assert.rejects(auth.changePassword(session, PASSWORD, PASSWORD), code("weak_password"));
  const results = await Promise.allSettled([
    auth.changePassword(session, PASSWORD, NEXT_PASSWORD),
    auth.changePassword(bystander, PASSWORD, "synthetic-password-3"),
  ]);
  const won = results.filter((r) => r.status === "fulfilled");
  assert.equal(won.length, 1);
  assert.equal(auth.findSession([session]), null);
  assert.equal(auth.findSession([bystander]), null);
  assert.ok(auth.findSession([won[0]!.value.token]));
  await assert.rejects(auth.login(PASSWORD), code("invalid_credentials"));
});

test("equivalent Unicode spellings are one password for every rule", async () => {
  const composed = "caf\u00e9-synthetic-1";
  const decomposed = "cafe\u0301-synthetic-1";
  const fullwidth = "\uff43\uff41\uff46\u00e9-synthetic-1";
  await auth.bootstrap({ initialPassword: INITIAL_PASSWORD, newPassword: composed });
  const session = (await auth.login(decomposed)).token;
  for (const same of [composed, decomposed, fullwidth]) {
    await assert.rejects(auth.changePassword(session, composed, same), code("weak_password"));
    await assert.rejects(auth.changePassword(session, decomposed, same), code("weak_password"));
  }
  assert.ok(auth.findSession([session]), "a rejected change keeps the session");
  const { token } = await auth.changePassword(session, fullwidth, "\uff53ynthetic-password-9");
  assert.ok(auth.findSession([token]));
  assert.ok((await auth.login("synthetic-password-9")).token);
  await assert.rejects(auth.login(composed), code("invalid_credentials"));
});

test("password length is measured on the hashed form", async () => {
  const attempt = (newPassword: string) => auth.bootstrap({ initialPassword: INITIAL_PASSWORD, newPassword });
  // 12 code units that normalize to 6 characters, and 6 characters in 12 code units.
  await assert.rejects(attempt("e\u0301".repeat(6)), code("weak_password"));
  await assert.rejects(attempt("\u{1f511}".repeat(6)), code("weak_password"));
  // One ligature normalizes to 18 characters: 15 of them exceed 256.
  await assert.rejects(attempt("\ufdfa".repeat(15)), code("weak_password"));
  await assert.rejects(attempt("\uff11\uff12\uff13\uff14\uff15\uff16"), code("weak_password"));
  await attempt("\ufdfa");
  assert.ok((await auth.login("\ufdfa".normalize("NFKC"))).token);
});

test("malformed Unicode cannot disguise an unchanged password", async () => {
  // UTF-8 encoding turns every lone surrogate into the same replacement character.
  await auth.bootstrap({ initialPassword: INITIAL_PASSWORD, newPassword: "synthetic-pass-\ud800" });
  const session = (await auth.login("synthetic-pass-\ud800")).token;
  await assert.rejects(auth.changePassword(session, "synthetic-pass-\ud800", "synthetic-pass-\ud801"), code("weak_password"));
});

test("a login racing a password change cannot leave an old-password session", async () => {
  await bootstrap();
  const session = (await auth.login(PASSWORD)).token;
  const change = auth.changePassword(session, PASSWORD, NEXT_PASSWORD);
  // Password work is serialized, so once this hash finishes the change has
  // verified the old password and queued its new hash. The login below then
  // reads the old hash but verifies it only after the change has committed.
  await hashPassword(canonicalPassword("queue marker"));
  await assert.rejects(auth.login(PASSWORD), code("invalid_credentials"));
  await change;
});

test("inference keys are shown once, stored as digests, and lifecycle is enforced", () => {
  const keys = new ApiKeys(db, () => clock);
  const { secret, key } = keys.create("  laptop  ");
  assert.match(secret, /^tr_[A-Za-z0-9_-]{43}$/);
  assert.equal(key.name, "laptop");
  assert.equal(JSON.stringify(keys.list()).includes(secret), false);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  assert.equal(readFileSync(file).includes(secret), false);

  assert.equal(keys.authenticate(secret)?.id, key.id);
  assert.equal(keys.authenticate("tr_wrong"), null);
  assert.equal(keys.update(key.id, { name: "desk", enabled: false }).status, "disabled");
  assert.equal(keys.authenticate(secret), null);
  assert.equal(keys.update(key.id, { enabled: true }).name, "desk");
  assert.ok(keys.authenticate(secret));
  assert.equal(keys.revoke(key.id).status, "revoked");
  assert.equal(keys.authenticate(secret), null);
  assert.throws(() => keys.update(key.id, { enabled: true }), code("key_revoked"));
  assert.throws(() => keys.revoke("missing"), code("not_found"));
  for (const name of ["", "   ", "x".repeat(81), "a\nb", 7]) assert.throws(() => keys.create(name), code("invalid_name"));
});

/** Fills the table directly; thousands of durable single commits would be slow. */
function insertKeys(count: number, status: string): void {
  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
    INSERT INTO api_keys SELECT '${status}-' || i, 'bulk', randomblob(32), 'bulk', '${status}', i, i FROM n`);
}
const count = (status: string) => Number(db.prepare("SELECT count(*) n FROM api_keys WHERE status = ?").get(status)?.n);

test("revocation always frees capacity and disabled keys still use it", () => {
  const keys = new ApiKeys(db, () => clock);
  insertKeys(999, "active");
  const { key } = keys.create("last");
  keys.update(key.id, { enabled: false });
  assert.throws(() => keys.create("one too many"), code("too_many_keys"));
  for (let round = 0; round < 3; round++) {
    keys.revoke(`active-${round + 1}`);
    const next = keys.create(`rotated-${round}`);
    assert.ok(keys.authenticate(next.secret));
    assert.throws(() => keys.create("one too many"), code("too_many_keys"));
  }
  assert.equal(keys.update(key.id, { enabled: true }).status, "active");
  assert.equal(count("active"), 1_000);
});

test("revoked history is bounded, keeps the newest entries, and never revives a key", () => {
  const keys = new ApiKeys(db, () => clock);
  insertKeys(1_000, "revoked");
  const { secret, key } = keys.create("current");
  assert.equal(keys.revoke(key.id).status, "revoked");
  assert.equal(count("revoked"), 200);
  const ids = new Set(keys.list().map((item) => item.id));
  assert.ok(ids.has(key.id) && ids.has("revoked-1000") && !ids.has("revoked-1"));

  // Same timestamp for all: the key being revoked must still be returned.
  const secrets = [secret];
  for (let i = 0; i < 201; i++) {
    const next = keys.create("burst");
    assert.equal(keys.revoke(next.key.id).status, "revoked");
    secrets.push(next.secret);
  }
  assert.equal(count("revoked"), 200);
  for (const old of secrets) assert.equal(keys.authenticate(old), null);
});

test("revoking twice keeps the original revocation time", () => {
  const keys = new ApiKeys(db, () => clock);
  const { key } = keys.create("once");
  const revoked = keys.revoke(key.id);
  clock += 1_000;
  assert.deepEqual(keys.revoke(key.id), revoked);
});

test("an inference key is never an admin session", async () => {
  await bootstrap();
  const { secret } = new ApiKeys(db, () => clock).create("client");
  assert.equal(auth.findSession([secret]), null);
  await assert.rejects(auth.login(secret), code("invalid_credentials"));
});

test("public URL persists, revokes sessions on change and can be reset", async () => {
  await bootstrap();
  const setting = new PublicUrlSetting(db, () => clock);
  assert.equal(setting.get(), null);
  const session = (await auth.login(PASSWORD)).token;
  assert.throws(() => setting.set("https://example.com/../x"), code("invalid_public_url"));
  assert.ok(auth.findSession([session]));
  assert.equal(setting.set("https://example.com/ting/").changed, true);
  assert.equal(auth.findSession([session]), null);

  const again = (await auth.login(PASSWORD)).token;
  assert.equal(setting.set("https://example.com/ting").changed, false);
  assert.ok(auth.findSession([again]));
  db.close();
  db = openDatabase(file);
  const reopened = new PublicUrlSetting(db, () => clock);
  assert.equal(reopened.get()?.mountPath, "/ting");
  reopened.set(null);
  assert.equal(reopened.get(), null);
});

test("backup of a live database restores settings, admin and keys without sessions", async () => {
  await bootstrap();
  const keys = new ApiKeys(db, () => clock);
  const setting = new PublicUrlSetting(db, () => clock);
  setting.set("https://example.com/ting");
  const kept = keys.create("kept").secret;
  const copied = (await auth.login(PASSWORD)).token;
  const copy = join(dir.path, "backup.db");
  await backupDatabase(file, copy);
  assert.equal(statSync(copy).mode & 0o077, 0);
  assert.equal(existsSync(`${copy}-wal`), false);
  await assert.rejects(backupDatabase(file, copy), /exists/);

  const later = keys.create("later").secret;
  setting.set(null);
  const session = (await auth.login(PASSWORD)).token;
  const { previous } = await restoreDatabase(copy, file, ACCEPT);
  // The already open connection observes the restored state.
  assert.equal(setting.get()?.href, "https://example.com/ting");
  assert.ok(keys.authenticate(kept));
  assert.equal(keys.authenticate(later), null);
  assert.equal(auth.findSession([session, copied]), null);
  assert.ok((await auth.login(PASSWORD)).token);
  assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
  assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");

  await restoreDatabase(previous!, file, ACCEPT);
  assert.ok(keys.authenticate(later), "the automatic safety copy undoes the restore");
});

test("restore refuses foreign or damaged files and leaves live data alone", async () => {
  await bootstrap();
  const junk = join(dir.path, "junk.db");
  writeFileSync(junk, "not a database at all".repeat(100));
  await assert.rejects(restoreDatabase(junk, file, ACCEPT));
  const foreign = join(dir.path, "foreign.db");
  const other = new DatabaseSync(foreign);
  other.exec("CREATE TABLE t(x)");
  other.close();
  await assert.rejects(restoreDatabase(foreign, file, ACCEPT), /not a ting-router/);
  await assert.rejects(restoreDatabase(join(dir.path, "missing.db"), file, ACCEPT));
  assert.equal(existsSync(join(dir.path, "missing.db")), false);
  assert.ok((await auth.login(PASSWORD)).token);
});
