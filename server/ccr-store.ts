import { ContextAccess, type ContextRequest } from "./context-access.ts";
import { MAX_ENTRY_BYTES, type ContextStore } from "./context-store.ts";
import type { Reservation, WorkBudget } from "./inference/budget.ts";

/** Estimated Map/object overhead per volatile CCR entry for WorkBudget accounting. */
const ENTRY_OVERHEAD_BYTES = 256;

export interface CcrPutInput {
  keyId: string;
  hash: string;
  comboId: string;
  toolName?: string | null;
  originalTokens?: number | null;
  originalItemCount?: number | null;
  compressedItemCount?: number | null;
  payload: Uint8Array;
}

export interface CcrEntry {
  keyId: string;
  hash: string;
  comboId: string;
  toolName: string | null;
  originalTokens: number | null;
  originalItemCount: number | null;
  compressedItemCount: number | null;
  payload: Buffer;
  /** Releases any WorkBudget reservation backing `payload`. Idempotent. */
  release?: (() => void) | undefined;
}

/**
 * Unified interface for CCR original-content storage, backed by encrypted
 * `context.db` normally and by a bounded process-local RAM LRU for requests
 * specifying `store: false`.
 */
export interface CcrStore {
  put(input: CcrPutInput, request?: ContextRequest): Promise<boolean>;
  get(keyId: string, hash: string, request?: ContextRequest): Promise<CcrEntry | null>;
  refresh(keyId: string, hashes: readonly string[], minExpiresAt?: number, request?: ContextRequest): Promise<number>;
}

export interface VolatileCcrOptions {
  maxBytes: number;
  ttlMs: number;
  maxEntryBytes?: number;
  work: WorkBudget;
  now?: () => number;
}

interface VolatileCcrRecord {
  keyId: string;
  hash: string;
  comboId: string;
  toolName: string | null;
  originalTokens: number | null;
  originalItemCount: number | null;
  compressedItemCount: number | null;
  payload: Buffer;
  bytes: number;
  lastUsedAt: number;
  expiresAt: number;
}

const mapKey = (keyId: string, hash: string) => JSON.stringify([keyId, hash]);

/**
 * Process-local volatile RAM LRU for `store: false` CCR entries.
 * Never opens or writes `context.db`. Accounted inside `WorkBudget`.
 */
export class VolatileCcrStore implements CcrStore {
  private readonly maxBytes: number;
  private readonly ttlMs: number;
  private readonly maxEntryBytes: number;
  private readonly memory: Reservation;
  private readonly now: () => number;
  /** Insertion order matches LRU order: oldest first, MRU last. */
  private readonly entries = new Map<string, VolatileCcrRecord>();
  private totalBytes = 0;
  private closed = false;

  constructor(options: VolatileCcrOptions) {
    this.maxBytes = Math.max(0, options.maxBytes);
    this.ttlMs = Math.max(1, options.ttlMs);
    this.maxEntryBytes = options.maxEntryBytes ?? MAX_ENTRY_BYTES;
    this.memory = options.work.reservation();
    this.now = options.now ?? Date.now;
  }

  get sizeBytes(): number {
    return this.totalBytes;
  }

  get count(): number {
    return this.entries.size;
  }

  async put(input: CcrPutInput): Promise<boolean> {
    if (this.closed || input.keyId === "" || input.hash === "" || input.comboId === "" || input.payload.byteLength === 0) {
      return false;
    }
    const bytes = input.payload.byteLength + ENTRY_OVERHEAD_BYTES;
    if (input.payload.byteLength > this.maxEntryBytes || bytes > this.maxBytes) {
      return false;
    }
    const now = this.now();
    this.purgeExpired(now);

    const key = mapKey(input.keyId, input.hash);
    const existing = this.entries.get(key);
    if (existing) {
      if (!existing.payload.equals(input.payload)) {
        // Never overwrite different content under an existing live hash.
        return false;
      }
      existing.lastUsedAt = now;
      existing.expiresAt = now + this.ttlMs;
      this.touch(key, existing);
      return true;
    }

    // Evict LRU entries until both maxBytes and WorkBudget can accommodate the new entry.
    while (this.totalBytes + bytes > this.maxBytes && this.entries.size > 0) {
      this.evictOldest();
    }
    while (!this.memory.hold(this.totalBytes + bytes)) {
      if (this.entries.size === 0) return false;
      this.evictOldest();
    }

    const record: VolatileCcrRecord = {
      keyId: input.keyId,
      hash: input.hash,
      comboId: input.comboId,
      toolName: input.toolName ?? null,
      originalTokens: input.originalTokens ?? null,
      originalItemCount: input.originalItemCount ?? null,
      compressedItemCount: input.compressedItemCount ?? null,
      payload: Buffer.from(input.payload),
      bytes,
      lastUsedAt: now,
      expiresAt: now + this.ttlMs,
    };
    this.entries.set(key, record);
    this.totalBytes += bytes;
    return true;
  }

  async get(keyId: string, hash: string): Promise<CcrEntry | null> {
    if (this.closed) return null;
    const now = this.now();
    const key = mapKey(keyId, hash);
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now) {
      this.remove(key, entry);
      return null;
    }
    entry.lastUsedAt = now;
    entry.expiresAt = now + this.ttlMs;
    this.touch(key, entry);
    return {
      keyId: entry.keyId,
      hash: entry.hash,
      comboId: entry.comboId,
      toolName: entry.toolName,
      originalTokens: entry.originalTokens,
      originalItemCount: entry.originalItemCount,
      compressedItemCount: entry.compressedItemCount,
      payload: Buffer.from(entry.payload),
    };
  }

  async refresh(keyId: string, hashes: readonly string[], minExpiresAt = 0): Promise<number> {
    if (this.closed || hashes.length === 0) return 0;
    const now = this.now();
    const unique = new Set(hashes);
    let refreshed = 0;
    for (const hash of unique) {
      if (hash === "") continue;
      const key = mapKey(keyId, hash);
      const entry = this.entries.get(key);
      if (!entry) continue;
      if (entry.expiresAt <= now) {
        this.remove(key, entry);
        continue;
      }
      entry.lastUsedAt = now;
      entry.expiresAt = Math.max(now + this.ttlMs, minExpiresAt);
      this.touch(key, entry);
      refreshed += 1;
    }
    return refreshed;
  }

  close(): void {
    this.closed = true;
    this.entries.clear();
    this.totalBytes = 0;
    this.memory.release();
  }

  private purgeExpired(now: number): void {
    let changed = false;
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(key);
        this.totalBytes -= entry.bytes;
        changed = true;
      }
    }
    if (changed) this.memory.hold(this.totalBytes);
  }

  private evictOldest(): void {
    const first = this.entries.entries().next();
    if (first.done) return;
    const [key, entry] = first.value;
    this.remove(key, entry);
  }

  private remove(key: string, entry: VolatileCcrRecord): void {
    this.entries.delete(key);
    this.totalBytes -= entry.bytes;
    this.memory.hold(this.totalBytes);
  }

  private touch(key: string, entry: VolatileCcrRecord): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
  }
}

/**
 * Persistent CCR entry store backed by encrypted `context.db` (`ccr_entries`).
 * Uses `ContextAccess` (worker thread) in production, or a direct
 * `ContextStore` for synchronous/virtual-clock unit tests.
 */
export class PersistentCcrStore implements CcrStore {
  private readonly backend: ContextAccess | ContextStore;
  private readonly work: WorkBudget | undefined;

  constructor(backend: ContextAccess | ContextStore, work?: WorkBudget) {
    this.backend = backend;
    this.work = work;
  }

  async put(input: CcrPutInput, request: ContextRequest = { store: undefined }): Promise<boolean> {
    if (request.store === false) return false;
    const key = { key_id: input.keyId, ccr_hash: input.hash };
    const fields = {
      combo_id: input.comboId,
      tool_name: input.toolName ?? null,
      original_tokens: input.originalTokens ?? null,
      original_item_count: input.originalItemCount ?? null,
      compressed_item_count: input.compressedItemCount ?? null,
    };
    if (this.backend instanceof ContextAccess) {
      return this.backend.put("ccr_entries", key, fields, input.payload, request);
    }
    return this.backend.put("ccr_entries", key, fields, input.payload);
  }

  async get(keyId: string, hash: string, request: ContextRequest = { store: undefined }): Promise<CcrEntry | null> {
    if (request.store === false) return null;
    const key = { key_id: keyId, ccr_hash: hash };
    if (this.backend instanceof ContextAccess) {
      if (this.work) {
        const held = await this.backend.getWithin("ccr_entries", key, { maxBytes: MAX_ENTRY_BYTES, work: this.work }, request);
        if (!held) return null;
        return {
          keyId,
          hash,
          comboId: held.fields.combo_id,
          toolName: held.fields.tool_name,
          originalTokens: held.fields.original_tokens,
          originalItemCount: held.fields.original_item_count,
          compressedItemCount: held.fields.compressed_item_count,
          payload: held.payload,
          release: () => held.memory.release(),
        };
      }
      const entry = await this.backend.get("ccr_entries", key, request);
      if (!entry) return null;
      return {
        keyId,
        hash,
        comboId: entry.fields.combo_id,
        toolName: entry.fields.tool_name,
        originalTokens: entry.fields.original_tokens,
        originalItemCount: entry.fields.original_item_count,
        compressedItemCount: entry.fields.compressed_item_count,
        payload: entry.payload,
      };
    }
    const entry = this.backend.get("ccr_entries", key);
    if (!entry) return null;
    return {
      keyId,
      hash,
      comboId: entry.fields.combo_id,
      toolName: entry.fields.tool_name,
      originalTokens: entry.fields.original_tokens,
      originalItemCount: entry.fields.original_item_count,
      compressedItemCount: entry.fields.compressed_item_count,
      payload: entry.payload,
    };
  }

  async refresh(keyId: string, hashes: readonly string[], minExpiresAt = 0, request: ContextRequest = { store: undefined }): Promise<number> {
    if (request.store === false || hashes.length === 0) return 0;
    if (this.backend instanceof ContextAccess) {
      return this.backend.refreshCcr(keyId, hashes, minExpiresAt, request);
    }
    return this.backend.refreshCcr(keyId, hashes, minExpiresAt);
  }
}

/**
 * Dual-backed CCR store routing `store: false` requests strictly to the
 * volatile RAM LRU (never opening or writing `context.db`) and all other
 * requests to encrypted persistent `context.db`.
 */
export class CcrEntryStore implements CcrStore {
  private readonly persistent: CcrStore;
  private readonly volatile: VolatileCcrStore;

  constructor(persistent: CcrStore, volatile: VolatileCcrStore) {
    this.persistent = persistent;
    this.volatile = volatile;
  }

  put(input: CcrPutInput, request?: ContextRequest): Promise<boolean> {
    return request?.store === false ? this.volatile.put(input) : this.persistent.put(input, request);
  }

  get(keyId: string, hash: string, request?: ContextRequest): Promise<CcrEntry | null> {
    return request?.store === false ? this.volatile.get(keyId, hash) : this.persistent.get(keyId, hash, request);
  }

  refresh(keyId: string, hashes: readonly string[], minExpiresAt = 0, request?: ContextRequest): Promise<number> {
    return request?.store === false ? this.volatile.refresh(keyId, hashes, minExpiresAt) : this.persistent.refresh(keyId, hashes, minExpiresAt, request);
  }
}
