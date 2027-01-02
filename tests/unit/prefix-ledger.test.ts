import assert from "node:assert/strict";
import { test } from "node:test";
import { VolatileCcrStore } from "../../server/ccr-store.ts";
import { WorkBudget } from "../../server/inference/budget.ts";
import { parseJson } from "../../server/inference/json.ts";
import { VolatilePrefixLedger, type LineageScope } from "../../server/prefix-ledger.ts";

const DAY = 24 * 60 * 60 * 1000;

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

test("volatile ledger handles COLD, EXTEND, EXACT retries, forks without overwrite, and /compact cold reset", async () => {
  let clock = 1_800_000_000_000;
  const work = new WorkBudget(2 * 1024 * 1024);
  const ledger = new VolatilePrefixLedger({ maxBytes: 1024 * 1024, ttlMs: 7 * DAY, work, now: () => clock });
  try {
    const s = scope();
    const mA = msg("user", "A");
    const mB = msg("assistant", "B");
    const mC = msg("user", "C");
    const mD = msg("assistant", "D");
    const mX = msg("user", "X");
    const mY = msg("assistant", "Y");
    const mZ = msg("user", "Z");

    // Turn 1: cold start.
    const r1 = await ledger.resolveLineage(s, [mA, mB]);
    assert.equal(r1.kind, "COLD");
    const fA = { role: "user", content: [{ type: "text", text: "A'" }] };
    const fB = { role: "assistant", content: [{ type: "text", text: "B" }] };
    const c1 = await ledger.commitTurn({ scope: s, base: null, rawItems: [mA, mB], forwardedItems: [fA, fB] });
    assert.equal(c1.committed, true);
    assert.equal(c1.forked, false);
    assert.ok(c1.lineageId);
    c1.release();

    // Retry with moved cache_control and string sugar -> EXACT match with byte-identical replay.
    const mASugar = { role: "user", content: "A" };
    const mBMarked = { role: "assistant", content: [{ type: "text", text: "B", cache_control: { type: "ephemeral" } }] };
    const retry = await ledger.resolveLineage(s, [mASugar, mBMarked]);
    assert.equal(retry.kind, "EXACT");
    assert.equal(retry.lineageId, c1.lineageId);
    assert.deepEqual(retry.frozenSerialized, [JSON.stringify(fA), JSON.stringify(fB)]);
    assert.deepEqual(retry.frozenItems, [fA, fB]);
    assert.equal(Object.isFrozen(retry.frozenItems[0]), true);
    retry.release();

    // Turn 2 (main branch): EXTEND [A, B] -> [A, B, C, D].
    const r2 = await ledger.resolveLineage(s, [mA, mB, mC, mD]);
    assert.equal(r2.kind, "EXTEND");
    assert.equal(r2.lineageId, c1.lineageId);
    assert.equal(r2.matchedCount, 2);
    r2.release();
    const fC = { role: "user", content: [{ type: "text", text: "C'" }] };
    const fD = { role: "assistant", content: [{ type: "text", text: "D" }] };
    const c2 = await ledger.commitTurn({ scope: s, base: { lineageId: r2.lineageId, prefixHash: r2.prefixHash }, rawItems: [mA, mB, mC, mD], forwardedItems: [fA, fB, fC, fD] });
    assert.equal(c2.committed, true);
    assert.equal(c2.lineageId, c1.lineageId);
    assert.equal(c2.forked, false);
    c2.release();

    // Fork from rolling parent snapshot [A, B] -> [A, B, X, Y] without overwriting main lineage.
    const rf = await ledger.resolveLineage(s, [mA, mB, mX, mY]);
    assert.equal(rf.kind, "EXTEND");
    assert.equal(rf.lineageId, c1.lineageId);
    assert.equal(rf.isHead, false);
    assert.equal(rf.matchedCount, 2);
    rf.release();
    const fX = { role: "user", content: [{ type: "text", text: "X'" }] };
    const fY = { role: "assistant", content: [{ type: "text", text: "Y" }] };
    const cf = await ledger.commitTurn({ scope: s, base: { lineageId: rf.lineageId, prefixHash: rf.prefixHash }, rawItems: [mA, mB, mX, mY], forwardedItems: [fA, fB, fX, fY] });
    assert.equal(cf.committed, true);
    assert.equal(cf.forked, true);
    assert.notEqual(cf.lineageId, c1.lineageId);
    cf.release();

    // Returning to main branch [A, B, C, D] still hits EXACT on main lineage.
    const backMain = await ledger.resolveLineage(s, [mA, mB, mC, mD]);
    assert.equal(backMain.kind, "EXACT");
    assert.equal(backMain.lineageId, c1.lineageId);
    assert.deepEqual(backMain.frozenSerialized, [JSON.stringify(fA), JSON.stringify(fB), JSON.stringify(fC), JSON.stringify(fD)]);
    backMain.release();

    // Fork branch [A, B, X, Y] still hits EXACT on forked lineage.
    const backFork = await ledger.resolveLineage(s, [mA, mB, mX, mY]);
    assert.equal(backFork.kind, "EXACT");
    assert.equal(backFork.lineageId, cf.lineageId);
    assert.deepEqual(backFork.frozenSerialized, [JSON.stringify(fA), JSON.stringify(fB), JSON.stringify(fX), JSON.stringify(fY)]);
    backFork.release();

    // Pre-fork snapshot [A, B] is still reachable for a third branch [A, B, Z].
    const third = await ledger.resolveLineage(s, [mA, mB, mZ]);
    assert.equal(third.kind, "EXTEND");
    assert.equal(third.matchedCount, 2);
    third.release();

    // Client /compact (diverged at message 0) -> COLD.
    const compact = await ledger.resolveLineage(s, [msg("user", "summary of conversation"), mZ]);
    assert.equal(compact.kind, "COLD");
    compact.release();
    clock += 1;
  } finally {
    ledger.close();
  }
  assert.equal(work.reserved, 0);
});

test("volatile ledger preserves exact JSON serialization including key order and high-precision numbers", async () => {
  const work = new WorkBudget(1024 * 1024);
  const ledger = new VolatilePrefixLedger({ maxBytes: 512 * 1024, ttlMs: DAY, work });
  try {
    const s = scope({ protocol: "openai-responses" });
    const raw = parseJson('{"z":1,"a":2,"big":9007199254740993}');
    const exactJson = '{"z":1,"a":2,"big":9007199254740993}';
    const c = await ledger.commitTurn({ scope: s, base: null, rawItems: [raw], forwardedItems: [raw], forwardedSerialized: [exactJson] });
    assert.equal(c.committed, true);
    c.release();
    const resolved = await ledger.resolveLineage(s, [raw]);
    assert.equal(resolved.kind, "EXACT");
    assert.deepEqual(resolved.frozenSerialized, [exactJson]);
    assert.equal(JSON.stringify(resolved.frozenItems[0]), exactJson);
    resolved.release();
  } finally {
    ledger.close();
  }
  assert.equal(work.reserved, 0);
});

test("volatile ledger enforces 32-lineage LRU cap per scope and rolling snapshot cap per lineage", async () => {
  let clock = 1_800_000_000_000;
  const work = new WorkBudget(4 * 1024 * 1024);
  const ledger = new VolatilePrefixLedger({ maxBytes: 2 * 1024 * 1024, ttlMs: DAY, maxLineagesPerScope: 32, maxSnapshotsPerLineage: 4, work, now: () => clock });
  try {
    const s = scope();
    // Create 33 distinct cold lineages; oldest (i=0) must be LRU-evicted.
    for (let i = 0; i < 33; i++) {
      clock += 1;
      const m = msg("user", `root-${i}`);
      const c = await ledger.commitTurn({ scope: s, base: null, rawItems: [m], forwardedItems: [m] });
      assert.equal(c.committed, true);
      c.release();
    }
    assert.equal(ledger.lineageCount, 32);
    const r0 = await ledger.resolveLineage(s, [msg("user", "root-0")]);
    assert.equal(r0.kind, "COLD");
    r0.release();
    const r1 = await ledger.resolveLineage(s, [msg("user", "root-1")]);
    assert.equal(r1.kind, "EXACT");
    r1.release();
    const r32 = await ledger.resolveLineage(s, [msg("user", "root-32")]);
    assert.equal(r32.kind, "EXACT");
    r32.release();

    // Distinct cacheAffinityHash shares the 32-lineage session scope cap.
    clock += 1;
    const otherAffinity = scope({ cacheAffinityHash: "c".repeat(64) });
    const affCommit = await ledger.commitTurn({ scope: otherAffinity, base: null, rawItems: [msg("user", "aff")], forwardedItems: [msg("user", "aff")] });
    assert.equal(affCommit.committed, true);
    affCommit.release();
    assert.equal(ledger.lineageCount, 32);

    // Rolling snapshots cap (maxSnapshotsPerLineage = 4) keeps only latest 4 snapshots.
    const s2 = scope({ sessionDigest: "d".repeat(64) });
    let history = [msg("user", "turn-0")];
    let last = await ledger.commitTurn({ scope: s2, base: null, rawItems: history, forwardedItems: history });
    last.release();
    for (let t = 1; t <= 6; t++) {
      clock += 1;
      history = [...history, msg("user", `turn-${t}`)];
      last = await ledger.commitTurn({ scope: s2, base: { lineageId: last.lineageId!, prefixHash: last.prefixHash }, rawItems: history, forwardedItems: history });
      last.release();
    }
    // Snapshots for lengths 1,2,3 were pruned; lengths 4,5,6,7 remain.
    const two = await ledger.resolveLineage(s2, history.slice(0, 2));
    assert.equal(two.kind, "COLD");
    two.release();
    const four = await ledger.resolveLineage(s2, history.slice(0, 4));
    assert.equal(four.kind, "EXACT");
    four.release();
    const forkFromFour = await ledger.resolveLineage(s2, [...history.slice(0, 4), msg("user", "branch")]);
    assert.equal(forkFromFour.kind, "EXTEND");
    assert.equal(forkFromFour.matchedCount, 4);
    forkFromFour.release();
    const full = await ledger.resolveLineage(s2, history);
    assert.equal(full.kind, "EXACT");
    full.release();
  } finally {
    ledger.close();
  }
  assert.equal(work.reserved, 0);
});

test("cross-API-key isolation and CCR TTL coupling on commit and replay", async () => {
  let clock = 1_800_000_000_000;
  const work = new WorkBudget(2 * 1024 * 1024);
  const ccr = new VolatileCcrStore({ maxBytes: 512 * 1024, ttlMs: 7 * DAY, work, now: () => clock });
  const ledger = new VolatilePrefixLedger({ maxBytes: 512 * 1024, ttlMs: 7 * DAY, work, ccr, now: () => clock });
  try {
    const hash = "e".repeat(64);
    const sA = scope({ keyId: "key-A" });
    const sB = scope({ keyId: "key-B" });
    const m = msg("user", "shared prompt");

    assert.equal(await ccr.put({ keyId: "key-A", hash, comboId: "combo-1", payload: Buffer.from("secret-A") }), true);
    assert.equal(await ccr.put({ keyId: "key-B", hash, comboId: "combo-1", payload: Buffer.from("secret-B") }), true);
    // Conflicting content under same key is refused; identical content refreshes.
    assert.equal(await ccr.put({ keyId: "key-A", hash, comboId: "combo-1", payload: Buffer.from("conflict") }), false);
    assert.equal(await ccr.put({ keyId: "key-A", hash, comboId: "combo-1", payload: Buffer.from("secret-A") }), true);

    const committedA = await ledger.commitTurn({ scope: sA, base: null, rawItems: [m], forwardedItems: [m], ccrHashes: [hash] });
    assert.equal(committedA.committed, true);
    committedA.release();
    // Key B cannot see Key A's lineage or CCR payload.
    const coldB = await ledger.resolveLineage(sB, [m]);
    assert.equal(coldB.kind, "COLD");
    coldB.release();
    assert.equal((await ccr.get("key-B", hash))?.payload.toString(), "secret-B");

    // Advance 5 days (within 7-day TTL), replay A's lineage -> refreshes CCR TTL.
    clock += 5 * DAY;
    const replayed = await ledger.resolveLineage(sA, [m]);
    assert.equal(replayed.kind, "EXACT");
    assert.deepEqual(replayed.ccrHashes, [hash]);
    replayed.release();

    // Advance another 4 days (9 days since creation > original 7-day TTL, but 4 days since replay).
    clock += 4 * DAY;
    assert.equal((await ccr.get("key-A", hash))?.payload.toString(), "secret-A", "replay kept CCR alive");
    assert.equal(await ccr.get("key-B", hash), null, "key-B was never replayed so it expired");

    // Under quota eviction, CCR can be evicted independently while lineage survives (clean not_found degradation).
    const stillExact = await ledger.resolveLineage(sA, [m]);
    assert.equal(stillExact.kind, "EXACT");
    stillExact.release();
  } finally {
    ledger.close();
    ccr.close();
  }
  assert.equal(work.reserved, 0);
});

test("volatile stores honor WorkBudget and degrade cleanly to COLD / null on eviction or exhaustion", async () => {
  const work = new WorkBudget(20_000);
  const ccr = new VolatileCcrStore({ maxBytes: 4_000, ttlMs: DAY, work });
  const ledger = new VolatilePrefixLedger({ maxBytes: 4_000, ttlMs: DAY, work, ccr });
  try {
    const s = scope();
    const m1 = msg("user", "1".repeat(800));
    const m2 = msg("user", "2".repeat(1_200));
    const c1 = await ledger.commitTurn({ scope: s, base: null, rawItems: [m1], forwardedItems: [m1] });
    assert.equal(c1.committed, true);
    assert.ok(work.reserved > 0 && work.reserved <= 20_000);
    c1.release();

    // Tight WorkBudget held by another caller causes commit/put to degrade gracefully without throwing.
    const hog = work.reservation();
    const remaining = 20_000 - work.reserved;
    assert.ok(remaining > 200);
    assert.equal(hog.hold(remaining - 100), true);
    assert.equal(await ccr.put({ keyId: "key-1", hash: "1".repeat(64), comboId: "combo-1", payload: Buffer.alloc(500, 0x41) }), false);
    const c2 = await ledger.commitTurn({ scope: s, base: null, rawItems: [m2], forwardedItems: [m2] });
    assert.equal(c2.committed, false);
    c2.release();
    hog.release();

    // Evicting older entries under maxBytes degrades cleanly to COLD.
    const m3 = msg("user", "3".repeat(3_000));
    const c3 = await ledger.commitTurn({ scope: s, base: null, rawItems: [m3], forwardedItems: [m3] });
    assert.equal(c3.committed, true);
    c3.release();
    const r1 = await ledger.resolveLineage(s, [m1]);
    assert.equal(r1.kind, "COLD");
    r1.release();
    const r3 = await ledger.resolveLineage(s, [m3]);
    assert.equal(r3.kind, "EXACT");
    r3.release();
  } finally {
    ledger.close();
    ccr.close();
  }
  assert.equal(work.reserved, 0);
});

test("volatile deduplicated commit returns winning forwarded items and CCR hashes, refreshing only the winner", async () => {
  let clock = 1_800_000_000_000;
  const work = new WorkBudget(2 * 1024 * 1024);
  const ccr = new VolatileCcrStore({ maxBytes: 512 * 1024, ttlMs: 7 * DAY, work, now: () => clock });
  const ledger = new VolatilePrefixLedger({ maxBytes: 512 * 1024, ttlMs: 7 * DAY, work, ccr, now: () => clock });
  try {
    const s = scope();
    const rawA = msg("user", "A");
    const rawB = msg("assistant", "B");
    const winA = msg("user", "A'-winner");
    const loseA = msg("user", "A'-loser-degraded");
    const winHash = "1".repeat(64);
    const loseHash = "2".repeat(64);

    assert.equal(await ccr.put({ keyId: "key-1", hash: winHash, comboId: "combo-1", payload: Buffer.from("win") }), true);
    assert.equal(await ccr.put({ keyId: "key-1", hash: loseHash, comboId: "combo-1", payload: Buffer.from("lose") }), true);

    const win = await ledger.commitTurn({ scope: s, base: null, rawItems: [rawA, rawB], forwardedItems: [winA, rawB], ccrHashes: [winHash] });
    assert.equal(win.committed, true);
    assert.equal(win.deduplicated, false);
    assert.deepEqual(win.forwardedSerialized, [JSON.stringify(winA), JSON.stringify(rawB)]);
    assert.deepEqual(win.forwardedItems, [winA, rawB]);
    assert.deepEqual(win.ccrHashes, [winHash]);
    win.release();

    // Advance 5 days, then commit a conflicting payload (different content AND item count) for the same raw prefix.
    clock += 5 * DAY;
    const dup = await ledger.commitTurn({ scope: s, base: null, rawItems: [rawA, rawB], forwardedItems: [loseA], ccrHashes: [loseHash] });
    assert.equal(dup.committed, true);
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.lineageId, win.lineageId);
    assert.deepEqual(dup.forwardedSerialized, [JSON.stringify(winA), JSON.stringify(rawB)]);
    assert.deepEqual(dup.forwardedItems, [winA, rawB]);
    assert.equal(Object.isFrozen(dup.forwardedItems[0]), true);
    assert.deepEqual(dup.ccrHashes, [winHash]);
    dup.release();

    // Advance another 4 days (9 days since creation): winner CCR is alive, loser CCR expired.
    clock += 4 * DAY;
    assert.equal((await ccr.get("key-1", winHash))?.payload.toString(), "win");
    assert.equal(await ccr.get("key-1", loseHash), null);
  } finally {
    ledger.close();
    ccr.close();
  }
  assert.equal(work.reserved, 0);
});

test("volatile ledger holds WorkBudget for caller-owned results until release(), including errors and cancellation", async () => {
  const work = new WorkBudget(64 * 1024);
  let failRefresh = false;
  const ccr = {
    async put() {
      return true;
    },
    async get() {
      return null;
    },
    async refresh() {
      if (failRefresh) throw new Error("refresh_failed");
      return 1;
    },
  };
  const ledger = new VolatilePrefixLedger({ maxBytes: 32 * 1024, ttlMs: DAY, work, ccr });
  try {
    const s = scope();
    const m = msg("user", "accounted payload");
    const c = await ledger.commitTurn({ scope: s, base: null, rawItems: [m], forwardedItems: [m], ccrHashes: ["a".repeat(64)] });
    assert.equal(c.committed, true);
    const heldAfterCommit = work.reserved;
    assert.ok(heldAfterCommit > ledger.sizeBytes, `expected caller reservation above ledger.sizeBytes (${ledger.sizeBytes}), got ${heldAfterCommit}`);
    assert.equal(typeof c.release, "function");
    c.release();
    c.release(); // idempotent
    assert.equal(work.reserved, ledger.sizeBytes);

    const r = await ledger.resolveLineage(s, [m]);
    assert.equal(r.kind, "EXACT");
    assert.ok(work.reserved > ledger.sizeBytes, `expected caller reservation on resolveLineage above ledger.sizeBytes (${ledger.sizeBytes}), got ${work.reserved}`);
    r.release();
    r.release(); // idempotent
    assert.equal(work.reserved, ledger.sizeBytes);

    // COLD resolution holds zero caller memory and release() is a safe no-op.
    const cold = await ledger.resolveLineage(s, [msg("user", "miss")]);
    assert.equal(cold.kind, "COLD");
    assert.equal(work.reserved, ledger.sizeBytes);
    cold.release();

    // Error during refresh releases caller reservation cleanly.
    failRefresh = true;
    await assert.rejects(() => ledger.resolveLineage(s, [m]), /refresh_failed/);
    assert.equal(work.reserved, ledger.sizeBytes);
    await assert.rejects(() => ledger.commitTurn({ scope: s, base: null, rawItems: [msg("user", "err")], forwardedItems: [msg("user", "err")], ccrHashes: ["b".repeat(64)] }), /refresh_failed/);
    const afterErrSize = ledger.sizeBytes;
    assert.equal(work.reserved, afterErrSize);
    failRefresh = false;

    // Pre-aborted AbortSignal rejects with AbortError and leaks nothing.
    await assert.rejects(() => ledger.resolveLineage(s, [m], { store: false, signal: AbortSignal.abort() }), { name: "AbortError" });
    await assert.rejects(() => ledger.commitTurn({ scope: s, base: null, rawItems: [m], forwardedItems: [m] }, { store: false, signal: AbortSignal.abort() }), { name: "AbortError" });
    assert.equal(work.reserved, afterErrSize);
  } finally {
    ledger.close();
  }
  assert.equal(work.reserved, 0);
});
