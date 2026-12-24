import { closeSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { canonicalPassword, digest, hashPassword } from "../../server/secrets.ts";

/**
 * The schema exactly as released in phase 1, frozen here on purpose: importing
 * the current migration list could not detect an edit to a released migration.
 */
const PHASE_1_SCHEMA = `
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
  `;

/** Added in schema version 2, frozen for the same reason. */
export const SCHEMA_2 = `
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
  `;

/** Added in schema version 3, the last one of phase 2. */
export const SCHEMA_3 = `
  ALTER TABLE egress ADD COLUMN credential_required INTEGER NOT NULL DEFAULT 0
    CHECK (credential_required IN (0, 1));
  `;

export const PHASE_1 = { password: "synthetic-password-1", key: "tr_synthetic-phase-1-key", revokedKey: "tr_synthetic-phase-1-revoked", session: "p".repeat(43), publicUrl: "https://example.com/ting" };

export async function createPhase1Database(path: string): Promise<void> {
  closeSync(openSync(path, "wx", 0o600));
  const db = new DatabaseSync(path);
  db.exec(PHASE_1_SCHEMA);
  db.exec("PRAGMA application_id = 0x54494e47; PRAGMA user_version = 1;");
  db.prepare("INSERT INTO admin VALUES (1, ?, 1)").run(await hashPassword(canonicalPassword(PHASE_1.password)));
  db.prepare("INSERT INTO sessions VALUES (?, 1, ?, ?)").run(digest(PHASE_1.session), Date.now(), Date.now());
  const key = db.prepare("INSERT INTO api_keys VALUES (?, ?, ?, 'hint', ?, 1, 1)");
  key.run("k1", "laptop", digest(PHASE_1.key), "active");
  key.run("k2", "old", digest(PHASE_1.revokedKey), "revoked");
  db.prepare("INSERT INTO settings VALUES ('public_base_url', ?, 1)").run(JSON.stringify(PHASE_1.publicUrl));
  db.close();
}
