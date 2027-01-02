import assert from "node:assert/strict";
import { test } from "node:test";
import { CcrEntryStore, VolatileCcrStore, type CcrStore } from "../../server/ccr-store.ts";
import { WorkBudget } from "../../server/inference/budget.ts";
import { CcrRetrieveContextBackend } from "../../server/mcp/context.ts";

function makeStore(persistent?: Partial<CcrStore>) {
  const work = new WorkBudget(4 * 1024 * 1024);
  const volatile = new VolatileCcrStore({ maxBytes: 1024 * 1024, ttlMs: 60_000, work });
  const backing: CcrStore = {
    put: persistent?.put ?? (async () => false),
    get: persistent?.get ?? (async () => null),
    refresh: persistent?.refresh ?? (async () => 0),
  };
  return { work, volatile, store: new CcrEntryStore(backing, volatile) };
}

test("CcrRetrieveContextBackend checks volatile then persistent, filters by query, and slices cleanly on UTF-8 boundaries", async () => {
  const { volatile, store } = makeStore();
  const backend = new CcrRetrieveContextBackend(store, 1024);

  const lines = [
    "2027-01-01 INFO alpha ok",
    "2027-01-01 ERROR needle_value=42",
    "2027-01-01 INFO βγδ unicode test line",
    "2027-01-01 WARN needle_second=99",
  ].join("\n");
  await volatile.put({ keyId: "key-1", hash: "h1", comboId: "c1", payload: Buffer.from(lines, "utf8") });

  // Exact full retrieval for owning key
  const full = await backend.retrieve("key-1", { hash: "h1", limit: 1024 });
  assert.equal(full.found, true);
  if (full.found) {
    assert.equal(full.text, lines);
    assert.equal(full.totalBytes, Buffer.byteLength(lines, "utf8"));
    assert.equal(full.offset, 0);
    assert.equal(full.truncated, false);
  }

  // Cross-key isolation
  assert.deepEqual(await backend.retrieve("key-2", { hash: "h1" }), { found: false, reason: "not_found" });

  // Case-insensitive query filter
  const filtered = await backend.retrieve("key-1", { hash: "h1", query: "NEEDLE" });
  assert.equal(filtered.found, true);
  if (filtered.found) {
    assert.equal(filtered.text, "2027-01-01 ERROR needle_value=42\n2027-01-01 WARN needle_second=99");
    assert.equal(filtered.truncated, false);
  }

  // Query with zero matches returns empty string, found: true
  const noMatch = await backend.retrieve("key-1", { hash: "h1", query: "absent-token" });
  assert.deepEqual(noMatch, { found: true, text: "", totalBytes: 0, offset: 0, truncated: false });

  // Multi-byte UTF-8 boundary slicing never emits U+FFFD replacement chars
  const utf8Text = "ééééé"; // 5 x 2 bytes = 10 bytes
  await volatile.put({ keyId: "key-1", hash: "h-utf8", comboId: "c1", payload: Buffer.from(utf8Text, "utf8") });
  const sliced = await backend.retrieve("key-1", { hash: "h-utf8", offset: 1, limit: 3 });
  assert.equal(sliced.found, true);
  if (sliced.found) {
    assert.ok(!sliced.text.includes("\uFFFD"), `split UTF-8 char: ${JSON.stringify(sliced.text)}`);
    assert.equal(sliced.text, "é");
    assert.equal(sliced.offset, 2);
    assert.equal(sliced.truncated, true);
  }

  // Offset past end returns empty string
  const pastEnd = await backend.retrieve("key-1", { hash: "h-utf8", offset: 999, limit: 10 });
  assert.deepEqual(pastEnd, { found: true, text: "", totalBytes: 10, offset: 10, truncated: false });

  // Caps limit to maxLimit
  const cappedBackend = new CcrRetrieveContextBackend(store, 64);
  const big = "a".repeat(200);
  await volatile.put({ keyId: "key-1", hash: "h-big", comboId: "c1", payload: Buffer.from(big, "utf8") });
  const capped = await cappedBackend.retrieve("key-1", { hash: "h-big", limit: 500 });
  assert.equal(capped.found, true);
  if (capped.found) {
    assert.equal(capped.text.length, 64);
    assert.equal(capped.totalBytes, 200);
    assert.equal(capped.truncated, true);
  }

  volatile.close();
});

test("CcrRetrieveContextBackend falls back to persistent store and fails closed on store errors", async () => {
  const { volatile, store } = makeStore({
    get: async (keyId, hash) => {
      if (hash === "boom") throw new Error("context_unavailable");
      if (keyId === "key-p" && hash === "persisted") {
        return {
          keyId,
          hash,
          comboId: "c1",
          toolName: "read_logs",
          originalTokens: 100,
          originalItemCount: 10,
          compressedItemCount: 2,
          payload: Buffer.from("persisted content", "utf8"),
        };
      }
      return null;
    },
  });
  const backend = new CcrRetrieveContextBackend(store);
  assert.deepEqual(await backend.retrieve("key-p", { hash: "persisted" }), {
    found: true,
    text: "persisted content",
    totalBytes: 17,
    offset: 0,
    truncated: false,
  });
  assert.deepEqual(await backend.retrieve("other", { hash: "persisted" }), { found: false, reason: "not_found" });
  assert.deepEqual(await backend.retrieve("key-p", { hash: "boom" }), { found: false, reason: "not_found" });
  volatile.close();
});
