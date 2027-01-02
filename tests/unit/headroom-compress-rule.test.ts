import assert from "node:assert/strict";
import { test } from "node:test";
import { CcrEntryStore, VolatileCcrStore } from "../../server/ccr-store.ts";
import {
  headroomCompress,
  readHeadroomOptions,
} from "../../server/headroom-compress-rule.ts";
import { WorkBudget } from "../../server/inference/budget.ts";
import type { JsonObject } from "../../server/inference/json.ts";
import { PrefixLedger, VolatilePrefixLedger } from "../../server/prefix-ledger.ts";
import type { SidecarRuleMetrics, SidecarRuntime } from "../../server/rule-contract.ts";
import { HeadroomClientError } from "../../server/sidecars/headroom-client.ts";
import {
  HEADROOM_COMPRESS_DEFAULTS,
  HEADROOM_COMPRESS_MODEL,
  type HeadroomClientInterface,
  type HeadroomCompressRequest,
  type HeadroomCompressResponse,
  type HeadroomRetrieveResponse,
} from "../../shared/sidecar-types.ts";

function makeRuntime(overrides: {
  compress?: (req: HeadroomCompressRequest) => Promise<HeadroomCompressResponse>;
  retrieve?: (hash: string) => Promise<HeadroomRetrieveResponse | null>;
  store?: unknown;
  keyId?: string;
  comboId?: string;
  sessionDigest?: string;
} = {}) {
  const work = new WorkBudget(32 * 1024 * 1024);
  const volatileCcr = new VolatileCcrStore({ maxBytes: 8 * 1024 * 1024, ttlMs: 60_000, work });
  const ccr = new CcrEntryStore(volatileCcr, volatileCcr);
  const volatileLedger = new VolatilePrefixLedger({ maxBytes: 8 * 1024 * 1024, ttlMs: 60_000, work, ccr: volatileCcr });
  const ledger = new PrefixLedger(volatileLedger, volatileLedger);
  const sent: HeadroomCompressRequest[] = [];
  const retrieved: string[] = [];
  let lastMetrics: SidecarRuleMetrics | null = null;
  const headroom: HeadroomClientInterface = {
    socketPath: "/nonexistent/headroom.sock",
    livez: async () => ({ ok: true, statusCode: 200, body: null }),
    compress: async (req) => {
      sent.push(req);
      if (overrides.compress) return await overrides.compress(req);
      return {
        messages: req.messages,
        ccrHashes: [],
        reportedCcrHashes: [],
        markerCcrHashes: [],
        tokensBefore: 100,
        tokensAfter: 100,
        savingsPercent: 0,
        transformsApplied: [],
        raw: {},
      };
    },
    retrieve: async (hash) => {
      retrieved.push(hash);
      if (overrides.retrieve) return await overrides.retrieve(hash);
      return null;
    },
  };
  const runtime: SidecarRuntime = {
    keyId: overrides.keyId ?? "k1",
    comboId: overrides.comboId ?? "c1",
    sessionDigest: overrides.sessionDigest ?? "s1",
    modifierRevision: "p1@1",
    store: overrides.store ?? false,
    headroom,
    ledger,
    ccr,
    recordMetrics: (m) => {
      lastMetrics = m;
    },
  };
  return {
    work,
    volatileCcr,
    volatileLedger,
    sent,
    retrieved,
    runtime,
    metrics: () => lastMetrics,
    close: () => {
      volatileLedger.close();
      volatileCcr.close();
    },
  };
}

function makeFakeInput(protocol: "openai-chat" | "anthropic-messages" | "openai-responses", body: JsonObject) {
  return {
    protocol,
    body,
    get request(): never {
      throw new Error("should not be required");
    },
  };
}

const LOG_PAYLOAD = Array.from({ length: 40 }, (_, i) => `2027-01-01 INFO worker line ${i} ok payload`).join("\n");

test("readHeadroomOptions validates defaults, modes, bounds, and rejects unknown options", () => {
  assert.deepEqual(readHeadroomOptions({}), HEADROOM_COMPRESS_DEFAULTS);
  assert.equal(readHeadroomOptions({ mode: "lossless" }).mode, "lossless");
  assert.equal(readHeadroomOptions({ mode: "lossy_inline", timeoutMs: 30_000, minLiveBytes: 0, allowFailOpenOnSidecarError: true }).minLiveBytes, 0);
  for (const bad of [
    { mode: "default" },
    { mode: "invalid" },
    { timeoutMs: 499 },
    { timeoutMs: 30_001 },
    { timeoutMs: 1000.5 },
    { allowFailOpenOnSidecarError: "true" },
    { minLiveBytes: -1 },
    { unknown: 1 },
  ]) {
    assert.throws(() => readHeadroomOptions(bad as JsonObject), { code: "invalid_rules" }, JSON.stringify(bad));
  }
});

test("headroom-compress compresses live tool outputs with deterministic model, parses markers from output, captures CCR, and keeps prefix frozen", async () => {
  const ctx = makeRuntime({
    compress: async (req) => {
      assert.equal(req.model, HEADROOM_COMPRESS_MODEL);
      assert.equal(req.config.mode, "ccr");
      assert.equal(req.gateway?.can_redrive, false);
      const out = req.messages.map((m, idx) => {
        if (idx < (req.config.frozen_message_count ?? 0)) return m;
        const msg = m as Record<string, unknown>;
        if (msg.role === "tool") {
          return { ...msg, content: "[40 items compressed to 2. Retrieve more: hash=abc123def456]" };
        }
        return m;
      });
      // Deliberately omit ccr_hashes to prove we parse markers from output directly.
      return {
        messages: out,
        ccrHashes: [],
        reportedCcrHashes: [],
        markerCcrHashes: ["abc123def456"],
        tokensBefore: 400,
        tokensAfter: 40,
        savingsPercent: 90,
        transformsApplied: ["log"],
        raw: {},
      };
    },
    retrieve: async (hash) => ({
      hash,
      originalContent: LOG_PAYLOAD,
      metadata: null,
      raw: { original_tokens: 400, tool_name: "read_logs" },
    }),
  });
  try {
    const turn1: JsonObject = {
      model: "best",
      messages: [
        { role: "user", content: "Check logs" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read_logs", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_1", content: LOG_PAYLOAD },
      ],
    };
    const out1 = await headroomCompress.transform(
      makeFakeInput("openai-chat", turn1),
      readHeadroomOptions({ mode: "ccr" }) as unknown as JsonObject,
      new AbortController().signal,
      ctx.runtime,
    );
    const msgs1 = out1.messages as Array<Record<string, unknown>>;
    assert.match(String(msgs1[2]!.content), /hash=abc123def456/);
    assert.deepEqual(ctx.retrieved, ["abc123def456"]);
    assert.equal(ctx.metrics()?.ccrCapturedCount, 1);
    assert.equal(ctx.metrics()?.frozenItems, 0);
    assert.equal(ctx.metrics()?.liveItems, 3);
    assert.equal(ctx.metrics()?.degraded, false);
    assert.equal((await ctx.volatileCcr.get("k1", "abc123def456"))?.payload.toString("utf8"), LOG_PAYLOAD);
    assert.equal(ctx.work.reserved, ctx.volatileCcr.sizeBytes + ctx.volatileLedger.sizeBytes, "zero leaked caller reservations");

    // Turn 2: retry exact -> skips Headroom IPC and replays compressed prefix verbatim.
    ctx.sent.length = 0;
    const retry = await headroomCompress.transform(
      makeFakeInput("openai-chat", turn1),
      readHeadroomOptions({ mode: "ccr" }) as unknown as JsonObject,
      new AbortController().signal,
      ctx.runtime,
    );
    assert.equal(ctx.sent.length, 0);
    assert.deepEqual(retry.messages, msgs1);
    assert.equal(ctx.metrics()?.frozenItems, 3);
    assert.equal(ctx.metrics()?.liveItems, 0);

    // Turn 3: extend with new tool result -> frozen messages untouched, only live tool result sent.
    const turn3: JsonObject = {
      model: "best",
      messages: [
        ...(turn1.messages as object[]),
        { role: "assistant", content: "Checking next" },
        { role: "user", content: "And now?" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_2", type: "function", function: { name: "mcp__tr__ting_router_retrieve_context", arguments: '{"hash":"abc123def456"}' } }] },
        { role: "tool", tool_call_id: "call_2", content: LOG_PAYLOAD },
      ],
    };
    ctx.sent.length = 0;
    const out3 = await headroomCompress.transform(
      makeFakeInput("openai-chat", turn3),
      readHeadroomOptions({ mode: "ccr" }) as unknown as JsonObject,
      new AbortController().signal,
      ctx.runtime,
    );
    // The retrieved MCP tool result is exempt -> short-circuits Headroom!
    assert.equal(ctx.sent.length, 0);
    assert.equal(ctx.metrics()?.exemptToolResults, 1);
    const msgs3 = out3.messages as Array<Record<string, unknown>>;
    assert.deepEqual(msgs3.slice(0, 3), msgs1);
    assert.equal(msgs3[6]!.content, LOG_PAYLOAD);
  } finally {
    ctx.close();
  }
});

test("pre-existing marker-like text in client input does not fail marker-free seal check or trigger retrieval", async () => {
  const preExisting = `${LOG_PAYLOAD}\n[10 items compressed to 1. Retrieve more: hash=clientmarker123]`;
  const ctx = makeRuntime({
    compress: async (req) => ({
      messages: req.messages,
      ccrHashes: [],
      reportedCcrHashes: [],
      markerCcrHashes: ["clientmarker123"],
      tokensBefore: 400,
      tokensAfter: 400,
      savingsPercent: 0,
      transformsApplied: [],
      raw: {},
    }),
  });
  try {
    const body: JsonObject = {
      model: "best",
      messages: [
        { role: "user", content: "See tool output" },
        { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read_logs", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: preExisting },
      ],
    };
    const out = await headroomCompress.transform(
      makeFakeInput("openai-chat", body),
      readHeadroomOptions({ mode: "lossless" }) as unknown as JsonObject,
      new AbortController().signal,
      ctx.runtime,
    );
    assert.equal((out.messages as Array<Record<string, unknown>>)[2]!.content, preExisting);
    assert.deepEqual(ctx.retrieved, []);
    assert.equal(ctx.metrics()?.degraded, false);
  } finally {
    ctx.close();
  }
});

test("failed CCR capture and seal violations fail closed by default, and freeze uncompressed bytes on opt-in fail-open", async () => {
  const ctx = makeRuntime({
    compress: async (req) => ({
      messages: req.messages.map((m) =>
        (m as Record<string, unknown>).role === "tool"
          ? { ...(m as Record<string, unknown>), content: "[40 items compressed to 1. Retrieve more: hash=missinghash999]" }
          : m,
      ),
      ccrHashes: ["missinghash999"],
      reportedCcrHashes: ["missinghash999"],
      markerCcrHashes: ["missinghash999"],
      tokensBefore: 400,
      tokensAfter: 40,
      savingsPercent: 90,
      transformsApplied: ["log"],
      raw: {},
    }),
    retrieve: async () => null,
  });
  try {
    const body: JsonObject = {
      model: "best",
      messages: [
        { role: "user", content: "Check" },
        { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read_logs", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: LOG_PAYLOAD },
      ],
    };
    // Fail-closed rejects unstored marker.
    await assert.rejects(
      headroomCompress.transform(
        makeFakeInput("openai-chat", body),
        readHeadroomOptions({ mode: "ccr", allowFailOpenOnSidecarError: false }) as unknown as JsonObject,
        new AbortController().signal,
        ctx.runtime,
      ),
      { name: "RuleFailure", reason: "failed" },
    );
    assert.equal(ctx.volatileLedger.lineageCount, 0);

    // Fail-open passes uncompressed bytes AND freezes them in the ledger.
    const degraded = await headroomCompress.transform(
      makeFakeInput("openai-chat", body),
      readHeadroomOptions({ mode: "ccr", allowFailOpenOnSidecarError: true }) as unknown as JsonObject,
      new AbortController().signal,
      ctx.runtime,
    );
    assert.equal((degraded.messages as Array<Record<string, unknown>>)[2]!.content, LOG_PAYLOAD);
    assert.equal(ctx.metrics()?.degraded, true);
    assert.equal(ctx.volatileLedger.lineageCount, 1);

    // Client timeout surfaces timed_out when fail-closed.
    const timeoutCtx = makeRuntime({
      compress: async () => {
        throw new HeadroomClientError("timeout", "timed out");
      },
    });
    try {
      await assert.rejects(
        headroomCompress.transform(
          makeFakeInput("openai-chat", body),
          readHeadroomOptions({ mode: "ccr", allowFailOpenOnSidecarError: false }) as unknown as JsonObject,
          new AbortController().signal,
          timeoutCtx.runtime,
        ),
        { name: "RuleFailure", reason: "timed_out" },
      );
    } finally {
      timeoutCtx.close();
    }
  } finally {
    ctx.close();
  }
});

test("aborting transform propagates AbortError even when allowFailOpenOnSidecarError is true and releases reservations", async () => {
  const ac = new AbortController();
  const ctx = makeRuntime({
    compress: async () => {
      ac.abort(new DOMException("client left", "AbortError"));
      throw new HeadroomClientError("aborted", "aborted");
    },
  });
  try {
    const body: JsonObject = {
      model: "best",
      messages: [
        { role: "user", content: "Check" },
        { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read_logs", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: LOG_PAYLOAD },
      ],
    };
    await assert.rejects(
      headroomCompress.transform(
        makeFakeInput("openai-chat", body),
        readHeadroomOptions({ mode: "ccr", allowFailOpenOnSidecarError: true }) as unknown as JsonObject,
        ac.signal,
        ctx.runtime,
      ),
      { name: "AbortError" },
    );
    assert.equal(ctx.work.reserved, 0);
  } finally {
    ctx.close();
  }
});

test("concurrent commitTurn deduplication returns the winning committed items and releases all reservations", async () => {
  let callIndex = 0;
  let releaseSecond!: () => void;
  const secondHold = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  let firstCommitted!: () => void;
  const firstEntered = new Promise<void>((resolve) => {
    firstCommitted = resolve;
  });

  const ctx = makeRuntime({
    compress: async (req) => {
      const idx = ++callIndex;
      const hash = idx === 1 ? "winhash00001" : "losehash0002";
      if (idx === 1) {
        firstCommitted();
      } else {
        await secondHold;
      }
      return {
        messages: req.messages.map((m) =>
          (m as Record<string, unknown>).role === "tool"
            ? { ...(m as Record<string, unknown>), content: `[40 items compressed to 1. Retrieve more: hash=${hash}]` }
            : m,
        ),
        ccrHashes: [hash],
        reportedCcrHashes: [hash],
        markerCcrHashes: [hash],
        tokensBefore: 400,
        tokensAfter: 40,
        savingsPercent: 90,
        transformsApplied: ["log"],
        raw: {},
      };
    },
    retrieve: async (hash) => ({
      hash,
      originalContent: LOG_PAYLOAD,
      metadata: null,
      raw: { original_tokens: 400, tool_name: "read_logs" },
    }),
  });
  try {
    const body: JsonObject = {
      model: "best",
      messages: [
        { role: "user", content: "Check" },
        { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read_logs", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: LOG_PAYLOAD },
      ],
    };
    const opts = readHeadroomOptions({ mode: "ccr" }) as unknown as JsonObject;
    const p1 = headroomCompress.transform(makeFakeInput("openai-chat", body), opts, new AbortController().signal, ctx.runtime);
    await firstEntered;
    const p2 = headroomCompress.transform(makeFakeInput("openai-chat", body), opts, new AbortController().signal, ctx.runtime);
    const out1 = await p1;
    releaseSecond();
    const out2 = await p2;

    const text1 = (out1.messages as Array<Record<string, unknown>>)[2]!.content;
    const text2 = (out2.messages as Array<Record<string, unknown>>)[2]!.content;
    assert.match(String(text1), /hash=winhash00001/);
    assert.equal(text2, text1, "losing concurrent attempt must return the winning committed items");
    assert.equal(ctx.work.reserved, ctx.volatileCcr.sizeBytes + ctx.volatileLedger.sizeBytes, "zero leaked caller reservations");
  } finally {
    ctx.close();
  }
});

test("opaque slots never enter Headroom and Anthropic moved cache_control sync stays within 4 markers across 5 turns", async () => {
  const ctx = makeRuntime({
    compress: async (req) => {
      const serialized = JSON.stringify(req.messages);
      assert.equal(serialized.includes("sig-secret-1"), false, "thinking signature must never enter Headroom");
      assert.equal(serialized.includes("redacted-blob-1"), false, "redacted_thinking must never enter Headroom");
      assert.equal(serialized.includes("base64-img-data"), false, "image data must never enter Headroom");
      assert.equal(serialized.includes("enc-opaque-blob"), false, "encrypted_content must never enter Headroom");
      assert.equal(serialized.includes("compact-opaque"), false, "compaction item must never enter Headroom");
      assert.equal(serialized.includes("vendor-opaque-tag"), false, "unknown opaque item must never enter Headroom");
      return {
        messages: req.messages.map((m, idx) => {
          if (idx < (req.config.frozen_message_count ?? 0)) return m;
          const msg = m as Record<string, unknown>;
          if (msg.role === "tool") {
            const callId = String(msg.tool_call_id ?? "0");
            const h = `h${callId.replace(/[^a-z0-9]/gi, "").padEnd(11, "0").slice(0, 11)}`;
            return { ...msg, content: `[40 items compressed to 1. Retrieve more: hash=${h}]` };
          }
          return m;
        }),
        ccrHashes: [],
        reportedCcrHashes: [],
        markerCcrHashes: [],
        tokensBefore: 400,
        tokensAfter: 40,
        savingsPercent: 90,
        transformsApplied: ["log"],
        raw: {},
      };
    },
    retrieve: async (hash) => ({
      hash,
      originalContent: LOG_PAYLOAD,
      metadata: null,
      raw: { original_tokens: 400, tool_name: "read_logs" },
    }),
  });

  const countCacheControls = (messages: unknown[]): number => {
    let count = 0;
    for (const m of messages) {
      if (m && typeof m === "object" && Array.isArray((m as Record<string, unknown>).content)) {
        for (const b of (m as Record<string, unknown>).content as unknown[]) {
          if (b && typeof b === "object" && "cache_control" in b) count++;
        }
      }
    }
    return count;
  };

  const omitCacheControl = (block: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(Object.entries(block).filter(([k]) => k !== "cache_control"));

  try {
    const opts = readHeadroomOptions({ mode: "ccr" }) as unknown as JsonObject;
    const history: object[] = [];
    let prevSent: unknown[] = [];

    for (let turn = 1; turn <= 5; turn++) {
      // Remove cache_control from prior turns (client moved it to latest turn).
      const cleanHistory = history.map((m) => {
        const msg = m as Record<string, unknown>;
        if (!Array.isArray(msg.content)) return msg;
        return {
          ...msg,
          content: (msg.content as Array<Record<string, unknown>>).map(omitCacheControl),
        };
      });
      // Append role=assistant with opaque thinking + redacted_thinking + tool_use, and role=user with image + tool_result.
      const turnMsgs: object[] = [
        ...cleanHistory,
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: `plan ${turn}`, signature: "sig-secret-1" },
            { type: "redacted_thinking", data: "redacted-blob-1" },
            { type: "tool_use", id: `call_${turn}`, name: "read_logs", input: {} },
          ],
        },
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: "base64-img-data" } },
            { type: "tool_result", tool_use_id: `call_${turn}`, content: LOG_PAYLOAD, cache_control: { type: "ephemeral" } },
          ],
        },
      ];
      const body: JsonObject = { model: "claude-sonnet-4-6", max_tokens: 128, messages: turnMsgs };
      const out = await headroomCompress.transform(
        makeFakeInput("anthropic-messages", body),
        opts,
        new AbortController().signal,
        { ...ctx.runtime, sessionDigest: "anth-5turns" },
      );
      const msgs = out.messages as Array<Record<string, unknown>>;
      assert.ok(countCacheControls(msgs) <= 4, `turn ${turn}: cache_control count must stay <= 4 (got ${countCacheControls(msgs)})`);

      // Verify opaque blocks preserved verbatim.
      const asst = msgs[msgs.length - 2]!.content as Array<Record<string, unknown>>;
      assert.deepEqual(asst[0], { type: "thinking", thinking: `plan ${turn}`, signature: "sig-secret-1" });
      assert.deepEqual(asst[1], { type: "redacted_thinking", data: "redacted-blob-1" });
      const usr = msgs[msgs.length - 1]!.content as Array<Record<string, unknown>>;
      assert.deepEqual(usr[0], { type: "image", source: { type: "base64", media_type: "image/png", data: "base64-img-data" } });
      assert.match(String(usr[1]!.content), /Retrieve more: hash=/);
      assert.deepEqual(usr[1]!.cache_control, { type: "ephemeral" });

      // Older compressed tool_result content stays frozen across turns.
      if (prevSent.length > 0) {
        for (let i = 0; i < prevSent.length; i++) {
          const stripCc = (msg: unknown) => {
            const o = msg as Record<string, unknown>;
            if (!Array.isArray(o.content)) return o;
            return {
              ...o,
              content: (o.content as Array<Record<string, unknown>>).map(omitCacheControl),
            };
          };
          assert.deepEqual(stripCc(msgs[i]), stripCc(prevSent[i]), `turn ${turn} msg ${i} drifted`);
        }
      }
      prevSent = msgs;
      history.splice(0, history.length, ...turnMsgs);
    }

    // OpenAI Responses opaque items (encrypted_content, compaction, unknown opaque item) preserved verbatim.
    const respBody: JsonObject = {
      model: "gpt-5",
      input: [
        { role: "user", content: "Inspect" },
        { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc-opaque-blob" },
        { type: "compaction", id: "cmp_1", encrypted_content: "compact-opaque" },
        { type: "vendor_opaque_item", payload: { tag: "vendor-opaque-tag" } },
        { type: "function_call", call_id: "resp_1", name: "read_logs", arguments: "{}" },
        { type: "function_call_output", call_id: "resp_1", output: LOG_PAYLOAD },
      ],
    };
    const respOut = await headroomCompress.transform(
      makeFakeInput("openai-responses", respBody),
      opts,
      new AbortController().signal,
      { ...ctx.runtime, sessionDigest: "resp-opaque" },
    );
    const respInput = respOut.input as Array<Record<string, unknown>>;
    assert.deepEqual(respInput[1], { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc-opaque-blob" });
    assert.deepEqual(respInput[2], { type: "compaction", id: "cmp_1", encrypted_content: "compact-opaque" });
    assert.deepEqual(respInput[3], { type: "vendor_opaque_item", payload: { tag: "vendor-opaque-tag" } });
    assert.match(String(respInput[5]!.output), /Retrieve more: hash=/);
  } finally {
    ctx.close();
  }
});

function buildMarkerQuotedBody(
  protocol: "anthropic-messages" | "openai-chat" | "openai-responses",
  logContent: string,
): JsonObject {
  const userText = "User quoted Retrieve more: hash=userquote1234 and <<ccr:userquote5678>> earlier.";
  const asstText = "Assistant quoted Retrieve more: hash=asstquote1234 in history.";
  const exemptText = "Retrieved output contains Retrieve more: hash=exemptquote12 and <<ccr:exemptquote34>>.";
  const toolArgsObj = { note: "Retrieve more: hash=argmarker1234", multi: "Retrieve more:\nhash=argescaped567" };
  const toolArgsStr = JSON.stringify(toolArgsObj);

  if (protocol === "anthropic-messages") {
    return {
      model: "claude-sonnet-4-6",
      max_tokens: 128,
      messages: [
        { role: "user", content: userText },
        {
          role: "assistant",
          content: [
            { type: "text", text: asstText },
            { type: "tool_use", id: "call_exempt", name: "mcp__ting-router__ting_router_retrieve_context", input: toolArgsObj },
            { type: "tool_use", id: "call_logs", name: "read_logs", input: toolArgsObj },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "call_exempt", content: exemptText },
            { type: "tool_result", tool_use_id: "call_logs", content: logContent },
          ],
        },
      ],
    };
  }
  if (protocol === "openai-responses") {
    return {
      model: "gpt-5",
      input: [
        { role: "user", content: userText },
        { role: "assistant", content: [{ type: "output_text", text: asstText }] },
        { type: "function_call", call_id: "call_exempt", name: "mcp__ting_router__ting_router_retrieve_context", arguments: toolArgsStr },
        { type: "function_call_output", call_id: "call_exempt", output: exemptText },
        { type: "function_call", call_id: "call_logs", name: "read_logs", arguments: toolArgsStr },
        { type: "function_call_output", call_id: "call_logs", output: logContent },
      ],
    };
  }
  return {
    model: "best",
    messages: [
      { role: "user", content: userText },
      {
        role: "assistant",
        content: asstText,
        tool_calls: [
          { id: "call_exempt", type: "function", function: { name: "ting-router_ting_router_retrieve_context", arguments: toolArgsStr } },
          { id: "call_logs", type: "function", function: { name: "read_logs", arguments: toolArgsStr } },
        ],
      },
      { role: "tool", tool_call_id: "call_exempt", content: exemptText },
      { role: "tool", tool_call_id: "call_logs", content: logContent },
    ],
  };
}

test("marker-like text outside compressible slots and in tool-call args never fails seal check across all protocols and modes (including COLD lineage)", async () => {
  const protocols = ["anthropic-messages", "openai-chat", "openai-responses"] as const;
  const modes = ["ccr", "lossless", "lossy_inline"] as const;

  for (const protocol of protocols) {
    for (const mode of modes) {
      const ctx = makeRuntime({
        compress: async (req) => ({
          messages: req.messages.map((m) => {
            const msg = m as Record<string, unknown>;
            if (msg.role === "tool") {
              if (mode === "ccr") {
                return { ...msg, content: "[40 items compressed to 1. Retrieve more: hash=realnewhash01]" };
              }
              return msg;
            }
            return m;
          }),
          ccrHashes: mode === "ccr" ? ["realnewhash01"] : [],
          reportedCcrHashes: mode === "ccr" ? ["realnewhash01"] : ["argmarker1234", "argescaped567"],
          markerCcrHashes: mode === "ccr" ? ["realnewhash01"] : [],
          tokensBefore: 400,
          tokensAfter: mode === "ccr" ? 40 : 400,
          savingsPercent: mode === "ccr" ? 90 : 0,
          transformsApplied: mode === "ccr" ? ["log"] : [],
          raw: {},
        }),
        retrieve: async (hash) =>
          hash === "realnewhash01"
            ? { hash, originalContent: LOG_PAYLOAD, metadata: null, raw: { original_tokens: 400, tool_name: "read_logs" } }
            : null,
      });
      try {
        const body = buildMarkerQuotedBody(protocol, LOG_PAYLOAD);
        const out = await headroomCompress.transform(
          makeFakeInput(protocol, body),
          readHeadroomOptions({ mode }) as unknown as JsonObject,
          new AbortController().signal,
          { ...ctx.runtime, sessionDigest: `cold-${protocol}-${mode}` },
        );
        assert.equal(ctx.metrics()?.frozenItems, 0, `${protocol}/${mode} must be COLD lineage`);
        assert.equal(ctx.metrics()?.degraded, false, `${protocol}/${mode}`);
        assert.equal(ctx.metrics()?.exemptToolResults, 1, `${protocol}/${mode}`);
        if (mode === "ccr") {
          assert.deepEqual(ctx.retrieved, ["realnewhash01"], `${protocol}/${mode} must retrieve only new slot marker`);
          assert.match(JSON.stringify(out), /realnewhash01/, `${protocol}/${mode}`);
        } else {
          assert.deepEqual(ctx.retrieved, [], `${protocol}/${mode} must never retrieve quoted markers`);
        }
        assert.ok(JSON.stringify(out).includes("userquote1234"), `${protocol}/${mode} user quote preserved`);
        assert.ok(JSON.stringify(out).includes("asstquote1234"), `${protocol}/${mode} assistant quote preserved`);
        assert.ok(JSON.stringify(out).includes("exemptquote12"), `${protocol}/${mode} exempt quote preserved`);
      } finally {
        ctx.close();
      }
    }
  }
});

test("newly emitted marker in a compressible slot is still rejected in marker-free modes and requires capture in ccr even if quoted in user message", async () => {
  // User message quotes hash=userquote1234, but the compressible slot does NOT.
  for (const mode of ["lossless", "lossy_inline", "ccr"] as const) {
    const ctx = makeRuntime({
      compress: async (req) => ({
        messages: req.messages.map((m) =>
          (m as Record<string, unknown>).role === "tool"
            ? { ...(m as Record<string, unknown>), content: "[40 items compressed. Retrieve more: hash=userquote1234]" }
            : m,
        ),
        ccrHashes: [],
        reportedCcrHashes: [],
        markerCcrHashes: ["userquote1234"],
        tokensBefore: 400,
        tokensAfter: 40,
        savingsPercent: 90,
        transformsApplied: ["log"],
        raw: {},
      }),
      retrieve: async () => null,
    });
    try {
      const body = buildMarkerQuotedBody("openai-chat", LOG_PAYLOAD);
      await assert.rejects(
        headroomCompress.transform(
          makeFakeInput("openai-chat", body),
          readHeadroomOptions({ mode, allowFailOpenOnSidecarError: false }) as unknown as JsonObject,
          new AbortController().signal,
          ctx.runtime,
        ),
        { name: "RuleFailure", reason: "failed" },
        mode,
      );
      if (mode === "ccr") {
        assert.deepEqual(ctx.retrieved, ["userquote1234"], "ccr must attempt capture for new marker in slot");
      }
    } finally {
      ctx.close();
    }
  }
});

test("uncommitted compressed turn forwards raw live items (never compressed bytes), marks degraded ledger_uncommitted, and releases reservations", async () => {
  const ctx = makeRuntime({
    compress: async (req) => ({
      messages: req.messages.map((m) =>
        (m as Record<string, unknown>).role === "tool"
          ? { ...(m as Record<string, unknown>), content: "[40 items compressed to 1. Retrieve more: hash=uncommit0001]" }
          : m,
      ),
      ccrHashes: ["uncommit0001"],
      reportedCcrHashes: ["uncommit0001"],
      markerCcrHashes: ["uncommit0001"],
      tokensBefore: 400,
      tokensAfter: 40,
      savingsPercent: 90,
      transformsApplied: ["log"],
      raw: {},
    }),
    retrieve: async (hash) => ({
      hash,
      originalContent: LOG_PAYLOAD,
      metadata: null,
      raw: { original_tokens: 400, tool_name: "read_logs" },
    }),
  });
  const decliningLedger = {
    resolveLineage: ctx.runtime.ledger.resolveLineage.bind(ctx.runtime.ledger),
    commitTurn: async () => ({
      committed: false as const,
      lineageId: null,
      turnSeq: null,
      prefixHash: "p-declined",
      forked: false as const,
      deduplicated: false as const,
      forwardedItems: [] as const,
      forwardedSerialized: [] as const,
      ccrHashes: [] as const,
      release: () => undefined,
    }),
  };
  try {
    const body: JsonObject = {
      model: "best",
      messages: [
        { role: "user", content: "Check logs" },
        { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read_logs", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: LOG_PAYLOAD },
      ],
    };
    const out = await headroomCompress.transform(
      makeFakeInput("openai-chat", body),
      readHeadroomOptions({ mode: "ccr" }) as unknown as JsonObject,
      new AbortController().signal,
      { ...ctx.runtime, ledger: decliningLedger },
    );
    assert.equal((out.messages as Array<Record<string, unknown>>)[2]!.content, LOG_PAYLOAD, "must forward raw live items, never uncommitted compressed bytes");
    assert.equal(ctx.metrics()?.degraded, true);
    assert.equal(ctx.metrics()?.degradedReason, "ledger_uncommitted");
    assert.equal(ctx.metrics()?.ccrCapturedCount, 0);
    assert.equal(ctx.work.reserved, ctx.volatileCcr.sizeBytes + ctx.volatileLedger.sizeBytes);
  } finally {
    ctx.close();
  }
});

test("uncommitted compressed turn against an undersized VolatilePrefixLedger forwards raw live items and marks degraded", async () => {
  const work = new WorkBudget(32 * 1024 * 1024);
  const volatileCcr = new VolatileCcrStore({ maxBytes: 8 * 1024 * 1024, ttlMs: 60_000, work });
  const ccr = new CcrEntryStore(volatileCcr, volatileCcr);
  // maxEntryBytes smaller than serialized turn -> commitTurn returns committed: false.
  const tinyLedger = new VolatilePrefixLedger({ maxBytes: 512, maxEntryBytes: 256, ttlMs: 60_000, work, ccr: volatileCcr });
  const ledger = new PrefixLedger(tinyLedger, tinyLedger);
  let lastMetrics: SidecarRuleMetrics | null = null;
  const headroom: HeadroomClientInterface = {
    socketPath: "/nonexistent/headroom.sock",
    livez: async () => ({ ok: true, statusCode: 200, body: null }),
    compress: async (req) => ({
      messages: req.messages.map((m) =>
        (m as Record<string, unknown>).role === "tool"
          ? { ...(m as Record<string, unknown>), content: "[40 items compressed to 1. Retrieve more: hash=tinyhash0001]" }
          : m,
      ),
      ccrHashes: ["tinyhash0001"],
      reportedCcrHashes: ["tinyhash0001"],
      markerCcrHashes: ["tinyhash0001"],
      tokensBefore: 400,
      tokensAfter: 40,
      savingsPercent: 90,
      transformsApplied: ["log"],
      raw: {},
    }),
    retrieve: async (hash) => ({
      hash,
      originalContent: LOG_PAYLOAD,
      metadata: null,
      raw: { original_tokens: 400, tool_name: "read_logs" },
    }),
  };
  try {
    const body: JsonObject = {
      model: "best",
      messages: [
        { role: "user", content: "Check logs" },
        { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read_logs", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: LOG_PAYLOAD },
      ],
    };
    const out = await headroomCompress.transform(
      makeFakeInput("openai-chat", body),
      readHeadroomOptions({ mode: "ccr" }) as unknown as JsonObject,
      new AbortController().signal,
      {
        keyId: "k1",
        comboId: "c1",
        sessionDigest: "s-tiny",
        modifierRevision: "p1@1",
        store: false,
        headroom,
        ledger,
        ccr,
        recordMetrics: (m) => {
          lastMetrics = m;
        },
      },
    );
    assert.equal((out.messages as Array<Record<string, unknown>>)[2]!.content, LOG_PAYLOAD);
    assert.equal(lastMetrics!.degraded, true);
    assert.equal(lastMetrics!.degradedReason, "ledger_uncommitted");
    assert.equal(lastMetrics!.ccrCapturedCount, 0);
    assert.equal(work.reserved, volatileCcr.sizeBytes + tinyLedger.sizeBytes);
  } finally {
    tinyLedger.close();
    volatileCcr.close();
  }
});

test("short-circuit uncommitted/throwing turn and sidecar+ledger fail-open report accurate degraded reasons", async () => {
  const shortBody: JsonObject = {
    model: "best",
    messages: [{ role: "user", content: "short hi" }],
  };
  const longBody: JsonObject = {
    model: "best",
    messages: [
      { role: "user", content: "Check logs" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read_logs", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: LOG_PAYLOAD },
    ],
  };

  const makeDeclining = (commitImpl: SidecarRuntime["ledger"]["commitTurn"], compressImpl?: (req: HeadroomCompressRequest) => Promise<HeadroomCompressResponse>) => {
    const ctx = makeRuntime(compressImpl ? { compress: compressImpl } : {});
    return {
      ctx,
      runtime: {
        ...ctx.runtime,
        ledger: {
          resolveLineage: ctx.runtime.ledger.resolveLineage.bind(ctx.runtime.ledger),
          commitTurn: commitImpl,
        },
      },
    };
  };

  const declinedOutcome = async () => ({
    committed: false as const,
    lineageId: null,
    turnSeq: null,
    prefixHash: "p-declined",
    forked: false as const,
    deduplicated: false as const,
    forwardedItems: [] as const,
    forwardedSerialized: [] as const,
    ccrHashes: [] as const,
    release: () => undefined,
  });

  // 1) Short-circuit commitTurn returns committed: false.
  const s1 = makeDeclining(declinedOutcome);
  try {
    const out = await headroomCompress.transform(makeFakeInput("openai-chat", shortBody), readHeadroomOptions({}) as unknown as JsonObject, new AbortController().signal, s1.runtime);
    assert.deepEqual(out.messages, shortBody.messages);
    assert.equal(s1.ctx.metrics()?.degraded, true);
    assert.equal(s1.ctx.metrics()?.degradedReason, "ledger_uncommitted");
  } finally {
    s1.ctx.close();
  }

  // 2) Short-circuit commitTurn throws -> fail-closed rejects, fail-open degrades ledger_uncommitted.
  const s2 = makeDeclining(async () => {
    throw new Error("context_busy");
  });
  try {
    await assert.rejects(
      headroomCompress.transform(makeFakeInput("openai-chat", shortBody), readHeadroomOptions({ allowFailOpenOnSidecarError: false }) as unknown as JsonObject, new AbortController().signal, s2.runtime),
      { name: "RuleFailure", reason: "failed" },
    );
    const open = await headroomCompress.transform(makeFakeInput("openai-chat", shortBody), readHeadroomOptions({ allowFailOpenOnSidecarError: true }) as unknown as JsonObject, new AbortController().signal, s2.runtime);
    assert.deepEqual(open.messages, shortBody.messages);
    assert.equal(s2.ctx.metrics()?.degraded, true);
    assert.equal(s2.ctx.metrics()?.degradedReason, "ledger_uncommitted");
  } finally {
    s2.ctx.close();
  }

  // 3) Sidecar error + fail-open + uncommitted fallback -> degradedReason: "sidecar_and_ledger".
  const s3 = makeDeclining(declinedOutcome, async () => {
    throw new HeadroomClientError("connection_failed", "down");
  });
  try {
    const out = await headroomCompress.transform(makeFakeInput("openai-chat", longBody), readHeadroomOptions({ allowFailOpenOnSidecarError: true }) as unknown as JsonObject, new AbortController().signal, s3.runtime);
    assert.equal((out.messages as Array<Record<string, unknown>>)[2]!.content, LOG_PAYLOAD);
    assert.equal(s3.ctx.metrics()?.degraded, true);
    assert.equal(s3.ctx.metrics()?.degradedReason, "sidecar_and_ledger");
    assert.equal(s3.ctx.metrics()?.ccrCapturedCount, 0);
  } finally {
    s3.ctx.close();
  }
});
