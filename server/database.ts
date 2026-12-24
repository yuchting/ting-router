import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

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
];

export const LATEST_VERSION = MIGRATIONS.length;

/** Copied by restore in this order: a table follows every table it references. */
export const RESTORED_TABLES = ["admin", "api_keys", "settings", "providers", "provider_models", "egress"] as const;
/** Sign-in state. Never part of a backup and always emptied by restore. */
export const EPHEMERAL_TABLES = ["sessions", "bootstrap_token"] as const;

export function openDatabase(path: string): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  createPrivateFile(path);
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true, timeout: 5_000 });
  try {
    // Validates first, so a file that is not ours is refused before any change.
    migrate(db);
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
  transaction(db, () => {
    const version = ownedVersion(db);
    if (version < LATEST_VERSION) {
      assertSchema(db, version);
      for (const sql of MIGRATIONS.slice(version)) db.exec(sql);
      db.exec(`PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = ${LATEST_VERSION};`);
    }
    validateDatabase(db);
  });
}

/** Checks the current schema, SQLite integrity including CHECK constraints, and foreign keys. */
export function validateDatabase(db: DatabaseSync): void {
  assertSchema(db, LATEST_VERSION);
  if (db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok") {
    throw new Error("The database failed its integrity check.");
  }
  if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("The database has broken foreign key references.");
}

/** Returns the schema version, or 0 for a new empty file. */
function ownedVersion(db: DatabaseSync): number {
  const version = pragma(db, "user_version");
  const applicationId = pragma(db, "application_id");
  if (applicationId === 0 && version === 0 && schemaOf(db) === "[]") return 0;
  if (applicationId !== APPLICATION_ID) throw new Error("The file is not a ting-router database.");
  if (version > LATEST_VERSION) {
    throw new Error(`Database schema ${version} is newer than this release supports (${LATEST_VERSION}).`);
  }
  if (version < 1) throw new Error(`Database schema version ${version} is unknown.`);
  return version;
}

/** Compares every table, index, view and trigger with what our migrations create. */
function assertSchema(db: DatabaseSync, version: number): void {
  const reference = new DatabaseSync(":memory:");
  try {
    for (const sql of MIGRATIONS.slice(0, version)) reference.exec(sql);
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
  return Number(db.prepare(`PRAGMA ${name}`).get()?.[name]);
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
