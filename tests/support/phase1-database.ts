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

/** Added in schema version 4, the only one of phase 3. */
export const SCHEMA_4 = `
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
  `;

/** Added in schema version 5, the only one of phase 4. */
export const SCHEMA_5 = `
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
  `;

/** Added in schema version 6, frozen before schema version 7. */
export const SCHEMA_6 = `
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
  `;

/** Added in schema version 7, frozen before schema version 8. */
export const SCHEMA_7 = `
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
  `;

export const SCHEMA_8 = `
  ALTER TABLE combos ADD COLUMN prefer_matching_protocol INTEGER NOT NULL DEFAULT 0
    CHECK (prefer_matching_protocol IN (0, 1));
  `;

export const SCHEMA_9 = `
  ALTER TABLE providers ADD COLUMN thinking_compat INTEGER NOT NULL DEFAULT 0
    CHECK (thinking_compat IN (0, 1));
  `;

export const SCHEMA_10 = `
  ALTER TABLE accounts ADD COLUMN generation TEXT CHECK (length(generation) = 36);
  UPDATE accounts SET generation = lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-'
    || substr('89ab', 1 + abs(random() % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)));
  `;

export const SCHEMA_11 = `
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
