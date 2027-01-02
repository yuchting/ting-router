import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { CcrEntryStore, PersistentCcrStore, VolatileCcrStore } from "../../server/ccr-store.ts";
import type { Config } from "../../server/config.ts";
import { ContextAccess } from "../../server/context-access.ts";
import { openContext } from "../../server/context-format.ts";
import { contextStats, ContextStore } from "../../server/context-store.ts";
import { openDatabase } from "../../server/database.ts";
import { WorkBudget } from "../../server/inference/budget.ts";
import { PersistentPrefixLedger, PrefixLedger, VolatilePrefixLedger, type LineageScope } from "../../server/prefix-ledger.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { configIn } from "../support/context.ts";
import { tempDir } from "../support/temp.ts";

const DAY = 24 * 60 * 60 * 1000;
const HASH = "f".repeat(64);
const scope = (over: Partial<LineageScope> = {}): LineageScope => ({
  keyId: "key-1",
  comboId: "combo-1",
  sessionDigest: "a".repeat(64),
  modifierRevision: "prof@1",
  cacheAffinityHash: "b".repeat(64),
  protocol: "anthropic-messages",
  ...over,
});
const msg = (role: "user" | "assistant", text: string) => ({ role, content: [{ type: "text", text }] });

let dir: ReturnType<typeof tempDir>;
let config: Config;
let main: DatabaseSync;
let work: WorkBudget;

beforeEach(() => {
  dir = tempDir();
  config = configIn(dir.path);
  main = openDatabase(join(dir.path, "ting.db"));
  new SecretStore(main, config.keyFile).seal("init", "c");
  work = new WorkBudget(64 * 1024 * 1024);
});
afterEach(() => {
  assert.equal(work.reserved, 0, "all WorkBudget reservations must be released");
  main.close();
  dir.remove();
});

const makePair = (access: ContextAccess) => {
  const volatileCcr = new VolatileCcrStore({ maxBytes: 4 * 1024 * 1024, ttlMs: 7 * DAY, work });
  const volatileLedger = new VolatilePrefixLedger({ maxBytes: 4 * 1024 * 1024, ttlMs: 7 * DAY, work, ccr: volatileCcr });
  const ccr = new CcrEntryStore(new PersistentCcrStore(access), volatileCcr);
  const ledger = new PrefixLedger(new PersistentPrefixLedger(access, { work }), volatileLedger);
  return {
    ccr,
    ledger,
    close: () => {
      volatileLedger.close();
      volatileCcr.close();
    },
  };
};

test("persistent mode survives restart; store: false never touches context.db and degrades on restart", async () => {
  const s = scope();
  const m1 = msg("user", "persist me");
  const m2 = msg("user", "volatile only");
  const hashPersist = "1".repeat(64);
  const hashVolatile = "2".repeat(64);

  // First process instance: write store: false first — context.db must not even be created.
  const access1 = new ContextAccess(config, { readMs: 10_000, writeMs: 10_000 });
  const pair1 = makePair(access1);
  try {
    assert.equal(await pair1.ccr.put({ keyId: "key-1", hash: hashVolatile, comboId: "combo-1", payload: Buffer.from("ram-only") }, { store: false }), true);
    const vc = await pair1.ledger.commitTurn({ scope: s, base: null, rawItems: [m2], forwardedItems: [m2], ccrHashes: [hashVolatile] }, { store: false });
    assert.equal(vc.committed, true);
    vc.release();
    assert.equal(existsSync(config.context.path), false, "store: false must never create context.db");
    const vr = await pair1.ledger.resolveLineage(s, [m2], { store: false });
    assert.equal(vr.kind, "EXACT");
    vr.release();
    assert.equal((await pair1.ccr.get("key-1", hashVolatile, { store: false }))?.payload.toString(), "ram-only");

    // Persistent write creates context.db and stores encrypted entries.
    assert.equal(await pair1.ccr.put({ keyId: "key-1", hash: hashPersist, comboId: "combo-1", payload: Buffer.from("disk-secret") }), true);
    const pc = await pair1.ledger.commitTurn({ scope: s, base: null, rawItems: [m1], forwardedItems: [m1], ccrHashes: [hashPersist] });
    assert.equal(pc.committed, true);
    pc.release();
    assert.equal(existsSync(config.context.path), true);
    assert.equal(readFileSync(config.context.path).includes("disk-secret"), false);
    assert.equal(readFileSync(config.context.path).includes("persist me"), false);

    // Further store: false writes leave context.db rows and size untouched.
    const statsBefore = contextStats(config)!;
    const sizeBefore = statSync(config.context.path).size;
    const vc2 = await pair1.ledger.commitTurn({ scope: scope({ sessionDigest: "c".repeat(64) }), base: null, rawItems: [msg("user", "no-disk")], forwardedItems: [msg("user", "no-disk")] }, { store: false });
    assert.equal(vc2.committed, true);
    vc2.release();
    assert.equal(await pair1.ccr.put({ keyId: "key-1", hash: "3".repeat(64), comboId: "combo-1", payload: Buffer.from("no-disk-ccr") }, { store: false }), true);
    assert.deepEqual(contextStats(config)!.rows, statsBefore.rows);
    assert.equal(statSync(config.context.path).size, sizeBefore);
  } finally {
    pair1.close();
    await access1.close();
  }

  // Simulated restart: fresh ContextAccess + fresh volatile stores.
  const access2 = new ContextAccess(config, { readMs: 10_000, writeMs: 10_000 });
  const pair2 = makePair(access2);
  try {
    // Persistent survives restart.
    const persisted = await pair2.ledger.resolveLineage(s, [m1]);
    assert.equal(persisted.kind, "EXACT");
    assert.deepEqual(persisted.ccrHashes, [hashPersist]);
    persisted.release();
    assert.equal((await pair2.ccr.get("key-1", hashPersist))?.payload.toString(), "disk-secret");

    // Volatile degraded cleanly to COLD / null after restart.
    const miss = await pair2.ledger.resolveLineage(s, [m2], { store: false });
    assert.equal(miss.kind, "COLD");
    miss.release();
    assert.equal(await pair2.ccr.get("key-1", hashVolatile, { store: false }), null);
  } finally {
    pair2.close();
    await access2.close();
  }
});

test("parallel forks and concurrent retries through ContextAccess never corrupt lineage or lose a fork", async () => {
  const access = new ContextAccess(config, { readMs: 10_000, writeMs: 10_000 });
  const pair = makePair(access);
  try {
    const s = scope();
    const mA = msg("user", "A");
    const mB = msg("assistant", "B");
    const mC = msg("user", "C");
    const mD = msg("assistant", "D");
    const mX = msg("user", "X");
    const mY = msg("assistant", "Y");
    const mZ = msg("user", "Z");

    const baseCommit = await pair.ledger.commitTurn({ scope: s, base: null, rawItems: [mA, mB], forwardedItems: [mA, mB] });
    assert.equal(baseCommit.committed, true);
    baseCommit.release();

    // Two parallel requests both resolve from [A, B] before either commits.
    const [rLeft, rRight] = await Promise.all([
      pair.ledger.resolveLineage(s, [mA, mB, mC]),
      pair.ledger.resolveLineage(s, [mA, mB, mX]),
    ]);
    assert.equal(rLeft.kind, "EXTEND");
    assert.equal(rRight.kind, "EXTEND");
    rLeft.release();
    rRight.release();

    // Both commit concurrently against the same base lineageId/prefixHash.
    const [cLeft, cRight] = await Promise.all([
      pair.ledger.commitTurn({ scope: s, base: { lineageId: rLeft.lineageId, prefixHash: rLeft.prefixHash }, rawItems: [mA, mB, mC], forwardedItems: [mA, mB, mC] }),
      pair.ledger.commitTurn({ scope: s, base: { lineageId: rRight.lineageId, prefixHash: rRight.prefixHash }, rawItems: [mA, mB, mX], forwardedItems: [mA, mB, mX] }),
    ]);
    assert.equal(cLeft.committed, true);
    assert.equal(cRight.committed, true);
    assert.notEqual(cLeft.lineageId, cRight.lineageId, "losing CAS must fork, never overwrite");
    assert.equal([cLeft.forked, cRight.forked].filter(Boolean).length, 1);
    cLeft.release();
    cRight.release();

    // Both branches extend cleanly, and pre-fork [A, B] remains reachable.
    const extLeft = await pair.ledger.resolveLineage(s, [mA, mB, mC, mD]);
    const extRight = await pair.ledger.resolveLineage(s, [mA, mB, mX, mY]);
    const preFork = await pair.ledger.resolveLineage(s, [mA, mB, mZ]);
    assert.equal(extLeft.kind, "EXTEND");
    assert.equal(extRight.kind, "EXTEND");
    assert.equal(preFork.kind, "EXTEND");
    assert.equal(extLeft.matchedCount, 3);
    assert.equal(extRight.matchedCount, 3);
    assert.equal(preFork.matchedCount, 2);
    extLeft.release();
    extRight.release();
    preFork.release();

    // Concurrent identical retries deduplicate without creating extra lineages.
    const beforeLineages = contextStats(config)!.rows.prefix_lineages;
    const [dup1, dup2] = await Promise.all([
      pair.ledger.commitTurn({ scope: s, base: { lineageId: extLeft.lineageId, prefixHash: extLeft.prefixHash }, rawItems: [mA, mB, mC, mD], forwardedItems: [mA, mB, mC, mD] }),
      pair.ledger.commitTurn({ scope: s, base: { lineageId: extLeft.lineageId, prefixHash: extLeft.prefixHash }, rawItems: [mA, mB, mC, mD], forwardedItems: [mA, mB, mC, mD] }),
    ]);
    assert.equal(dup1.committed, true);
    assert.equal(dup2.committed, true);
    assert.equal(dup1.lineageId, dup2.lineageId);
    assert.equal([dup1.deduplicated, dup2.deduplicated].filter(Boolean).length, 1);
    dup1.release();
    dup2.release();
    assert.equal(contextStats(config)!.rows.prefix_lineages, beforeLineages);
  } finally {
    pair.close();
    await access.close();
  }
});

test("cross-API-key isolation and CCR TTL coupling persist in context.db", async () => {
  let clock = 1_800_000_000_000;
  const secrets = new SecretStore(main, config.keyFile);
  const store = new ContextStore(config, secrets, () => clock);
  const ccr = new PersistentCcrStore(store);
  const ledger = new PersistentPrefixLedger(store, { work });
  try {
    const sA = scope({ keyId: "key-A" });
    const sB = scope({ keyId: "key-B" });
    const m = msg("user", "same prompt");

    assert.equal(await ccr.put({ keyId: "key-A", hash: HASH, comboId: "combo-1", payload: Buffer.from("A") }), true);
    assert.equal(await ccr.put({ keyId: "key-B", hash: HASH, comboId: "combo-1", payload: Buffer.from("B") }), true);
    const committedA = await ledger.commitTurn({ scope: sA, base: null, rawItems: [m], forwardedItems: [m], ccrHashes: [HASH] });
    assert.equal(committedA.committed, true);
    committedA.release();
    const coldB = await ledger.resolveLineage(sB, [m]);
    assert.equal(coldB.kind, "COLD");
    coldB.release();

    clock += 5 * DAY;
    const exactA = await ledger.resolveLineage(sA, [m]);
    assert.equal(exactA.kind, "EXACT");
    exactA.release();
    clock += 4 * DAY;
    assert.equal((await ccr.get("key-A", HASH))?.payload.toString(), "A");
    assert.equal(await ccr.get("key-B", HASH), null);
  } finally {
    store.close();
  }
});

test("tampered snapshot rows and tampered lineage scope columns fail closed", async () => {
  const access = new ContextAccess(config, { readMs: 10_000, writeMs: 10_000 });
  const pair = makePair(access);
  try {
    const s = scope();
    const m = msg("user", "tamper target");
    const c = await pair.ledger.commitTurn({ scope: s, base: null, rawItems: [m], forwardedItems: [m] });
    assert.equal(c.committed, true);
    c.release();

    const db = openContext(config);
    try {
      // Tamper forwarded_count column on snapshot -> envelope mismatch fails closed.
      db.prepare("UPDATE prefix_snapshots SET forwarded_count = 99 WHERE lineage_id = ?").run(c.lineageId!);
      await assert.rejects(() => pair.ledger.resolveLineage(s, [m]), (error: { code?: string }) => error.code === "context_unavailable");

      // Restore forwarded_count, tamper prefix_hash column -> never returns tampered snapshot.
      db.prepare("UPDATE prefix_snapshots SET forwarded_count = 1, prefix_hash = 'tampered' WHERE lineage_id = ?").run(c.lineageId!);
      assert.equal((await pair.ledger.resolveLineage(s, [m])).kind, "COLD");

      // Restore prefix_hash, tamper payload_enc ciphertext -> fails closed.
      db.prepare("UPDATE prefix_snapshots SET prefix_hash = ? WHERE lineage_id = ?").run(c.prefixHash, c.lineageId!);
      const sealed = Buffer.from(db.prepare("SELECT payload_enc FROM prefix_snapshots WHERE lineage_id = ?").get(c.lineageId!)!.payload_enc as Uint8Array);
      sealed[25]! ^= 1;
      db.prepare("UPDATE prefix_snapshots SET payload_enc = ? WHERE lineage_id = ?").run(sealed, c.lineageId!);
      await assert.rejects(() => pair.ledger.resolveLineage(s, [m]), (error: { code?: string }) => error.code === "context_unavailable");

      // Tamper lineage key_id -> fails closed.
      sealed[25]! ^= 1;
      db.prepare("UPDATE prefix_snapshots SET payload_enc = ? WHERE lineage_id = ?").run(sealed, c.lineageId!);
      db.prepare("UPDATE prefix_lineages SET key_id = 'key-other' WHERE lineage_id = ?").run(c.lineageId!);
      await assert.rejects(() => pair.ledger.resolveLineage(scope({ keyId: "key-other" }), [m]), (error: { code?: string }) => error.code === "context_unavailable");
    } finally {
      db.close();
    }
  } finally {
    pair.close();
    await access.close();
  }
});

test("missing provider key fails closed for persistent ledger and CCR store", async () => {
  const access = new ContextAccess(config, { readMs: 10_000, writeMs: 10_000 });
  const pair = makePair(access);
  const away = join(dir.path, "away.key");
  try {
    const s = scope();
    const m = msg("user", "key test");
    const keyCommit = await pair.ledger.commitTurn({ scope: s, base: null, rawItems: [m], forwardedItems: [m] });
    assert.equal(keyCommit.committed, true);
    keyCommit.release();
    assert.equal(await pair.ccr.put({ keyId: "key-1", hash: HASH, comboId: "combo-1", payload: Buffer.from("secret") }), true);

    renameSync(config.keyFile, away);
    await assert.rejects(() => pair.ledger.resolveLineage(s, [m]), (error: { code?: string }) => error.code === "context_unavailable");
    await assert.rejects(() => pair.ledger.commitTurn({ scope: s, base: null, rawItems: [msg("user", "new")], forwardedItems: [msg("user", "new")] }), (error: { code?: string }) => error.code === "context_key_missing");
    await assert.rejects(() => pair.ccr.get("key-1", HASH), (error: { code?: string }) => error.code === "context_unavailable");
    await assert.rejects(() => pair.ccr.put({ keyId: "key-1", hash: "9".repeat(64), comboId: "combo-1", payload: Buffer.from("x") }), (error: { code?: string }) => error.code === "context_key_missing");
  } finally {
    if (existsSync(away)) renameSync(away, config.keyFile);
    pair.close();
    await access.close();
  }
});

test("large persistent commit runs off-thread without blocking the event loop", async () => {
  const access = new ContextAccess(config, { readMs: 30_000, writeMs: 30_000 });
  const pair = makePair(access);
  try {
    const s = scope();
    const large = msg("user", "x".repeat(4 * 1024 * 1024));
    let longestGap = 0;
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      longestGap = Math.max(longestGap, now - last);
      last = now;
    }, 5);
    const committed = await pair.ledger.commitTurn({ scope: s, base: null, rawItems: [large], forwardedItems: [large] });
    clearInterval(timer);
    assert.equal(committed.committed, true);
    committed.release();
    assert.ok(longestGap < 1_000, `event loop paused for ${longestGap} ms`);
  } finally {
    pair.close();
    await access.close();
  }
});

test("persistent deduplicated commit returns winning forwarded items and CCR hashes via ContextAccess and ContextStore", async () => {
  const access = new ContextAccess(config, { readMs: 10_000, writeMs: 10_000 });
  const pair = makePair(access);
  try {
    const s = scope();
    const rawA = msg("user", "A");
    const rawB = msg("assistant", "B");
    const winA = msg("user", "A'-winner");
    const loseA = msg("user", "A'-loser-degraded");
    const winHash = "1".repeat(64);
    const loseHash = "2".repeat(64);

    const win = await pair.ledger.commitTurn({ scope: s, base: null, rawItems: [rawA, rawB], forwardedItems: [winA, rawB], ccrHashes: [winHash] });
    assert.equal(win.committed, true);
    assert.equal(win.deduplicated, false);
    assert.deepEqual(win.forwardedSerialized, [JSON.stringify(winA), JSON.stringify(rawB)]);
    assert.deepEqual(win.forwardedItems, [winA, rawB]);
    assert.deepEqual(win.ccrHashes, [winHash]);
    win.release();

    const dup = await pair.ledger.commitTurn({ scope: s, base: null, rawItems: [rawA, rawB], forwardedItems: [loseA], ccrHashes: [loseHash] });
    assert.equal(dup.committed, true);
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.lineageId, win.lineageId);
    assert.deepEqual(dup.forwardedSerialized, [JSON.stringify(winA), JSON.stringify(rawB)]);
    assert.deepEqual(dup.forwardedItems, [winA, rawB]);
    assert.equal(Object.isFrozen(dup.forwardedItems[0]), true);
    assert.deepEqual(dup.ccrHashes, [winHash]);
    dup.release();
  } finally {
    pair.close();
    await access.close();
  }

  // Also verify via direct ContextStore with virtual clock that winner CCR is refreshed and loser CCR expires.
  let clock = 1_800_000_000_000;
  const secrets = new SecretStore(main, config.keyFile);
  const store = new ContextStore(config, secrets, () => clock);
  const ccr = new PersistentCcrStore(store);
  const ledger = new PersistentPrefixLedger(store, { work });
  try {
    const s = scope({ sessionDigest: "d".repeat(64) });
    const rawA = msg("user", "A");
    const winA = msg("user", "A'-win");
    const loseA = msg("user", "A'-lose");
    const winHash = "3".repeat(64);
    const loseHash = "4".repeat(64);

    assert.equal(await ccr.put({ keyId: "key-1", hash: winHash, comboId: "combo-1", payload: Buffer.from("win") }), true);
    assert.equal(await ccr.put({ keyId: "key-1", hash: loseHash, comboId: "combo-1", payload: Buffer.from("lose") }), true);
    const w = await ledger.commitTurn({ scope: s, base: null, rawItems: [rawA], forwardedItems: [winA], ccrHashes: [winHash] });
    assert.equal(w.committed, true);
    w.release();

    clock += 5 * DAY;
    const d = await ledger.commitTurn({ scope: s, base: null, rawItems: [rawA], forwardedItems: [loseA], ccrHashes: [loseHash] });
    assert.equal(d.committed, true);
    assert.equal(d.deduplicated, true);
    assert.deepEqual(d.forwardedSerialized, [JSON.stringify(winA)]);
    assert.deepEqual(d.ccrHashes, [winHash]);
    d.release();

    clock += 4 * DAY;
    assert.equal((await ccr.get("key-1", winHash))?.payload.toString(), "win");
    assert.equal(await ccr.get("key-1", loseHash), null);
  } finally {
    store.close();
  }
});

test("persistent ledger holds WorkBudget for caller-owned resolutions and commit results until release(), including errors and cancellation", async () => {
  const access = new ContextAccess(config, { readMs: 10_000, writeMs: 10_000 });
  const pair = makePair(access);
  try {
    const s = scope();
    const m = msg("user", "budgeted persistent payload");
    const c = await pair.ledger.commitTurn({ scope: s, base: null, rawItems: [m], forwardedItems: [m] });
    assert.equal(c.committed, true);
    assert.ok(work.reserved > 0, `expected WorkBudget held after commitTurn, got ${work.reserved}`);
    assert.equal(typeof c.release, "function");
    c.release();
    c.release();
    assert.equal(work.reserved, 0);

    const dup = await pair.ledger.commitTurn({ scope: s, base: null, rawItems: [m], forwardedItems: [msg("user", "ignored")] });
    assert.equal(dup.committed, true);
    assert.equal(dup.deduplicated, true);
    assert.ok(work.reserved > 0, `expected WorkBudget held after deduplicated commitTurn, got ${work.reserved}`);
    dup.release();
    assert.equal(work.reserved, 0);

    const r = await pair.ledger.resolveLineage(s, [m]);
    assert.equal(r.kind, "EXACT");
    assert.ok(work.reserved > 0, `expected WorkBudget held after resolveLineage, got ${work.reserved}`);
    r.release();
    r.release();
    assert.equal(work.reserved, 0);

    const cold = await pair.ledger.resolveLineage(s, [msg("user", "miss")]);
    assert.equal(cold.kind, "COLD");
    assert.equal(work.reserved, 0);
    cold.release();

    // Cancellation releases WorkBudget cleanly.
    await assert.rejects(() => pair.ledger.resolveLineage(s, [m], { store: true, signal: AbortSignal.abort() }), { name: "AbortError" });
    await assert.rejects(() => pair.ledger.commitTurn({ scope: s, base: null, rawItems: [m], forwardedItems: [m] }, { store: true, signal: AbortSignal.abort() }), { name: "AbortError" });
    assert.equal(work.reserved, 0);

    // Tampered snapshot error releases WorkBudget cleanly.
    const db = openContext(config);
    try {
      const sealed = Buffer.from(db.prepare("SELECT payload_enc FROM prefix_snapshots WHERE lineage_id = ?").get(c.lineageId!)!.payload_enc as Uint8Array);
      sealed[25]! ^= 1;
      db.prepare("UPDATE prefix_snapshots SET payload_enc = ? WHERE lineage_id = ?").run(sealed, c.lineageId!);
      await assert.rejects(() => pair.ledger.resolveLineage(s, [m]), (error: { code?: string }) => error.code === "context_unavailable");
      assert.equal(work.reserved, 0);
    } finally {
      db.close();
    }
  } finally {
    pair.close();
    await access.close();
  }
});
