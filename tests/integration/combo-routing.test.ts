import assert from "node:assert/strict";
import type http from "node:http";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { Egress } from "../../server/egress.ts";
import { SecretStore } from "../../server/secret-store.ts";
import type { AttemptRecord, RequestRecord } from "../../server/inference/telemetry.ts";
import { keyOf, startCombo, type ComboSetup } from "../support/combo.ts";
import { startSocksProxy, watchSockets } from "../support/egress-fixtures.ts";
import { chatChunk, data, json, named, sse, TOOL_ANSWER, type FakeUpstream } from "../support/fake-upstream.ts";
import { PROTOCOLS } from "../support/inference.ts";

type Reply = FakeUpstream["reply"];
let setup: ComboSetup;
afterEach(() => setup?.stop());

const CHAT = "openai-chat";
const COMPLETE = /\[DONE\]|message_stop|response\.completed/;
const until = async (condition: () => boolean) => {
  for (let i = 0; i < 300 && !condition(); i++) await delay(10);
  assert.ok(condition(), "condition was not reached in time");
};
const errorOf = async (response: Response) => {
  const { error } = (await response.json()) as any;
  return { status: response.status, code: error.code as string, type: error.type as string, message: error.message as string };
};
const good = (stream = false): Reply => (stream ? sse(TOOL_ANSWER[CHAT].events) : json(TOOL_ANSWER[CHAT].body));
const failing = (status: number, error: object = { message: "x" }, headers = {}) => json({ error }, status, headers);
const silent: Reply = () => undefined;
const cut: Reply = (res) => res.destroy();
/** Announces a longer body than it sends. */
const truncated: Reply = (res) => {
  res.writeHead(200, { "content-type": "application/json", "content-length": 500 }).write('{"choices":[');
  setTimeout(() => res.destroy(), 20);
};

test("temporary failures before the answer lead to the next candidate, in the configured order", async () => {
  setup = await startCombo([CHAT, CHAT, CHAT], { limits: { headersTimeoutMs: 1_000, idleTimeoutMs: 1_000 } });
  const failures: [string, Reply, boolean?][] = [
    ...[408, 429, 500, 502, 503, 504, 520, 529].map((status): [string, Reply] => [String(status), failing(status)]),
    ["500 with an unhelpful label", failing(500, { message: "x", type: "invalid_request_error" })],
    ["closed connection", cut], ["truncated body", truncated], ["no answer in time", silent],
    ["redirect", (res) => res.writeHead(302, { location: "/x" }).end()], ["not JSON", json("<html>")], ["other format", json({ ok: true })],
    ["overloaded inside 200", json({ error: { message: "x", type: "overloaded_error" } })], ["failed choice inside 200", json({ choices: [{ index: 0, message: null, finish_reason: "error", error: { code: 502, message: "x" } }] })],
    ["error beside choices", json({ choices: [], error: { message: "x" } })],
    ["early error event", sse([": hello\n\n", data({ error: { message: "x", type: "server_error" } })]), true], ["only heartbeats", sse([": a\n\n", data({ object: "vendor.heartbeat" })]), true],
    ["bare end marker", sse([data("[DONE]")]), true], ["closed before the first event", (res) => { res.writeHead(200, { "content-type": "text/event-stream" }).write(": a\n\n"); setTimeout(() => res.destroy(), 20); }, true],
    ["broken first event", sse([data("{broken")]), true], ["JSON instead of a stream", json(TOOL_ANSWER[CHAT].body), true],
  ];
  for (const [label, reply, onlyStream] of failures) {
    for (const stream of onlyStream ? [true] : [false, true]) {
      setup.reset();
      Object.assign(setup.replies, { a: reply, b: reply, c: good(stream) });
      const response = await setup.ask(CHAT, { stream });
      assert.equal(response.status, 200, `${label}, stream ${stream}`);
      const text = await response.text();
      assert.match(text, stream ? COMPLETE : /Looking up/, label);
      assert.match(text, /"model":"best"/);
      assert.doesNotMatch(text, /real-|"error":\{/, label);
      assert.deepEqual(setup.tried(), ["a", "b", "c"], label);
      assert.deepEqual(setup.upstream.requests.map(({ body }) => body.model), ["real-a", "real-b", "real-c"]);
    }
  }
  setup.reset();
  setup.replies.a = good();
  assert.equal((await setup.ask(CHAT)).status, 200);
  assert.deepEqual(setup.tried(), ["a"], "a success asks nobody else");
});

test("permanent refusals end the request with the first provider that gives one", async () => {
  setup = await startCombo([CHAT, CHAT, CHAT]);
  const refusals: [string, Reply, number, boolean?][] = [
    ["400", failing(400), 400], ["402", failing(402), 402], ["404", failing(404), 404], ["413", failing(413), 413], ["422", failing(422), 422], ["501", failing(501), 501],
    ["401", failing(401), 502], ["403", failing(403), 502],
    ["policy with a temporary status", failing(500, { message: "x", code: "content_policy_violation" }), 500], ["billing with 429", failing(429, { message: "x", type: "billing_error" }), 429], ["429 without quota", failing(429, { message: "x", type: "insufficient_quota", code: "insufficient_quota" }), 429],
    ["invalid request inside 200", json({ error: { message: "x", type: "invalid_request_error" } }), 400], ["permission inside 200", json({ error: { message: "x", type: "permission_error" } }), 502],
    ["unknown label inside 200", json({ error: { message: "x", code: "vendor_thing" } }), 502], ["credential in the answer", json({ ...TOOL_ANSWER[CHAT].body, note: keyOf("b") }), 502],
    ["policy event", sse([data({ error: { message: "x", type: "server_error", code: "content_policy_violation" } })]), 502, true],
  ];
  for (const [label, reply, status, stream = false] of refusals) {
    setup.reset();
    Object.assign(setup.replies, { a: failing(503), b: reply, c: good(stream) });
    const response = await setup.ask(CHAT, { stream });
    assert.equal(response.status, status, label);
    assert.equal((await response.text()).includes(keyOf("b")), false, label);
    assert.deepEqual(setup.tried(), ["a", "b"], label);
  }
});

test("bad, stateful and routing input is refused once and reaches no provider", async () => {
  setup = await startCombo(["openai-responses", CHAT, "anthropic-messages"]);
  const cases: [(typeof PROTOCOLS)[number], object, string][] = [
    ["openai-responses", { previous_response_id: "resp_1" }, "unsupported_parameter"], ["openai-responses", { conversation: "c" }, "unsupported_parameter"], ["openai-responses", { background: true }, "unsupported_parameter"],
    ["openai-responses", { input: [{ type: "item_reference", id: "x" }] }, "unsupported_parameter"], ["openai-responses", { prompt: { id: "x" } }, "unsupported_parameter"],
    [CHAT, { stream: "yes" }, "invalid_parameter"], [CHAT, { fallbacks: ["x"] }, "unsupported_parameter"], [CHAT, { messages: [] }, "invalid_parameter"], [CHAT, { temperature: "hot" }, "invalid_parameter"],
    ["openai-responses", { input: [{ role: "user", content: [{ type: "input_file", file_id: "file_1" }] }] }, "account_bound_input"], ["openai-responses", { tools: [{ type: "file_search", vector_store_ids: ["vs_1"] }] }, "account_bound_input"],
    ["openai-responses", { tools: [{ type: "code_interpreter", container: "cntr_1" }] }, "account_bound_input"], [CHAT, { messages: [{ role: "user", content: [{ type: "file", file: { file_id: "file_1" } }] }] }, "account_bound_input"],
    [CHAT, { messages: [{ role: "assistant", audio: { id: "audio_1" } }] }, "account_bound_input"],
  ];
  for (const [client, extra, code] of cases) {
    const error = await errorOf(await setup.ask(client, extra));
    assert.deepEqual([error.status, error.code], [400, code], JSON.stringify(extra));
  }
  for (const extra of [{ container: "container_1" }, { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: [{ type: "image", source: { type: "file", file_id: "file_1" } }] }] }] }]) {
    const error = await errorOf(await setup.ask("anthropic-messages", extra));
    assert.deepEqual([error.status, error.type], [400, "invalid_request_error"]);
    assert.match(error.message, /provider account that issued it/);
  }
  assert.deepEqual(setup.tried(), []);
  assert.equal((await setup.post(CHAT, '{"model":"best"')).status, 400);
  const deep = JSON.parse("[".repeat(300) + "]".repeat(300)) as unknown;
  assert.equal((await errorOf(await setup.ask(CHAT, { pad: deep }))).code, "request_too_complex");
  assert.deepEqual(setup.tried(), []);
});

test("a candidate that cannot express the request is skipped without a call", async () => {
  setup = await startCombo(["anthropic-messages", "openai-responses", CHAT]);
  setup.replies.c = good();
  const image = { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] }] };
  assert.equal((await setup.ask(CHAT, image)).status, 200);
  assert.deepEqual(setup.tried(), ["c"]);
  assert.deepEqual(setup.upstream.requests[0]!.body.messages, image.messages);
  setup.reset();
  assert.equal((await setup.ask(CHAT, { temperature: 1.5, stop: "x" })).status, 200);
  assert.deepEqual(setup.tried(), ["c"], "1.5 is valid, but not for the first, and the second has no stop sequences");

  // When nobody can express it, the client learns which field is the reason.
  setup.reset();
  setup.combos.update(setup.combo.id, { candidates: [setup.modelId("a"), setup.modelId("b")] });
  assert.deepEqual([(await errorOf(await setup.ask(CHAT, image))).code, setup.tried()], ["unsupported_parameter", []]);
  // Malformed input is refused before the first one, which could have taken it as it is.
  setup.combos.update(setup.combo.id, { candidates: [setup.modelId("c"), setup.modelId("a"), setup.modelId("b")] });
  setup.reset();
  assert.deepEqual([(await errorOf(await setup.ask(CHAT, { temperature: "hot" }))).code, setup.tried()], ["invalid_parameter", []]);
});

test("after the first event there is no other candidate, even without any visible text", async () => {
  setup = await startCombo([CHAT, CHAT]);
  const starts: Record<string, string[]> = {
    "only a role": [chatChunk({ role: "assistant", content: "" })], text: [chatChunk({ content: "Hel" })],
    "part of a tool call": [chatChunk({ tool_calls: [{ index: 0, id: "c", type: "function", function: { name: "f", arguments: '{"a":' } }] })],
  };
  const endings: Record<string, (events: string[]) => Reply> = {
    "early end": (events) => sse(events), "closed connection": (events) => (res) => { sse(events, { end: false })(res, null as never); setTimeout(() => res.destroy(), 30); },
    "temporary error": (events) => sse([...events, data({ error: { message: `busy ${keyOf("a")}`, type: "overloaded_error" } })]), "broken event": (events) => sse([...events, data("{broken")]),
    "false success": (events) => sse([...events, data("[DONE]")]),
  };
  setup.replies.b = good(true);
  for (const client of PROTOCOLS) {
    for (const [start, events] of Object.entries(starts)) {
      // A translated stream starts with the first content.
      if (client !== CHAT && start === "only a role") continue;
      for (const [ending, reply] of Object.entries(endings)) {
        setup.reset();
        setup.replies.a = reply(events);
        const response = await setup.ask(client, { stream: true });
        const text = await response.text();
        const label = `${client}, ${start}, ${ending}`;
        assert.equal(response.status, 200, label);
        assert.deepEqual(setup.tried(), ["a"], label);
        assert.match(text.trim().split("\n\n").at(-1)!, /"error"/, label);
        assert.doesNotMatch(text, COMPLETE, label);
        assert.doesNotMatch(text, /Looking|Rome/, label);
        assert.equal(text.includes(keyOf("a")), false, label);
      }
    }
  }
});

test("the native lifecycle events of Responses and Messages already bind the answer to their candidate", async () => {
  for (const format of ["openai-responses", "anthropic-messages"] as const) {
    setup = await startCombo([format, format]);
    const failure = format === "openai-responses" ? named({ type: "response.failed", response: { status: "failed", error: { code: "server_error", message: "x" } } } as never) : named({ type: "error", error: { type: "overloaded_error", message: "x" } } as never);
    const [first] = TOOL_ANSWER[format].events;
    setup.replies.b = sse(TOOL_ANSWER[format].events);
    setup.replies.a = sse([first!, failure]);
    assert.doesNotMatch(await (await setup.ask(format, { stream: true })).text(), COMPLETE);
    assert.deepEqual(setup.tried(), ["a"]);
    setup.reset();
    setup.replies.a = sse([named({ type: "vendor.ping" }), failure]);
    assert.match(await (await setup.ask(format, { stream: true })).text(), COMPLETE);
    assert.deepEqual(setup.tried(), ["a", "b"]);
    if (format === "openai-responses") {
      setup.reset();
      setup.replies.a = json({ ...TOOL_ANSWER[format].body, status: "failed", error: { code: "server_error", message: "x" } });
      setup.replies.b = json(TOOL_ANSWER[format].body);
      assert.equal(((await (await setup.ask(format)).json()) as any).status, "completed", "a failed response with status 200 is no success");
      assert.deepEqual(setup.tried(), ["a", "b"]);
    }
    await setup.stop();
  }
  setup = undefined as never;
});

test("tools and streams work across protocols after a fallback, also with the real SDKs", async () => {
  for (const format of PROTOCOLS) {
    const other = PROTOCOLS[(PROTOCOLS.indexOf(format) + 1) % 3]!;
    setup = await startCombo([other, format]);
    setup.replies.a = failing(503);
    setup.replies.b = (res, request) => (request.body.stream ? sse(TOOL_ANSWER[format].events) : json(TOOL_ANSWER[format].body))(res, request);
    const options = { apiKey: setup.secret, maxRetries: 0 };
    const openai = new OpenAI({ ...options, baseURL: `${setup.ting.origin}/v1` });
    const anthropic = new Anthropic({ ...options, baseURL: setup.ting.origin });
    const messages = [{ role: "user" as const, content: "hi" }];
    const schema = { type: "object" as const, properties: { city: { type: "string" } } };
    const completion = await openai.chat.completions.stream({ model: "best", messages, tools: [{ type: "function", function: { name: "get_weather", parameters: schema } }] }).finalChatCompletion();
    assert.deepEqual([completion.model, completion.choices[0]!.message.content, (completion.choices[0]!.message.tool_calls![0] as any).function.arguments], ["best", "Looking up.", '{"city":"Rome"}']);
    const message = await anthropic.messages.stream({ model: "best", max_tokens: 9, messages, tools: [{ name: "get_weather", input_schema: schema }] }).finalMessage();
    assert.deepEqual(message.content.map((block) => (block.type === "tool_use" ? block.input : block.type)), ["text", { city: "Rome" }]);
    assert.equal((await openai.responses.stream({ model: "best", input: "hi" }).finalResponse()).output_text, "Looking up.");
    assert.equal((await openai.chat.completions.create({ model: "best", messages })).choices[0]!.finish_reason, "tool_calls");
    assert.deepEqual(setup.tried(), ["a", "b", "a", "b", "a", "b", "a", "b"], format);
    assert.ok((await openai.models.list()).data.some(({ id }) => id === "best"));
    assert.ok((await anthropic.models.list()).data.some(({ id }) => id === "best"));
    await setup.stop();
  }
  setup = undefined as never;
});

test("each provider gets only its own credential, and errors of all of them are clean", async () => {
  setup = await startCombo([CHAT, "anthropic-messages"]);
  for (const name of ["a", "b"]) setup.replies[name] = failing(503, { message: `down ${keyOf(name)} at ${setup.upstream.origin}/${name}`, code: keyOf(name) }, { "x-request-id": keyOf(name) });
  const response = await setup.ask(CHAT, {}, { headers: { "x-ting-session-id": "private-session", "session-id": "s", cookie: "c=1" } });
  const text = JSON.stringify([...response.headers]) + (await response.text());
  assert.equal(response.status, 503);
  assert.doesNotMatch(text, /sk-synthetic|127\.0\.0\.1/);
  const [a, b] = setup.upstream.requests;
  assert.equal(a!.headers.authorization, `Bearer ${keyOf("a")}`);
  assert.equal(b!.headers["x-api-key"], keyOf("b"));
  for (const [request, others] of [[a!, [keyOf("b")]], [b!, [keyOf("a")]]] as const) {
    const sent = JSON.stringify(request);
    for (const value of [...others, setup.secret, "private-session", "session-id", "c=1"]) assert.equal(sent.includes(value), false, value);
  }
});

test("when every candidate fails, the most useful error with its retry advice remains", async () => {
  setup = await startCombo([CHAT, CHAT, CHAT]);
  const ask = async () => {
    const response = await setup.ask(CHAT);
    return [response.status, (await errorOf(response)).code, response.headers.get("retry-after"), response.headers.get("x-should-retry")];
  };
  Object.assign(setup.replies, { a: failing(503), b: failing(429, { message: "slow", code: "rate" }, { "retry-after": "7" }), c: json("<html>") });
  assert.deepEqual(await ask(), [429, "rate", "7", null], "a temporary failure matters more than a broken provider");
  Object.assign(setup.replies, { a: json("<html>"), b: json("<html>"), c: json("<html>") });
  assert.deepEqual(await ask(), [502, "provider_invalid_response", null, "false"]);
  for (const name of ["a", "b", "c"]) setup.providers.update(setup.providerId(name), { enabled: false });
  setup.reset();
  assert.deepEqual(await ask(), [503, "provider_unavailable", null, "false"]);
  assert.deepEqual(setup.tried(), []);
});

test("unavailable candidates are skipped, whether disabled, removed or without a readable credential", async () => {
  const attempts: AttemptRecord[] = [];
  setup = await startCombo([CHAT, CHAT, CHAT, CHAT], { hooks: { attempt: (record) => void attempts.push(record) } });
  setup.replies.d = good();
  setup.providers.update(setup.providerId("a"), { enabled: false });
  setup.providers.setModels(setup.providerId("b"), []);
  setup.ting.db.prepare("UPDATE provider_connections SET secret = (SELECT secret FROM provider_connections WHERE provider_id = ? LIMIT 1) WHERE provider_id = ?").run(setup.providerId("d"), setup.providerId("c"));
  assert.equal((await setup.ask(CHAT)).status, 200);
  assert.deepEqual(setup.tried(), ["d"]);
  assert.deepEqual(attempts.map(({ position, outcome, failure }) => [position, outcome, failure?.code ?? null]), [[0, "skipped", "provider_unavailable"], [1, "skipped", "provider_unavailable"], [2, "failed", "provider_unavailable"], [3, "completed", null]]);
  assert.deepEqual(setup.combos.get(setup.combo.id).candidates.map(({ state }) => state), ["provider_disabled", "removed", "available", "available"]);
  // The same upstream model selected again is a new model, which does not slip back into the Combo.
  setup.providers.setModels(setup.providerId("b"), [{ upstreamModel: "real-b", alias: "direct-b" }]);
  assert.equal(setup.combos.get(setup.combo.id).candidates[1]!.state, "removed");
});

test("the order is fixed when the request begins, but withdrawals stop it before the next attempt", async () => {
  setup = await startCombo([CHAT, CHAT, CHAT]);
  const during = (change: () => void): Reply => (res, request) => {
    change();
    failing(503)(res, request);
  };
  const { combos, combo, providers, keys } = setup;
  const all = ["a", "b", "c"].map(setup.modelId);
  Object.assign(setup.replies, { b: failing(503), c: good() });
  const run = async (change: () => void, secret = setup.secret) => {
    setup.reset();
    setup.replies.a = during(change);
    const response = await setup.ask(CHAT, {}, { headers: { authorization: `Bearer ${secret}` } });
    return [response.status, setup.tried().join("")];
  };
  assert.deepEqual(await run(() => combos.update(combo.id, { candidates: [all[2]!, all[0]!] })), [200, "abc"], "a new order counts from the next request on");
  setup.reset();
  assert.equal((await setup.ask(CHAT)).status, 200);
  assert.deepEqual(setup.tried(), ["c"]);
  combos.update(combo.id, { candidates: all });
  assert.deepEqual(await run(() => providers.update(setup.providerId("b"), { enabled: false })), [200, "ac"]);
  providers.update(setup.providerId("b"), { enabled: true });
  assert.deepEqual(await run(() => providers.setModels(setup.providerId("b"), [])), [200, "ac"]);
  assert.deepEqual(await run(() => combos.update(combo.id, { enabled: false })), [404, "a"]);
  assert.equal((await setup.ask(CHAT)).status, 404);
  combos.update(combo.id, { enabled: true });
  const second = keys.create("short-lived");
  assert.deepEqual(await run(() => keys.revoke(second.key.id), second.secret), [401, "a"]);
  assert.deepEqual(await run(() => combos.remove(combo.id)), [404, "a"]);
});

test("a client that leaves stops the running attempt, and no other one begins", async () => {
  const records: RequestRecord[] = [];
  setup = await startCombo([CHAT, CHAT], { hooks: { request: (record) => void records.push(record) } });
  setup.replies.b = good();
  for (const [stream, reply] of [[false, silent], [true, silent], [true, sse([": wait\n\n"], { end: false })]] as const) {
    setup.reset();
    const { canceled } = setup.upstream;
    const seen = records.length;
    setup.replies.a = reply;
    const controller = new AbortController();
    const pending = setup.ask(CHAT, { stream }, { signal: controller.signal });
    await until(() => setup.tried().length === 1);
    controller.abort();
    await assert.rejects(pending);
    await until(() => setup.upstream.canceled === canceled + 1 && records.length === seen + 1);
    await delay(50);
    assert.deepEqual([setup.tried(), records.at(-1)!.outcome, records.at(-1)!.attempts], [["a"], "canceled", 1]);
  }
  // Also after the answer has started.
  setup.reset();
  setup.replies.a = sse(TOOL_ANSWER[CHAT].events.slice(0, 3), { end: false });
  const { canceled } = setup.upstream;
  const controller = new AbortController();
  const response = await setup.ask(CHAT, { stream: true }, { signal: controller.signal });
  await response.body!.getReader().read();
  controller.abort();
  await until(() => setup.upstream.canceled === canceled + 1);
  assert.deepEqual(setup.tried(), ["a"]);
});

test("attempts never overlap: the abandoned call is closed before the next one arrives", async () => {
  setup = await startCombo([CHAT, CHAT, CHAT], { limits: { candidateTimeoutMs: 300 } });
  let open = 0;
  const watch = (reply: Reply): Reply => (res, request) => {
    assert.equal(open, 0);
    open += 1;
    res.on("close", () => (open -= 1));
    return reply(res, request);
  };
  // Both would stay open: one never answers, one only sends heartbeats.
  const heartbeats: Reply = async (res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    while (!res.destroyed) {
      res.write(": ping\n\n");
      await delay(20);
    }
  };
  let failure: unknown = null;
  const guarded = (reply: Reply): Reply => (res, request) => {
    // The socket of this fixture closes one network round trip later.
    setTimeout(() => {
      try {
        void watch(reply)(res, request);
      } catch (error) {
        failure ??= error;
        res.destroy();
      }
    }, 20);
  };
  Object.assign(setup.replies, { a: guarded(silent), b: guarded(heartbeats), c: guarded(good(true)) });
  const response = await setup.ask(CHAT, { stream: true });
  assert.match(await response.text(), COMPLETE);
  assert.equal(failure, null);
  assert.deepEqual(setup.tried(), ["a", "b", "c"]);
});

test("a pending SOCKS5 handshake is closed before the next candidate is dialed, and nothing goes out directly", async () => {
  setup = await startCombo([CHAT, CHAT, CHAT], { limits: { candidateTimeoutMs: 300 } });
  setup.replies.c = good();
  const proxy = await startSocksProxy({ behavior: (connection) => (connection === 1 ? "mute" : connection === 2 ? "silent" : "normal") });
  const watched = watchSockets(Number(new URL(proxy.url).port));
  try {
    new Egress(setup.ting.db, new SecretStore(setup.ting.db, join(setup.ting.dataDir, "provider.key")), new Set()).update({ enabled: true, proxyUrl: proxy.url, testUrl: "https://www.google.com" });
    assert.equal((await setup.ask(CHAT)).status, 200);
    assert.deepEqual(watched.sockets.map(({ earlierClosed }) => earlierClosed), [[], [true], [true, true]]);
    assert.deepEqual([setup.tried(), proxy.targets.length], [["c"], 2]);
    // Without the proxy there is no way out.
    setup.reset();
    await proxy.close();
    assert.equal((await errorOf(await setup.ask(CHAT))).code, "proxy_failed");
    assert.deepEqual(setup.tried(), []);
  } finally {
    watched.stop();
    await proxy.close();
  }
});

test("one candidate and the whole Combo have a time limit, which ends when the answer starts", async () => {
  setup = await startCombo([CHAT, CHAT, CHAT], { limits: { candidateTimeoutMs: 400, comboTimeoutMs: 600 } });
  Object.assign(setup.replies, { a: silent, b: silent, c: good() });
  const started = performance.now();
  const error = await errorOf(await setup.ask(CHAT));
  assert.deepEqual([error.status, error.code], [504, "timeout"]);
  assert.ok(performance.now() - started < 3_000);
  assert.deepEqual(setup.tried(), ["a", "b"], "no time was left for the third");
  setup.replies.a = (res) => {
    res.writeHead(200, { "content-type": "text/event-stream" }).write(chatChunk({ content: "slow" }));
    setTimeout(() => res.end(chatChunk({}, "stop") + data("[DONE]")), 900);
  };
  assert.match(await (await setup.ask(CHAT, { stream: true })).text(), COMPLETE);
});

test("limits of this server end the request, and each attempt gives its memory back", async () => {
  setup = await startCombo([CHAT, CHAT, CHAT], { limits: { maxWorkBytes: 64_000, maxResponseBytes: 5_000, maxRequestBytes: 4_500 } });
  const pad = "x".repeat(4_000);
  const waiting: http.ServerResponse[] = [];
  // Each failed attempt reads a body that would not fit three times.
  const large = json({ error: { message: "x", type: "overloaded_error" }, pad: "x".repeat(3_000) });
  for (let round = 0; round < 5; round++) {
    setup.reset();
    Object.assign(setup.replies, { a: large, b: large, c: good() });
    assert.equal((await setup.ask(CHAT, { pad })).status, 200, `round ${round}`);
    assert.deepEqual(setup.tried(), ["a", "b", "c"]);
    // Abandoned while the second candidate is waiting.
    setup.replies.b = (res) => void waiting.push(res);
    const controller = new AbortController();
    const pending = setup.ask(CHAT, { pad }, { signal: controller.signal });
    await until(() => waiting.length === round + 1);
    controller.abort();
    await assert.rejects(pending);
    await until(() => waiting.at(-1)!.destroyed);
  }
  setup.reset();
  setup.replies.a = json({ ...TOOL_ANSWER[CHAT].body, pad: "x".repeat(6_000) });
  assert.equal((await errorOf(await setup.ask(CHAT))).code, "provider_response_too_large");
  assert.deepEqual(setup.tried(), ["a"]);
  assert.equal((await setup.ask(CHAT, { pad: "x".repeat(5_000) })).status, 413);
  // The shared allowance is used up by another request: no candidate is tried in turn.
  setup.reset();
  setup.replies.a = (res) => void waiting.push(res);
  const count = waiting.length;
  const controller = new AbortController();
  const first = setup.ask(CHAT, { pad }, { signal: controller.signal });
  await until(() => waiting.length === count + 1);
  const busy = await errorOf(await setup.ask(CHAT, { pad }));
  assert.deepEqual([busy.status, busy.code, setup.tried()], [503, "server_busy", ["a"]]);
  controller.abort();
  await assert.rejects(first);
});

test("both record levels describe order and outcome without content, and a broken hook changes nothing", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const attempts: AttemptRecord[] = [];
  const requests: RequestRecord[] = [];
  setup = await startCombo([CHAT, CHAT], {
    hooks: {
      attempt: (record) => { attempts.push(record); throw new Error("hook"); },
      request: (record) => { requests.push(record); throw new Error("hook"); },
    },
  });
  Object.assign(setup.replies, { a: failing(503, { message: "private detail" }), b: good() });
  assert.equal((await setup.ask(CHAT, {}, { headers: { "x-ting-session-id": "private-session" } })).status, 200);
  setup.upstream.requests.length = 0;
  assert.equal((await setup.post(CHAT, { model: "direct-b", messages: [{ role: "user", content: "hi" }] })).status, 200);
  await until(() => requests.length === 2);
  const [combo, direct] = requests;
  assert.deepEqual([combo!.route, combo!.attempts, combo!.outcome, combo!.session, combo!.modifier], [{ kind: "combo", id: setup.combo.id }, 2, "completed", "ting", { profileId: null, revision: null, binding: "new", rules: [] }]);
  assert.deepEqual([direct!.route, direct!.attempts, direct!.session, direct!.modifier], [{ kind: "model", id: setup.modelId("b") }, 1, null, null]);
  assert.notEqual(combo!.traceId, direct!.traceId);
  assert.deepEqual(attempts.map(({ traceId, position, modelId, outcome, failure }) => [traceId === combo!.traceId, position, modelId, outcome, failure]), [
    [true, 0, setup.modelId("a"), "failed", { kind: "transient", status: 503, code: "provider_server_error" }], [true, 1, setup.modelId("b"), "completed", null], [false, 0, setup.modelId("b"), "completed", null],
  ]);
  assert.doesNotMatch(JSON.stringify([attempts, requests]), /private|sk-synthetic|tr_/);
});

test("preferMatchingProtocol tries matching-protocol candidates first in order and falls back to others", async () => {
  setup = await startCombo(["openai-chat", "anthropic-messages", "openai-responses"]);
  const answer = (res: http.ServerResponse, req: Parameters<Reply>[1]) => {
    const format = req.url.endsWith("/messages") ? "anthropic-messages" : req.url.endsWith("/responses") ? "openai-responses" : "openai-chat";
    json(TOOL_ANSWER[format].body)(res, req);
  };
  Object.assign(setup.replies, { a: answer, b: answer, c: answer });

  // Default off: strictly follows configured order (a first) for all protocols.
  assert.equal((await setup.ask("anthropic-messages")).status, 200);
  assert.deepEqual(setup.tried(), ["a"]);
  setup.reset();

  // Enabled: each client protocol hits its matching-protocol candidate first without round-robin.
  setup.combos.update(setup.combo.id, { preferMatchingProtocol: true });
  for (const [client, expected] of [["anthropic-messages", "b"], ["anthropic-messages", "b"], ["openai-chat", "a"], ["openai-responses", "c"]] as const) {
    setup.reset();
    assert.equal((await setup.ask(client)).status, 200);
    assert.deepEqual(setup.tried(), [expected], client);
  }

  // Fallback keeps remaining candidates in configured relative order.
  setup.reset();
  setup.replies.b = failing(503);
  assert.equal((await setup.ask("anthropic-messages")).status, 200);
  assert.deepEqual(setup.tried(), ["b", "a"]);

  // Multiple matching candidates preserve their relative configured order.
  const { id: extraAnthropic } = setup.providers.create({ name: "d", format: "anthropic-messages", baseUrl: `${setup.upstream.origin}/d`, apiKey: keyOf("d") });
  setup.providers.setModels(extraAnthropic, [{ upstreamModel: "real-d", alias: "direct-d" }]);
  const modelD = setup.combos.selectable().find(({ alias }) => alias === "direct-d")!.id;
  setup.combos.update(setup.combo.id, { candidates: [setup.modelId("a"), setup.modelId("b"), setup.modelId("c"), modelD] });
  setup.replies.b = failing(503);
  setup.replies.d = failing(503);
  setup.reset();
  assert.equal((await setup.ask("anthropic-messages")).status, 200);
  assert.deepEqual(setup.tried(), ["b", "d", "a"]);
});
