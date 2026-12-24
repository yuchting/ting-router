import assert from "node:assert/strict";
import type http from "node:http";
import { afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Egress } from "../../server/egress.ts";
import { WorkBudget } from "../../server/inference/budget.ts";
import { attempt, DEFAULT_LIMITS } from "../../server/inference/gateway.ts";
import { openaiChat } from "../../server/inference/openai-chat.ts";
import { discoverModels, testModel } from "../../server/provider-probe.ts";
import { SecretStore } from "../../server/secret-store.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { chatChunk, data, json, named, sse, TOOL_ANSWER } from "../support/fake-upstream.ts";
import { minimal, PROTOCOLS, startInference, type InferenceSetup } from "../support/inference.ts";

let setup: InferenceSetup;
afterEach(() => setup?.stop());

const until = async (condition: () => boolean) => {
  for (let i = 0; i < 300 && !condition(); i++) await delay(10);
  assert.ok(condition(), "condition was not reached in time");
};
const COMPLETE = /\[DONE\]|message_stop|response\.completed/;
const list = (count: number, value: unknown) => Array.from({ length: count }, () => value);
const nested = (depth: number) => JSON.parse("[".repeat(depth) + "]".repeat(depth)) as unknown;
/** Small in bytes, but expensive once parsed. */
const DENSE = { arrays: list(1_500, []), objects: list(1_500, {}), numbers: list(1_500, 1), members: Object.fromEntries(list(1_500, 0).map((_, index) => [`k${index}`, 1])), depth: nested(60) };
/** Text that looks like structure, with every kind of escape in front of a quote. */
const LOOKALIKE = `${'{"a":[1,2,{}]},'.repeat(400)}\\" \\\\" \\`;
const LIMITS = { maxJsonValues: 1_000, maxJsonDepth: 50 };

const errorOf = async (response: Response) => ((await response.json()) as any).error as { type: string; code?: string; message: string };
/** An answer with one tool call whose arguments are the given text. */
const callEvents = (format: Protocol, args: string): string[] => {
  if (format === "openai-chat") return [chatChunk({ tool_calls: [{ index: 0, id: "c", type: "function", function: { name: "f", arguments: args } }] }), chatChunk({}, "tool_calls"), data("[DONE]")];
  if (format === "anthropic-messages") {
    return [
      TOOL_ANSWER[format].events[0]!, named({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "c", name: "f", input: {} } } as never),
      named({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: args } } as never), named({ type: "content_block_stop", index: 0 } as never), ...TOOL_ANSWER[format].events.slice(-2),
    ];
  }
  const item = { type: "function_call", call_id: "c", name: "f", arguments: args, status: "completed" };
  return [TOOL_ANSWER[format].events[0]!, named({ type: "response.output_item.done", output_index: 0, item } as never), named({ type: "response.completed", response: { status: "completed", output: [item], usage: null } } as never)];
};

test("requests with too much structure get an error of their protocol and never reach a provider", async () => {
  setup = await startInference({ limits: LIMITS });
  for (const client of PROTOCOLS) {
    for (const format of PROTOCOLS) {
      for (const [name, pad] of Object.entries(DENSE)) {
        const response = await setup.post(client, minimal(client, format, { pad }));
        assert.equal(response.status, 413, `${client} via ${format}: ${name}`);
        const error = await errorOf(response);
        assert.match(error.message, /1000 JSON values or 50 levels/);
        if (client === "anthropic-messages") assert.equal(error.type, "request_too_large");
        else assert.deepEqual([error.type, error.code], ["invalid_request_error", "request_too_complex"]);
      }
    }
    const broken = await setup.post(client, `{"model":"via-${client}","pad":["}`);
    assert.equal(broken.status, 400, "malformed input is not a size problem");
    assert.match((await errorOf(broken)).message, /not a valid JSON object/);
  }
  assert.equal(setup.upstream.requests.length, 0);
});

test("extreme nesting is refused with default limits instead of exhausting the stack", async () => {
  setup = await startInference();
  for (const [open, close] of [["[", "]"], ['{"a":', "}"]] as const) {
    const pad = `${open.repeat(20_000)}1${close.repeat(20_000)}`;
    const response = await setup.post("openai-chat", `{"model":"via-openai-chat","messages":[],"pad":${pad}}`);
    assert.equal(response.status, 413);
    assert.equal((await errorOf(response)).code, "request_too_complex");
    setup.upstream.reply = json(`{"choices":[],"pad":${pad}}`);
    const answer = await setup.post("openai-chat", minimal("openai-chat"));
    assert.equal(answer.status, 502);
    assert.equal((await errorOf(answer)).code, "provider_response_too_large");
  }
});

test("text that looks like structure costs nothing extra in either direction", async () => {
  setup = await startInference({ limits: { maxJsonValues: 200, maxJsonDepth: 20 } });
  for (const client of PROTOCOLS) {
    for (const format of PROTOCOLS) {
      const content = client === "openai-responses" ? { input: LOOKALIKE } : { messages: [{ role: "user", content: LOOKALIKE }] };
      setup.upstream.reply = json(TOOL_ANSWER[format].body);
      assert.equal((await setup.post(client, minimal(client, format, content))).status, 200, `${client} via ${format}`);
      assert.ok(setup.upstream.requests.at(-1)!.text.includes(JSON.stringify(LOOKALIKE)), "the text arrives unchanged");
      // Arguments are JSON inside a string, with the same text once more inside.
      setup.upstream.reply = sse(callEvents(format, JSON.stringify({ text: LOOKALIKE })));
      const text = await (await setup.post(client, minimal(client, format, { stream: true }))).text();
      assert.match(text, COMPLETE, `${client} via ${format}`);
    }
  }
});

test("answers and stream events with too much structure are errors, never a shortened success", async () => {
  setup = await startInference({ limits: LIMITS });
  for (const client of PROTOCOLS) {
    for (const format of PROTOCOLS) {
      const label = `${client} via ${format}`;
      for (const pad of [DENSE.objects, DENSE.depth]) {
        setup.upstream.reply = json({ ...TOOL_ANSWER[format].body, pad });
        const answer = await setup.post(client, minimal(client, format));
        assert.equal(answer.status, 502, label);
        assert.equal(answer.headers.get("x-should-retry"), "false");
        assert.match((await errorOf(answer)).message, /JSON structure is larger/);

        const { events } = TOOL_ANSWER[format];
        const dense = format === "openai-chat" ? chatChunk({ content: "x" }, null, { pad }) : named({ type: "ping", pad } as never);
        setup.upstream.reply = sse([dense, ...events]);
        const early = await setup.post(client, minimal(client, format, { stream: true }));
        assert.equal(early.status, 502, "nothing was sent yet");
        assert.match((await errorOf(early)).message, /JSON structure is larger/);

        setup.upstream.reply = sse([...events.slice(0, 3), dense, ...events.slice(3)]);
        const late = await setup.post(client, minimal(client, format, { stream: true }));
        const text = await late.text();
        assert.match(text, /JSON structure is larger/, label);
        assert.doesNotMatch(text, COMPLETE);
      }
      setup.upstream.reply = sse(TOOL_ANSWER[format].events);
      assert.match(await (await setup.post(client, minimal(client, format, { stream: true }))).text(), COMPLETE);
    }
  }
});

test("tool arguments are checked when translation parses them", async () => {
  setup = await startInference({ limits: LIMITS });
  const args = JSON.stringify({ rows: DENSE.objects });
  const call = { id: "c", type: "function", function: { name: "f", arguments: args } };
  const chat = { messages: [{ role: "user", content: "hi" }, { role: "assistant", tool_calls: [call] }, { role: "tool", tool_call_id: "c", content: "ok" }] };
  const refused = await setup.post("openai-chat", minimal("openai-chat", "anthropic-messages", chat));
  assert.equal(refused.status, 413);
  assert.equal((await errorOf(refused)).code, "request_too_complex");
  assert.equal(setup.upstream.requests.length, 0);
  // The same history is plain text for a provider of the client's protocol.
  setup.upstream.reply = json(TOOL_ANSWER["openai-chat"].body);
  assert.equal((await setup.post("openai-chat", minimal("openai-chat", "openai-chat", chat))).status, 200);

  setup.upstream.reply = json({ choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [call] } }] });
  assert.equal((await setup.post("anthropic-messages", minimal("anthropic-messages", "openai-chat"))).status, 502);
  for (const format of PROTOCOLS) {
    for (const client of PROTOCOLS.filter((protocol) => protocol !== format)) {
      setup.upstream.reply = sse(callEvents(format, args));
      const text = await (await setup.post(client, minimal(client, format, { stream: true }))).text();
      assert.match(text, /JSON structure is larger/, `${client} via ${format}`);
      assert.doesNotMatch(text, COMPLETE);
    }
  }
});

test("dense requests share a small allowance: refusal, then recovery after success, failure and cancellation", async () => {
  // 1,500 empty objects are 4.5 KB of text, but about 860 KB once parsed.
  setup = await startInference({ limits: { maxWorkBytes: 1_200_000 } });
  const waiting: http.ServerResponse[] = [];
  const wait = () => {
    waiting.length = 0;
    setup.upstream.reply = (res) => void waiting.push(res);
  };
  const dense = (client: Protocol, signal?: AbortSignal) => setup.post(client, minimal(client, client, { pad: DENSE.objects }), signal ? { signal } : {});
  for (const client of PROTOCOLS) {
    const endings: ((controller: AbortController) => unknown)[] = [
      () => json(TOOL_ANSWER[client].body)(waiting[0]!, null as never), () => json({ error: { message: "x" } }, 500)(waiting[0]!, null as never), () => json("{")(waiting[0]!, null as never), (controller) => controller.abort(),
    ];
    for (const end of endings) {
      wait();
      const controller = new AbortController();
      const first = dense(client, controller.signal).then((response) => response.text(), () => null);
      await until(() => waiting.length === 1);
      const refused = await dense(client);
      assert.equal(refused.status, 503);
      assert.equal(refused.headers.get("retry-after"), "1");
      assert.equal(waiting.length, 1, "nothing was sent for the refused request");
      // The same number of bytes as text fits next to it.
      const text = setup.post(client, minimal(client, client, { pad: "x".repeat(4_500) }));
      await until(() => waiting.length === 2);
      json(TOOL_ANSWER[client].body)(waiting[1]!, null as never);
      assert.equal((await text).status, 200);
      end(controller);
      await first;
      if (controller.signal.aborted) await until(() => waiting[0]!.destroyed);
      setup.upstream.reply = json(TOOL_ANSWER[client].body);
      assert.equal((await dense(client)).status, 200);
    }
  }
});

test("dense answers and events use the same allowance and give it back", async () => {
  setup = await startInference();
  const egress = new Egress(setup.ting.db, new SecretStore(setup.ting.db, `${setup.ting.dataDir}/provider.key`), new Set([setup.upstream.origin]));
  const small = new WorkBudget(500_000);
  const call = (stream: boolean, work: WorkBudget, signal = AbortSignal.timeout(10_000)) =>
    attempt(egress, setup.providers.resolveAlias("via-openai-chat")!, { dialect: openaiChat, body: minimal("openai-chat", "openai-chat", { stream }), model: "m", stream, headers: {}, beta: false, signal }, DEFAULT_LIMITS, work);
  const answer = { ...TOOL_ANSWER["openai-chat"].body, pad: DENSE.objects };
  const event = chatChunk({ content: "x" }, null, { pad: DENSE.objects });
  try {
    for (const [stream, reply] of [[false, json(answer)], [true, sse([event], { end: false })]] as const) {
      setup.upstream.reply = reply;
      await assert.rejects(call(stream, small), { code: "server_busy", headers: { "retry-after": "1", "x-should-retry": "false" } });
      assert.equal(small.reserved, 0);
      const large = new WorkBudget(2_000_000);
      const accepted = await call(stream, large);
      assert.ok(large.reserved > 0 && large.reserved < 100_000, "the parsed form is not held any longer");
      await accepted.close();
      assert.equal(large.reserved, 0);
    }
    // A refusal in the middle of a stream, and a cancellation while it is open.
    setup.upstream.reply = sse([chatChunk({ content: "a" }), event], { end: false });
    const started = await call(true, small);
    assert.equal(started.kind, "stream");
    if (started.kind === "stream") await assert.rejects(started.rest.next(), { code: "server_busy" });
    await started.close();
    assert.equal(small.reserved, 0);
    const controller = new AbortController();
    setup.upstream.reply = sse([chatChunk({ content: "a" })], { end: false });
    const open = await call(true, small, controller.signal);
    controller.abort();
    if (open.kind === "stream") await assert.rejects(open.rest.next());
    await open.close();
    assert.equal(small.reserved, 0);
  } finally {
    await egress.close();
  }
});

test("large ordinary exchanges below the documented limits fit into the default allowance", async () => {
  setup = await startInference();
  const reply = (size: number) => json({ ...TOOL_ANSWER["openai-chat"].body, pad: "x".repeat(size) });
  const messages = (count: number, size: number) => Array.from({ length: count }, (_, index) => ({ role: index % 2 ? "assistant" : "user", content: `${"word ".repeat(size / 5)}\u4e2d` }));
  // Close to the limits for a request and for an answer, and a conversation with many messages.
  for (const [body, size] of [[{ messages: messages(15, 1024 * 1024) }, 22 * 1024 * 1024], [{ messages: messages(40_000, 100) }, 1_000]] as const) {
    setup.upstream.reply = reply(size);
    const response = await setup.post("openai-chat", minimal("openai-chat", "openai-chat", body));
    assert.equal(response.status, 200);
    assert.ok((await response.text()).length > size);
  }
  // One stream event of 14 MiB, such as an image, in both ways through the server.
  const text = "x".repeat(14 * 1024 * 1024);
  for (const client of ["openai-chat", "openai-responses"] as const) {
    setup.upstream.reply = sse([chatChunk({ content: text }), chatChunk({}, "stop"), data("[DONE]")]);
    const received = await (await setup.post(client, minimal(client, "openai-chat", { stream: true }))).text();
    assert.ok(received.includes(text));
    assert.match(received, COMPLETE);
  }
});

test("model lists and test answers with extreme structure are reported as failures", async () => {
  setup = await startInference();
  const egress = new Egress(setup.ting.db, new SecretStore(setup.ting.db, `${setup.ting.dataDir}/provider.key`), new Set([setup.upstream.origin]));
  const { target } = setup.providers.resolveAlias("via-openai-chat")!;
  try {
    setup.upstream.reply = json({ data: [{ id: "a" }], choices: [], pad: nested(1_000) });
    const discovered = await discoverModels(egress, target, AbortSignal.timeout(10_000));
    assert.equal(discovered.outcome, "failed");
    assert.match(discovered.message!, /JSON structure is larger/);
    const tested = await testModel(egress, target, "real-model", AbortSignal.timeout(10_000));
    assert.equal(tested.outcome, "failed");
    assert.match(tested.message, /JSON structure is larger/);
  } finally {
    await egress.close();
  }
});
