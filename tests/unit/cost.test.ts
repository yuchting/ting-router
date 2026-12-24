import assert from "node:assert/strict";
import { test } from "node:test";
import { costOf, formatCost, formatRate, MAX_RATE, parseRate, type StoredRates } from "../../server/cost.ts";
import type { ObservedUsage } from "../../server/inference/usage.ts";
import type { Protocol } from "../../shared/provider-types.ts";

const usage = (counts: Partial<ObservedUsage>): ObservedUsage => ({ state: "final", otherLifetime: false, cacheUnclear: false, input: null, uncachedInput: null, cacheRead: null, cacheWrite: null, cacheWrite5m: null, cacheWrite1h: null, output: null, reasoning: null, ...counts });
const rates = (values: Partial<Record<keyof StoredRates, string>>): StoredRates =>
  Object.fromEntries((["input", "cacheRead", "cacheWrite", "cacheWrite5m", "cacheWrite1h", "output"] as const).map((name) => [name, values[name] === undefined ? null : parseRate(values[name])])) as StoredRates;
const cost = (counts: Partial<ObservedUsage>, values: Parameters<typeof rates>[0], { protocol = "openai-chat" as Protocol, assumeUncached = false } = {}) => {
  const { amount, state } = costOf(protocol, usage(counts), { rates: rates(values), assumeUncached });
  return [amount === null ? null : formatCost(amount), state];
};

test("rates are exact decimal numbers within a range", () => {
  for (const [text, value, shown] of [["0", 0n, "0"], ["0.1", 100_000n, "0.1"], ["0.000001", 1n, "0.000001"], ["2.50", 2_500_000n, "2.5"], ["99999.999999", MAX_RATE, "99999.999999"]] as const) {
    assert.equal(parseRate(text), value);
    assert.equal(formatRate(value), shown);
  }
  for (const text of ["", "-1", "1e3", "0.0000001", "100000", ".5", "1.", "1,5", "NaN", "0x1", " 1"]) assert.equal(parseRate(text), null, text);
});

test("one token at the smallest rate counts, and no amount is rounded", () => {
  assert.deepEqual(cost({ uncachedInput: 1, cacheRead: 0, output: 0 }, { input: "0.000001" }), ["0.000000000001", "complete"]);
  // 0.1 + 0.2 in binary floating point would be 0.30000000000000004.
  assert.deepEqual(cost({ uncachedInput: 1_000_000, cacheRead: 0, output: 1_000_000 }, { input: "0.1", output: "0.2" }), ["0.3", "complete"]);
  assert.deepEqual(cost({ uncachedInput: 123_456_789, cacheRead: 0, output: 987_654_321 }, { input: "0.075", output: "0.3" }), ["305.555555475", "complete"]);
  assert.deepEqual(cost({ uncachedInput: 1e12, cacheRead: 0, output: 0 }, { input: "99999.999999" }), [null, "unknown"], "beyond 64 bits");
});

test("each kind of token has its own rate, and reasoning is not billed twice", () => {
  const all = { input: "1", cacheRead: "0.1", cacheWrite: "100", cacheWrite5m: "1.25", cacheWrite1h: "2", output: "5" };
  const counts = { uncachedInput: 1e6, cacheRead: 1e6, cacheWrite: 2e6, cacheWrite5m: 1e6, cacheWrite1h: 1e6, output: 1e6, reasoning: 9e5 };
  assert.deepEqual(cost(counts, all, { protocol: "anthropic-messages" }), ["9.35", "complete"]);
  assert.deepEqual(cost({ ...counts, cacheWrite5m: null, cacheWrite1h: null }, all, { protocol: "anthropic-messages" }), ["206.1", "complete"]);
  const without = { input: "1", cacheRead: "0.1", cacheWrite5m: "1.25", cacheWrite1h: "2", output: "5" };
  assert.deepEqual(cost({ ...counts, cacheWrite5m: null, cacheWrite1h: null }, without, { protocol: "anthropic-messages" }), ["6.1", "partial"], "the lifetime is not guessed");
  const messages = { protocol: "anthropic-messages" as const };
  // 1 + 0.1 + 5 for the rest. Each lifetime at its own rate, and only what is left over at the general one.
  assert.deepEqual(cost({ ...counts, cacheWrite1h: null }, all, messages), ["107.35", "complete"], "1 million for 5 minutes and 1 million of unknown lifetime");
  assert.deepEqual(cost({ ...counts, cacheWrite: 1e6, cacheWrite1h: null }, without, messages), ["7.35", "complete"], "nothing is left over, so no general rate is needed");
  assert.deepEqual(cost({ ...counts, cacheWrite: 3e6 }, without, messages), ["9.35", "partial"], "the rest has no rate");
  assert.deepEqual(cost({ ...counts, cacheWrite: null, cacheWrite1h: null }, all, messages), ["7.35", "partial"], "no total: the other part is unknown");
  assert.deepEqual(cost({ ...counts, cacheWrite: null, cacheWrite1h: null }, all, { ...messages, assumeUncached: true }), ["7.35", "partial"], "and one report is no silence");
  assert.deepEqual(cost({ ...counts, cacheWrite: 1e6 }, all, messages)[1], "partial", "a rest is never negative");
  assert.deepEqual(cost({ uncachedInput: 0, cacheRead: 0, cacheWrite: 1e6, output: 1e6, otherLifetime: true }, all), ["5", "partial"]);
});

test("a missing count or rate gives a partial or unknown cost, and an explicit zero is a price", () => {
  const mixed = { input: 1e6, output: 1e6 };
  assert.deepEqual(cost(mixed, { input: "1", output: "2" }), ["2", "partial"]);
  assert.deepEqual(cost(mixed, { input: "1", output: "2" }, { assumeUncached: true }), ["3", "assumed"]);
  assert.deepEqual(cost({ uncachedInput: 1e6, cacheRead: 1e6, output: 1e6 }, { input: "1", output: "2" }), ["3", "partial"], "no rate for cache reads");
  assert.deepEqual(cost({ uncachedInput: 1e6, cacheRead: 1e6, output: 1e6 }, { input: "1", cacheRead: "0", output: "2" }), ["3", "complete"]);
  assert.deepEqual(cost({ uncachedInput: 1e6, cacheRead: 0, output: 1e6 }, { input: "1", output: "2" }), ["3", "complete"], "no tokens, so no rate is needed");
  assert.deepEqual(cost({ uncachedInput: 1e6, cacheRead: 0, output: 1e6 }, { input: "0", output: "0" }), ["0", "complete"]);
  assert.deepEqual(cost({ uncachedInput: 1e6, cacheRead: 0, output: 1e6 }, {}), [null, "unknown"]);
  const messages = { protocol: "anthropic-messages" as const };
  assert.deepEqual(cost({ uncachedInput: 1e6, output: 1e6 }, { input: "1", output: "2" }, messages), ["3", "partial"]);
  assert.deepEqual(cost({ uncachedInput: 1e6, output: 1e6 }, { input: "1", output: "2" }, { ...messages, assumeUncached: true }), ["3", "assumed"]);
  assert.deepEqual(cost({ uncachedInput: 1e6, cacheRead: 0, cacheWrite: 0 }, { input: "1", output: "2" }, messages), ["1", "partial"], "an answer that broke off");
  assert.deepEqual(costOf("openai-chat", null, { rates: rates({ input: "1" }), assumeUncached: true }), { amount: null, state: "unknown" });
  assert.deepEqual(costOf("openai-chat", usage(mixed), null), { amount: null, state: "unknown" });
});

test("contradictory or invalid cache counts are charged neither as cache use nor, by assumption, as input", () => {
  const known = { input: "1", cacheRead: "0.1", cacheWrite: "2", output: "5" };
  for (const assumeUncached of [false, true]) {
    assert.deepEqual(cost({ input: 1e6, output: 1e6, cacheUnclear: true }, known, { assumeUncached }), ["5", "partial"]);
    assert.deepEqual(cost({ uncachedInput: 1e6, cacheRead: 0, output: 1e6, cacheUnclear: true }, known, { protocol: "anthropic-messages", assumeUncached }), ["6", "partial"]);
  }
});
