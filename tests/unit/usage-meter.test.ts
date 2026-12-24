import assert from "node:assert/strict";
import { test } from "node:test";
import { UsageMeter } from "../../server/inference/usage.ts";
import type { Protocol } from "../../shared/provider-types.ts";

const CHAT = "openai-chat";
const RESPONSES = "openai-responses";
const MESSAGES = "anthropic-messages";
const UNKNOWN = { input: null, uncachedInput: null, cacheRead: null, cacheWrite: null, cacheWrite5m: null, cacheWrite1h: null, output: null, reasoning: null };

const body = (protocol: Protocol, value: object) => {
  const meter = new UsageMeter(protocol);
  meter.body(value as never);
  return meter.result();
};
const events = (protocol: Protocol, ...values: object[]) => {
  const meter = new UsageMeter(protocol);
  for (const value of values) meter.event(value as never);
  return meter.result();
};
const final = (counts: object) => ({ ...UNKNOWN, state: "final", otherLifetime: false, cacheUnclear: false, ...counts });

test("OpenAI totals contain cached input, and reasoning is a part of output", () => {
  const usage = { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140, prompt_tokens_details: { cached_tokens: 60, cache_write_tokens: 10 }, completion_tokens_details: { reasoning_tokens: 30 } };
  assert.deepEqual(body(CHAT, { usage }), final({ input: 100, uncachedInput: 30, cacheRead: 60, cacheWrite: 10, output: 40, reasoning: 30 }));
  const responses = { input_tokens: 100, output_tokens: 40, input_tokens_details: { cached_tokens: 60 }, output_tokens_details: { reasoning_tokens: 30 } };
  assert.deepEqual(body(RESPONSES, { status: "completed", usage: responses }), final({ input: 100, uncachedInput: 40, cacheRead: 60, output: 40, reasoning: 30 }));
  const written = { input_tokens: 9, output_tokens: 1, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 9, cache_write_tokens_details: { ttl_12h_tokens: 9, ttl_30m_tokens: 0 } } };
  assert.equal(body(RESPONSES, { usage: written })!.otherLifetime, true);
});

test("Anthropic counts are separate, with each lifetime stays known by itself, unless the parts exceed the total", () => {
  const usage = { input_tokens: 10, cache_read_input_tokens: 60, cache_creation_input_tokens: 30, output_tokens: 5, cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 10 }, output_tokens_details: { thinking_tokens: 2 } };
  assert.deepEqual(body(MESSAGES, { usage }), final({ input: 100, uncachedInput: 10, cacheRead: 60, cacheWrite: 30, cacheWrite5m: 20, cacheWrite1h: 10, output: 5, reasoning: 2 }));
  assert.deepEqual(body(MESSAGES, { usage: { ...usage, cache_creation: null } })!.cacheWrite5m, null);
  const { cacheWrite, cacheWrite5m, cacheWrite1h } = body(MESSAGES, { usage: { ...usage, cache_creation_input_tokens: 31 } })!;
  assert.deepEqual([cacheWrite, cacheWrite5m, cacheWrite1h], [31, 20, 10]);
  const partly = body(MESSAGES, { usage: { ...usage, cache_creation: { ephemeral_5m_input_tokens: 20 } } })!;
  assert.deepEqual([partly.cacheWrite, partly.cacheWrite5m, partly.cacheWrite1h, partly.input, partly.cacheUnclear], [30, 20, null, 100, false]);
  const without = body(MESSAGES, { usage: { ...usage, cache_creation_input_tokens: undefined, cache_creation: { ephemeral_1h_input_tokens: 10 } } })!;
  assert.deepEqual([without.cacheWrite, without.cacheWrite5m, without.cacheWrite1h, without.input], [null, null, 10, null], "one part does not make a total");
  const wrong = body(MESSAGES, { usage: { ...usage, cache_creation_input_tokens: 29 } })!;
  assert.deepEqual([wrong.cacheWrite, wrong.cacheWrite5m, wrong.cacheWrite1h, wrong.uncachedInput, wrong.cacheRead, wrong.cacheUnclear], [null, null, null, 10, 60, true]);
  assert.equal(body(MESSAGES, { usage: { ...usage, cache_creation_input_tokens: null } })!.cacheWrite, 30);
});

test("what is missing, contradictory or no count stays unknown and never becomes zero", () => {
  for (const protocol of [CHAT, RESPONSES, MESSAGES] as const) for (const usage of [undefined, null, {}, [], "x", { prompt_tokens: "5", input_tokens: -1, output_tokens: 1.5 }]) assert.equal(body(protocol, { usage }), null);
  assert.deepEqual(body(CHAT, { usage: { prompt_tokens: 10, completion_tokens: 3 } }), final({ input: 10, output: 3 }), "without cache counts the input is a mixture");
  assert.deepEqual(body(CHAT, { usage: { prompt_tokens: 0, completion_tokens: 0 } }), final({ input: 0, uncachedInput: 0, output: 0 }), "a reported zero is a zero");
  for (const details of [{ cached_tokens: 11 }, { cached_tokens: 6, cache_write_tokens: 5 }, { cache_write_tokens: 11 }]) {
    const usage = { prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: details };
    assert.deepEqual(body(CHAT, { usage }), { ...final({ input: 10, output: 1 }), cacheUnclear: true }, "none of the contradicting parts is known");
  }
  assert.deepEqual(body(CHAT, { usage: { prompt_tokens: 0, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 5 } } }), { ...final({ input: 0, output: 1 }), cacheUnclear: true });
  assert.deepEqual(body(CHAT, { usage: { prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 4, cache_write_tokens: -1 } } }), { ...final({ input: 10, cacheRead: 4, output: 1 }), cacheUnclear: true });
  assert.deepEqual(body(CHAT, { usage: { prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 4, cache_write_tokens: 6 } } }), final({ input: 10, uncachedInput: 0, cacheRead: 4, cacheWrite: 6, output: 1 }), "exactly the whole is valid");
  assert.equal(body(CHAT, { usage: { completion_tokens: 3, completion_tokens_details: { reasoning_tokens: 4 } } })!.reasoning, null);
  assert.equal(body(CHAT, { usage: { prompt_tokens: 2e12, completion_tokens: 1 } })!.input, null);
  assert.deepEqual(body(MESSAGES, { usage: { input_tokens: 10, output_tokens: 3 } }), final({ uncachedInput: 10, output: 3 }), "the total is unknown without the cached part");
});

test("counts of a stream are cumulative: the last one replaces the others and they are never added", () => {
  const chunk = (usage: object | null, reason: string | null = null) => ({ choices: [{ index: 0, delta: {}, finish_reason: reason }], usage });
  const usage = (output: number) => ({ prompt_tokens: 10, completion_tokens: output, prompt_tokens_details: { cached_tokens: 4 } });
  const expected = final({ input: 10, uncachedInput: 6, cacheRead: 4, output: 7 });
  assert.deepEqual(events(CHAT, chunk(usage(1)), chunk(usage(5)), chunk(null, "stop"), { choices: [], usage: usage(7) }), expected);
  assert.deepEqual(events(CHAT, chunk(usage(3)), chunk(usage(7), "stop")), expected);
  const start = { type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } } };
  const delta = (output: number, reason: string | null, extra: object = {}) => ({ type: "message_delta", delta: { stop_reason: reason }, usage: { output_tokens: output, ...extra } });
  assert.deepEqual(events(MESSAGES, start, delta(5, null), delta(9, "end_turn", { input_tokens: 12 })), final({ input: 12, uncachedInput: 12, cacheRead: 0, cacheWrite: 0, output: 9 }));
  const done = (type: string) => ({ type, response: { usage: { input_tokens: 10, output_tokens: 7, input_tokens_details: { cached_tokens: 4 } } } });
  for (const type of ["response.completed", "response.incomplete", "response.failed"]) assert.deepEqual(events(RESPONSES, { type: "response.created", response: { usage: null } }, done(type)), expected);
  assert.equal(events(RESPONSES, done("response.in_progress")), null);
});

test("a stream that broke off has known input, but its interim output is not taken for the final one", () => {
  const start = { type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } } };
  assert.deepEqual(events(MESSAGES, start), { ...final({ input: 10, uncachedInput: 10, cacheRead: 0, cacheWrite: 0 }), state: "partial" });
  assert.deepEqual(events(CHAT, { choices: [{ finish_reason: null }], usage: { prompt_tokens: 10, completion_tokens: 2 } }), { ...final({ input: 10 }), state: "partial" });
});

test("Chat Completions: only counts that come when every choice has ended are the final ones", () => {
  const chunk = (choices: unknown, output?: number) => ({ ...(choices === undefined ? {} : { choices }), ...(output === undefined ? {} : { usage: { prompt_tokens: 10, completion_tokens: output } }) });
  const choice = (index: number, reason: string | null = null) => ({ index, delta: {}, finish_reason: reason });
  const output = (...values: object[]) => events(CHAT, ...values)!.output;
  const both = [chunk([choice(0)]), chunk([choice(1)])];
  // The other choice is still running, although it is not in this chunk.
  assert.equal(output(...both, chunk([choice(0, "stop")], 5)), null);
  assert.equal(output(...both, chunk([choice(0, "stop")], 5), chunk([choice(1, "stop")])), null, "and its end does not turn the earlier count into a final one");
  assert.equal(output(...both, chunk([choice(0, "stop")], 5), chunk([choice(1, "stop")], 9)), 9);
  for (const empty of [[], undefined, null]) {
    assert.equal(output(chunk([choice(0)]), chunk(empty, 5)), null, "interim counts in a chunk of their own");
    assert.equal(output(chunk([choice(0)]), chunk(empty, 5), chunk([choice(0, "stop")])), null);
    assert.equal(output(...both, chunk([choice(1, "stop")]), chunk([choice(0, "stop")]), chunk(empty), chunk(empty, 9)), 9, "a delayed envelope");
    assert.equal(output(chunk(empty, 5)), null, "nothing has begun");
  }
  assert.equal(output(chunk([choice(0, "stop")], 5), chunk([choice(1)])), null, "a further choice begins");
  assert.equal(output(chunk([choice(0, "stop"), choice(1)], 5)), null);
  assert.equal(output(chunk([choice(0, "stop")], 5), { choices: [], usage: { prompt_tokens: 11 } }), 5, "a final count stays when a later report has none");
  assert.equal(output(chunk([{ index: "x", delta: {} }, choice(0, "stop")], 5)), null, "choices that cannot be followed prove nothing");
  assert.equal(output(chunk([{ index: 1, content_filter_results: {} }, choice(0, "stop")], 5)), 5, "an extension is no choice");
  assert.equal(output(...Array.from({ length: 1_100 }, (_, index) => chunk([choice(index, "stop")], index))), null);
});

test("an end without a valid output count does not turn an earlier count into the final one", () => {
  const start = { type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } } };
  const delta = (reason: string | null, usage?: unknown) => ({ type: "message_delta", delta: { stop_reason: reason }, ...(usage === undefined ? {} : { usage }) });
  const partial = { ...final({ input: 10, uncachedInput: 10, cacheRead: 0, cacheWrite: 0 }), state: "partial" };
  for (const usage of [undefined, null, {}, { output_tokens: null }, { output_tokens: "7" }, { output_tokens: -7 }]) {
    assert.deepEqual(events(MESSAGES, start, delta("end_turn", usage), { type: "message_stop" }), partial, JSON.stringify(usage));
    assert.deepEqual(events(MESSAGES, start, delta(null, { output_tokens: 5, output_tokens_details: { thinking_tokens: 2 } }), delta("end_turn", usage)), partial);
  }
  assert.equal(events(MESSAGES, start, delta("end_turn"), delta(null, { output_tokens: 8 }))!.output, 8, "counts after the stop reason");
  const chat = { choices: [{ index: 0, delta: {}, finish_reason: null }], usage: { prompt_tokens: 10, completion_tokens: 2, completion_tokens_details: { reasoning_tokens: 1 } } };
  assert.deepEqual(events(CHAT, chat, { choices: [{ index: 0, finish_reason: "stop" }], usage: { prompt_tokens: 10 } }), { ...final({ input: 10 }), state: "partial" });
  assert.deepEqual(events(RESPONSES, { type: "response.completed", response: { usage: { input_tokens: 10 } } }), { ...final({ input: 10 }), state: "partial" });
  assert.equal(body(RESPONSES, { status: "in_progress", usage: { input_tokens: 10, output_tokens: 3 } })!.output, null);
});

test("cache counts belong to the total that they were reported with", () => {
  const choice = [{ index: 0, delta: {}, finish_reason: "stop" }];
  const first = { choices: choice, usage: { prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 4 } } };
  assert.deepEqual(events(CHAT, first, { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } }), final({ input: 10, uncachedInput: 6, cacheRead: 4, output: 2 }));
  assert.deepEqual(events(CHAT, first, { choices: [], usage: { prompt_tokens: 12, completion_tokens: 2 } }), final({ input: 12, output: 2 }));
});
