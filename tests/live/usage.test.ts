import assert from "node:assert/strict";
import test from "node:test";
import type { AttemptRecord } from "../../server/inference/telemetry.ts";
import { UsageMeter } from "../../server/inference/usage.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { caseUsage, formatUsage, totalUsage } from "./usage.ts";

const FLASH = "deepseek-flash";
const HAIKU = "anthropic/claude-haiku-5.5";
const SONNET = "anthropic/claude-sonnet-5.6";
const LUNA = "openai/gpt-6-luna";
const SOL = "openai/gpt-6.2-sol";
const MONDAY_MORNING = Date.parse("2026-12-28T09:00:00+08:00");
const times = (...entries: [string, number][]) => new Map(entries);

function attempt(traceId: string, format: Protocol, usage: object | null): AttemptRecord {
  const meter = new UsageMeter(format);
  meter.body({ usage });
  return {
    traceId, position: 0, modelId: "synthetic", providerId: "synthetic", format, outcome: "completed", contacted: true,
    startedAt: MONDAY_MORNING - 1, upstreamModel: null, reportedModel: null, usage: meter.result(), readyMs: 1, failure: null, durationMs: 2,
  };
}

function chat(id: string, input: number, read = 100, write: number | undefined = 40) {
  return attempt(id, "openai-chat", {
    prompt_tokens: input, prompt_tokens_details: { cached_tokens: read, cache_write_tokens: write },
    completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 12 },
  });
}

const messages = (id: string, uncached: number, cacheWrite = 200) => attempt(id, "anthropic-messages", {
  input_tokens: uncached, cache_read_input_tokens: 100, cache_creation_input_tokens: cacheWrite,
  cache_creation: { ephemeral_5m_input_tokens: 80, ephemeral_1h_input_tokens: 120 },
  output_tokens: 50, output_tokens_details: { thinking_tokens: 35 },
});
const measure = { known: 0, unknownRequests: 0 };

function router(model: string, record: AttemptRecord) {
  return caseUsage("openrouter", model, 1, [record], times([record.traceId, MONDAY_MORNING]));
}

function flash(time: string, record: AttemptRecord = chat("x", 1000)) {
  return caseUsage("deepseek", FLASH, 1, [record], times([record.traceId, Date.parse(time)]));
}

test("DeepSeek estimates all misses, hits and output in CNY, at each admitted send time", () => {
  const estimate = caseUsage("deepseek", FLASH, 2, [chat("peak", 2000), chat("off", 1000)], times(["off", MONDAY_MORNING - 1], ["peak", MONDAY_MORNING]));
  assert.equal(estimate.cost.amount, "0.004946"); // (900 + 2 + 80) + (3800 + 4 + 160), divided by one million.
  assert.equal(estimate.cost.currency, "CNY");
  assert.equal(estimate.cost.peakRequests, 1);
  assert.equal(estimate.cost.priceDate, "2026-12-30");
  assert.equal(estimate.cost.unknownRequests, 0);
  assert.deepEqual(estimate.tokens, {
    input: { ...measure, known: 3000 }, cacheRead: { ...measure, known: 200 }, cacheWrite: { ...measure, known: 80 },
    output: { ...measure, known: 40 }, reasoning: { ...measure, known: 24 },
  });
  assert.match(formatUsage(estimate, "live"), /CNY 0\.004946.*list prices.*not a bill.*holidays not checked/i);
});

test("DeepSeek peak windows exclude end instants, nights, lunch and weekends in Beijing", () => {
  for (const [time, peak] of Object.entries({
    "2026-12-28T08:59:59.999+08:00": false,
    "2026-12-28T09:00:00+08:00": true,
    "2026-12-28T11:59:59.999+08:00": true,
    "2026-12-28T12:00:00+08:00": false,
    "2026-12-28T13:59:59.999+08:00": false,
    "2026-12-28T14:00:00+08:00": true,
    "2026-12-28T17:59:59.999+08:00": true,
    "2026-12-28T18:00:00+08:00": false,
    "2026-12-25T09:00:00+08:00": true,
    "2026-12-26T09:00:00+08:00": false,
    "2026-12-27T14:00:00+08:00": false,
    "2026-12-28T01:00:00Z": true,
  })) {
    const { cost } = flash(time);
    assert.equal(cost.peakRequests, Number(peak), time);
    assert.equal(cost.amount, peak ? "0.001964" : "0.000982", time);
  }
});

test("OpenRouter Messages uses all four disjoint input classes and never adds thinking to output", () => {
  const report = router(HAIKU, messages("x", 99_700));
  assert.equal(report.cost.currency, "USD");
  assert.equal(report.cost.amount, "0.01003"); // 9970 + 1 + 10 + 24 + 25, divided by one million.
  assert.equal(report.cost.unknownRequests, 0);
  assert.deepEqual(report.tokens, {
    input: { ...measure, known: 100_000 }, cacheRead: { ...measure, known: 100 }, cacheWrite: { ...measure, known: 200 },
    output: { ...measure, known: 50 }, reasoning: { ...measure, known: 35 },
  });
  assert.equal(router(HAIKU, messages("y", 99_701)).cost.amount, "0.0501505");
  assert.equal(router(SONNET, messages("z", 700)).cost.amount, "0.00259");
});

test("OpenRouter OpenAI rates use inclusive input and strict long-context boundaries", () => {
  assert.equal(router(LUNA, chat("at", 272_000)).cost.amount, "0.027202");
  assert.equal(router(LUNA, chat("over", 272_001)).cost.amount, "0.0543992");
  assert.equal(router(SOL, chat("at", 272_000)).cost.amount, "0.54403");
  assert.equal(router(SOL, chat("over", 272_001)).cost.amount, "1.087964");
  const ids = times(["a", MONDAY_MORNING], ["b", MONDAY_MORNING]);
  assert.equal(caseUsage("openrouter", LUNA, 2, [chat("a", 150_000), chat("b", 150_000)], ids).cost.amount, "0.030004");

  const responses = attempt("response", "openai-responses", {
    input_tokens: 1000, input_tokens_details: { cached_tokens: 100, cache_write_tokens: 40 },
    output_tokens: 20, output_tokens_details: { reasoning_tokens: 12 },
  });
  const report = router(SOL, responses);
  assert.equal(report.cost.amount, "0.00203");
  assert.deepEqual(report.tokens.reasoning, { known: 12, unknownRequests: 0 });
});

test("missing, refused, and partial observations are not silently treated as zero", () => {
  const incomplete = attempt("part", "anthropic-messages", {
    input_tokens: 600, cache_read_input_tokens: 50, cache_creation_input_tokens: 100,
    cache_creation: { ephemeral_5m_input_tokens: 40 },
  });
  const report = caseUsage("openrouter", HAIKU, 2, [incomplete, messages("refused", 7_000)], times(["part", MONDAY_MORNING], ["no-record", MONDAY_MORNING]));
  assert.deepEqual(report.tokens.input, { known: 750, unknownRequests: 1 });
  assert.deepEqual(report.tokens.cacheWrite, { known: 100, unknownRequests: 1 });
  assert.deepEqual(report.tokens.output, { known: null, unknownRequests: 2 });
  assert.deepEqual(report.tokens.reasoning, { known: null, unknownRequests: 2 });
  assert.equal(report.cost.amount, "0.000073"); // Includes 60 writes at the cheaper 5m rate as a lower bound.
  assert.equal(report.cost.unknownRequests, 2);
  assert.match(formatUsage(report, "fixture"), /input.*750.*lower bound.*output unknown.*USD 0\.000073.*lower bound.*not real/i);

  const noUsage = caseUsage("openrouter", HAIKU, 1, [attempt("sent", "openai-chat", null)], times(["sent", MONDAY_MORNING]));
  assert.deepEqual(noUsage.tokens.input, { known: null, unknownRequests: 1 });
  assert.equal(noUsage.cost.amount, null);
  assert.equal(noUsage.cost.unknownRequests, 1);
  assert.match(formatUsage(noUsage, "live"), /USD unknown/i);

  const noSends = caseUsage("openrouter", HAIKU, 0, []);
  assert.deepEqual(noSends.tokens.input, measure);
  assert.equal(noSends.cost.amount, "0");

  const summed = totalUsage("openrouter", [noSends, report, noUsage, router(HAIKU, messages("full", 99_700))]);
  assert.equal(summed.requests, 4);
  assert.deepEqual(summed.tokens.input, { known: 100_750, unknownRequests: 2 });
  assert.deepEqual(summed.tokens.output, { known: 50, unknownRequests: 3 });
  assert.equal(summed.cost.amount, "0.010103");
  assert.equal(summed.cost.unknownRequests, 3);
  assert.equal(totalUsage("openrouter", [noSends, noUsage]).cost.amount, null);
  assert.equal(totalUsage("openrouter", [noSends, noUsage]).tokens.input.known, null);
});

test("OpenRouter-reported charges follow admissions and remain independent of the token estimate", () => {
  const result = caseUsage("openrouter", HAIKU, 3, [messages("two", 700)], times(["one", MONDAY_MORNING], ["two", MONDAY_MORNING]), [0, null, 0.00003, 999]);
  assert.deepEqual(result.reportedCost, {
    basis: "openrouter_reported", currency: "USD", amount: 0.00003, unknownRequests: 1, perRequest: [0, null, 0.00003],
  });
  assert.equal(result.cost.amount, "0.00013");
  assert.equal(result.cost.unknownRequests, 2);
  assert.match(formatUsage(result, "live"), /estimated cost USD 0\.00013.*list prices.*not a bill.*cost reported by OpenRouter USD 0\.00003 \(lower bound; 1 incomplete\)/);
  assert.match(formatUsage(result, "fixture"), /simulated OpenRouter-reported cost USD 0\.00003.*rehearsal amounts are not real/);
});

test("reported totals preserve missing charges, explicit zero, and small decimal amounts across model and run sums", () => {
  const missing = caseUsage("openrouter", HAIKU, 2, [], undefined, [NaN]);
  const skipped = caseUsage("openrouter", HAIKU, 0, [], undefined, [1]);
  const a = caseUsage("openrouter", HAIKU, 3, [], undefined, [0.1, 0, 2e-7]);
  const b = caseUsage("openrouter", SOL, 2, [], undefined, [0.2, 1e-16]);
  assert.deepEqual(missing.reportedCost, { basis: "openrouter_reported", currency: "USD", amount: null, unknownRequests: 2, perRequest: [null, null] });
  assert.match(formatUsage(missing, "live"), /cost reported by OpenRouter USD unknown/);
  assert.equal(skipped.reportedCost?.amount, 0);
  assert.equal(caseUsage("openrouter", HAIKU, 1, [], undefined, [0]).reportedCost?.amount, 0);
  const byModel = totalUsage("openrouter", [missing, skipped, a]);
  assert.deepEqual(byModel.reportedCost, {
    basis: "openrouter_reported", currency: "USD", amount: 0.1000002, unknownRequests: 2,
  });
  const total = totalUsage("openrouter", [byModel, totalUsage("openrouter", [b])]);
  assert.deepEqual(total.reportedCost, {
    basis: "openrouter_reported", currency: "USD", amount: 0.3000002000000001, unknownRequests: 2,
  });
  assert.equal(totalUsage("openrouter", [missing, skipped]).reportedCost?.amount, null);
  assert.equal(totalUsage("openrouter", []).reportedCost?.amount, 0);
  const deepSeek = caseUsage("deepseek", FLASH, 1, [], undefined, [0.1]);
  assert.equal(deepSeek.reportedCost, undefined);
  assert.equal(totalUsage("deepseek", [deepSeek]).reportedCost, undefined);
  assert.doesNotMatch(formatUsage(deepSeek, "live"), /OpenRouter/);
});

test("billing completeness is independent of unreported reasoning detail", () => {
  const record = attempt("a", "openai-chat", {
    prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, completion_tokens: 20,
  });
  const estimate = router(SOL, record);
  assert.deepEqual(estimate.tokens.reasoning, { known: null, unknownRequests: 1 });
  assert.deepEqual(estimate.tokens.cacheWrite, measure);
  assert.equal(estimate.cost.amount, "0.0022");
  assert.equal(estimate.cost.unknownRequests, 0);
});

test("an inclusive OpenAI report without write counts gives only a cost lower bound", () => {
  const record = attempt("b", "openai-chat", {
    prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 100 }, completion_tokens: 20,
  });
  const estimate = router(LUNA, record);
  assert.deepEqual(estimate.tokens.cacheWrite, { known: null, unknownRequests: 1 });
  assert.equal(estimate.cost.amount, "0.000101");
  assert.equal(estimate.cost.unknownRequests, 1);
});

test("unpriced cache lifetimes, contradictory counts and unknown context tiers are lower bounds", () => {
  const longWrite = attempt("a", "openai-chat", {
    prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 100, cache_write_tokens: 40, cache_write_tokens_details: { ttl_12h_tokens: 40 } }, completion_tokens: 20,
  });
  assert.equal(router(SOL, longWrite).cost.amount, "0.00193");
  assert.equal(router(SOL, longWrite).cost.unknownRequests, 1);
  const contradictory = router(SOL, chat("bad", 100, 90, 40));
  assert.deepEqual(contradictory.tokens.cacheRead, { known: null, unknownRequests: 1 });
  assert.equal(contradictory.cost.amount, "0.0002");
  const tierUnknown = router(HAIKU, attempt("b", "anthropic-messages", {
    input_tokens: 1000, cache_read_input_tokens: 100, output_tokens: 20,
  }));
  assert.deepEqual(tierUnknown.tokens.input, { known: null, unknownRequests: 1 });
  assert.equal(tierUnknown.cost.amount, "0.000111");
  assert.equal(tierUnknown.cost.unknownRequests, 1);
});
