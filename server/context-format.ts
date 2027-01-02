import { chmodSync, lstatSync, realpathSync, statSync, type Stats } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { Config } from "./config.ts";
import { assertCurrent, assertSupported, openAs, pragma, type DatabaseFormat } from "./database.ts";
import { HISTORY_FILE } from "./history/format.ts";

/** ASCII "TINC". A context store can never be taken for the main database or the history, nor one of them for it. */
export const CONTEXT_ID = 0x54494e43;

/** The tables with encrypted payloads, in the order that decides between entries of the same age. */
export const PAYLOAD_TABLES = ["signature_sidecar", "response_chains", "prefix_snapshots", "ccr_entries"] as const;
export type PayloadTable = (typeof PAYLOAD_TABLES)[number];
const V1_PAYLOAD_TABLES = ["signature_sidecar", "response_chains", "prefix_snapshots"] as const;

/** The ID of the key that a value was sealed with, as secret-store.ts writes it. */
const sealedWith = (row: "NEW" | "OLD") => `lower(hex(substr(${row}.payload_enc, 2, 8)))`;

/**
 * Whatever changes the payloads, the count of their bytes changes with it, in
 * the same transaction. It also names the key, so that this can be asked
 * without reading a payload. All entries have the same key.
 */
const governed = (table: PayloadTable) => `
  CREATE INDEX ${table}_by_use ON ${table} (last_used_at);
  CREATE INDEX ${table}_by_expiry ON ${table} (expires_at);
  ${["INSERT", "UPDATE OF payload_enc"].map((event) => `CREATE TRIGGER ${table}_key_on_${event.slice(0, 6).toLowerCase()} BEFORE ${event} ON ${table}
    WHEN EXISTS (SELECT 1 FROM context_meta WHERE secret_key_id <> ${sealedWith("NEW")})
    BEGIN SELECT RAISE(ABORT, 'the context store holds entries of another key'); END;`).join("\n  ")}
  CREATE TRIGGER ${table}_added AFTER INSERT ON ${table} BEGIN
    UPDATE context_meta SET total_bytes = total_bytes + NEW.size_bytes, secret_key_id = ${sealedWith("NEW")};
  END;
  CREATE TRIGGER ${table}_changed AFTER UPDATE OF size_bytes ON ${table} BEGIN
    UPDATE context_meta SET total_bytes = total_bytes - OLD.size_bytes + NEW.size_bytes;
  END;
  CREATE TRIGGER ${table}_deleted AFTER DELETE ON ${table} BEGIN
    UPDATE context_meta SET total_bytes = total_bytes - OLD.size_bytes, secret_key_id = CASE WHEN total_bytes > OLD.size_bytes THEN secret_key_id END;
  END;`;

/** Last in its table: SQLite walks through a long value to reach a column behind it. */
const PAYLOAD = "payload_enc BLOB NOT NULL CHECK (length(payload_enc) > 37 AND substr(payload_enc, 1, 1) = x'01')";
const SIZE = "size_bytes INTEGER NOT NULL CHECK (size_bytes = length(payload_enc))";
const ID = "TEXT NOT NULL CHECK";

const MIGRATIONS = [
  `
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
    key_id ${ID} (key_id <> ''),
    combo_id ${ID} (combo_id <> ''),
    session_digest ${ID} (session_digest <> ''),
    modifier_revision ${ID} (modifier_revision <> ''),
    cache_affinity_hash ${ID} (cache_affinity_hash <> ''),
    head_hash ${ID} (head_hash <> ''),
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
    prefix_hash ${ID} (prefix_hash <> ''),
    forwarded_count INTEGER NOT NULL CHECK (forwarded_count >= 0),
    ${SIZE},
    last_used_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    ${PAYLOAD},
    PRIMARY KEY (lineage_id, turn_seq)
  ) STRICT;
  CREATE TABLE signature_sidecar (
    key_id ${ID} (key_id <> ''),
    combo_id ${ID} (combo_id <> ''),
    session_digest ${ID} (session_digest <> ''),
    provider_id ${ID} (provider_id <> ''),
    credential_fingerprint ${ID} (credential_fingerprint <> ''),
    issued_endpoint_url ${ID} (issued_endpoint_url <> ''),
    upstream_model ${ID} (upstream_model <> ''),
    protocol ${ID} (protocol <> ''),
    block_position INTEGER NOT NULL CHECK (block_position >= 0),
    block_prefix_hash ${ID} (block_prefix_hash <> ''),
    turn_hash ${ID} (turn_hash <> ''),
    blob_digest ${ID} (length(blob_digest) = 64 AND blob_digest NOT GLOB '*[^0-9a-f]*'),
    rejected INTEGER NOT NULL CHECK (rejected IN (0, 1)),
    ${SIZE},
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    ${PAYLOAD},
    PRIMARY KEY (key_id, combo_id, session_digest, provider_id, credential_fingerprint, issued_endpoint_url, upstream_model, protocol, block_position, block_prefix_hash, turn_hash)
  ) STRICT;
  CREATE TABLE response_chains (
    key_id ${ID} (key_id <> ''),
    route_id ${ID} (route_id <> ''),
    response_id ${ID} (response_id <> ''),
    parent_response_id TEXT CHECK (parent_response_id <> ''),
    turn_count INTEGER NOT NULL CHECK (turn_count >= 1),
    ${SIZE},
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    ${PAYLOAD},
    PRIMARY KEY (key_id, route_id, response_id)
  ) STRICT;
  ${V1_PAYLOAD_TABLES.map(governed).join("\n  ")}
  CREATE TRIGGER prefix_lineages_grown AFTER INSERT ON prefix_snapshots BEGIN
    UPDATE prefix_lineages SET size_bytes = size_bytes + NEW.size_bytes WHERE lineage_id = NEW.lineage_id;
  END;
  CREATE TRIGGER prefix_lineages_resized AFTER UPDATE OF size_bytes, lineage_id ON prefix_snapshots BEGIN
    UPDATE prefix_lineages SET size_bytes = size_bytes - OLD.size_bytes WHERE lineage_id = OLD.lineage_id;
    UPDATE prefix_lineages SET size_bytes = size_bytes + NEW.size_bytes WHERE lineage_id = NEW.lineage_id;
  END;
  CREATE TRIGGER prefix_lineages_shrunk AFTER DELETE ON prefix_snapshots BEGIN
    UPDATE prefix_lineages SET size_bytes = size_bytes - OLD.size_bytes WHERE lineage_id = OLD.lineage_id;
  END;
  `,
  `
  CREATE TABLE ccr_entries (
    key_id ${ID} (key_id <> ''),
    ccr_hash ${ID} (ccr_hash <> ''),
    combo_id ${ID} (combo_id <> ''),
    tool_name TEXT CHECK (tool_name <> ''),
    original_tokens INTEGER CHECK (original_tokens >= 0),
    original_item_count INTEGER CHECK (original_item_count >= 0),
    compressed_item_count INTEGER CHECK (compressed_item_count >= 0),
    ${SIZE},
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    ${PAYLOAD},
    PRIMARY KEY (key_id, ccr_hash)
  ) STRICT;
  ${governed("ccr_entries")}
  UPDATE context_meta SET schema_version = 2;
  `,
];

export const CONTEXT: DatabaseFormat = {
  name: "ting-router context store",
  applicationId: CONTEXT_ID,
  migrations: MIGRATIONS,
  // Lets the file shrink after a purge without rewriting it.
  create: "PRAGMA auto_vacuum = INCREMENTAL",
  // The whole content is never read here: the store can be large, and it can be replaced by an empty one at any time.
  validate: (db) => {
    if (db.prepare("SELECT schema_version FROM context_meta").get()?.schema_version !== MIGRATIONS.length) throw new Error("The context store is damaged: context_meta does not fit the schema.");
  },
};

/** Opens the store for writing, and creates it if there is none. Everything that is not a context store is refused before SQLite opens it for writing. */
export function openContext(config: Config): DatabaseSync {
  const { path } = config.context;
  findContext(config);
  const db = openAs(CONTEXT, path);
  try {
    // A power failure can cost the last entries, but does not damage the file.
    db.exec("PRAGMA synchronous = NORMAL; PRAGMA journal_size_limit = 16777216;");
    // SQLite gave them the mode that the file had before.
    for (const suffix of ["-wal", "-shm"]) if (entry(path + suffix)) chmodSync(path + suffix, 0o600);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** For questions only. Null if there is no store yet. Creates and upgrades nothing. */
export function openContextReader(config: Config): DatabaseSync | null {
  if (!findContext(config)) return null;
  const db = new DatabaseSync(config.context.path, { readOnly: true, timeout: 5_000 });
  try {
    assertCurrent(CONTEXT, db);
    CONTEXT.validate(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** For questions on any supported schema version. Null if there is no store yet. Creates and upgrades nothing. */
export function openContextSupported(config: Config): { db: DatabaseSync; version: number } | null {
  if (!findContext(config)) return null;
  const db = new DatabaseSync(config.context.path, { readOnly: true, timeout: 5_000 });
  try {
    const version = assertSupported(CONTEXT, db);
    if (db.prepare("SELECT schema_version FROM context_meta").get()?.schema_version !== version) {
      throw new Error("The context store is damaged: context_meta does not fit the schema.");
    }
    return { db, version };
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Whether there are entries that can only be read with the present key file. Fails if that cannot be found out. */
export function holdsContext(config: Config): boolean {
  const opened = openContextSupported(config);
  if (!opened) return false;
  try {
    return opened.db.prepare("SELECT secret_key_id FROM context_meta").get()?.secret_key_id !== null;
  } finally {
    opened.db.close();
  }
}

/** A database and the files that SQLite keeps beside it. */
const SUFFIXES = ["", "-wal", "-shm", "-journal"];

/**
 * Whether there is a store. Refuses a path that is, or could become, another
 * file of this application, and a file that is not a context store. It never
 * opens a file directly: closing it would end the locks that this process holds
 * on it, and it could be the main database under another name.
 */
export function findContext({ dataDir, historyDir, keyFile, context: { path } }: Config): boolean {
  const target = canonical(path);
  for (const other of [join(dataDir, "ting.db"), join(historyDir, HISTORY_FILE), keyFile]) {
    const name = canonical(other);
    const isShared = SUFFIXES.some((mine) => SUFFIXES.some((theirs) => target + mine === name + theirs || isSameFile(path + mine, other + theirs)));
    if (isShared) throw new Error(`The context store cannot be at ${path}, because that is or belongs to ${other}. Check TING_CONTEXT_DB and TING_CONTEXT_DIR. Nothing was changed.`);
  }
  for (const suffix of SUFFIXES) {
    const found = entry(path + suffix);
    // A second name could be used by another program, and SQLite cannot share a file under two names.
    if (found && (!found.isFile() || found.nlink > 1 || found.uid !== process.getuid?.())) {
      throw new Error(`The context store needs a regular file of its own that belongs to the user of the server, which ${path + suffix} is not. Check TING_CONTEXT_DB and TING_CONTEXT_DIR. Nothing was changed.`);
    }
  }
  // Empty is also what remains if a process ends right after it has made the file.
  if (!entry(path)?.size) return false;
  if (applicationId(path) !== CONTEXT_ID) throw new Error(`The file at ${path} is not a ${CONTEXT.name}. Check TING_CONTEXT_DB and TING_CONTEXT_DIR. Nothing was changed.`);
  return true;
}

/** Read from the file alone, without locks, recovery, or files beside it. The ID is there from the first commit on. */
function applicationId(path: string): number | null {
  const location = pathToFileURL(path);
  location.searchParams.set("immutable", "1");
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(location, { readOnly: true });
    return pragma(db, "application_id");
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

function entry(path: string): Stats | undefined {
  return lstatSync(path, { throwIfNoEntry: false });
}

function isSameFile(a: string, b: string): boolean {
  const [one, two] = [a, b].map((path) => statSync(path, { throwIfNoEntry: false }));
  return one !== undefined && two !== undefined && one.dev === two.dev && one.ino === two.ino;
}

/** The path without links, also if the end of it does not exist yet. */
function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(canonical(parent), basename(path));
  }
}
