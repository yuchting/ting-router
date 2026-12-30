import { statSync } from "node:fs";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { Config } from "./config.ts";
import { findContext, openContext, openContextReader, PAYLOAD_TABLES, type PayloadTable } from "./context-format.ts";
import { transaction } from "./database.ts";
import { AppError } from "./errors.ts";
import { keyStateFor, SEAL_BYTES, type SecretStore } from "./secret-store.ts";
import type { ContextStats } from "../shared/context-types.ts";

/** Limit of one encrypted payload. */
export const MAX_ENTRY_BYTES = 32 * 1024 * 1024;
/** The expiry is authenticated, so moving it means encrypting the payload again. Smaller steps are not worth that. */
const REFRESH_MS = 60 * 60 * 1000;
/** Limits of one step of the cleanup, so that nobody waits long for the lock. */
const STEP_ROWS = 200;
const STEP_BYTES = 16 * 1024 * 1024;
/** Free pages that one step returns to the file system: 4 MiB. */
const VACUUM_PAGES = 1_024;
/** Earlier than any expiry, to find an entry that has expired but is still there. */
const EVER = Number.MIN_SAFE_INTEGER;

/** What identifies an entry. The names are those of the columns. */
export interface ContextKeys {
  signature_sidecar: {
    key_id: string; combo_id: string; session_digest: string; provider_id: string; credential_fingerprint: string; issued_endpoint_url: string;
    upstream_model: string; protocol: string; block_position: number; block_prefix_hash: string; turn_hash: string;
  };
  response_chains: { key_id: string; route_id: string; response_id: string };
  prefix_snapshots: { lineage_id: string; turn_seq: number };
}

/** What is stored readably beside the payload. For a part of an answer, all of it is authenticated with the payload. */
export interface ContextFields {
  signature_sidecar: { blob_digest: string; rejected: 0 | 1 };
  response_chains: { parent_response_id: string | null; turn_count: number };
  prefix_snapshots: { prefix_hash: string; forwarded_count: number };
}

export interface ContextEntry<Table extends PayloadTable> {
  fields: ContextFields[Table];
  payload: Buffer;
}

type SidecarKey = ContextKeys["signature_sidecar"];
/** Everything about a part of an answer but its place in the conversation. */
export type IssuerScope = Omit<SidecarKey, "block_position" | "block_prefix_hash" | "turn_hash">;
/** A stored part of an answer without its content. Only what was read from the columns, so it can say where to look, but proves nothing. */
export type IssuedEntry = Omit<SidecarKey, keyof IssuerScope> & ContextFields["signature_sidecar"] & { size_bytes: number };
/** One part, and not another one that was stored in its place. */
export interface IssuedPart {
  key: SidecarKey;
  digest: string;
}

/** The order of the key columns is part of what is authenticated. */
const KEYS: { [Table in PayloadTable]: readonly (keyof ContextKeys[Table] & string)[] } = {
  signature_sidecar: ["key_id", "combo_id", "session_digest", "provider_id", "credential_fingerprint", "issued_endpoint_url", "upstream_model", "protocol", "block_position", "block_prefix_hash", "turn_hash"],
  response_chains: ["key_id", "route_id", "response_id"],
  prefix_snapshots: ["lineage_id", "turn_seq"],
};
const SCOPE = ["key_id", "combo_id", "session_digest", "provider_id", "credential_fingerprint", "issued_endpoint_url", "upstream_model", "protocol"] as const satisfies readonly (keyof IssuerScope)[];
const FIELDS: { [Table in PayloadTable]: readonly (keyof ContextFields[Table] & string)[] } = {
  signature_sidecar: ["blob_digest", "rejected"],
  response_chains: ["parent_response_id", "turn_count"],
  prefix_snapshots: ["prefix_hash", "forwarded_count"],
};

export interface Deleted {
  entries: number;
  /** Of their payloads. */
  bytes: number;
}

/**
 * Encrypted state of conversations, for a limited time and in a limited space.
 * An entry can be gone at any moment, so every caller needs a way to go on
 * without it. The file is opened, or created, only when an entry needs it.
 *
 * The key file is the one of the stored credentials. If it is missing or does
 * not fit the entries, reading and writing fail until it is put back or the
 * entries are purged; no other key is ever created or used for them.
 */
export class ContextStore {
  private readonly config: Config;
  private readonly secrets: SecretStore;
  private readonly now: () => number;
  private db: DatabaseSync | null = null;
  /** For peek() only. */
  private reader: DatabaseSync | null = null;
  private closed = false;

  constructor(config: Config, secrets: SecretStore, now: () => number = Date.now) {
    this.config = config;
    this.secrets = secrets;
    this.now = now;
  }

  /**
   * Stores or replaces an entry, after deleting the ones that were not used for
   * the longest time if there is no room. All of that happens, or nothing.
   * Returns false if the payload is empty or too large, its lineage is gone, or
   * it is a part of an answer that was rejected: that stays so. The same if the
   * present entry is damaged, because then nobody knows whether it was rejected.
   */
  put<Table extends PayloadTable>(table: Table, key: ContextKeys[Table], fields: ContextFields[Table], payload: Uint8Array): boolean {
    const { maxBytes, ttlMs } = this.config.context;
    if (!isStorable(this.config, payload.byteLength)) return false;
    const size = payload.byteLength + SEAL_BYTES;
    const db = this.open();
    return transaction(db, () => {
      const owner = ownerOf(db, table, key);
      if (owner === undefined) return false;
      const now = this.now();
      const expiresAt = now + ttlMs;
      // Before anything is deleted: the last entry of another key must not be replaced either.
      const sealed = this.seal(db, payload, scope(table, key, owner, expiresAt, fields));
      if (table === "signature_sidecar") {
        const present = this.recorded(db, key as SidecarKey);
        if (present === "damaged" || (present?.rejected === 1 && present.blob_digest === (fields as ContextFields["signature_sidecar"]).blob_digest)) return false;
      }
      const identity = KEYS[table].map((name) => key[name] as SQLInputValue);
      db.prepare(`DELETE FROM ${table} WHERE ${matching(table)}`).run(...identity);
      const lineage = lineageOf(table, key);
      evict(db, maxBytes - size, Infinity, lineage);
      const row: Record<string, SQLInputValue> = {
        ...Object.fromEntries(KEYS[table].map((name, index) => [name, identity[index]!])),
        ...Object.fromEntries(FIELDS[table].map((name) => [name, fields[name] as SQLInputValue])),
        ...(table === "prefix_snapshots" ? {} : { created_at: now }), size_bytes: size, last_used_at: now, expires_at: expiresAt, payload_enc: sealed,
      };
      const names = Object.keys(row);
      db.prepare(`INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(...Object.values(row));
      if (lineage !== null) extend(db, lineage, now, expiresAt);
      return true;
    });
  }

  /** Null if there is no such entry, or it has expired. Fails if it cannot be decrypted. */
  get<Table extends PayloadTable>(table: Table, key: ContextKeys[Table]): ContextEntry<Table> | null {
    if (!this.db && !this.closed && !findContext(this.config)) return null;
    const db = this.open();
    return transaction(db, () => {
      const now = this.now();
      const found = this.find(db, table, key, now);
      if (!found) return null;
      const { id, owner, fields, payload } = found;
      const expiresAt = now + this.config.context.ttlMs;
      if (Math.abs(expiresAt - found.expiresAt) < REFRESH_MS) {
        db.prepare(`UPDATE ${table} SET last_used_at = ? WHERE rowid = ?`).run(now, id);
      } else {
        db.prepare(`UPDATE ${table} SET last_used_at = ?, expires_at = ?, payload_enc = ? WHERE rowid = ?`).run(now, expiresAt, this.seal(db, payload, scope(table, key, owner, expiresAt, fields)), id);
      }
      const lineage = lineageOf(table, key);
      if (lineage !== null) extend(db, lineage, now, expiresAt);
      return { fields, payload };
    });
  }

  /**
   * Like get(), but it does not count as a use: the entry keeps its place in the
   * order and its expiry. The connection cannot write, and waits for no writer.
   * Fails if the payload has more than maxBytes, without reading or decrypting it.
   */
  peek<Table extends PayloadTable>(table: Table, key: ContextKeys[Table], maxBytes = Infinity): ContextEntry<Table> | null {
    if (this.closed) throw unavailable("The context store is closed.");
    const db = (this.reader ??= openContextReader(this.config));
    if (!db) return null;
    // An entry, its size and its lineage have to be of the same moment.
    db.exec("BEGIN");
    try {
      const now = this.now();
      if (sizeOf(db, table, key, now) > maxBytes) throw new AppError(503, "context_too_large", "The entry is larger than its reader allows.");
      const found = this.find(db, table, key, now);
      return found && { fields: found.fields, payload: found.payload };
    } finally {
      db.exec("ROLLBACK");
    }
  }

  /**
   * What one issuer has given to one session, without the payloads and the
   * newest first. Like peek(), it changes nothing and waits for no writer.
   * Nothing is authenticated: ask verified() or peek() before an entry is used.
   */
  issued(scope: IssuerScope, limit: number): IssuedEntry[] {
    if (this.closed) throw unavailable("The context store is closed.");
    const db = (this.reader ??= openContextReader(this.config));
    if (!db) return [];
    // With the plus sign, SQLite searches for the scope instead of walking through all entries from the newest one on.
    return db
      .prepare(`SELECT block_position, block_prefix_hash, turn_hash, blob_digest, rejected, size_bytes FROM signature_sidecar WHERE ${SCOPE.map((name) => `${name} = ?`).join(" AND ")} AND expires_at > ? ORDER BY +rowid DESC LIMIT ?`)
      .all(...SCOPE.map((name) => scope[name]), this.now(), limit) as unknown as IssuedEntry[];
  }

  /**
   * Those of the listed entries that are still there, are what the list says,
   * and were not rejected. That is known from the payloads, which are decrypted
   * one after the other and never leave this method. One that has another size
   * than in the list is not read. Like peek(), it changes nothing.
   */
  verified(issuer: IssuerScope, entries: readonly IssuedEntry[]): IssuedEntry[] {
    if (this.closed) throw unavailable("The context store is closed.");
    const db = (this.reader ??= openContextReader(this.config));
    if (!db) return [];
    const present = db.prepare(`SELECT expires_at, payload_enc FROM signature_sidecar WHERE ${matching("signature_sidecar")} AND expires_at > ? AND blob_digest = ? AND rejected = 0 AND length(payload_enc) = ?`);
    const open = this.secrets.opener();
    const now = this.now();
    return entries.filter(({ block_position, block_prefix_hash, turn_hash, blob_digest, size_bytes }) => {
      const key: SidecarKey = { ...issuer, block_position, block_prefix_hash, turn_hash };
      const row = present.get(...KEYS.signature_sidecar.map((name) => key[name]), now, blob_digest, size_bytes);
      if (!row) return false;
      try {
        // It opens only with the digest and the state that it was sealed with.
        open(row.payload_enc as Uint8Array, scope("signature_sidecar", key, key.key_id, Number(row.expires_at), { blob_digest, rejected: 0 }));
        return true;
      } catch (error) {
        if (error instanceof AppError) return false;
        throw error;
      }
    });
  }

  /**
   * Marks parts that their issuer does not accept any more, all or none. The
   * payload goes, so taking back the mark does not bring the part back. Says for
   * each one whether that is stored now: not if its entry is gone, or has another
   * part by now, which is left alone.
   */
  reject(parts: readonly IssuedPart[]): boolean[] {
    if (!this.db && !this.closed && !findContext(this.config)) return parts.map(() => false);
    const db = this.open();
    return transaction(db, () => {
      const where = matching("signature_sidecar");
      const listed = db.prepare(`SELECT blob_digest, expires_at FROM signature_sidecar WHERE ${where}`);
      const mark = db.prepare(`UPDATE signature_sidecar SET blob_digest = ?, rejected = 1, size_bytes = ?, payload_enc = ? WHERE ${where}`);
      return parts.map(({ key, digest }) => {
        const identity = KEYS.signature_sidecar.map((name) => key[name]);
        const row = listed.get(...identity);
        // Another digest counts only if it is authentic.
        if (!row || (row.blob_digest !== digest && this.recorded(db, key) !== "damaged")) return false;
        const rest = this.withoutPart(db, key, digest, Number(row.expires_at));
        mark.run(digest, rest.length, rest, ...identity);
        return true;
      });
    });
  }

  close(): void {
    this.closed = true;
    this.reader?.close();
    this.reader = null;
    this.db?.close();
    this.db = null;
  }

  /** What is authentic about an entry, also if it has expired. */
  private recorded(db: DatabaseSync, key: SidecarKey): ContextFields["signature_sidecar"] | "damaged" | null {
    try {
      return this.find(db, "signature_sidecar", key, EVER)?.fields ?? null;
    } catch (error) {
      if (error instanceof AppError) return "damaged";
      throw error;
    }
  }

  /** The payload of a rejected part. Without the right key it is one that can never be opened, so that a rejection needs no key. */
  private withoutPart(db: DatabaseSync, key: SidecarKey, digest: string, expiresAt: number): Buffer {
    try {
      return this.seal(db, Buffer.alloc(1), scope("signature_sidecar", key, key.key_id, expiresAt, { blob_digest: digest, rejected: 1 }));
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      // The database takes only what names the key of the other entries.
      return Buffer.concat([Buffer.from([1]), Buffer.from(keyIdOf(db)!, "hex")], SEAL_BYTES + 1);
    }
  }

  private find<Table extends PayloadTable>(db: DatabaseSync, table: Table, key: ContextKeys[Table], now: number): (ContextEntry<Table> & { id: SQLInputValue; owner: string; expiresAt: number }) | null {
    const row = db
      .prepare(`SELECT rowid AS id, ${FIELDS[table].join(", ")}, expires_at, payload_enc FROM ${table} WHERE ${matching(table)} AND expires_at > ?`)
      .get(...KEYS[table].map((name) => key[name] as SQLInputValue), now);
    const owner = ownerOf(db, table, key);
    if (!row || owner === undefined) return null;
    const expiresAt = Number(row.expires_at);
    const fields = Object.fromEntries(FIELDS[table].map((name) => [name, row[name]])) as unknown as ContextFields[Table];
    const payload = this.openPayload(row.payload_enc as Uint8Array, scope(table, key, owner, expiresAt, fields));
    return { id: row.id!, owner, expiresAt, payload, fields };
  }

  private open(): DatabaseSync {
    if (this.closed) throw unavailable("The context store is closed.");
    return (this.db ??= openContext(this.config));
  }

  /** The state of the stored credentials is checked by the secret store, that of the entries here. */
  private seal(db: DatabaseSync, payload: Uint8Array, context: string): Buffer {
    const sealedWith = keyIdOf(db);
    const state = sealedWith === null ? "ready" : keyStateFor(this.config.keyFile, sealedWith);
    if (state !== "ready") throw new AppError(503, `context_key_${state}`, `The provider key file is ${state === "mismatch" ? "another one" : state}, but the context store holds entries encrypted with the original. Put the original file back, or purge the context store.`);
    return this.secrets.seal(payload, context);
  }

  private openPayload(sealed: Uint8Array, context: string): Buffer {
    try {
      return this.secrets.openBytes(sealed, context);
    } catch (error) {
      if (error instanceof AppError) throw unavailable("An entry of the context store cannot be decrypted. Check the provider key file.");
      throw error;
    }
  }
}

/** Whether a payload of this size can be stored at all. */
export function isStorable({ context: { maxBytes } }: Config, bytes: number): boolean {
  return bytes > 0 && bytes + SEAL_BYTES <= Math.min(MAX_ENTRY_BYTES, maxBytes);
}

function unavailable(message: string): AppError {
  return new AppError(503, "context_unavailable", message);
}

function keyIdOf(db: DatabaseSync): string | null {
  return db.prepare("SELECT secret_key_id FROM context_meta").get()!.secret_key_id as string | null;
}

const matching = (table: PayloadTable) => KEYS[table].map((name) => `${name} = ?`).join(" AND ");

const lineageOf = <Table extends PayloadTable>(table: Table, key: ContextKeys[Table]) => (table === "prefix_snapshots" ? (key as ContextKeys["prefix_snapshots"]).lineage_id : null);

/** Of the payload, or 0 if there is no such entry. SQLite knows the length of a value without reading it. */
function sizeOf<Table extends PayloadTable>(db: DatabaseSync, table: Table, key: ContextKeys[Table], now: number): number {
  const row = db.prepare(`SELECT length(payload_enc) AS size FROM ${table} WHERE ${matching(table)} AND expires_at > ?`).get(...KEYS[table].map((name) => key[name] as SQLInputValue), now);
  return row ? Number(row.size) - SEAL_BYTES : 0;
}

/** The API key that the entry belongs to. A snapshot has the one of its lineage. */
function ownerOf<Table extends PayloadTable>(db: DatabaseSync, table: Table, key: ContextKeys[Table]): string | undefined {
  const lineage = lineageOf(table, key);
  if (lineage === null) return (key as ContextKeys["response_chains"]).key_id;
  return db.prepare("SELECT key_id FROM prefix_lineages WHERE lineage_id = ?").get(lineage)?.key_id as string | undefined;
}

/**
 * Authenticated with the payload. As JSON, no two different entries have the
 * same text. The digest of a part and whether it was rejected decide about what
 * is sent, so they belong to it.
 */
function scope<Table extends PayloadTable>(table: Table, key: ContextKeys[Table], owner: string, expiresAt: number, fields: ContextFields[Table]): string {
  const decisive = table === "signature_sidecar" ? FIELDS[table].map((name) => fields[name]) : [];
  return JSON.stringify(["ting-context-v1", table, owner, expiresAt, ...KEYS[table].map((name) => key[name]), ...decisive]);
}

/** A lineage lives at least as long as its snapshots, because they are deleted with it. */
function extend(db: DatabaseSync, lineage: string, now: number, expiresAt: number): void {
  db.prepare("UPDATE prefix_lineages SET last_used_at = max(last_used_at, ?), expires_at = max(expires_at, ?) WHERE lineage_id = ?").run(now, expiresAt, lineage);
}

function totalBytes(db: DatabaseSync): number {
  return Number(db.prepare("SELECT total_bytes FROM context_meta").get()!.total_bytes);
}

/**
 * Deletes the entries that were not used for the longest time, until the others
 * fit. Between equal times, the order of the tables and then that of the rows
 * decides. A lineage that loses its last snapshot goes too, except the given one.
 */
function evict(db: DatabaseSync, maxBytes: number, maxRows: number, kept: string | null): Deleted {
  const deleted = { entries: 0, bytes: 0 };
  const excess = totalBytes(db) - maxBytes;
  if (excess <= 0) return deleted;
  const queues = PAYLOAD_TABLES.map((table) => {
    const oldest = db.prepare(`SELECT rowid AS id, last_used_at AS at, size_bytes AS size, ${table === "prefix_snapshots" ? "lineage_id" : "NULL"} AS lineage FROM ${table} ORDER BY last_used_at, rowid LIMIT 1`);
    return { oldest, remove: db.prepare(`DELETE FROM ${table} WHERE rowid = ?`), head: oldest.get() };
  });
  const removeLineage = db.prepare("DELETE FROM prefix_lineages WHERE lineage_id = ? AND size_bytes = 0");
  while (deleted.bytes < excess && deleted.entries < maxRows && !(maxRows !== Infinity && deleted.bytes >= STEP_BYTES)) {
    const next = queues.reduce((first, queue) => (queue.head && (!first.head || Number(queue.head.at) < Number(first.head.at)) ? queue : first));
    if (!next.head) break;
    const { id, size, lineage } = next.head;
    next.remove.run(id!);
    if (lineage !== null && lineage !== kept) removeLineage.run(lineage!);
    deleted.entries += 1;
    deleted.bytes += Number(size);
    next.head = next.oldest.get();
  }
  return deleted;
}

/** Payloads come first, so a lineage has none left that would go with it uncounted. */
function deleteExpired(db: DatabaseSync, until: number): Deleted {
  const deleted = { entries: 0, bytes: 0 };
  for (const table of [...PAYLOAD_TABLES, "prefix_lineages"] as const) {
    const rows = db.prepare(`SELECT rowid AS id, size_bytes FROM ${table} WHERE expires_at <= ? ORDER BY expires_at, rowid LIMIT ?`).all(until, STEP_ROWS - deleted.entries);
    const remove = db.prepare(`DELETE FROM ${table} WHERE rowid = ?`);
    for (const { id, size_bytes: size } of rows) {
      if (deleted.bytes >= STEP_BYTES) return deleted;
      remove.run(id!);
      deleted.entries += 1;
      deleted.bytes += Number(size);
    }
  }
  return deleted;
}

/**
 * The cleanup: deletes what expires up to a time, then what is over the quota,
 * and shortens the file. Each step is one short transaction. The caller decides
 * what happens between two steps, and can stop after any of them. It needs no key.
 */
export function* pruning(db: DatabaseSync, { until, maxBytes }: { until: number; maxBytes: number }): Generator<undefined, Deleted, undefined> {
  const total = { entries: 0, bytes: 0 };
  // SQLite has no infinite integer.
  const latest = Math.min(until, Number.MAX_SAFE_INTEGER);
  for (;;) {
    const step = transaction(db, () => {
      const expired = deleteExpired(db, latest);
      return expired.entries > 0 ? expired : evict(db, maxBytes, STEP_ROWS, null);
    });
    if (step.entries === 0) break;
    total.entries += step.entries;
    total.bytes += step.bytes;
    yield;
  }
  const freePages = () => Number(db.prepare("PRAGMA freelist_count").get()?.freelist_count);
  for (let free = freePages(); free > 0; yield) {
    db.exec(`PRAGMA incremental_vacuum(${VACUUM_PAGES})`);
    const left = freePages();
    if (left >= free) break;
    free = left;
  }
  return total;
}

/** Deletes what expires up to a time, in the steps of pruning(). Null if there is no store; none is created. Whoever stops early has to call return(). */
export function* purging(config: Config, until: number): Generator<undefined, Deleted | null, undefined> {
  if (!findContext(config)) return null;
  const db = openContext(config);
  try {
    const deleted = yield* pruning(db, { until, maxBytes: Infinity });
    // Otherwise the space would come back only with a later checkpoint.
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    return deleted;
  } finally {
    db.close();
  }
}

/** The same, all at once for the caller. */
export function purgeContext(config: Config, until: number): Deleted | null {
  const steps = purging(config, until);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

/** Counts only: no payload is read, and nothing is changed. Null if there is no store. */
export function contextStats(config: Config, now = Date.now()): ContextStats | null {
  const db = openContextReader(config);
  if (!db) return null;
  try {
    // One consistent state for all numbers.
    db.exec("BEGIN");
    const count = (sql: string, ...values: number[]) => Number(db.prepare(`SELECT count(*) AS total FROM ${sql}`).get(...values)?.total);
    const tables = [...PAYLOAD_TABLES, "prefix_lineages"] as const;
    const { path } = config.context;
    return {
      payloadBytes: totalBytes(db),
      fileBytes: [path, `${path}-wal`].reduce((sum, file) => sum + (statSync(file, { throwIfNoEntry: false })?.size ?? 0), 0),
      rows: Object.fromEntries(tables.map((table) => [table, count(table)])) as ContextStats["rows"],
      expired: tables.reduce((sum, table) => sum + count(`${table} WHERE expires_at <= ?`, now), 0),
      key: keyStateFor(config.keyFile, keyIdOf(db)),
    };
  } finally {
    // This ends the transaction too.
    db.close();
  }
}
