import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { assertAccountContent, assertPackContent, assertPriceContent, assertRoutingContent } from "./content.ts";
import { seedPresets } from "./prompt-pack-presets.ts";

/** ASCII "TING"; lets restore recognize our files. */
export const APPLICATION_ID = 0x54494e47;

const MIGRATIONS = [
  `
  CREATE TABLE admin (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    password_hash TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE bootstrap_token (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    digest BLOB NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE sessions (
    digest BLOB PRIMARY KEY,
    admin_id INTEGER NOT NULL REFERENCES admin(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX sessions_by_age ON sessions (created_at);
  CREATE TABLE api_keys (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    digest BLOB NOT NULL UNIQUE,
    hint TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'disabled', 'revoked')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX api_keys_by_age ON api_keys (created_at);
  CREATE TABLE settings (
    name TEXT PRIMARY KEY,
    value TEXT NOT NULL CHECK (json_valid(value)),
    updated_at INTEGER NOT NULL
  ) STRICT;
  `,
  // Never edit a released migration: databases are compared with this text.
  `
  CREATE TABLE providers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    format TEXT NOT NULL CHECK (format IN ('openai-chat', 'openai-responses', 'anthropic-messages')),
    base_url TEXT NOT NULL,
    secret BLOB,
    headers BLOB,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE provider_models (
    alias TEXT PRIMARY KEY,
    provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
    upstream_model TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (provider_id, upstream_model)
  ) STRICT;
  CREATE TABLE egress (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    proxy_url TEXT,
    credential BLOB,
    test_url TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    CHECK (enabled = 0 OR proxy_url IS NOT NULL)
  ) STRICT;
  `,
  // Set when a proxy credential was discarded. The proxy must then not be used without one.
  `
  ALTER TABLE egress ADD COLUMN credential_required INTEGER NOT NULL DEFAULT 0
    CHECK (credential_required IN (0, 1));
  `,
  // Models get stable IDs. Public names are unique across models and Combos: the
  // triggers hold for every process, whatever its own checks have seen.
  // A candidate has no foreign key on purpose: a removed model stays visible to the admin.
  `
  ALTER TABLE provider_models RENAME TO previous_models;
  CREATE TABLE provider_models (
    id TEXT PRIMARY KEY,
    alias TEXT NOT NULL UNIQUE,
    provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
    upstream_model TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (provider_id, upstream_model)
  ) STRICT;
  INSERT INTO provider_models (id, alias, provider_id, upstream_model, created_at)
    SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-'
      || substr('89ab', 1 + abs(random() % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
      alias, provider_id, upstream_model, created_at FROM previous_models;
  DROP TABLE previous_models;
  CREATE TABLE modifier_profiles (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'disabled', 'archived')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX modifier_profiles_by_name ON modifier_profiles (name COLLATE NOCASE) WHERE status <> 'archived';
  CREATE TABLE modifier_revisions (
    profile_id TEXT NOT NULL REFERENCES modifier_profiles(id),
    revision INTEGER NOT NULL CHECK (revision >= 1),
    rules TEXT NOT NULL CHECK (json_valid(rules)),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (profile_id, revision)
  ) STRICT, WITHOUT ROWID;
  CREATE TRIGGER modifier_revisions_are_immutable BEFORE UPDATE ON modifier_revisions
    BEGIN SELECT RAISE(ABORT, 'a revision cannot be changed'); END;
  CREATE TABLE combos (
    id TEXT PRIMARY KEY,
    alias TEXT NOT NULL UNIQUE,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    profile_id TEXT REFERENCES modifier_profiles(id),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE combo_candidates (
    combo_id TEXT NOT NULL REFERENCES combos(id) ON DELETE CASCADE,
    position INTEGER NOT NULL CHECK (position >= 0),
    model_id TEXT NOT NULL,
    PRIMARY KEY (combo_id, position),
    UNIQUE (combo_id, model_id)
  ) STRICT, WITHOUT ROWID;
  CREATE TRIGGER model_alias_added BEFORE INSERT ON provider_models
    WHEN EXISTS (SELECT 1 FROM combos WHERE alias = NEW.alias)
    BEGIN SELECT RAISE(ABORT, 'the public name is in use'); END;
  CREATE TRIGGER model_alias_changed BEFORE UPDATE OF alias ON provider_models
    WHEN EXISTS (SELECT 1 FROM combos WHERE alias = NEW.alias)
    BEGIN SELECT RAISE(ABORT, 'the public name is in use'); END;
  CREATE TRIGGER combo_alias_added BEFORE INSERT ON combos
    WHEN EXISTS (SELECT 1 FROM provider_models WHERE alias = NEW.alias)
    BEGIN SELECT RAISE(ABORT, 'the public name is in use'); END;
  CREATE TRIGGER combo_alias_changed BEFORE UPDATE OF alias ON combos
    WHEN EXISTS (SELECT 1 FROM provider_models WHERE alias = NEW.alias)
    BEGIN SELECT RAISE(ABORT, 'the public name is in use'); END;
  CREATE TABLE session_bindings (
    key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
    combo_id TEXT NOT NULL REFERENCES combos(id) ON DELETE CASCADE,
    session BLOB NOT NULL CHECK (length(session) = 32),
    source TEXT NOT NULL,
    profile_id TEXT,
    revision INTEGER,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    PRIMARY KEY (key_id, combo_id, session),
    FOREIGN KEY (profile_id, revision) REFERENCES modifier_revisions(profile_id, revision),
    CHECK ((profile_id IS NULL) = (revision IS NULL))
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX session_bindings_by_combo ON session_bindings (combo_id);
  CREATE INDEX session_bindings_by_revision ON session_bindings (profile_id, revision);
  `,
  // Rates are millionths of a dollar per million tokens. NULL is unknown, 0 is free of charge.
  `
  CREATE TABLE price_templates (
    id TEXT PRIMARY KEY,
    provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
    model TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (provider_id, model)
  ) STRICT;
  CREATE TABLE price_versions (
    id TEXT PRIMARY KEY,
    template_id TEXT NOT NULL REFERENCES price_templates(id) ON DELETE CASCADE,
    version INTEGER NOT NULL CHECK (version >= 1),
    input INTEGER CHECK (input BETWEEN 0 AND 99999999999),
    cache_read INTEGER CHECK (cache_read BETWEEN 0 AND 99999999999),
    cache_write INTEGER CHECK (cache_write BETWEEN 0 AND 99999999999),
    cache_write_5m INTEGER CHECK (cache_write_5m BETWEEN 0 AND 99999999999),
    cache_write_1h INTEGER CHECK (cache_write_1h BETWEEN 0 AND 99999999999),
    output INTEGER CHECK (output BETWEEN 0 AND 99999999999),
    assume_uncached INTEGER NOT NULL CHECK (assume_uncached IN (0, 1)),
    created_at INTEGER NOT NULL,
    UNIQUE (template_id, version)
  ) STRICT;
  CREATE TRIGGER price_versions_are_immutable BEFORE UPDATE ON price_versions
    BEGIN SELECT RAISE(ABORT, 'a price version cannot be changed'); END;
  `,
  // An account without a credential has to be signed in again. "version" changes with every
  // new token, and "renewing_until" lets only one process at a time renew it.
  `
  CREATE TABLE vendor_apps (
    vendor TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    secret BLOB,
    callback TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE accounts (
    id TEXT PRIMARY KEY,
    vendor TEXT NOT NULL,
    label TEXT NOT NULL,
    client_id TEXT NOT NULL,
    callback TEXT,
    subject TEXT,
    identity TEXT,
    status TEXT NOT NULL CHECK (status IN ('active', 'authentication_required')),
    problem TEXT,
    credential BLOB,
    renewable INTEGER NOT NULL CHECK (renewable IN (0, 1)),
    expires_at INTEGER,
    checked_at INTEGER,
    renewing_until INTEGER NOT NULL,
    version INTEGER NOT NULL CHECK (version >= 1),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    CHECK ((status = 'active') = (credential IS NOT NULL)),
    CHECK (renewable = 0 OR credential IS NOT NULL),
    UNIQUE (vendor, client_id, subject)
  ) STRICT;
  CREATE TABLE provider_accounts (
    provider_id TEXT PRIMARY KEY REFERENCES providers(id) ON DELETE CASCADE,
    account_id TEXT NOT NULL REFERENCES accounts(id)
  ) STRICT;
  CREATE INDEX provider_accounts_by_account ON provider_accounts (account_id);
  `,
  // Multi-API-key connections, per-provider round-robin routing, and OAuth vendor custom header overrides.
  `
  CREATE TABLE provider_connections (
    id TEXT PRIMARY KEY,
    provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    position INTEGER NOT NULL CHECK (position >= 0),
    secret BLOB,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (provider_id, position)
  ) STRICT;
  CREATE INDEX provider_connections_by_provider ON provider_connections (provider_id);
  CREATE TABLE provider_routing (
    provider_id TEXT PRIMARY KEY REFERENCES providers(id) ON DELETE CASCADE,
    round_robin INTEGER NOT NULL CHECK (round_robin IN (0, 1)),
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE vendor_headers (
    vendor TEXT PRIMARY KEY,
    headers TEXT NOT NULL CHECK (json_valid(headers)),
    updated_at INTEGER NOT NULL
  ) STRICT;
  INSERT INTO provider_connections (id, provider_id, name, enabled, position, secret, created_at, updated_at)
    SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-'
      || substr('89ab', 1 + abs(random() % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
      p.id, 'default', 1, 0, p.secret, p.created_at, p.updated_at
    FROM providers p
    WHERE NOT EXISTS (SELECT 1 FROM provider_accounts pa WHERE pa.provider_id = p.id);
  `,
  // Optional protocol-affinity ordering per Combo (default off: strict configured order).
  `
  ALTER TABLE combos ADD COLUMN prefer_matching_protocol INTEGER NOT NULL DEFAULT 0
    CHECK (prefer_matching_protocol IN (0, 1));
  `,
  // Optional thinking-history compatibility for OpenAI Chat custom providers (default off).
  `
  ALTER TABLE providers ADD COLUMN thinking_compat INTEGER NOT NULL DEFAULT 0
    CHECK (thinking_compat IN (0, 1));
  `,
  // Unlike "version", "generation" changes only with a new sign-in. NULL is unknown.
  `
  ALTER TABLE accounts ADD COLUMN generation TEXT CHECK (length(generation) = 36);
  UPDATE accounts SET generation = lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-'
    || substr('89ab', 1 + abs(random() % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)));
  `,
  // Texts that rules refer to by slug, version and digest. The last trigger finds these in the JSON of the
  // revisions, for any version of the rule. The presets are added by seedPresets(), in the same transaction.
  `
  CREATE TABLE prompt_packs (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    source_kind TEXT NOT NULL CHECK (source_kind IN ('preset', 'custom')),
    source_url TEXT,
    source_path TEXT,
    active_version INTEGER NOT NULL CHECK (active_version >= 1),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    CHECK ((source_url IS NULL) = (source_kind = 'custom')),
    CHECK ((source_path IS NULL) = (source_kind = 'custom'))
  ) STRICT;
  CREATE TABLE prompt_pack_versions (
    pack_id TEXT NOT NULL REFERENCES prompt_packs(id),
    version INTEGER NOT NULL CHECK (version >= 1),
    upstream_ref TEXT,
    sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
    content TEXT NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 32768),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (pack_id, version)
  ) STRICT;
  CREATE TRIGGER prompt_pack_sources_are_immutable BEFORE UPDATE OF id, slug, source_kind, source_url, source_path ON prompt_packs
    BEGIN SELECT RAISE(ABORT, 'the source of a prompt pack cannot be changed'); END;
  CREATE TRIGGER prompt_pack_versions_are_immutable BEFORE UPDATE ON prompt_pack_versions
    BEGIN SELECT RAISE(ABORT, 'a prompt pack version cannot be changed'); END;
  CREATE TRIGGER prompt_pack_versions_in_use_stay BEFORE DELETE ON prompt_pack_versions
    WHEN EXISTS (
      SELECT 1 FROM modifier_revisions r, json_each(r.rules) e
        WHERE json_extract(r.rules, e.fullkey || '.type') = 'prompt-pack'
          AND json_extract(r.rules, e.fullkey || '.options.version') = OLD.version
          AND json_extract(r.rules, e.fullkey || '.options.pack') = (SELECT slug FROM prompt_packs WHERE id = OLD.pack_id)
    )
    BEGIN SELECT RAISE(ABORT, 'a prompt pack version is in use'); END;
  `,
  // Phase 1.5: profile-level MCP presence guard and nullable version metadata for Agent Skills.
  `
  ALTER TABLE modifier_profiles ADD COLUMN strict_mcp_check INTEGER NOT NULL DEFAULT 1
    CHECK (strict_mcp_check IN (0, 1));
  ALTER TABLE prompt_pack_versions ADD COLUMN description TEXT;
  ALTER TABLE prompt_pack_versions ADD COLUMN files_manifest TEXT;
  `,
];

export const LATEST_VERSION = MIGRATIONS.length;

/** Copied by restore in this order: a table follows every table it references. */
export const RESTORED_TABLES = [
  "admin", "api_keys", "settings", "providers", "provider_models", "egress", "prompt_packs", "prompt_pack_versions", "modifier_profiles", "modifier_revisions", "combos", "combo_candidates", "session_bindings",
  "price_templates", "price_versions", "vendor_apps", "accounts", "provider_accounts", "provider_connections", "provider_routing", "vendor_headers",
] as const;
/** Sign-in state. Never part of a backup and always emptied by restore. */
export const EPHEMERAL_TABLES = ["sessions", "bootstrap_token"] as const;
/**
 * Runs on every copy that leaves the database. Sign-ins of accounts stay
 * behind: the vendor replaces a refresh token with each use, and an old one
 * that is used again can end the current sign-in as well.
 */
export const STRIP_SIGN_INS = `
  UPDATE accounts SET status = 'authentication_required', problem = 'restored', credential = NULL, renewable = 0, expires_at = NULL, version = version + 1 WHERE credential IS NOT NULL;
  UPDATE accounts SET renewing_until = 0;
`;

/** One kind of database file of this application. */
export interface DatabaseFormat {
  name: string;
  applicationId: number;
  migrations: readonly string[];
  /** Runs once when a new file is created, before any transaction. */
  create?: string;
  /** Adds data that belongs to a release. Runs in the transaction of the migrations, and only if there were any. */
  seed?(db: DatabaseSync): void;
  /** Checks the data. Runs whenever a file is opened. */
  validate(db: DatabaseSync): void;
}

const MAIN: DatabaseFormat = { name: "ting-router database", applicationId: APPLICATION_ID, migrations: MIGRATIONS, seed: seedPresets, validate: validateContent };

export function openDatabase(path: string): DatabaseSync {
  return openAs(MAIN, path);
}

/**
 * Opens the main database for one change by an operator, and leaves everything
 * else about it alone: it is not created, upgraded, converted, or given another
 * mode. Call assertUsable() again in the transaction that writes, because the
 * file can change in between.
 */
export function openExistingDatabase(path: string): DatabaseSync {
  // DatabaseSync has no option for this, but SQLite takes it from the URL. It opens or fails in one step.
  const location = pathToFileURL(path);
  location.searchParams.set("mode", "rw");
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(location, { enableForeignKeyConstraints: true, timeout: 5_000 });
  } catch (error) {
    throw new Error(existsSync(path) ? `The database at ${path} cannot be opened.` : `There is no database at ${path}.`, { cause: error });
  }
  try {
    assertUsable(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Checks that it is the main database, with exactly the schema of this release. Changes nothing. */
export function assertUsable(db: DatabaseSync): void {
  if (isNew(db)) throw new Error(`The file is not a ${MAIN.name}.`);
  assertCurrent(MAIN, db);
}

export function openAs(format: DatabaseFormat, path: string): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  createPrivateFile(path);
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true, timeout: 5_000 });
  try {
    if (format.create && isNew(db)) db.exec(format.create);
    // Validates first, so a file that is not ours is refused before any change.
    migrateAs(format, db);
    chmodSync(path, 0o600);
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Makes a new database private from the first byte; SQLite gives the -wal and
 * -shm files the same mode. An existing file is not opened here, because
 * closing it would drop SQLite's POSIX locks held elsewhere in this process.
 */
function createPrivateFile(path: string): void {
  try {
    closeSync(openSync(path, "wx", 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

/** Validates ownership, schema and data, applying missing migrations in the same transaction. */
export function migrate(db: DatabaseSync): void {
  migrateAs(MAIN, db);
}

export function migrateAs(format: DatabaseFormat, db: DatabaseSync): void {
  const { applicationId, migrations } = format;
  transaction(db, () => {
    const version = ownedVersion(format, db);
    if (version < migrations.length) {
      assertSchema(format, db, version);
      for (const sql of migrations.slice(version)) db.exec(sql);
      format.seed?.(db);
      db.exec(`PRAGMA application_id = ${applicationId}; PRAGMA user_version = ${migrations.length};`);
    }
    assertSchema(format, db, migrations.length);
    format.validate(db);
  });
}

/** Checks ownership and structure for any supported schema version without changing anything. */
export function assertSupported(format: DatabaseFormat, db: DatabaseSync): number {
  const version = ownedVersion(format, db);
  if (version < 1) throw new Error(`Database schema version ${version} is unknown.`);
  assertSchema(format, db, version);
  return version;
}

/** Checks ownership and structure without changing anything. The file must not need an upgrade. */
export function assertCurrent(format: DatabaseFormat, db: DatabaseSync): void {
  const version = ownedVersion(format, db);
  if (version < format.migrations.length) throw new Error(`Database schema ${version} has to be upgraded first.`);
  assertSchema(format, db, version);
}

/** Checks the current schema, SQLite integrity including CHECK constraints, foreign keys, and content. */
export function validateDatabase(db: DatabaseSync): void {
  assertSchema(MAIN, db, LATEST_VERSION);
  validateContent(db);
}

function validateContent(db: DatabaseSync): void {
  assertIntegrity(db);
  assertPackContent(db);
  assertRoutingContent(db);
  assertPriceContent(db);
  assertAccountContent(db);
}

/** Reads the whole file. */
export function assertIntegrity(db: DatabaseSync): void {
  if (db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok") {
    throw new Error("The database failed its integrity check.");
  }
  if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("The database has broken foreign key references.");
}

/** Returns the schema version, or 0 for a new empty file. */
function ownedVersion({ name, applicationId, migrations }: DatabaseFormat, db: DatabaseSync): number {
  if (isNew(db)) return 0;
  const version = pragma(db, "user_version");
  if (pragma(db, "application_id") !== applicationId) throw new Error(`The file is not a ${name}.`);
  if (version > migrations.length) {
    throw new Error(`Database schema ${version} is newer than this release supports (${migrations.length}).`);
  }
  if (version < 1) throw new Error(`Database schema version ${version} is unknown.`);
  return version;
}

function isNew(db: DatabaseSync): boolean {
  return pragma(db, "application_id") === 0 && pragma(db, "user_version") === 0 && schemaOf(db) === "[]";
}

/** Compares every table, index, view and trigger with what our migrations create. */
function assertSchema({ migrations }: DatabaseFormat, db: DatabaseSync, version: number): void {
  const reference = new DatabaseSync(":memory:");
  try {
    for (const sql of migrations.slice(0, version)) reference.exec(sql);
    if (schemaOf(db) !== schemaOf(reference)) throw new Error(`The database does not match schema version ${version}.`);
  } finally {
    reference.close();
  }
}

function schemaOf(db: DatabaseSync): string {
  return JSON.stringify(
    db.prepare("SELECT type, name, tbl_name, sql FROM main.sqlite_schema WHERE name NOT GLOB 'sqlite_stat*' ORDER BY type, name").all(),
  );
}

export function pragma(db: DatabaseSync, name: "user_version" | "application_id"): number {
  return Number(db.prepare(`PRAGMA main.${name}`).get()?.[name]);
}

/** Runs synchronous work under a write lock taken up front, so reads inside cannot go stale. */
export function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
