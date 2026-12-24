import assert from "node:assert/strict";
import http from "node:http";
import { afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Egress } from "../../server/egress.ts";
import { StreamState, WorkBudget } from "../../server/inference/budget.ts";
import { attempt, DEFAULT_LIMITS } from "../../server/inference/gateway.ts";
import { openaiChat } from "../../server/inference/openai-chat.ts";
import { SecretStore } from "../../server/secret-store.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { chatChunk, data, json, named, sse, TOOL_ANSWER } from "../support/fake-upstream.ts";
import { minimal, PROTOCOLS, ROUTES, startInference, type InferenceSetup } from "../support/inference.ts";

let setup: InferenceSetup;
afterEach(() => setup?.stop());

const until = async (condition: () => boolean) => {
  for (let i = 0; i < 300 && !condition(); i++) await delay(10);
  assert.ok(condition(), "condition was not reached in time");
};
const chat = (extra: object = {}) => setup.post("openai-chat", minimal("openai-chat", "openai-chat", extra));
const codeOf = async (response: Response) => ((await response.json()) as any).error.code as string;
const COMPLETE = /\[DONE\]|message_stop|response\.completed/;

test("reservations are exact, idempotent and never exceed the allowance", () => {
  const work = new WorkBudget(100);
  const [first, second] = [work.reservation(), work.reservation()];
  assert.equal(first.hold(60), true);
  assert.equal(second.hold(50), false);
  assert.equal(work.reserved, 60, "a refused request changes nothing");
  assert.equal(second.hold(40), true);
  assert.equal(first.hold(10), true, "holding less always works");
  for (let i = 0; i < 2; i++) first.release();
  assert.equal(work.reserved, 40);
  second.release();
  assert.equal(work.reserved, 0);
  const state = new StreamState({ ...DEFAULT_LIMITS, maxRetainedChars: 10 }, new WorkBudget(1_000));
  state.retain(5);
  state.free(5);
  state.retain(5);
  assert.throws(() => state.retain(6), { code: "provider_response_too_large" });
// The text of a body costs 8 bytes per byte once parsed, and each JSON value 192.
  const { maxRequestBytes, maxResponseBytes, maxEventChars, maxRetainedChars, maxJsonValues, maxWorkBytes } = DEFAULT_LIMITS;
  const [request, answer, event] = [maxRequestBytes * 8, maxResponseBytes * 8, maxEventChars * 12].map((text) => text + maxJsonValues * 192) as [number, number, number];
  assert.ok(request + answer <= maxWorkBytes, "the largest exchange must be possible");
  assert.ok(request + event <= maxWorkBytes, "also when the answer begins with the largest event");
  assert.ok(event + maxRetainedChars * 12 <= maxWorkBytes, "also when the largest event ends the longest translated stream");
});

test("a request keeps its reservation until its provider answers, and others are refused meanwhile", async () => {
  // Eight bytes are reserved for each byte: one request of 3,000 bytes fits with its answer, two do not.
  setup = await startInference({ limits: { maxWorkBytes: 40_000 } });
  const waiting: http.ServerResponse[] = [];
  setup.upstream.reply = (res) => void waiting.push(res);
  const first = chat({ pad: "x".repeat(3_000) });
  await until(() => waiting.length === 1);
  const refused = await chat({ pad: "x".repeat(3_000) });
  assert.equal(refused.status, 503);
  assert.equal(refused.headers.get("retry-after"), "1");
  assert.equal(await codeOf(refused), "server_busy");
  assert.equal(setup.upstream.requests.length, 1, "nothing was sent for the refused request");
  json(TOOL_ANSWER["openai-chat"].body)(waiting[0]!, null as never);
  assert.equal((await first).status, 200);
  // Recovery after success, provider errors, invalid input and cancellation.
  for (let i = 0; i < 5; i++) {
    setup.upstream.reply = json({ error: { message: "x" } }, 500);
    assert.equal((await chat({ pad: "x".repeat(3_000) })).status, 500);
    assert.equal((await setup.post("openai-chat", `{"model": ${"x".repeat(1_000)}`)).status, 400);
    waiting.length = 0;
    setup.upstream.reply = (res) => void waiting.push(res);
    const controller = new AbortController();
    const pending = setup.post("openai-chat", minimal("openai-chat", "openai-chat", { pad: "x".repeat(3_000) }), { signal: controller.signal });
    await until(() => waiting.length === 1);
    controller.abort();
    await assert.rejects(pending);
    setup.upstream.reply = json(TOOL_ANSWER["openai-chat"].body);
    await until(() => waiting[0]!.destroyed);
    assert.equal((await chat({ pad: "x".repeat(3_000) })).status, 200);
  }
});

test("single responses of all requests share the allowance", async () => {
  setup = await startInference({ limits: { maxWorkBytes: 40_000 } });
  const large = JSON.stringify({ ...TOOL_ANSWER["openai-chat"].body, pad: "x".repeat(3_000) });
  const waiting: http.ServerResponse[] = [];
  setup.upstream.reply = (res) => {
    res.writeHead(200, { "content-type": "application/json" }).write(large.slice(0, -1));
    waiting.push(res);
  };
  const first = chat();
  await until(() => waiting.length === 1);
  await delay(50);
  const second = await chat();
  assert.equal(second.status, 503);
  assert.equal(second.headers.get("x-should-retry"), "false", "the provider has already billed this answer");
  assert.equal(await codeOf(second), "server_busy");
  waiting[0]!.end("}");
  assert.equal((await first).status, 200);
  setup.upstream.reply = json(large);
  for (let i = 0; i < 5; i++) assert.equal((await chat()).status, 200);
});

/** Many small tool calls or items, far below every limit for a single event. */
const flood = (format: Protocol, count: number): string[] => {
  const range = Array.from({ length: count }, (_, index) => index);
  if (format === "openai-chat") return range.map((index) => chatChunk({ tool_calls: [{ index, id: `c${index}`, type: "function", function: { name: "f", arguments: "{}" } }] }));
  if (format === "anthropic-messages") {
    return [TOOL_ANSWER[format].events[0]!, ...range.flatMap((index) => [
      named({ type: "content_block_start", index, content_block: { type: "tool_use", id: `c${index}`, name: "f", input: {} } } as never), named({ type: "content_block_stop", index } as never),
    ])];
  }
  return [TOOL_ANSWER[format].events[0]!, ...range.map((index) => named({ type: "response.output_item.added", output_index: index, item: { type: "function_call", call_id: `c${index}`, name: "f", arguments: "" } } as never))];
};
const finish: Record<Protocol, string[]> = {
  "openai-chat": [chatChunk({}, "tool_calls"), data("[DONE]")], "anthropic-messages": TOOL_ANSWER["anthropic-messages"].events.slice(-2),
  "openai-responses": [named({ type: "response.completed", response: { status: "completed", usage: null } } as never)],
};

test("many small items and tool deltas are limited in total", async () => {
  setup = await startInference({ limits: { maxStreamItems: 200, maxRetainedChars: 2_000 } });
  for (const format of PROTOCOLS) {
    for (const client of PROTOCOLS) {
      // Chat streams in their own protocol keep nothing per tool call.
      if (client === "openai-chat" && format === "openai-chat") continue;
      setup.upstream.reply = sse([...flood(format, 300), ...finish[format]]);
      const text = await (await setup.post(client, minimal(client, format, { stream: true }))).text();
      assert.match(text, /number of output items is larger/, `${client} via ${format}`);
      assert.doesNotMatch(text, COMPLETE);
      setup.upstream.reply = sse(TOOL_ANSWER[format].events);
      assert.match(await (await setup.post(client, minimal(client, format, { stream: true }))).text(), COMPLETE);
    }
    // One call whose arguments arrive in 1,000 pieces of three characters.
    const pieces = Array.from({ length: 1_000 }, () => "   ");
    const calls: Record<Protocol, string[]> = {
      "openai-chat": [...flood("openai-chat", 1), ...pieces.map((value) => chatChunk({ tool_calls: [{ index: 0, function: { arguments: value } }] }))],
      "anthropic-messages": [...flood("anthropic-messages", 1).slice(0, 2), ...pieces.map((value) => named({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: value } } as never))],
      "openai-responses": [...flood("openai-responses", 1), ...pieces.map((delta) => named({ type: "response.function_call_arguments.delta", output_index: 0, delta } as never))],
    };
    for (const client of PROTOCOLS.filter((protocol) => protocol !== format)) {
      setup.upstream.reply = sse([...calls[format], ...finish[format]]);
      const text = await (await setup.post(client, minimal(client, format, { stream: true }))).text();
      assert.match(text, /answer is larger/, `${client} via ${format}`);
      assert.doesNotMatch(text, COMPLETE);
    }
  }
});

test("text is kept only where the client's protocol repeats it", async () => {
  setup = await startInference({ limits: { maxRetainedChars: 2_000 } });
  const events = [...Array.from({ length: 1_000 }, () => chatChunk({ content: "abc" })), chatChunk({}, "stop"), data("[DONE]")];
  setup.upstream.reply = sse(events);
  assert.match(await (await setup.post("anthropic-messages", minimal("anthropic-messages", "openai-chat", { stream: true }))).text(), /message_stop/);
  setup.upstream.reply = sse(events);
  const text = await (await setup.post("openai-responses", minimal("openai-responses", "openai-chat", { stream: true }))).text();
  assert.match(text, /"type":"error"/);
  assert.doesNotMatch(text, COMPLETE);
});

test("open streams share the allowance, and closing one makes room", async () => {
  setup = await startInference({ limits: { maxWorkBytes: 110_000 } });
  const events = [...Array.from({ length: 30 }, () => chatChunk({ content: "x".repeat(200) }))];
  const start = async (signal?: AbortSignal) => {
    setup.upstream.reply = async (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of events) {
        if (res.destroyed) return;
        res.write(event);
        await delay(2);
      }
    };
    return setup.post("openai-responses", minimal("openai-responses", "openai-chat", { stream: true }), signal ? { signal } : {});
  };
  const controller = new AbortController();
  const first = await start(controller.signal);
  const reader = first.body!.getReader();
  let seen = "";
  while ((seen.match(/output_text\.delta"/g) ?? []).length < 30) {
    const { done, value } = await reader.read();
    assert.equal(done, false, "the first stream fits");
    seen += new TextDecoder().decode(value);
  }
  const second = await (await start()).text();
  assert.match(second, /"code":"server_busy"/);
  assert.doesNotMatch(second, COMPLETE);
  controller.abort();
  await until(() => setup.upstream.canceled === 2);
  events.push(chatChunk({}, "stop"), data("[DONE]"));
  assert.match(await (await start()).text(), /response\.completed/);
});

test("an endless stream ends at the total limit, and an endless line at the event limit", async () => {
  setup = await startInference({ limits: { maxStreamBytes: 20_000, maxEventChars: 5_000 } });
  for (const [first, piece, message] of [
    [chatChunk({ content: "a" }), ": ping\n\n", /provider's stream is larger/], [chatChunk({ content: "a" }), `ignored: ${"x".repeat(100)}\n`, /stream event is larger/], [`${chatChunk({ content: "a" })}data: `, "x".repeat(100), /stream event is larger/],
  ] as const) {
    setup.upstream.reply = async (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" }).write(first);
      while (!res.destroyed) {
        for (let i = 0; i < 20; i++) res.write(piece);
        await delay(1);
      }
    };
    const text = await (await chat({ stream: true })).text();
    assert.match(text, message);
    assert.doesNotMatch(text, COMPLETE);
  }
});

test("a long valid stream with many small events stays within small limits", async () => {
  setup = await startInference({ limits: { maxRetainedChars: 1_000, maxStreamItems: 20, maxWorkBytes: 1_500_000 } });
  const count = 20_000;
  const events = Array.from({ length: count }, () => chatChunk({ content: "ab" }));
  for (const client of ["openai-chat", "anthropic-messages"] as const) {
    setup.upstream.reply = sse([...events, chatChunk({}, "stop"), data("[DONE]")]);
    const text = await (await setup.post(client, minimal(client, "openai-chat", { stream: true }))).text();
    assert.equal(text.split('"ab"').length - 1, count);
    assert.match(text, COMPLETE);
  }
});

test("an answer that is given up releases its connection and memory before another attempt", async () => {
  setup = await startInference();
  const egress = new Egress(setup.ting.db, new SecretStore(setup.ting.db, `${setup.ting.dataDir}/provider.key`), new Set([setup.upstream.origin]));
  const work = new WorkBudget(1_000_000);
  const resolved = setup.providers.resolveAlias("via-openai-chat")!;
  const call = (stream: boolean) =>
    attempt(egress, resolved, { dialect: openaiChat, body: minimal("openai-chat", "openai-chat", { stream }), model: "via-openai-chat", stream, headers: {}, beta: false, signal: AbortSignal.timeout(10_000) }, DEFAULT_LIMITS, work);
  try {
    setup.upstream.reply = sse([chatChunk({ content: "a" })], { end: false });
    const abandoned = await call(true);
    assert.equal(abandoned.kind, "stream");
    assert.ok(work.reserved > 0);
    await abandoned.close();
    assert.equal(work.reserved, 0);
    await until(() => setup.upstream.canceled === 1);
    for (const [stream, reply] of [[true, sse([data("{broken")], { end: false })], [true, json({}, 500)], [false, json("{")], [false, json({ choices: [], pad: "sk-synthetic-provider-key" })]] as const) {
      setup.upstream.reply = reply;
      await assert.rejects(call(stream));
      assert.equal(work.reserved, 0);
    }
    setup.upstream.reply = json(TOOL_ANSWER["openai-chat"].body);
    const answer = await call(false);
    assert.ok(work.reserved > 0 && work.reserved < 2_000, "only the finished text is still held");
    await answer.close();
    assert.equal(work.reserved, 0);
  } finally {
    await egress.close();
  }
});

test("a slow upload that is given up frees its share", async () => {
  setup = await startInference({ limits: { maxWorkBytes: 40_000 } });
  setup.upstream.reply = json(TOOL_ANSWER["openai-chat"].body);
  const req = http.request(setup.ting.origin + ROUTES["openai-chat"], { method: "POST", headers: { authorization: `Bearer ${setup.secret}`, "content-type": "application/json", "content-length": 5_000 } });
  req.on("error", () => undefined).write(`{"pad":"${"x".repeat(3_000)}`);
  let status = 200;
  for (let i = 0; i < 50 && status === 200; i++) status = (await chat({ pad: "x".repeat(3_000) })).status;
  assert.equal(status, 503);
  req.destroy();
  for (let i = 0; i < 50 && status !== 200; i++) {
    await delay(10);
    status = (await chat({ pad: "x".repeat(3_000) })).status;
  }
  assert.equal(status, 200);
});
