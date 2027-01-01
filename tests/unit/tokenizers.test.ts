import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { encode as encodeO200k } from "gpt-tokenizer/encoding/o200k_base";
import { WorkBudget } from "../../server/inference/budget.ts";
import { buildPreviewResponse, renderModifierPreview } from "../../server/modifier-preview.ts";
import { AVAILABLE_RULES } from "../../server/modifier-rules.ts";
import { Modifiers } from "../../server/modifiers.ts";
import { PromptPacks } from "../../server/prompt-packs.ts";
import { countAnthropicLocal } from "../../server/tokenizers/anthropic-local.ts";
import { encodeGemma4, loadGemma4Tokenizer } from "../../server/tokenizers/gemma4.ts";
import { TokenizerService } from "../../server/tokenizers/service.ts";
import { openDatabase } from "../../server/database.ts";
import { tempDir } from "../support/temp.ts";

interface Vector {
  name: string;
  text: string;
  gemma4: { ids: number[]; count: number };
  o200k_base: { ids: number[]; count: number };
}

const fixtures = JSON.parse(
  readFileSync(new URL("../fixtures/tokenizer-vectors.json", import.meta.url), "utf8"),
) as { vectors: Vector[] };

test("OpenAI o200k_base matches every official tiktoken reference vector", () => {
  for (const vector of fixtures.vectors) {
    const ids = encodeO200k(vector.text, { disallowedSpecial: new Set() });
    assert.deepEqual(ids, vector.o200k_base.ids, `o200k_base IDs mismatch for ${vector.name}`);
    assert.equal(ids.length, vector.o200k_base.count, `o200k_base count mismatch for ${vector.name}`);
  }
});

test("Gemma 4 pure-JS BPE matches every official tokenizers reference vector", () => {
  const start = performance.now();
  const tokenizer = loadGemma4Tokenizer();
  const loadMs = performance.now() - start;
  assert.ok(loadMs < 10_000, `Gemma 4 load took too long: ${loadMs.toFixed(1)}ms`);
  for (const vector of fixtures.vectors) {
    const ids = encodeGemma4(tokenizer, vector.text);
    assert.deepEqual(ids, vector.gemma4.ids, `Gemma 4 IDs mismatch for ${vector.name}`);
    assert.equal(ids.length, vector.gemma4.count, `Gemma 4 count mismatch for ${vector.name}`);
  }
});

test("Anthropic local approximation is deterministic, monotonic, and always estimated", () => {
  assert.equal(countAnthropicLocal(""), 0);
  const short = countAnthropicLocal("hello");
  const medium = countAnthropicLocal("hello world, this is a longer sentence.");
  const long = countAnthropicLocal("hello world, this is a longer sentence. ".repeat(20));
  assert.ok(short >= 1);
  assert.ok(medium > short);
  assert.ok(long > medium);
  assert.equal(countAnthropicLocal("你好世界"), countAnthropicLocal("你好世界"));
  assert.ok(countAnthropicLocal("你好世界") >= 2);
  assert.ok(countAnthropicLocal("🚀") >= 1);
});

test("TokenizerService spawns lazily, does not block the event loop, and returns truthful accuracy labels", async () => {
  const service = new TokenizerService();
  try {
    assert.equal(service.isRunning, false);

    // Measure main-thread event-loop lag during first load + large (~64 KiB) preview.
    let maxLagMs = 0;
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      const lag = now - last - 10;
      if (lag > maxLagMs) maxLagMs = lag;
      last = now;
    }, 10);

    try {
      const t0 = performance.now();
      const first = await service.countBatch([
        "",
        fixtures.vectors.find((v) => v.name === "ting-router-system")!.text,
        fixtures.vectors.find((v) => v.name === "ting-router-mcp")!.text,
      ]);
      const firstMs = performance.now() - t0;
      assert.equal(service.isRunning, true);
      assert.equal(first.length, 3);
      assert.deepEqual(first[0], {
        openai: { tokens: 0, accuracy: "exact" },
        google: { tokens: 0, accuracy: "estimated" },
        anthropic: { tokens: 0, accuracy: "estimated" },
      });
      assert.equal(first[1]!.openai.tokens, fixtures.vectors.find((v) => v.name === "ting-router-system")!.o200k_base.count);
      assert.equal(first[1]!.openai.accuracy, "exact");
      assert.equal(first[1]!.google.tokens, fixtures.vectors.find((v) => v.name === "ting-router-system")!.gemma4.count);
      assert.equal(first[1]!.google.accuracy, "estimated");
      assert.equal(first[1]!.anthropic.accuracy, "estimated");
      assert.ok(first[1]!.anthropic.tokens > 0);

      const maxPreview = "Context modifier preview text with 中文 and code const x = 1; 🚀\n".repeat(900);
      assert.ok(Buffer.byteLength(maxPreview) > 55_000);
      const t1 = performance.now();
      const second = await service.countBatch([maxPreview]);
      const maxMs = performance.now() - t1;
      assert.ok(second[0]!.openai.tokens > 5_000);
      assert.ok(second[0]!.google.tokens > 5_000);
      assert.ok(second[0]!.anthropic.tokens > 5_000);

      console.log(`TokenizerService metrics: firstLoad+batch=${firstMs.toFixed(1)}ms, maxPreview(${Buffer.byteLength(maxPreview)}B)=${maxMs.toFixed(1)}ms, maxEventLoopLag=${maxLagMs.toFixed(1)}ms`);
      assert.ok(maxLagMs < 100, `Main thread event loop blocked for ${maxLagMs.toFixed(1)}ms`);
    } finally {
      clearInterval(timer);
    }
  } finally {
    await service.close();
  }
  assert.equal(service.isRunning, false);
});

test("TokenizerService bounds actual worker work, skips canceled queued jobs, holds abandoned in-flight slots, and resets on timeout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ting-tok-queue-"));
  const workerPath = join(dir, "slow-worker.mjs");
  writeFileSync(
    workerPath,
    `import { parentPort } from "node:worker_threads";
let executed = 0;
parentPort.on("message", ({ id, texts }) => {
  executed += 1;
  const runNumber = executed;
  const delayMs = Number(texts[0] ?? "80");
  setTimeout(() => {
    parentPort.postMessage({
      id,
      ok: true,
      counts: texts.map(() => ({
        openai: { tokens: runNumber, accuracy: "exact" },
        google: { tokens: runNumber, accuracy: "estimated" },
        anthropic: { tokens: runNumber, accuracy: "estimated" },
      })),
    });
  }, delayMs);
});
`,
  );

  const service = new TokenizerService({
    maxPending: 2,
    timeoutMs: 2_000,
    workerUrl: pathToFileURL(workerPath),
  });
  try {
    let done1 = false;
    let done2 = false;
    let done4 = false;
    let done5 = false;

    const job1 = service.countBatch(["120"], { onWorkDone: () => { done1 = true; } });
    const ac2 = new AbortController();
    const job2 = service.countBatch(["120"], { signal: ac2.signal, onWorkDone: () => { done2 = true; } });

    // Queue is full (1 in-flight + 1 queued = maxPending 2).
    await assert.rejects(
      () => service.countBatch(["10"]),
      (error: unknown) => Boolean(error && typeof error === "object" && (error as { status?: number; code?: string }).status === 503 && (error as { code?: string }).code === "server_busy"),
    );

    // Cancel queued Job 2 before Job 1 finishes -> rejected and released immediately, NEVER sent to worker.
    ac2.abort(new Error("canceled-queued"));
    await assert.rejects(() => job2, /canceled-queued/);
    assert.equal(done2, true, "canceled queued job should release work immediately");

    // Job 4 takes the freed queue slot.
    const job4 = service.countBatch(["20"], { onWorkDone: () => { done4 = true; } });
    const [res1, res4] = await Promise.all([job1, job4]);
    assert.equal(done1, true);
    assert.equal(done4, true);
    assert.equal(res1[0]!.openai.tokens, 1);
    assert.equal(res4[0]!.openai.tokens, 2, "canceled queued job 2 must never execute in the worker");

    // Abandon in-flight Job 5 -> rejects immediately, BUT slot & onWorkDone remain held until worker replies!
    const ac5 = new AbortController();
    const job5 = service.countBatch(["150"], { signal: ac5.signal, onWorkDone: () => { done5 = true; } });
    await new Promise((r) => setTimeout(r, 15));
    ac5.abort(new Error("canceled-inflight"));
    await assert.rejects(() => job5, /canceled-inflight/);
    assert.equal(done5, false, "abandoned in-flight job must keep work reserved until worker finishes");

    // Only 1 queue slot is free while abandoned Job 5 still occupies the in-flight worker slot.
    const job6 = service.countBatch(["10"]);
    await assert.rejects(
      () => service.countBatch(["10"]),
      (error: unknown) => Boolean(error && typeof error === "object" && (error as { status?: number; code?: string }).status === 503 && (error as { code?: string }).code === "server_busy"),
    );

    const res6 = await job6;
    assert.equal(done5, true, "abandoned in-flight job releases work once worker replies");
    assert.equal(res6[0]!.openai.tokens, 4);
  } finally {
    await service.close();
  }

  // Timeout terminates the wedged worker and recovers cleanly on the next call.
  const timeoutService = new TokenizerService({
    maxPending: 2,
    timeoutMs: 150,
    workerUrl: pathToFileURL(workerPath),
  });
  try {
    let timedOutDone = false;
    await assert.rejects(
      () => timeoutService.countBatch(["400"], { onWorkDone: () => { timedOutDone = true; } }),
      (error: unknown) => Boolean(error && typeof error === "object" && (error as { status?: number; code?: string }).status === 503 && (error as { code?: string }).code === "tokenizer_timeout"),
    );
    assert.equal(timedOutDone, true);

    const recovered = await timeoutService.countBatch(["10"]);
    assert.equal(recovered[0]!.openai.tokens, 1, "fresh worker should execute cleanly after timeout termination");

    // Abandoned in-flight hung job still hits its timeout, terminates the wedged worker,
    // releases its work reservation, and lets a queued fast job finish on a fresh worker.
    let abandonedHungDone = false;
    const acHung = new AbortController();
    const hungJob = timeoutService.countBatch(["400"], {
      signal: acHung.signal,
      onWorkDone: () => { abandonedHungDone = true; },
    });
    const queuedAfterHung = timeoutService.countBatch(["10"]);
    await new Promise((r) => setTimeout(r, 15));
    acHung.abort(new Error("canceled-hung"));
    await assert.rejects(() => hungJob, /canceled-hung/);
    assert.equal(abandonedHungDone, false, "abandoned hung job stays reserved until timeout fires");

    const queuedRes = await queuedAfterHung;
    assert.equal(abandonedHungDone, true, "timeout must release abandoned hung job work reservation");
    assert.equal(queuedRes[0]!.openai.tokens, 1, "queued fast job must complete on fresh worker after timeout");
  } finally {
    await timeoutService.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildPreviewResponse holds WorkBudget reservation throughout tokenization and releases on completion or error", async () => {
  const dir = tempDir();
  const db = openDatabase(join(dir.path, "ting.db"));
  try {
    const packs = new PromptPacks(db);
    const modifiers = new Modifiers(db, AVAILABLE_RULES);
    const work = new WorkBudget(2 * 1024 * 1024);
    const held = renderModifierPreview(
      { rules: [{ type: "prompt-pack", version: 1, options: { pack: "caveman" } }] },
      { modifiers, packs, availableRules: AVAILABLE_RULES, work },
    );
    assert.ok(work.reserved > 0, "WorkBudget must stay reserved after renderModifierPreview");

    let reservedDuringCount = 0;
    const response = await buildPreviewResponse(
      held,
      async (texts, options) => {
        reservedDuringCount = work.reserved;
        const done = typeof options === "object" && options !== null && "onWorkDone" in options ? (options as { onWorkDone?: () => void }).onWorkDone : undefined;
        done?.();
        return texts.map(() => ({
          openai: { tokens: 1, accuracy: "exact" as const },
          google: { tokens: 1, accuracy: "estimated" as const },
          anthropic: { tokens: 1, accuracy: "estimated" as const },
        }));
      },
      {
        anthropic: { available: false, reason: "test", options: [] },
        google: { available: false, reason: "test", options: [] },
      },
      new AbortController().signal,
    );
    assert.ok(reservedDuringCount > 0, "WorkBudget must be reserved while tokenizer runs");
    assert.equal(work.reserved, 0, "WorkBudget must be released when tokenization completes");
    assert.ok(response.subtotal.bytes > 0);
  } finally {
    db.close();
    dir.remove();
  }
});
