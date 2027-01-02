import { DatabaseSync } from "node:sqlite";
import { assertCurrent, openAs, type DatabaseFormat } from "../database.ts";

/** In TING_HISTORY_DIR, by default the data directory. */
export const HISTORY_FILE = "history.db";
/** ASCII "TINH". A history file can never be taken for the main database. */
export const HISTORY_ID = 0x54494e48;

const MIGRATIONS = [
  `
  CREATE TABLE settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    detail_enabled INTEGER NOT NULL CHECK (detail_enabled IN (0, 1)),
    detail_days INTEGER CHECK (detail_days IN (7, 30, 180)),
    console_days INTEGER CHECK (console_days IN (7, 30, 180))
  ) STRICT;
  INSERT INTO settings VALUES (1, 0, 7, 7);
  CREATE TABLE requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    trace_id TEXT NOT NULL UNIQUE CHECK (length(trace_id) = 36),
    at INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
    protocol TEXT NOT NULL CHECK (protocol IN ('openai-chat', 'openai-responses', 'anthropic-messages')),
    stream INTEGER NOT NULL CHECK (stream IN (0, 1)),
    key_id TEXT,
    key_name TEXT,
    route_kind TEXT CHECK (route_kind IN ('model', 'combo')),
    route_id TEXT,
    alias TEXT,
    session TEXT,
    binding TEXT,
    profile_id TEXT,
    revision INTEGER,
    outcome TEXT NOT NULL CHECK (outcome IN ('completed', 'incomplete', 'failed', 'canceled', 'interrupted', 'unknown', 'denied')),
    status INTEGER,
    code TEXT CHECK (length(code) <= 64),
    detail TEXT NOT NULL CHECK (detail IN ('none', 'stored', 'dropped')),
    CHECK ((route_kind IS NULL) = (route_id IS NULL) AND (route_kind IS NULL) = (alias IS NULL))
  ) STRICT;
  CREATE INDEX requests_by_time ON requests (at);
  CREATE INDEX requests_by_key ON requests (key_id, at);
  CREATE INDEX requests_by_alias ON requests (alias, at);
  CREATE TABLE attempts (
    request_id INTEGER NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
    position INTEGER NOT NULL CHECK (position >= 0),
    at INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
    ready_ms INTEGER,
    model_id TEXT NOT NULL,
    provider_id TEXT,
    provider_name TEXT,
    upstream_model TEXT,
    reported_model TEXT,
    contacted INTEGER NOT NULL CHECK (contacted IN (0, 1)),
    outcome TEXT NOT NULL CHECK (outcome IN ('completed', 'incomplete', 'failed', 'canceled', 'unknown', 'skipped')),
    status INTEGER,
    code TEXT CHECK (length(code) <= 64),
    usage TEXT CHECK (usage IN ('final', 'partial')),
    input INTEGER CHECK (input >= 0),
    uncached_input INTEGER CHECK (uncached_input >= 0),
    cache_read INTEGER CHECK (cache_read >= 0),
    cache_write INTEGER CHECK (cache_write >= 0),
    cache_write_5m INTEGER CHECK (cache_write_5m >= 0),
    cache_write_1h INTEGER CHECK (cache_write_1h >= 0),
    output INTEGER CHECK (output >= 0),
    reasoning INTEGER CHECK (reasoning >= 0),
    price TEXT CHECK (json_valid(price)),
    cost_state TEXT CHECK (cost_state IN ('complete', 'assumed', 'partial', 'unknown')),
    cost INTEGER CHECK (cost >= 0),
    PRIMARY KEY (request_id, position),
    CHECK ((cost_state IS NOT NULL) = contacted AND (contacted = 1 OR usage IS NULL))
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE details (
    request_id INTEGER PRIMARY KEY REFERENCES requests(id) ON DELETE CASCADE,
    at INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    content TEXT NOT NULL CHECK (json_valid(content))
  ) STRICT;
  CREATE INDEX details_by_time ON details (at, bytes);
  CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    level TEXT NOT NULL CHECK (level IN ('info', 'warn', 'error')),
    source TEXT NOT NULL,
    event TEXT NOT NULL,
    summary TEXT NOT NULL CHECK (length(summary) <= 500),
    trace_id TEXT
  ) STRICT;
  CREATE INDEX events_by_time ON events (at);
  `,
  `
  ALTER TABLE requests ADD COLUMN mcp_check TEXT CHECK (mcp_check IN ('passed', 'warned', 'not_required'));
  ALTER TABLE attempts ADD COLUMN mcp_check TEXT CHECK (mcp_check IN ('passed', 'warned', 'not_required'));
  `,
  `
  ALTER TABLE requests ADD COLUMN modifier_skip_reason TEXT CHECK (modifier_skip_reason IN ('no_session'));
  `,
  `
  ALTER TABLE requests ADD COLUMN modifier_pipeline TEXT CHECK (modifier_pipeline IN ('applied', 'no_session', 'no_tools'));
  UPDATE requests SET modifier_pipeline = 'no_session' WHERE modifier_skip_reason = 'no_session';
  UPDATE requests SET modifier_pipeline = 'applied' WHERE profile_id IS NOT NULL AND modifier_skip_reason IS NULL;
  `,
];

/**
 * Usage, detail logs and console events. They have a file of their own, so that
 * its locks and its damage do not concern keys and providers. Both files still
 * share the space of a file system, unless TING_HISTORY_DIR is on another one.
 * The structure is checked when it is opened. The whole content is checked only
 * by backup and restore, because that can take long.
 */
export const HISTORY: DatabaseFormat = {
  name: "ting-router history file",
  applicationId: HISTORY_ID,
  migrations: MIGRATIONS,
  // Lets the file shrink after a purge without rewriting it.
  create: "PRAGMA auto_vacuum = INCREMENTAL",
  validate: () => undefined,
};

export function openHistory(path: string): DatabaseSync {
  const db = openAs(HISTORY, path);
  // A power failure can cost the last entries, but does not damage the file. Deleted texts are overwritten.
  db.exec("PRAGMA synchronous = NORMAL; PRAGMA secure_delete = ON; PRAGMA journal_size_limit = 16777216;");
  return db;
}

/** For queries. It never creates, upgrades or changes a file, so it needs one that the writing thread has prepared. */
export function openHistoryReader(path: string): DatabaseSync {
  const db = new DatabaseSync(path, { readOnly: true, timeout: 5_000 });
  try {
    assertCurrent(HISTORY, db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Limits the main file for writes over this connection. SQLite keeps no such limit in the file, and it does not cover the -wal file. */
export function limitFile(db: DatabaseSync, bytes: number): void {
  const size = Number(db.prepare("PRAGMA main.page_size").get()?.page_size);
  db.exec(`PRAGMA main.max_page_count = ${Math.ceil(bytes / size)}`);
}

/** Whether SQLite reported that the file, or the disk, is full. */
export function isFull(error: unknown): boolean {
  return ((error as { errcode?: number }).errcode ?? 0) % 256 === 13;
}
