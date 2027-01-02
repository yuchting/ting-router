import { createHash, randomUUID } from "node:crypto";
import { setImmediate as turnOfOthers } from "node:timers/promises";
import type { Protocol } from "../shared/provider-types.ts";
import type { CcrStore } from "./ccr-store.ts";
import { ContextAccess, type ContextRequest } from "./context-access.ts";
import { MAX_ENTRY_BYTES, type ContextStore } from "./context-store.ts";
import { AppError } from "./errors.ts";
import type { Reservation, WorkBudget } from "./inference/budget.ts";
import { canonicalJson, countValues, deepFreeze, isObject, JSON_LIMITS, parseJson, type JsonObject } from "./inference/json.ts";
import { isAnswerItem, unmarked } from "./inference/opaque-parts.ts";

const LEDGER_HASH_VERSION = "ting-prefix-ledger-v1";
const AFFINITY_VERSION = "ting-ledger-affinity-v1";
/** Yield to other requests after hashing this many canonical characters. */
const HASH_SLICE_CHARS = 1024 * 1024;
/** Maximum lineages retained per `(key_id, combo_id, session_digest, modifier_revision)` scope. */
export const DEFAULT_MAX_LINEAGES_PER_SCOPE = 32;
/** Rolling turn snapshots kept per lineage for fork/subagent backtracking. */
export const DEFAULT_MAX_SNAPSHOTS_PER_LINEAGE = 8;
/** Estimated JS overhead per volatile snapshot record for WorkBudget accounting. */
const SNAPSHOT_OVERHEAD_BYTES = 256;

/**
 * Returns the canonical JSON line for a single conversation item in the given
 * client protocol.
 *
 * Equalizations performed (for hashing only — stored/replayed items keep
 * their exact original serialization):
 * - Object key order is ignored (`canonicalJson`).
 * - `anthropic-messages`:
 *   - `cache_control` markers on message content blocks and on blocks inside
 *     `tool_result.content[]` are ignored (`unmarked` from `opaque-parts.ts`).
 *   - `message.content` and `tool_result.content` string shorthand `"..."`
 *     equals `[{ type: "text", text: "..." }]` (with no extra properties).
 *   - `tool_use.input` (including any nested `cache_control` field), IDs,
 *     `is_error`, `thinking`, `signature`, `redacted_thinking`, and opaque
 *     blocks are hashed verbatim.
 * - `openai-chat`:
 *   - `cache_control` markers on parts inside `message.content[]` are ignored.
 *   - `message.content` string shorthand `"..."` equals
 *     `[{ type: "text", text: "..." }]` (with no extra properties).
 *   - `tool_calls` (including raw `arguments` string), `tool_call_id`,
 *     `reasoning_content`, `reasoning`, and opaque parts are hashed verbatim.
 * - `openai-responses`:
 *   - Optional `status: "completed"` on assistant answer items (`isAnswerItem`
 *     from `opaque-parts.ts`) compares equal to omitting `status`.
 *   - Message `content` string shorthand `"..."` equals
 *     `[{ type: "output_text", text: "..." }]` for `role: "assistant"` or
 *     `[{ type: "input_text", text: "..." }]` for other roles.
 *   - `function_call_output.output` string shorthand `"..."` equals
 *     `[{ type: "input_text", text: "..." }]`.
 *   - `reasoning.encrypted_content`, `compaction`, `call_id`, `name`,
 *     `arguments`, `status` outside assistant answer items, high-precision
 *     numbers (`JSON.rawJSON`), and opaque items are hashed verbatim.
 */
export function canonicalItemLine(protocol: Protocol, item: unknown): string {
  switch (protocol) {
    case "anthropic-messages":
      return canonicalJson(normalizeAnthropicItem(item));
    case "openai-chat":
      return canonicalJson(normalizeChatItem(item));
    case "openai-responses":
      return canonicalJson(normalizeResponsesItem(item));
  }
}

/**
 * Computes incremental prefix hash chain digests for `items[0..i]` for every
 * index `i`. Uses no array-index keys: identical item sequences produce
 * identical prefix digests regardless of later tail items.
 */
export function hashPrefixItems(protocol: Protocol, items: readonly unknown[]): string[] {
  if (items.length === 0) return [];
  const hash = createHash("sha256");
  hash.update(canonicalJson([LEDGER_HASH_VERSION, protocol]), "utf8").update("\n");
  const chain: string[] = [];
  for (const item of items) {
    hash.update(canonicalItemLine(protocol, item), "utf8").update("\n");
    chain.push(hash.copy().digest("hex"));
  }
  return chain;
}

/**
 * Async variant of `hashPrefixItems` that yields periodically for very large
 * requests so the event loop remains responsive.
 */
export async function hashPrefixItemsAsync(protocol: Protocol, items: readonly unknown[], signal?: AbortSignal): Promise<string[]> {
  signal?.throwIfAborted();
  if (items.length === 0) return [];
  const hash = createHash("sha256");
  hash.update(canonicalJson([LEDGER_HASH_VERSION, protocol]), "utf8").update("\n");
  const chain: string[] = [];
  let chars = 0;
  for (const item of items) {
    const line = canonicalItemLine(protocol, item);
    hash.update(line, "utf8").update("\n");
    chain.push(hash.copy().digest("hex"));
    chars += line.length;
    if (chars >= HASH_SLICE_CHARS) {
      chars = 0;
      await turnOfOthers();
      signal?.throwIfAborted();
    }
  }
  return chain;
}

/**
 * Computes the model-independent cache-affinity hash per SPEC §2.3 over:
 * - client `protocol`
 * - thinking/reasoning config (including Anthropic `output_config.effort`)
 * - non-deferred `tools` shape (excluding tools with `defer_loading: true`)
 * - client cache TTL posture (`cache_control` TTL values and/or `prompt_cache_retention`)
 *
 * Excludes `system`, `instructions`, `tool_choice`, `context_management`,
 * `text`, `include`, `response_format`, non-effort `output_config` fields,
 * `model`, `stream`, `max_tokens`/`max_output_tokens`, conversation content,
 * deferred tools, and moved `cache_control` positions.
 */
export function computeCacheAffinityHash(protocol: Protocol, body: JsonObject): string {
  let parts: unknown[];
  switch (protocol) {
    case "anthropic-messages": {
      const tools = nonDeferredTools(body.tools).map(unmarked);
      const effort = isObject(body.output_config) ? body.output_config.effort : undefined;
      const ttls = collectAnthropicCachePosture(body);
      parts = [[body.thinking, effort], tools, ttls];
      break;
    }
    case "openai-responses": {
      const tools = nonDeferredTools(body.tools);
      parts = [body.reasoning, tools, body.prompt_cache_retention];
      break;
    }
    case "openai-chat": {
      const tools = nonDeferredTools(body.tools);
      const ttls = [body.prompt_cache_retention, collectChatCachePosture(body.messages)];
      parts = [[body.reasoning_effort, body.reasoning, body.thinking], tools, ttls];
      break;
    }
  }
  return createHash("sha256").update(canonicalJson([AFFINITY_VERSION, protocol, ...parts]), "utf8").digest("hex");
}

export interface LineageScope {
  keyId: string;
  comboId: string;
  sessionDigest: string;
  modifierRevision: string;
  cacheAffinityHash: string;
  /** Client protocol: modifier rules run once on the inbound body before any candidate. */
  protocol: Protocol;
}

export type LineageResolution =
  | {
      kind: "EXACT";
      lineageId: string;
      turnSeq: number;
      matchedCount: number;
      prefixHash: string;
      frozenItems: readonly unknown[];
      frozenSerialized: readonly string[];
      ccrHashes: readonly string[];
      itemHashes: readonly string[];
      /** Releases the caller-owned `WorkBudget` reservation for the returned items. Idempotent. */
      release(): void;
    }
  | {
      kind: "EXTEND";
      lineageId: string;
      turnSeq: number;
      isHead: boolean;
      matchedCount: number;
      prefixHash: string;
      frozenItems: readonly unknown[];
      frozenSerialized: readonly string[];
      ccrHashes: readonly string[];
      itemHashes: readonly string[];
      /** Releases the caller-owned `WorkBudget` reservation for the returned items. Idempotent. */
      release(): void;
    }
  | {
      kind: "COLD";
      itemHashes: readonly string[];
      release(): void;
    };

export interface CommitTurnInput {
  scope: LineageScope;
  /** Prior lineage match returned by `resolveLineage()`, or `null` for a cold start. */
  base: { lineageId: string; prefixHash: string } | null;
  /** Raw original client items whose canonical hashes form the content-hash chain. */
  rawItems: readonly unknown[];
  /** Forwarded items (frozen prefix + newly processed live zone) to replay verbatim. */
  forwardedItems: readonly unknown[];
  /** Optional pre-serialized JSON strings matching `forwardedItems` 1:1. */
  forwardedSerialized?: readonly string[];
  /** CCR hashes referenced by markers inside the forwarded items. */
  ccrHashes?: readonly string[];
}

export type CommitTurnResult =
  | {
      committed: true;
      lineageId: string;
      turnSeq: number;
      prefixHash: string;
      forked: boolean;
      deduplicated: boolean;
      /** Winning items actually stored in the ledger (differs from input on deduplication). */
      forwardedItems: readonly unknown[];
      forwardedSerialized: readonly string[];
      ccrHashes: readonly string[];
      /** Releases the caller-owned `WorkBudget` reservation for the returned items. Idempotent. */
      release(): void;
    }
  | {
      committed: false;
      lineageId: null;
      turnSeq: null;
      prefixHash: string;
      forked: false;
      deduplicated: false;
      forwardedItems: readonly [];
      forwardedSerialized: readonly [];
      ccrHashes: readonly [];
      release(): void;
    };

/**
 * Unified interface for multi-branch Prefix Ledger storage, backed by encrypted
 * `context.db` normally and by a bounded process-local RAM LRU for requests
 * specifying `store: false`.
 */
export interface PrefixLedgerBackend {
  resolveLineage(scope: LineageScope, rawItems: readonly unknown[], request?: ContextRequest): Promise<LineageResolution>;
  commitTurn(input: CommitTurnInput, request?: ContextRequest): Promise<CommitTurnResult>;
}

export interface VolatileLedgerOptions {
  maxBytes: number;
  ttlMs: number;
  maxEntryBytes?: number;
  maxLineagesPerScope?: number;
  maxSnapshotsPerLineage?: number;
  work: WorkBudget;
  ccr?: CcrStore;
  now?: () => number;
}

interface VolatileSnapshot {
  turnSeq: number;
  prefixHash: string;
  forwardedCount: number;
  items: readonly string[];
  ccrHashes: readonly string[];
  bytes: number;
  lastUsedAt: number;
  expiresAt: number;
}

interface VolatileLineage {
  lineageId: string;
  capKey: string;
  fullKey: string;
  keyId: string;
  headHash: string;
  nextTurnSeq: number;
  lastUsedAt: number;
  expiresAt: number;
  snapshots: VolatileSnapshot[];
}

interface SnapshotEnvelope {
  v: 1;
  protocol: Protocol;
  scope: {
    keyId: string;
    comboId: string;
    sessionDigest: string;
    modifierRevision: string;
    cacheAffinityHash: string;
  };
  prefixHash: string;
  forwardedCount: number;
  items: string[];
  ccrHashes: string[];
}

const capKeyOf = (scope: LineageScope) => JSON.stringify([scope.keyId, scope.comboId, scope.sessionDigest, scope.modifierRevision]);
const fullKeyOf = (scope: LineageScope) => JSON.stringify([scope.keyId, scope.comboId, scope.sessionDigest, scope.modifierRevision, scope.cacheAffinityHash]);

function serializeForwarded(input: CommitTurnInput): string[] {
  if (input.forwardedSerialized !== undefined) {
    if (input.forwardedSerialized.length !== input.forwardedItems.length) {
      throw new RangeError("forwardedSerialized length must match forwardedItems length.");
    }
    return [...input.forwardedSerialized];
  }
  return input.forwardedItems.map((item) => JSON.stringify(item));
}

function uniqueHashes(hashes: readonly string[] | undefined): string[] {
  if (!hashes || hashes.length === 0) return [];
  return [...new Set(hashes.filter((hash) => hash !== ""))];
}

function deserializeFrozenItems(serialized: readonly string[]): readonly unknown[] {
  return serialized.map((line) => {
    const parsed = parseJson(line);
    return typeof parsed === "object" && parsed !== null ? deepFreeze(parsed) : parsed;
  });
}

function buildEnvelopeBytes(scope: LineageScope, prefixHash: string, serialized: string[], ccrHashes: string[]): Buffer {
  const envelope: SnapshotEnvelope = {
    v: 1,
    protocol: scope.protocol,
    scope: {
      keyId: scope.keyId,
      comboId: scope.comboId,
      sessionDigest: scope.sessionDigest,
      modifierRevision: scope.modifierRevision,
      cacheAffinityHash: scope.cacheAffinityHash,
    },
    prefixHash,
    forwardedCount: serialized.length,
    items: serialized,
    ccrHashes,
  };
  return Buffer.from(JSON.stringify(envelope), "utf8");
}

function parseEnvelope(payload: Buffer): SnapshotEnvelope {
  const parsed = JSON.parse(payload.toString("utf8")) as SnapshotEnvelope;
  return parsed;
}

const NOOP = () => undefined;
/** Estimated memory cost of a caller-owned copy of serialized JSON items + parsed objects + CCR hash list. */
function returnedItemsCost(serialized: readonly string[], ccrHashes: readonly string[]): number {
  let bytes = 0;
  for (const line of serialized) {
    const values = countValues(line, JSON_LIMITS);
    if (values === null) throw new AppError(503, "context_unavailable", "A prefix snapshot exceeds JSON complexity limits.");
    bytes += line.length * 4 + values * 192 + 64;
  }
  for (const hash of ccrHashes) {
    bytes += hash.length * 2 + 64;
  }
  return bytes;
}

/**
 * Process-local volatile RAM LRU Prefix Ledger for `store: false` requests.
 * Never opens or writes `context.db`. Degrades cleanly to `COLD` on eviction,
 * expiry, restart, or `WorkBudget` exhaustion.
 */
export class VolatilePrefixLedger implements PrefixLedgerBackend {
  private readonly maxBytes: number;
  private readonly ttlMs: number;
  private readonly maxEntryBytes: number;
  private readonly maxLineagesPerScope: number;
  private readonly maxSnapshotsPerLineage: number;
  private readonly work: WorkBudget;
  private readonly memory: Reservation;
  private readonly ccr: CcrStore | undefined;
  private readonly now: () => number;
  /** Insertion order matches LRU order: oldest first, MRU last. */
  private readonly lineages = new Map<string, VolatileLineage>();
  private totalBytes = 0;
  private closed = false;

  constructor(options: VolatileLedgerOptions) {
    this.maxBytes = Math.max(0, options.maxBytes);
    this.ttlMs = Math.max(1, options.ttlMs);
    this.maxEntryBytes = options.maxEntryBytes ?? MAX_ENTRY_BYTES;
    this.maxLineagesPerScope = Math.max(1, options.maxLineagesPerScope ?? DEFAULT_MAX_LINEAGES_PER_SCOPE);
    this.maxSnapshotsPerLineage = Math.max(1, options.maxSnapshotsPerLineage ?? DEFAULT_MAX_SNAPSHOTS_PER_LINEAGE);
    this.work = options.work;
    this.memory = options.work.reservation();
    this.ccr = options.ccr;
    this.now = options.now ?? Date.now;
  }

  get sizeBytes(): number {
    return this.totalBytes;
  }

  get lineageCount(): number {
    return this.lineages.size;
  }

  async resolveLineage(scope: LineageScope, rawItems: readonly unknown[], request?: ContextRequest): Promise<LineageResolution> {
    const signal = request?.signal;
    signal?.throwIfAborted();
    const itemHashes = await hashPrefixItemsAsync(scope.protocol, rawItems, signal);
    if (this.closed || itemHashes.length === 0) return { kind: "COLD", itemHashes, release: NOOP };
    const now = this.now();
    this.purgeExpired(now);

    const hashToCount = new Map<string, number>();
    itemHashes.forEach((hash, index) => hashToCount.set(hash, index + 1));
    const targetFullKey = fullKeyOf(scope);

    let best: { lineage: VolatileLineage; snapshot: VolatileSnapshot; matchedCount: number; isExact: boolean } | null = null;
    for (const lineage of this.lineages.values()) {
      if (lineage.fullKey !== targetFullKey || lineage.expiresAt <= now) continue;
      for (const snapshot of lineage.snapshots) {
        if (snapshot.expiresAt <= now) continue;
        const matchedCount = hashToCount.get(snapshot.prefixHash);
        if (matchedCount === undefined) continue;
        const isExact = matchedCount === itemHashes.length;
        if (
          !best
          || (isExact && !best.isExact)
          || (isExact === best.isExact && matchedCount > best.matchedCount)
          || (isExact === best.isExact && matchedCount === best.matchedCount && snapshot.lastUsedAt > best.snapshot.lastUsedAt)
          || (isExact === best.isExact && matchedCount === best.matchedCount && snapshot.lastUsedAt === best.snapshot.lastUsedAt && lineage.lastUsedAt > best.lineage.lastUsedAt)
          || (isExact === best.isExact && matchedCount === best.matchedCount && snapshot.lastUsedAt === best.snapshot.lastUsedAt && lineage.lastUsedAt === best.lineage.lastUsedAt && snapshot.turnSeq > best.snapshot.turnSeq)
        ) {
          best = { lineage, snapshot, matchedCount, isExact };
        }
      }
    }
    if (!best) return { kind: "COLD", itemHashes, release: NOOP };

    const { lineage, snapshot, matchedCount, isExact } = best;
    const frozenSerialized = [...snapshot.items];
    const ccrHashes = [...snapshot.ccrHashes];
    const callerMemory = this.work.reservation();
    const cost = returnedItemsCost(frozenSerialized, ccrHashes);
    while (!callerMemory.hold(cost)) {
      if (!this.evictOldest(lineage.lineageId)) {
        callerMemory.release();
        return { kind: "COLD", itemHashes, release: NOOP };
      }
    }
    try {
      const expiresAt = now + this.ttlMs;
      snapshot.lastUsedAt = now;
      snapshot.expiresAt = expiresAt;
      lineage.lastUsedAt = Math.max(lineage.lastUsedAt, now);
      lineage.expiresAt = Math.max(lineage.expiresAt, expiresAt);
      this.touchLineage(lineage);

      if (this.ccr && ccrHashes.length > 0) {
        await this.ccr.refresh(scope.keyId, ccrHashes, expiresAt, { store: false, signal });
      }
      signal?.throwIfAborted();
      const frozenItems = deserializeFrozenItems(frozenSerialized);
      const release = () => callerMemory.release();
      if (isExact) {
        return {
          kind: "EXACT",
          lineageId: lineage.lineageId,
          turnSeq: snapshot.turnSeq,
          matchedCount,
          prefixHash: snapshot.prefixHash,
          frozenItems,
          frozenSerialized,
          ccrHashes,
          itemHashes,
          release,
        };
      }
      return {
        kind: "EXTEND",
        lineageId: lineage.lineageId,
        turnSeq: snapshot.turnSeq,
        isHead: lineage.headHash === snapshot.prefixHash,
        matchedCount,
        prefixHash: snapshot.prefixHash,
        frozenItems,
        frozenSerialized,
        ccrHashes,
        itemHashes,
        release,
      };
    } catch (error) {
      callerMemory.release();
      throw error;
    }
  }

  async commitTurn(input: CommitTurnInput, request?: ContextRequest): Promise<CommitTurnResult> {
    const signal = request?.signal;
    signal?.throwIfAborted();
    const itemHashes = await hashPrefixItemsAsync(input.scope.protocol, input.rawItems, signal);
    const prefixHash = itemHashes.at(-1) ?? "";
    const skipped: CommitTurnResult = { committed: false, lineageId: null, turnSeq: null, prefixHash, forked: false, deduplicated: false, forwardedItems: [], forwardedSerialized: [], ccrHashes: [], release: NOOP };
    if (this.closed || prefixHash === "") return skipped;

    const serialized = serializeForwarded(input);
    const ccrHashes = uniqueHashes(input.ccrHashes);
    const payloadBytes = serialized.reduce((sum, item) => sum + Buffer.byteLength(item, "utf8"), 0)
      + ccrHashes.reduce((sum, hash) => sum + Buffer.byteLength(hash, "utf8"), 0);
    const bytes = payloadBytes + SNAPSHOT_OVERHEAD_BYTES;
    if (payloadBytes > this.maxEntryBytes || bytes > this.maxBytes) return skipped;

    const now = this.now();
    this.purgeExpired(now);
    const expiresAt = now + this.ttlMs;
    const targetCapKey = capKeyOf(input.scope);
    const targetFullKey = fullKeyOf(input.scope);

    // Deduplicate retries for the same raw prefix hash within the same scope.
    let dupLineage: VolatileLineage | null = null;
    let dupSnapshot: VolatileSnapshot | null = null;
    for (const lineage of this.lineages.values()) {
      if (lineage.fullKey !== targetFullKey) continue;
      for (const snap of lineage.snapshots) {
        if (snap.prefixHash === prefixHash) {
          if (!dupSnapshot || lineage.lineageId === input.base?.lineageId || snap.lastUsedAt > dupSnapshot.lastUsedAt) {
            dupLineage = lineage;
            dupSnapshot = snap;
          }
        }
      }
    }
    if (dupLineage && dupSnapshot) {
      const winningSerialized = [...dupSnapshot.items];
      const winningCcrHashes = [...dupSnapshot.ccrHashes];
      const callerMemory = this.work.reservation();
      const cost = returnedItemsCost(winningSerialized, winningCcrHashes);
      while (!callerMemory.hold(cost)) {
        if (!this.evictOldest(dupLineage.lineageId)) {
          callerMemory.release();
          return skipped;
        }
      }
      try {
        dupSnapshot.lastUsedAt = now;
        dupSnapshot.expiresAt = expiresAt;
        dupLineage.lastUsedAt = Math.max(dupLineage.lastUsedAt, now);
        dupLineage.expiresAt = Math.max(dupLineage.expiresAt, expiresAt);
        this.touchLineage(dupLineage);
        if (this.ccr && winningCcrHashes.length > 0) {
          await this.ccr.refresh(input.scope.keyId, winningCcrHashes, expiresAt, { store: false, signal });
        }
        signal?.throwIfAborted();
        return {
          committed: true,
          lineageId: dupLineage.lineageId,
          turnSeq: dupSnapshot.turnSeq,
          prefixHash,
          forked: false,
          deduplicated: true,
          forwardedItems: deserializeFrozenItems(winningSerialized),
          forwardedSerialized: winningSerialized,
          ccrHashes: winningCcrHashes,
          release: () => callerMemory.release(),
        };
      } catch (error) {
        callerMemory.release();
        throw error;
      }
    }

    // Determine whether CAS extends the base lineage or opens a new/forked lineage.
    const baseLineage = input.base !== null ? this.lineages.get(input.base.lineageId) : undefined;
    const canExtend = baseLineage !== undefined
      && baseLineage.fullKey === targetFullKey
      && baseLineage.expiresAt > now
      && baseLineage.headHash === input.base!.prefixHash;
    const forked = input.base !== null && !canExtend;

    // Reserve both stored snapshot memory and caller-owned returned copy before mutating existing lineages.
    const callerMemory = this.work.reservation();
    const callerCost = returnedItemsCost(serialized, ccrHashes);
    const keptId = canExtend ? baseLineage.lineageId : null;
    while (this.totalBytes + bytes > this.maxBytes && this.lineages.size > 0) {
      if (!this.evictOldest(keptId)) break;
    }
    let reserved = this.memory.hold(this.totalBytes + bytes) && callerMemory.hold(callerCost);
    while (!reserved && this.lineages.size > 0) {
      if (!this.evictOldest(keptId)) break;
      reserved = this.memory.hold(this.totalBytes + bytes) && callerMemory.hold(callerCost);
    }
    if (!reserved && canExtend) {
      while (baseLineage.snapshots.length >= this.maxSnapshotsPerLineage) {
        this.dropOldestSnapshot(baseLineage);
      }
      reserved = this.memory.hold(this.totalBytes + bytes) && callerMemory.hold(callerCost);
    }
    if (!reserved) {
      callerMemory.release();
      this.memory.hold(this.totalBytes);
      return skipped;
    }

    let target: VolatileLineage;
    let turnSeq: number;
    if (canExtend) {
      target = baseLineage;
      while (target.snapshots.length >= this.maxSnapshotsPerLineage) {
        this.dropOldestSnapshot(target);
      }
      turnSeq = target.nextTurnSeq++;
      target.headHash = prefixHash;
      target.lastUsedAt = Math.max(target.lastUsedAt, now);
      target.expiresAt = Math.max(target.expiresAt, expiresAt);
      this.touchLineage(target);
    } else {
      // Enforce per-(key, combo, session, modifier_revision) lineage cap.
      this.enforceScopeCap(targetCapKey);
      turnSeq = 1;
      target = {
        lineageId: randomUUID(),
        capKey: targetCapKey,
        fullKey: targetFullKey,
        keyId: input.scope.keyId,
        headHash: prefixHash,
        nextTurnSeq: 2,
        lastUsedAt: now,
        expiresAt,
        snapshots: [],
      };
      this.lineages.set(target.lineageId, target);
    }

    target.snapshots.push({
      turnSeq,
      prefixHash,
      forwardedCount: serialized.length,
      items: serialized,
      ccrHashes,
      bytes,
      lastUsedAt: now,
      expiresAt,
    });
    this.totalBytes += bytes;
    this.memory.hold(this.totalBytes);

    try {
      if (this.ccr && ccrHashes.length > 0) {
        await this.ccr.refresh(input.scope.keyId, ccrHashes, expiresAt, { store: false, signal });
      }
      signal?.throwIfAborted();
      return {
        committed: true,
        lineageId: target.lineageId,
        turnSeq,
        prefixHash,
        forked,
        deduplicated: false,
        forwardedItems: deserializeFrozenItems(serialized),
        forwardedSerialized: [...serialized],
        ccrHashes: [...ccrHashes],
        release: () => callerMemory.release(),
      };
    } catch (error) {
      callerMemory.release();
      throw error;
    }
  }

  close(): void {
    this.closed = true;
    this.lineages.clear();
    this.totalBytes = 0;
    this.memory.release();
  }

  private purgeExpired(now: number): void {
    let changed = false;
    for (const [id, lineage] of this.lineages) {
      const kept = lineage.snapshots.filter((snap) => {
        if (snap.expiresAt <= now) {
          this.totalBytes -= snap.bytes;
          changed = true;
          return false;
        }
        return true;
      });
      if (lineage.expiresAt <= now || kept.length === 0) {
        for (const snap of kept) this.totalBytes -= snap.bytes;
        this.lineages.delete(id);
        changed = true;
      } else {
        lineage.snapshots = kept;
      }
    }
    if (changed) this.memory.hold(this.totalBytes);
  }

  private evictOldest(keptId: string | null): boolean {
    for (const [id, lineage] of this.lineages) {
      if (id === keptId) continue;
      for (const snap of lineage.snapshots) this.totalBytes -= snap.bytes;
      this.lineages.delete(id);
      this.memory.hold(this.totalBytes);
      return true;
    }
    return false;
  }

  private dropOldestSnapshot(lineage: VolatileLineage): void {
    const oldest = lineage.snapshots.shift();
    if (!oldest) return;
    this.totalBytes -= oldest.bytes;
    this.memory.hold(this.totalBytes);
  }

  private enforceScopeCap(capKey: string): void {
    const matching: VolatileLineage[] = [];
    for (const lineage of this.lineages.values()) {
      if (lineage.capKey === capKey) matching.push(lineage);
    }
    matching.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    while (matching.length >= this.maxLineagesPerScope) {
      const oldest = matching.shift()!;
      for (const snap of oldest.snapshots) this.totalBytes -= snap.bytes;
      this.lineages.delete(oldest.lineageId);
    }
    this.memory.hold(this.totalBytes);
  }

  private touchLineage(lineage: VolatileLineage): void {
    this.lineages.delete(lineage.lineageId);
    this.lineages.set(lineage.lineageId, lineage);
  }
}

export interface PersistentLedgerOptions {
  maxLineagesPerScope?: number;
  maxSnapshotsPerLineage?: number;
  maxEntryBytes?: number;
  work?: WorkBudget;
}

/**
 * Persistent Prefix Ledger backed by encrypted `context.db` (`prefix_lineages`,
 * `prefix_snapshots`, and `ccr_entries` TTL refresh). Uses `ContextAccess`
 * (worker thread) in production, or a direct `ContextStore` in tests.
 */
export class PersistentPrefixLedger implements PrefixLedgerBackend {
  private readonly backend: ContextAccess | ContextStore;
  private readonly maxLineagesPerScope: number;
  private readonly maxSnapshotsPerLineage: number;
  private readonly maxEntryBytes: number;
  private readonly work: WorkBudget | undefined;

  constructor(backend: ContextAccess | ContextStore, options: PersistentLedgerOptions = {}) {
    this.backend = backend;
    this.maxLineagesPerScope = Math.max(1, options.maxLineagesPerScope ?? DEFAULT_MAX_LINEAGES_PER_SCOPE);
    this.maxSnapshotsPerLineage = Math.max(1, options.maxSnapshotsPerLineage ?? DEFAULT_MAX_SNAPSHOTS_PER_LINEAGE);
    this.maxEntryBytes = options.maxEntryBytes ?? MAX_ENTRY_BYTES;
    this.work = options.work;
  }

  async resolveLineage(scope: LineageScope, rawItems: readonly unknown[], request: ContextRequest = { store: undefined }): Promise<LineageResolution> {
    request.signal?.throwIfAborted();
    const itemHashes = await hashPrefixItemsAsync(scope.protocol, rawItems, request.signal);
    if (request.store === false || itemHashes.length === 0) return { kind: "COLD", itemHashes, release: NOOP };

    const scopeKey = {
      keyId: scope.keyId,
      comboId: scope.comboId,
      sessionDigest: scope.sessionDigest,
      modifierRevision: scope.modifierRevision,
      cacheAffinityHash: scope.cacheAffinityHash,
    };

    if (this.backend instanceof ContextAccess) {
      if (!this.work) throw new Error("PersistentPrefixLedger requires a WorkBudget when backed by ContextAccess.");
      const held = await this.backend.resolvePrefixWithin(scopeKey, itemHashes, { maxBytes: this.maxEntryBytes, work: this.work }, request);
      if (!held) return { kind: "COLD", itemHashes, release: NOOP };
      try {
        request.signal?.throwIfAborted();
        return toResolution(held, itemHashes, held.memory);
      } catch (error) {
        held.memory.release();
        throw error;
      }
    }

    const row = this.backend.resolvePrefix(scopeKey, itemHashes, this.maxEntryBytes);
    if (!row) return { kind: "COLD", itemHashes, release: NOOP };
    const memory = this.work?.reservation() ?? null;
    try {
      return toResolution(row, itemHashes, memory);
    } catch (error) {
      memory?.release();
      throw error;
    }
  }

  async commitTurn(input: CommitTurnInput, request: ContextRequest = { store: undefined }): Promise<CommitTurnResult> {
    request.signal?.throwIfAborted();
    const itemHashes = await hashPrefixItemsAsync(input.scope.protocol, input.rawItems, request.signal);
    const prefixHash = itemHashes.at(-1) ?? "";
    const skipped: CommitTurnResult = { committed: false, lineageId: null, turnSeq: null, prefixHash, forked: false, deduplicated: false, forwardedItems: [], forwardedSerialized: [], ccrHashes: [], release: NOOP };
    if (request.store === false || prefixHash === "") return skipped;

    const serialized = serializeForwarded(input);
    const ccrHashes = uniqueHashes(input.ccrHashes);
    const payload = buildEnvelopeBytes(input.scope, prefixHash, serialized, ccrHashes);
    const commitInput = {
      scope: {
        keyId: input.scope.keyId,
        comboId: input.scope.comboId,
        sessionDigest: input.scope.sessionDigest,
        modifierRevision: input.scope.modifierRevision,
        cacheAffinityHash: input.scope.cacheAffinityHash,
      },
      baseLineageId: input.base?.lineageId ?? null,
      basePrefixHash: input.base?.prefixHash ?? null,
      prefixHash,
      itemCount: input.rawItems.length,
      forwardedCount: serialized.length,
      ccrHashes,
      payload,
      maxLineagesPerScope: this.maxLineagesPerScope,
      maxSnapshotsPerLineage: this.maxSnapshotsPerLineage,
      maxBytes: this.maxEntryBytes,
    };

    if (this.backend instanceof ContextAccess) {
      if (!this.work) throw new Error("PersistentPrefixLedger requires a WorkBudget when backed by ContextAccess.");
      const outcome = await this.backend.commitPrefixWithin(commitInput, { maxBytes: this.maxEntryBytes, work: this.work }, request);
      if (!outcome.committed || outcome.lineageId === null || outcome.turnSeq === null) {
        outcome.memory?.release();
        return skipped;
      }
      const memory = outcome.memory;
      try {
        request.signal?.throwIfAborted();
        return buildCommitResult(outcome, prefixHash, serialized, ccrHashes, memory);
      } catch (error) {
        memory?.release();
        throw error;
      }
    }

    const outcome = this.backend.commitPrefix(commitInput);
    if (!outcome.committed || outcome.lineageId === null || outcome.turnSeq === null) return skipped;
    const memory = this.work?.reservation() ?? null;
    try {
      return buildCommitResult(outcome, prefixHash, serialized, ccrHashes, memory);
    } catch (error) {
      memory?.release();
      throw error;
    }
  }
}

function buildCommitResult(
  outcome: { lineageId: string | null; turnSeq: number | null; forked: boolean; deduplicated: boolean; payload?: Buffer },
  prefixHash: string,
  serialized: readonly string[],
  ccrHashes: readonly string[],
  memory: Reservation | null,
): CommitTurnResult {
  const winningSerialized = outcome.deduplicated && outcome.payload ? [...parseEnvelope(outcome.payload).items] : [...serialized];
  const winningCcrHashes = outcome.deduplicated && outcome.payload ? [...parseEnvelope(outcome.payload).ccrHashes] : [...ccrHashes];
  if (memory && !memory.hold(returnedItemsCost(winningSerialized, winningCcrHashes))) {
    throw new AppError(503, "context_busy", "Memory budget exhausted while holding committed prefix items.");
  }
  return {
    committed: true,
    lineageId: outcome.lineageId!,
    turnSeq: outcome.turnSeq!,
    prefixHash,
    forked: outcome.forked,
    deduplicated: outcome.deduplicated,
    forwardedItems: deserializeFrozenItems(winningSerialized),
    forwardedSerialized: winningSerialized,
    ccrHashes: winningCcrHashes,
    release: memory ? () => memory.release() : NOOP,
  };
}

function toResolution(
  row: { kind: "EXACT" | "EXTEND"; lineageId: string; turnSeq: number; isHead: boolean; matchedCount: number; prefixHash: string; payload: Buffer },
  itemHashes: readonly string[],
  memory: Reservation | null,
): LineageResolution {
  const envelope = parseEnvelope(row.payload);
  const frozenSerialized = [...envelope.items];
  const ccrHashes = [...envelope.ccrHashes];
  if (memory && !memory.hold(returnedItemsCost(frozenSerialized, ccrHashes))) {
    throw new AppError(503, "context_busy", "Memory budget exhausted while holding resolved prefix items.");
  }
  const frozenItems = deserializeFrozenItems(frozenSerialized);
  const release = memory ? () => memory.release() : NOOP;
  if (row.kind === "EXACT") {
    return {
      kind: "EXACT",
      lineageId: row.lineageId,
      turnSeq: row.turnSeq,
      matchedCount: row.matchedCount,
      prefixHash: row.prefixHash,
      frozenItems,
      frozenSerialized,
      ccrHashes,
      itemHashes,
      release,
    };
  }
  return {
    kind: "EXTEND",
    lineageId: row.lineageId,
    turnSeq: row.turnSeq,
    isHead: row.isHead,
    matchedCount: row.matchedCount,
    prefixHash: row.prefixHash,
    frozenItems,
    frozenSerialized,
    ccrHashes,
    itemHashes,
    release,
  };
}

/**
 * Dual-backed Prefix Ledger routing `store: false` requests strictly to the
 * volatile RAM LRU (never opening or writing `context.db`) and all other
 * requests to encrypted persistent `context.db`.
 */
export class PrefixLedger implements PrefixLedgerBackend {
  private readonly persistent: PrefixLedgerBackend;
  private readonly volatile: VolatilePrefixLedger;

  constructor(persistent: PrefixLedgerBackend, volatile: VolatilePrefixLedger) {
    this.persistent = persistent;
    this.volatile = volatile;
  }

  resolveLineage(scope: LineageScope, rawItems: readonly unknown[], request?: ContextRequest): Promise<LineageResolution> {
    return request?.store === false ? this.volatile.resolveLineage(scope, rawItems, request) : this.persistent.resolveLineage(scope, rawItems, request);
  }

  commitTurn(input: CommitTurnInput, request?: ContextRequest): Promise<CommitTurnResult> {
    return request?.store === false ? this.volatile.commitTurn(input, request) : this.persistent.commitTurn(input, request);
  }
}

function normalizeAnthropicItem(item: unknown): unknown {
  if (!isObject(item) || !("content" in item)) return item;
  return { ...item, content: normalizeAnthropicContent(item.content) };
}

function normalizeAnthropicContent(content: unknown): unknown {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return content;
  return content.map((block) => {
    const cleaned = unmarked(block);
    if (isObject(cleaned) && cleaned.type === "tool_result" && typeof cleaned.content === "string") {
      return { ...cleaned, content: [{ type: "text", text: cleaned.content }] };
    }
    return cleaned;
  });
}

function normalizeChatItem(item: unknown): unknown {
  if (!isObject(item) || !("content" in item)) return item;
  return { ...item, content: normalizeChatContent(item.content) };
}

function normalizeChatContent(content: unknown): unknown {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return content;
  return content.map((part) => {
    if (!isObject(part) || !("cache_control" in part)) return part;
    const rest = { ...part };
    delete rest.cache_control;
    return rest;
  });
}

function normalizeResponsesItem(item: unknown): unknown {
  if (!isObject(item)) return item;
  const copy: Record<string, unknown> = { ...item };
  if (copy.status === "completed" && isAnswerItem(copy)) delete copy.status;
  if (typeof copy.content === "string" && typeof copy.role === "string") {
    copy.content = [{ type: copy.role === "assistant" ? "output_text" : "input_text", text: copy.content }];
  }
  if (copy.type === "function_call_output" && typeof copy.output === "string") {
    copy.output = [{ type: "input_text", text: copy.output }];
  }
  return copy;
}

function nonDeferredTools(tools: unknown): unknown[] {
  if (!Array.isArray(tools)) return [];
  return tools.filter((tool) => !(isObject(tool) && tool.defer_loading === true));
}

function addCacheMarkerPosture(posture: Set<string>, marker: unknown): void {
  if (marker === undefined) return;
  if (isObject(marker) && marker.type === "ephemeral") {
    if (marker.ttl === undefined) posture.add("ephemeral:5m");
    else if (typeof marker.ttl === "string") posture.add(`ephemeral:${marker.ttl}`);
    else posture.add(canonicalJson(marker));
  } else {
    posture.add(canonicalJson(marker));
  }
}

function collectAnthropicCachePosture(body: JsonObject): string[] {
  const posture = new Set<string>();
  addCacheMarkerPosture(posture, body.cache_control);
  for (const list of [body.system, body.tools]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (isObject(entry)) addCacheMarkerPosture(posture, entry.cache_control);
    }
  }
  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      if (!isObject(message) || !Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (!isObject(block)) continue;
        addCacheMarkerPosture(posture, block.cache_control);
        if (block.type === "tool_result" && Array.isArray(block.content)) {
          for (const nested of block.content) {
            if (isObject(nested)) addCacheMarkerPosture(posture, nested.cache_control);
          }
        }
      }
    }
  }
  return [...posture].sort();
}

function collectChatCachePosture(messages: unknown): string[] {
  const posture = new Set<string>();
  if (Array.isArray(messages)) {
    for (const message of messages) {
      if (!isObject(message) || !Array.isArray(message.content)) continue;
      for (const part of message.content) {
        if (isObject(part)) addCacheMarkerPosture(posture, part.cache_control);
      }
    }
  }
  return [...posture].sort();
}
