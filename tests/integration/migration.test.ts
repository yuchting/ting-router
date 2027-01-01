import assert from "node:assert/strict";
import { copyFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { AdminAuth } from "../../server/admin-auth.ts";
import { Combos } from "../../server/combos.ts";
import { Modifiers } from "../../server/modifiers.ts";
import { Providers } from "../../server/providers.ts";
import { SessionBindings } from "../../server/session-bindings.ts";
import { ApiKeys } from "../../server/api-keys.ts";
import { backupDatabase, restoreDatabase } from "../../server/backup.ts";
import { openDatabase, LATEST_VERSION, RESTORED_TABLES } from "../../server/database.ts";
import { Pricing } from "../../server/pricing.ts";
import { PublicUrlSetting } from "../../server/public-url.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { createPhase1Database, PHASE_1, SCHEMA_2, SCHEMA_3, SCHEMA_4, SCHEMA_5, SCHEMA_6, SCHEMA_7, SCHEMA_8, SCHEMA_9 } from "../support/phase1-database.ts";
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

const [M1, M2, C, P, R] = ["1", "2", "c", "a", "9"].map((digit) => `${digit.repeat(8)}-0000-4000-8000-000000000000`) as [string, string, string, string, string];

/** Has the form of an encrypted value. */
const SEALED = `x'01${"00".repeat(40)}'`;

const addProvider = (db: DatabaseSync, secret: Uint8Array | null = null) => {
  db.prepare("INSERT INTO providers (id, name, enabled, format, base_url, secret, headers, created_at, updated_at) VALUES ('p1', 'one', 1, 'openai-chat', 'https://api.example.com/v1', ?, NULL, 1, 1)").run(secret);
  db.exec(`INSERT INTO provider_models VALUES ('${M1}', 'fast', 'p1', 'model-a', 1), ('${M2}', 'slow', 'p1', 'model-b', 1)`);
};

test("a phase 1 database is upgraded in place and keeps its data", async () => {
  await createPhase1Database(file);
  const db = openDatabase(file);
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, LATEST_VERSION);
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

/** A database as phase 2 left it, with a provider, two models, keys and an admin session. */
async function createPhase2Database(path: string): Promise<void> {
  await createPhase1Database(path);
  const raw = new DatabaseSync(path);
  raw.exec(SCHEMA_2);
  raw.exec(SCHEMA_3);
  raw.exec("PRAGMA user_version = 3");
  raw.exec("INSERT INTO providers VALUES ('p1', 'one', 1, 'openai-chat', 'https://api.example.com/v1', NULL, NULL, 1, 1)");
  raw.exec("INSERT INTO provider_models VALUES ('fast', 'p1', 'model-a', 5), ('slow', 'p1', 'model-b', 6)");
  raw.close();
}

test("a phase 2 database is upgraded: models get stable IDs, keys and the sign-in stay", async () => {
  await createPhase2Database(file);
  const read = (db: DatabaseSync) => db.prepare("SELECT id, alias, provider_id, upstream_model, created_at FROM provider_models ORDER BY alias").all().map((row) => ({ ...row }));
  let db = openDatabase(file);
  const upgraded = read(db);
  assert.deepEqual(upgraded.map(({ alias, provider_id, upstream_model, created_at }) => ({ alias, provider_id, upstream_model, created_at })), [
    { alias: "fast", provider_id: "p1", upstream_model: "model-a", created_at: 5 }, { alias: "slow", provider_id: "p1", upstream_model: "model-b", created_at: 6 },
  ]);
  for (const { id } of upgraded) assert.match(String(id), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(upgraded[0]!.id, upgraded[1]!.id);
  assert.equal(new AdminAuth(db).findSession([PHASE_1.session]), PHASE_1.session);
  await assertPhase1Data(db);
  db.close();
  db = openDatabase(file);
  assert.deepEqual(read(db), upgraded, "a second start changes nothing");
  db.close();
});

test("Combos, profiles and pinned sessions are in backups; a phase 2 backup removes them, and the safety copy brings them back", async () => {
  const phase2 = join(dir.path, "phase2.db");
  const saved = join(dir.path, "phase3.db");
  await createPhase2Database(phase2);
  await createPhase2Database(file);
  const db = openDatabase(file);
  try {
    const signIn = new AdminAuth(db).findSession([PHASE_1.session]);
    assert.ok(signIn);
    const combos = new Combos(db, new Providers(db, new SecretStore(db, join(dir.path, "provider.key")), new Set()));
    const modifiers = new Modifiers(db);
    const sessions = new SessionBindings(db);
    const profile = modifiers.create({ name: "Pinned" });
    const [fast] = combos.selectable();
    const combo = combos.create({ alias: "best", candidates: [fast!.id], profileId: profile.id });
    const session = { source: "ting" as const, digest: Buffer.alloc(32, 7) };
    assert.deepEqual(sessions.resolve("k1", combo.id, "best", session), { profileId: profile.id, revision: 1, rules: [], binding: "new", strictMcpCheck: true });
    modifiers.update(profile.id, { strictMcpCheck: false });
    assert.equal(sessions.resolve("k1", combo.id, "best", session).strictMcpCheck, false, "pinned sessions read live strict_mcp_check");
    modifiers.update(profile.id, { enabled: false });
    assert.equal(sessions.resolve("k1", combo.id, "best", session).strictMcpCheck, false, "disabled profiles keep live strict_mcp_check for pinned sessions");
    modifiers.update(profile.id, { enabled: true });
    await backupDatabase(file, saved);

    const { previous } = await restoreDatabase(phase2, file, ACCEPT);
    assert.deepEqual([combos.list(), modifiers.list(), db.prepare("SELECT count(*) n FROM session_bindings").get()?.n], [[], [], 0]);
    await assertPhase1Data(db);
    for (const backup of [saved, previous!]) {
      await restoreDatabase(backup, file, ACCEPT);
      assert.deepEqual(combos.list(), [{ ...combo, sessions: 1 }]);
      assert.equal(modifiers.get(profile.id).strictMcpCheck, false, "strictMcpCheck survives backup/restore");
      assert.equal(sessions.resolve("k1", combo.id, "best", session).binding, "existing");
      assert.equal(sessions.resolve("k1", combo.id, "best", session).strictMcpCheck, false);
      assert.equal(new AdminAuth(db).findSession([PHASE_1.session]), null, "admin sign-ins never return");
    }
  } finally {
    db.close();
  }
});

test("a backup in which a model and a Combo share a name is refused", async () => {
  const path = join(dir.path, "shared.db");
  const db = openDatabase(file);
  addProvider(db);
  db.close();
  await backupDatabase(file, path);
  const raw = new DatabaseSync(path);
  const trigger = String(raw.prepare("SELECT sql FROM sqlite_schema WHERE name = 'combo_alias_added'").get()?.sql);
  raw.exec(`DROP TRIGGER combo_alias_added; INSERT INTO combos (id, alias, enabled, profile_id, created_at, updated_at) VALUES ('${C}', 'fast', 1, NULL, 1, 1); INSERT INTO combo_candidates VALUES ('${C}', 0, '${M1}'); ${trigger}`);
  raw.close();
  await assert.rejects(restoreDatabase(path, file, ACCEPT), /public name used twice/);
});

test("damaged Combos, profiles and sessions are refused at startup, by backup and by restore, and nothing is changed", async () => {
  const live = join(dir.path, "live.db");
  await createPhase1Database(live);
  const db = openDatabase(live);
  addProvider(db);
  const rules = `'[{"type":"from-a-later-release","version":3,"options":{}}]'`;
  const combo = (id = C, alias = "best", profile = `'${P}'`) => `INSERT INTO combos (id, alias, enabled, profile_id, created_at, updated_at) VALUES ('${id}', '${alias}', 1, ${profile}, 1, 1);`;
  const profile = (id = P, name = "P") => `INSERT INTO modifier_profiles (id, name, status, created_at, updated_at) VALUES ('${id}', '${name}', 'active', 1, 1);`;
  const revision = (number: number, text = rules, id = P) => `INSERT INTO modifier_revisions VALUES ('${id}', ${number}, ${text}, 1);`;
  const candidate = (position: number, model = M1, id = C) => `INSERT INTO combo_candidates VALUES ('${id}', ${position}, '${model}');`;
  const session = (source = "ting", key = "k1") => `INSERT INTO session_bindings VALUES ('${key}', '${C}', randomblob(32), '${source}', '${P}', 1, 1, 1);`;
  const numbers = (from: number, to: number) => `WITH RECURSIVE n(i) AS (SELECT ${from} UNION ALL SELECT i + 1 FROM n WHERE i < ${to})`;
  const uuid = "printf('%08x-0000-4000-8000-000000000001', i)";
  // Valid: a removed model, and a rule that this release does not have.
  db.exec(profile() + revision(1) + revision(2, "'[]'") + combo() + candidate(0) + candidate(1, R) + session());
  db.close();
  openDatabase(live).close();
  const good = join(dir.path, "good.db");
  await backupDatabase(live, good);
  await restoreDatabase(good, file, ACCEPT);
  const restored = openDatabase(file);
  assert.deepEqual(["combo_candidates", "modifier_revisions", "session_bindings"].map((table) => restored.prepare(`SELECT count(*) n FROM ${table}`).get()?.n), [2, 2, 1]);
  restored.close();

  const damage: [string, RegExp][] = [
    [`UPDATE provider_models SET id = 'm1' WHERE alias = 'slow'`, /model ID/], [combo("c", "other") + candidate(0, M1, "c"), /Combo ID/], [combo(R, "bad alias") + candidate(0, M1, R), /Combo name/], [combo(R, "empty"), /Combo candidates/],
    [candidate(3, M2), /Combo candidates/], [candidate(2, "../x"), /candidate ID/], [`${numbers(2, 16)} INSERT INTO combo_candidates SELECT '${C}', i, ${uuid} FROM n`, /Combo candidates/], [`${numbers(1, 200)} INSERT INTO combos (id, alias, enabled, profile_id, created_at, updated_at) SELECT ${uuid}, 'c' || i, 1, NULL, 1, 1 FROM n`, /number of Combos/],
    [profile("p", "Q") + revision(1, "'[]'", "p"), /profile ID/], [profile(R, " Q") + revision(1, "'[]'", R), /profile name/], [profile(R, "") + revision(1, "'[]'", R), /profile name/], [profile(R, "x".repeat(81)) + revision(1, "'[]'", R), /profile name/],
    [profile(R, "Q"), /revisions/], [profile(R, "Q") + revision(2, "'[]'", R), /revisions/], [revision(4), /revisions/], [`${numbers(3, 501)} INSERT INTO modifier_revisions SELECT '${P}', i, '[]', 1 FROM n`, /revisions/],
    [`${numbers(1, 200)} INSERT INTO modifier_profiles (id, name, status, created_at, updated_at) SELECT ${uuid}, 'p' || i, 'active', 1, 1 FROM n`, /number of context modifier profiles/],
    ...[`'[{"type":1}]'`, `'{}'`, `'[{"type":"a","version":0}]'`, `'[{"type":"a","version":1,"extra":1}]'`, `'"' || printf('%.20000c', 'x') || '"'`, `'[' || printf('%.33s', '') || '${Array.from({ length: 33 }, () => '{"type":"a","version":1}').join(",")}]'`].map((text): [string, RegExp] => [revision(3, text), /rules/]),
    [session("other"), /source/], [session("ting", "k2"), /revoked/], ["UPDATE api_keys SET status = 'revoked'", /revoked/],
    [`${numbers(1, 100_000)} INSERT INTO session_bindings SELECT 'k1', '${C}', randomblob(32), 'ting', NULL, NULL, 1, 1 FROM n`, /number of sessions/],
  ];
  const before = readFileSync(file);
  for (const [index, [sql, message]] of damage.entries()) {
    const path = join(dir.path, `damaged-${index}.db`);
    copyFileSync(good, path);
    const raw = new DatabaseSync(path);
    raw.exec(sql);
    raw.close();
    const bytes = readFileSync(path);
    assert.throws(() => openDatabase(path), message, sql.slice(0, 200));
    await assert.rejects(backupDatabase(path, join(dir.path, "copy.db")), message);
    await assert.rejects(restoreDatabase(path, file, ACCEPT), message);
    // Not even a new database is created for it.
    await assert.rejects(restoreDatabase(path, join(dir.path, "new.db"), ACCEPT), message);
    assert.ok(readFileSync(path).equals(bytes) && readFileSync(file).equals(before), sql.slice(0, 200));
    assert.deepEqual([existsSync(join(dir.path, "copy.db")), existsSync(join(dir.path, "new.db"))], [false, false]);
  }
});

test("a phase 3 database gets prices and keeps everything; its backups restore, and prices follow the backup", async () => {
  const phase3 = join(dir.path, "phase3.db");
  await createPhase2Database(phase3);
  const raw = new DatabaseSync(phase3);
  raw.exec(SCHEMA_4);
  raw.exec("PRAGMA user_version = 4");
  raw.exec(`INSERT INTO combos (id, alias, enabled, profile_id, created_at, updated_at) VALUES ('${C}', 'best', 1, NULL, 1, 1); INSERT INTO combo_candidates SELECT '${C}', 0, id FROM provider_models WHERE alias = 'fast'; INSERT INTO session_bindings VALUES ('k1', '${C}', randomblob(32), 'ting', NULL, NULL, 1, 1)`);
  raw.close();
  copyFileSync(phase3, file);
  const db = openDatabase(file);
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, LATEST_VERSION);
    assert.equal(new AdminAuth(db).findSession([PHASE_1.session]), PHASE_1.session);
    await assertPhase1Data(db);
    assert.deepEqual(["combos", "combo_candidates", "session_bindings", "provider_models", "price_templates"].map((table) => db.prepare(`SELECT count(*) n FROM ${table}`).get()?.n), [1, 1, 1, 2, 0]);
    const pricing = new Pricing(db);
    const price = pricing.create({ providerId: "p1", model: "model-a", rates: { input: "1.25", output: "0" } });
    const saved = join(dir.path, "saved.db");
    await backupDatabase(file, saved);
    pricing.update(price.id, { rates: { input: "2" }, basedOn: 1 });
    await restoreDatabase(saved, file, ACCEPT);
    assert.deepEqual(pricing.list(), [price]);
    await restoreDatabase(phase3, file, ACCEPT);
    assert.deepEqual([pricing.list(), db.prepare("SELECT count(*) n FROM session_bindings").get()?.n], [[], 1]);
    for (const sql of ["UPDATE price_templates SET model = ' x'", "UPDATE price_templates SET id = 'x'", "DELETE FROM price_versions"]) {
      const path = join(dir.path, `damaged-price-${sql.length}.db`);
      copyFileSync(saved, path);
      const damaged = new DatabaseSync(path, { enableForeignKeyConstraints: false });
      damaged.exec(sql);
      damaged.close();
      await assert.rejects(restoreDatabase(path, file, ACCEPT), /content is invalid|foreign key/, sql);
    }
  } finally {
    db.close();
  }
});

test("a phase 4 database gets accounts and keeps everything; its backups restore, and damaged accounts are refused", async () => {
  const phase4 = join(dir.path, "phase4.db");
  await createPhase2Database(phase4);
  const raw = new DatabaseSync(phase4);
  raw.exec(SCHEMA_4);
  raw.exec(SCHEMA_5);
  raw.exec("PRAGMA user_version = 5");
  raw.exec(`INSERT INTO price_templates VALUES ('${M1}', 'p1', 'model-a', 1); INSERT INTO price_versions VALUES ('${M2}', '${M1}', 1, 5, NULL, NULL, NULL, NULL, 7, 0, 1)`);
  raw.close();
  copyFileSync(phase4, file);
  const db = openDatabase(file);
  const count = (table: string) => db.prepare(`SELECT count(*) n FROM ${table}`).get()?.n;
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, LATEST_VERSION);
    assert.equal(new AdminAuth(db).findSession([PHASE_1.session]), PHASE_1.session);
    await assertPhase1Data(db);
    assert.deepEqual(["providers", "provider_models", "price_versions", "accounts", "vendor_apps"].map(count), [1, 2, 1, 0, 0]);
    db.exec(`DELETE FROM provider_connections WHERE provider_id = 'p1';
      INSERT INTO accounts VALUES ('${P}', 'chatgpt', 'Mine', 'oaiapp_1', 'http://127.0.0.1:9175/oauth-callback', 'user-1', 'a@example.com', 'active', NULL, ${SEALED}, 1, 5, 1, 7, 3, 1, 1, '${R}');
      INSERT INTO vendor_apps VALUES ('synthetic', 'client', ${SEALED}, 'https://example.com/ting/oauth-callback', 1); INSERT INTO provider_accounts VALUES ('p1', '${P}')`);
    const saved = join(dir.path, "saved.db");
    await backupDatabase(file, saved);
    await restoreDatabase(phase4, file, ACCEPT);
    assert.deepEqual(["accounts", "vendor_apps", "provider_accounts"].map(count), [0, 0, 0]);
    await restoreDatabase(saved, file, ACCEPT);
    assert.deepEqual({ ...db.prepare("SELECT status, credential, renewing_until, version FROM accounts").get() }, { status: "authentication_required", credential: null, renewing_until: 0, version: 4 });
    assert.deepEqual(["accounts", "vendor_apps", "provider_accounts"].map(count), [1, 1, 1]);
    for (const [index, sql] of [
      "UPDATE accounts SET id = 'x'", "UPDATE accounts SET vendor = 'Bad Vendor'", "UPDATE accounts SET client_id = 'a b'", "UPDATE accounts SET callback = 'https://example.com/other'", "UPDATE accounts SET callback = 'https://user@example.com/oauth-callback'",
      "UPDATE accounts SET label = ''", "UPDATE accounts SET identity = 'a' || char(10)", "UPDATE vendor_apps SET callback = 'javascript:x/oauth-callback'", "UPDATE vendor_apps SET secret = x'00'", `UPDATE providers SET secret = ${SEALED}`, "UPDATE provider_accounts SET account_id = 'x'",
    ].entries()) {
      const path = join(dir.path, `damaged-account-${index}.db`);
      copyFileSync(saved, path);
      const damaged = new DatabaseSync(path, { enableForeignKeyConstraints: false });
      damaged.exec(sql);
      damaged.close();
      await assert.rejects(restoreDatabase(path, file, ACCEPT), /content is invalid|foreign key/, sql);
    }
    assert.equal(count("accounts"), 1);
  } finally {
    db.close();
  }
});

test("a schema 6 database upgrades to schema 7: custom providers get a default connection while account providers do not", async () => {
  const schema6 = join(dir.path, "schema6.db");
  await createPhase2Database(schema6);
  const raw = new DatabaseSync(schema6);
  raw.exec(SCHEMA_4);
  raw.exec(SCHEMA_5);
  raw.exec(SCHEMA_6);
  raw.exec("PRAGMA user_version = 6");
  raw.exec(`INSERT INTO providers VALUES ('p-acct', 'acct-provider', 1, 'openai-responses', 'https://api.openai.com/v1', NULL, NULL, 2, 2);
    INSERT INTO accounts VALUES ('${P}', 'codex', 'Mine', 'client', NULL, 'user-1', 'a@example.com', 'authentication_required', NULL, NULL, 0, NULL, NULL, 0, 1, 1, 1);
    INSERT INTO provider_accounts VALUES ('p-acct', '${P}');
    UPDATE providers SET secret = ${SEALED} WHERE id = 'p1'`);
  raw.close();
  copyFileSync(schema6, file);
  const db = openDatabase(file);
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, LATEST_VERSION);
    const conns = db.prepare("SELECT provider_id, name, enabled, position, secret FROM provider_connections").all();
    assert.equal(conns.length, 1);
    assert.equal(conns[0]!.provider_id, "p1");
    assert.equal(conns[0]!.name, "default");
    assert.equal(conns[0]!.enabled, 1);
    assert.equal(conns[0]!.position, 0);
    assert.ok(conns[0]!.secret instanceof Uint8Array);
    db.prepare("INSERT INTO provider_routing VALUES ('p1', 1, 5)").run();
    db.prepare("INSERT INTO vendor_headers VALUES ('codex', ?, 5)").run(JSON.stringify({ overrides: { "X-Custom": "1" }, deleted: ["originator"] }));
    const saved = join(dir.path, "schema7.db");
    await backupDatabase(file, saved);
    await restoreDatabase(schema6, file, ACCEPT);
    assert.equal(db.prepare("SELECT count(*) n FROM provider_routing").get()?.n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM vendor_headers").get()?.n, 0);
    await restoreDatabase(saved, file, ACCEPT);
    assert.equal(db.prepare("SELECT round_robin FROM provider_routing WHERE provider_id = 'p1'").get()?.round_robin, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM vendor_headers WHERE vendor = 'codex'").get()?.n, 1);
    for (const [index, sql] of [
      "UPDATE provider_connections SET name = ''",
      "UPDATE provider_connections SET secret = x'00'",
      `INSERT INTO provider_connections VALUES ('${M1}', 'p-acct', 'bad', 1, 0, NULL, 1, 1)`,
      "INSERT INTO provider_routing VALUES ('p-acct', 1, 1)",
      `UPDATE vendor_headers SET headers = '{"overrides":{"Authorization":"x"},"deleted":[]}'`,
      `UPDATE vendor_headers SET headers = '{"bad":true}'`,
    ].entries()) {
      const path = join(dir.path, `damaged-v7-${index}.db`);
      copyFileSync(saved, path);
      const damaged = new DatabaseSync(path, { enableForeignKeyConstraints: false });
      damaged.exec(sql);
      damaged.close();
      await assert.rejects(restoreDatabase(path, file, ACCEPT), /content is invalid/, sql);
    }
  } finally {
    db.close();
  }
});

test("a schema 7 database upgrades to schema 8: combos default prefer_matching_protocol to 0 and backups preserve 1", async () => {
  const schema7 = join(dir.path, "schema7-base.db");
  await createPhase2Database(schema7);
  const raw = new DatabaseSync(schema7);
  raw.exec(SCHEMA_4);
  raw.exec(SCHEMA_5);
  raw.exec(SCHEMA_6);
  raw.exec(SCHEMA_7);
  raw.exec("PRAGMA user_version = 7");
  raw.exec(`INSERT INTO combos (id, alias, enabled, profile_id, created_at, updated_at) VALUES ('${C}', 'best', 1, NULL, 1, 1);
    INSERT INTO combo_candidates SELECT '${C}', 0, id FROM provider_models WHERE alias = 'fast'`);
  raw.close();
  copyFileSync(schema7, file);
  const db = openDatabase(file);
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, LATEST_VERSION);
    assert.equal(db.prepare("SELECT prefer_matching_protocol FROM combos WHERE id = ?").get(C)?.prefer_matching_protocol, 0);
    db.prepare("UPDATE combos SET prefer_matching_protocol = 1 WHERE id = ?").run(C);
    const saved = join(dir.path, "schema8.db");
    await backupDatabase(file, saved);
    await restoreDatabase(schema7, file, ACCEPT);
    assert.equal(db.prepare("SELECT prefer_matching_protocol FROM combos WHERE id = ?").get(C)?.prefer_matching_protocol, 0);
    await restoreDatabase(saved, file, ACCEPT);
    assert.equal(db.prepare("SELECT prefer_matching_protocol FROM combos WHERE id = ?").get(C)?.prefer_matching_protocol, 1);
    // The value of the earlier release is kept in the file, but means nothing, and the next change of the Combo ends it.
    const combos = new Combos(db, new Providers(db, new SecretStore(db, join(dir.path, "schema8.key")), new Set()));
    assert.equal(combos.get(C).preferMatchingProtocol, false);
    combos.update(C, { alias: "renamed" });
    const saved2 = join(dir.path, "schema8-saved.db");
    await backupDatabase(file, saved2);
    await restoreDatabase(saved2, file, ACCEPT);
    assert.deepEqual({ ...db.prepare("SELECT alias, prefer_matching_protocol FROM combos WHERE id = ?").get(C) }, { alias: "renamed", prefer_matching_protocol: 0 });
  } finally {
    db.close();
  }
});

test("a schema 8 database upgrades to schema 9: providers default thinking_compat to 0, backups preserve 1, and account-backed providers cannot set 1", async () => {
  const schema8 = join(dir.path, "schema8-base.db");
  await createPhase2Database(schema8);
  const raw = new DatabaseSync(schema8);
  raw.exec(SCHEMA_4);
  raw.exec(SCHEMA_5);
  raw.exec(SCHEMA_6);
  raw.exec(SCHEMA_7);
  raw.exec(SCHEMA_8);
  raw.exec(`INSERT INTO providers VALUES ('p-acct', 'acct-provider', 1, 'openai-chat', 'https://api.openai.com/v1', NULL, NULL, 2, 2);
    INSERT INTO accounts VALUES ('${M2}', 'codex', 'acct', 'client', NULL, 'user-1', 'a@example.com', 'authentication_required', NULL, NULL, 0, NULL, NULL, 0, 1, 1, 1);
    INSERT INTO provider_accounts VALUES ('p-acct', '${M2}');
    PRAGMA user_version = 8;`);
  raw.close();
  copyFileSync(schema8, file);
  const db = openDatabase(file);
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, LATEST_VERSION);
    assert.equal(db.prepare("SELECT thinking_compat FROM providers WHERE id = 'p1'").get()?.thinking_compat, 0);
    db.prepare("UPDATE providers SET thinking_compat = 1 WHERE id = 'p1'").run();
    const saved = join(dir.path, "schema9.db");
    await backupDatabase(file, saved);
    await restoreDatabase(schema8, file, ACCEPT);
    assert.equal(db.prepare("SELECT thinking_compat FROM providers WHERE id = 'p1'").get()?.thinking_compat, 0);
    await restoreDatabase(saved, file, ACCEPT);
    assert.equal(db.prepare("SELECT thinking_compat FROM providers WHERE id = 'p1'").get()?.thinking_compat, 1);

    const damagedPath = join(dir.path, "damaged-v9.db");
    copyFileSync(saved, damagedPath);
    const damaged = new DatabaseSync(damagedPath);
    damaged.exec("UPDATE providers SET thinking_compat = 1 WHERE id = 'p-acct'");
    damaged.close();
    await assert.rejects(restoreDatabase(damagedPath, file, ACCEPT), /content is invalid/);
  } finally {
    db.close();
  }
});

test("a schema 9 database upgrades to schema 10: each account gets a generation of its own, backups keep it, and damaged ones are refused", async () => {
  const schema9 = join(dir.path, "schema9-base.db");
  await createPhase2Database(schema9);
  const raw = new DatabaseSync(schema9);
  for (const sql of [SCHEMA_4, SCHEMA_5, SCHEMA_6, SCHEMA_7, SCHEMA_8, SCHEMA_9]) raw.exec(sql);
  raw.exec(`INSERT INTO accounts VALUES ('${M1}', 'codex', 'one', 'client', NULL, 'user-1', NULL, 'active', NULL, ${SEALED}, 1, 5, 1, 0, 3, 1, 1), ('${M2}', 'codex', 'two', 'client', NULL, 'user-2', NULL, 'authentication_required', NULL, NULL, 0, NULL, NULL, 0, 1, 1, 1);
    PRAGMA user_version = 9;`);
  const before = raw.prepare("SELECT * FROM accounts ORDER BY id").all();
  raw.close();
  copyFileSync(schema9, file);
  const generations = (from: DatabaseSync) => from.prepare("SELECT generation FROM accounts ORDER BY id").all().map(({ generation }) => String(generation));
  let db = openDatabase(file);
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, LATEST_VERSION);
    const first = generations(db);
    assert.equal(new Set(first).size, 2);
    for (const generation of first) assert.match(generation, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.deepEqual(db.prepare("SELECT * FROM accounts ORDER BY id").all().map((row) => ({ ...row })), before.map((row, index) => ({ ...row, generation: first[index] })), "nothing else changes");
    db.close();
    db = openDatabase(file);
    assert.deepEqual(generations(db), first, "it is given only once");

    const saved = join(dir.path, "schema10.db");
    await backupDatabase(file, saved);
    await restoreDatabase(schema9, file, ACCEPT);
    assert.equal(generations(db).some((generation) => first.includes(generation)), false, "an old backup does not know them");
    await restoreDatabase(saved, file, ACCEPT);
    assert.deepEqual(generations(db), first);
    db.exec(`UPDATE accounts SET generation = NULL WHERE id = '${M2}'`);
    await backupDatabase(file, join(dir.path, "unknown.db"));
    for (const [index, value] of ["'x'", "''", `'${"g".repeat(36)}'`].entries()) {
      const path = join(dir.path, `damaged-v10-${index}.db`);
      copyFileSync(saved, path);
      const damaged = new DatabaseSync(path);
      damaged.exec(`PRAGMA ignore_check_constraints = ON; UPDATE accounts SET generation = ${value}`);
      damaged.close();
      await assert.rejects(restoreDatabase(path, file, ACCEPT), /content is invalid|integrity check/, value);
    }
  } finally {
    db.close();
  }
});
