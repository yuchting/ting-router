// Which requests take the canonical form, and what it does to them on the wire.
import assert from "node:assert/strict";
import { afterEach, test, type TestContext } from "node:test";
import { Egress, type EgressRequest } from "../../server/egress.ts";
import { DIALECTS } from "../../server/inference/gateway.ts";
import type { ModifierRule } from "../../server/modifier-rules.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { keyOf, markRule, startCombo, type ComboSetup } from "../support/combo.ts";
import { json, named, sse, TOOL_ANSWER } from "../support/fake-upstream.ts";
import { minimal, PROTOCOLS } from "../support/inference.ts";
import { NATIVE, reversed } from "../support/native-requests.ts";

let setup: ComboSetup;
afterEach(() => setup?.stop());

const [CHAT, RESPONSES, MESSAGES] = PROTOCOLS as [Protocol, Protocol, Protocol];
/** A profile with this rule is in effect, although the request stays as it is. */
const keepRule: ModifierRule = { ...markRule, type: "test-keep", validate: () => ({}), limit: (size) => size, transform: ({ body }) => body };
const session = (id: string) => ({ "x-ting-session-id": id });
const down = json({ error: { type: "overloaded_error", message: "x" } }, 529);

async function start(formats: Protocol[], options: Parameters<typeof startCombo>[1] = {}) {
  setup = await startCombo(formats, { rules: [keepRule, markRule], ...options });
  for (const [index, format] of formats.entries()) setup.replies[String.fromCharCode(97 + index)] = json(TOOL_ANSWER[format].body);
}
const attach = (type = "test-keep", options: object = {}) => {
  const { id } = setup.modifiers.create({ name: `P ${setup.modifiers.list().length}`, rules: [{ type, version: 1, options }] });
  setup.combos.update(setup.combo.id, { profileId: id });
};
/** Sends exactly this text and returns the text that the last contacted provider got. */
async function send(client: Protocol, body: object | string, headers: Record<string, string> = {}): Promise<string> {
  const response = await setup.post(client, body, { headers });
  assert.equal(response.status, 200, await response.clone().text());
  return setup.upstream.requests.at(-1)!.text;
}

test("with a modifier, native content reaches a provider of its own protocol exactly, in one canonical text, also after others were asked", async () => {
  for (const client of PROTOCOLS) {
    const others = PROTOCOLS.filter((protocol) => protocol !== client);
    await start([...others, client]);
    attach();
    Object.assign(setup.replies, { a: down, b: down });
    const body = { model: "best", ...NATIVE[client] } as Record<string, any>;
    // What only the client's own provider can do is no newest turn for the others.
    if (client === MESSAGES) body.messages = [...body.messages, { role: "user", content: "last" }];
    const first = await send(client, body, session("s-native"));
    assert.deepEqual(setup.tried(), ["a", "b", "c"], `${client}: the others come first, and get their own translation`);
    assert.deepEqual(JSON.parse(first), { ...body, model: "real-c" }, client);
    assert.ok(first.indexOf('"zebra"') < first.indexOf('"apple"'), "the order inside a schema belongs to the client");
    // The same turn from a client that writes its keys in another order must not cost the provider's cache.
    assert.equal(await send(client, reversed(body), session("s-native")), first, `${client}: one text for one value`);
    await setup.stop();
  }
  setup = undefined as never;
});

test("the pinned revision decides between forwarding and the canonical form, not what an admin changed later", async () => {
  await start([CHAT]);
  const body = reversed({ model: "best", ...NATIVE[CHAT] });
  const exact = JSON.stringify(body).replace('"best"', '"real-a"');
  assert.equal(await send(CHAT, body, session("none")), exact);
  attach();
  assert.equal(await send(CHAT, body, session("none")), exact, "pinned to nothing");
  const canonical = await send(CHAT, body, session("rules"));
  assert.notEqual(canonical, exact);
  setup.combos.update(setup.combo.id, { profileId: null });
  assert.equal(await send(CHAT, body, session("rules")), canonical, "pinned to rules");
  assert.equal(await send(CHAT, body, session("later")), exact);
});

test("a pinned profile takes the canonical form even without rules, and a session pinned to none never does", async () => {
  await start([CHAT]);
  const body = reversed({ model: "best", ...NATIVE[CHAT] });
  const exact = JSON.stringify(body).replace('"best"', '"real-a"');
  attach();
  const canonical = await send(CHAT, body, session("rules"));
  assert.notEqual(canonical, exact);
  const use = (profileId: string | null) => setup.combos.update(setup.combo.id, { profileId });

  use(null);
  assert.equal(await send(CHAT, body, session("before")), exact);
  const { id } = setup.modifiers.create({ name: "Empty" });
  use(id);
  assert.equal(await send(CHAT, body, session("empty")), canonical, "a new session is pinned to the empty revision");
  assert.equal(await send(CHAT, body), exact, "without a session, the modifier pipeline is skipped and the request passes unchanged");
  assert.equal(await send(CHAT, body, session("before")), exact, "opened before the profile was attached");

  use(null);
  assert.equal(await send(CHAT, body, session("empty")), canonical, "opened before the profile was detached");
  assert.equal(await send(CHAT, body, session("after")), exact);
  assert.equal(await send(CHAT, body), exact);

  use(id);
  setup.modifiers.update(id, { enabled: false });
  assert.equal(await send(CHAT, body, session("empty")), canonical, "disabling the profile concerns new sessions only");
  assert.equal(await send(CHAT, body, session("disabled")), exact);
  assert.equal(await send(CHAT, body, session("after")), exact);
});

test("a request is decoded at most once, and only when an attempt needs the canonical form", async (t) => {
  await start([CHAT, MESSAGES, RESPONSES, MESSAGES]);
  const decode = t.mock.method(DIALECTS[CHAT], "decodeRequest");
  const decoded = async (model: string, expected: string[]) => {
    setup.reset();
    decode.mock.resetCalls();
    await send(CHAT, { ...minimal(CHAT), model });
    assert.deepEqual(setup.tried(), expected);
    return decode.mock.callCount();
  };
  assert.equal(await decoded("direct-a", ["a"]), 0);
  assert.equal(await decoded("direct-b", ["b"]), 1);
  assert.equal(await decoded("best", ["a"]), 0, "candidates of other protocols whose turn never came");
  Object.assign(setup.replies, { a: down, b: down, c: down });
  assert.equal(await decoded("best", ["a", "b", "c", "d"]), 1);
  attach();
  assert.equal(await decoded("best", ["a", "b", "c", "d"]), 1);
  setup.replies.a = json(TOOL_ANSWER[CHAT].body);
  assert.equal(await decoded("best", ["a"]), 0, "without a session, the modifier pipeline is skipped");
  setup.reset();
  decode.mock.resetCalls();
  await send(CHAT, { ...minimal(CHAT), model: "best", tools: [{ type: "function", function: { name: "ping", parameters: { type: "object", properties: {} } } }] }, session("s-prof"));
  assert.deepEqual(setup.tried(), ["a"]);
  assert.equal(decode.mock.callCount(), 1, "the same protocol, with a session and a modifier");
});

test("the canonical form is part of the shared memory allowance and is given back", async () => {
  // About 420,000 bytes for the request itself. Its 400 messages need room of their own in the canonical form.
  await start([CHAT, MESSAGES], { limits: { maxWorkBytes: 480_000 } });
  const messages = Array.from({ length: 400 }, () => ({ role: "user", content: "x" }));
  const ask = async (model: string, extra: object = {}, headers: Record<string, string> = {}) => {
    setup.reset();
    const response = await setup.post(CHAT, { model, messages, ...extra }, { headers });
    return [response.status, response.status === 200 ? null : ((await response.json()) as any).error.code, setup.tried().length];
  };
  for (let round = 0; round < 3; round++) {
    assert.deepEqual(await ask("direct-a"), [200, null, 1], "forwarding needs no canonical form");
    assert.deepEqual(await ask("best"), [200, null, 1]);
    assert.deepEqual(await ask("direct-b"), [503, "server_busy", 0]);
    assert.deepEqual(await ask("direct-b", { messages: messages.slice(0, 200) }), [200, null, 1]);
  }
  setup.replies.a = down;
  assert.deepEqual(await ask("best"), [503, "server_busy", 1], "only when its turn has come, and no other candidate is asked");
  attach();
  assert.deepEqual(await ask("best", { tools: [{ type: "function", function: { name: "ping", parameters: { type: "object", properties: {} } } }] }, session("s-mem")), [503, "server_busy", 0]);
});

test("without a modifier, a request of the same protocol is forwarded byte for byte apart from the model", async () => {
  for (const client of PROTOCOLS) {
    await start([client]);
    for (const model of ["direct-a", "best"]) {
      const text = JSON.stringify(reversed({ model, ...NATIVE[client] })).replace('"vendor_field":{', '"vendor_field":{"big":9007199254740993,"precise":0.1234567890123456789,"__proto__":{"x":1},');
      assert.equal(await send(client, text), text.replace(`"${model}"`, '"real-a"'), `${client} ${model}`);
    }
    await setup.stop();
  }
  setup = undefined as never;
});

test("numbers beyond a double and unusual keys survive the canonical form", async () => {
  await start([CHAT]);
  attach();
  const text = '{"model":"best","messages":[{"role":"user","content":"hi","__proto__":{"x":1}}],"seed":9007199254740993,"vendor":{"p":0.1234567890123456789,"__proto__":[1]},"__proto__":null}';
  const sent = await send(CHAT, text, session("s-num"));
  for (const part of ['"__proto__":{"x":1}', '"seed":9007199254740993', '"vendor":{"p":0.1234567890123456789,"__proto__":[1]}', '"__proto__":null', '"model":"real-a"']) assert.ok(sent.includes(part), `${part} in ${sent}`);
});

test("no attempt changes what the next one gets, whatever protocols they speak", async () => {
  await start([MESSAGES, CHAT, RESPONSES, MESSAGES]);
  attach("test-mark", { text: "added" });
  const tools = [{ name: "f", input_schema: { type: "object", properties: {} } }];
  const messages = [{ role: "user", content: "hi" }, { role: "assistant", content: [{ type: "thinking", thinking: "unsigned", signature: "" }, { type: "tool_use", id: "t", name: "f", input: { b: 1, a: 2 } }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] }];
  Object.assign(setup.replies, { a: down, b: down, c: down });
  const last = await send(MESSAGES, { model: "best", max_tokens: 64, tools, messages }, session("s-no-mutate"));
  assert.deepEqual(setup.tried(), ["a", "b", "c", "d"]);
  const [a, b, c] = setup.upstream.requests.map(({ text }) => text) as [string, string, string];
  assert.equal(a.replace("real-a", "real-d"), last);
  // The unsigned block of an earlier fallback is left out as before.
  assert.deepEqual(JSON.parse(a).messages[1].content, messages[1]!.content.slice(1));
  assert.deepEqual([a, b, c].map((text) => text.includes("added")), [true, true, true]);
  assert.equal([b, c].some((text) => text.includes("cache_control")), false);
  assert.equal(a.includes("cache_control"), false, "markers are only added for a client of another protocol");
});

test("client cache markers and beta headers arrive as sent, with and without a modifier", async () => {
  await start([MESSAGES, CHAT]);
  const markers = (value: unknown, path = ""): string[] => (typeof value !== "object" || value === null ? [] : Object.entries(value).flatMap(([name, member]) => (name === "cache_control" ? [`${path} ${JSON.stringify(member)}`] : markers(member, `${path}.${name}`))));
  const body = { model: "best", ...NATIVE[MESSAGES] };
  for (const modified of [false, true]) {
    if (modified) attach();
    const sent = await send(MESSAGES, body, { "anthropic-beta": "thinking-binding-controls-2026-08-01", "x-vendor": "x" });
    assert.deepEqual(markers(JSON.parse(sent)).sort(), markers(body).sort());
    assert.equal(markers(JSON.parse(sent)).length, 4);
    assert.equal(JSON.parse(sent).tools[1].cache_control, undefined, "none on a tool that is loaded later");
    const { headers } = setup.upstream.requests.at(-1)!;
    assert.deepEqual([headers["anthropic-beta"], headers["x-vendor"]], ["thinking-binding-controls-2026-08-01", undefined]);
  }
  // A candidate of another protocol gets neither, and is asked in its turn.
  setup.combos.update(setup.combo.id, { candidates: ["b", "a"].map(setup.modelId) });
  setup.reset();
  assert.doesNotMatch(await send(MESSAGES, { ...minimal(MESSAGES), model: "best", system: texts(FIVE) }, { "anthropic-beta": "x" }), /cache_control/);
  assert.deepEqual(setup.tried(), ["b"]);
  assert.equal(setup.upstream.requests[0]!.headers["anthropic-beta"], undefined);
});

const FIVE = { type: "ephemeral" };
const HOUR = { type: "ephemeral", ttl: "1h" };
const texts = (...markers: (object | null)[]) => markers.map((marker, index) => ({ type: "text", text: `t${index}`, ...(marker ? { cache_control: marker } : {}) }));
const tool = (name: string, extra: object = {}) => ({ name, input_schema: { type: "object" }, ...extra });
const user = (...markers: (object | null)[]) => [{ role: "user", content: texts(...markers) }];
/** Gives a provider of the setup another model, and the Combo its new ID. */
const serve = (name: string, upstreamModel: string) => {
  const names = setup.combos.get(setup.combo.id).candidates.map(({ alias }) => alias!.replace("direct-", ""));
  setup.providers.setModels(setup.providerId(name), [{ upstreamModel, alias: `direct-${name}` }]);
  setup.combos.update(setup.combo.id, { candidates: names.map(setup.modelId) });
};
const OFFICIAL = "https://api.anthropic.com";
/** Gives the provider another address. No request leaves this machine: whatever is not for the local server goes to it as well, under the provider's name. */
const move = (t: TestContext, name: string, baseUrl: string) => {
  const { request } = Egress.prototype;
  const { origin } = setup.upstream;
  t.mock.method(Egress.prototype, "request", function (this: Egress, options: EgressRequest) {
    const { url } = options;
    return request.call(this, url.origin === origin ? options : { ...options, url: { ...url, origin, hostname: "127.0.0.1", href: `${origin}/${name}${new URL(url.href).pathname}` } });
  });
  setup.providers.update(setup.providerId(name), { baseUrl, apiKey: keyOf(name) });
};
/** Breaks every rule at once. */
const REFUSED = { max_tokens: 16, tools: [tool("f"), tool("g", { defer_loading: true, cache_control: FIVE })], messages: user(FIVE, FIVE, FIVE, FIVE, HOUR) };

test("cache markers that the Claude API refuses are never sent to it, whatever the model is called, forwarded or in the canonical form", async (t) => {
  const cases: [string, object, string][] = [
    ["a fifth breakpoint", { tools: [tool("f", { cache_control: FIVE })], system: texts(FIVE), messages: user(FIVE, FIVE, null, FIVE) }, "messages[0].content[3].cache_control"],
    ["the automatic one is the fifth", { cache_control: FIVE, system: texts(FIVE, FIVE), messages: user(FIVE, FIVE, null) }, "cache_control"],
    ["1h after 5m in one list", { messages: user(FIVE, HOUR) }, "messages[0].content[1].cache_control"],
    ["1h after 5m, in the order tools, system, messages", { messages: user(null), system: texts(HOUR), tools: [tool("f", { cache_control: { ...FIVE, ttl: "5m" } })] }, "system[0].cache_control"],
    ["an automatic 1h after 5m", { cache_control: HOUR, system: texts(FIVE), messages: user(null) }, "cache_control"],
    ["a tool that is loaded later", { tools: [tool("f"), tool("g", { defer_loading: true, cache_control: FIVE })], messages: user(null) }, "tools[1].cache_control"],
  ];
  await start([MESSAGES]);
  serve("a", "my-model");
  move(t, "a", OFFICIAL);
  const refused = async (model: string) => {
    for (const [name, extra, param] of cases) {
      const response = await setup.post(MESSAGES, { model, max_tokens: 16, ...extra });
      const { error } = (await response.json()) as any;
      assert.deepEqual([response.status, error?.type], [400, "invalid_request_error"], `${model}: ${name}`);
      assert.ok(error.message.startsWith(`"${param}" `), `${model}: ${name}: ${error.message}`);
      assert.deepEqual(setup.tried(), [], `${model}: ${name}`);
    }
  };
  await refused("direct-a");
  await refused("best");
  attach();
  await refused("best");
});

test("a marker that a rule adds counts like one of the client", async (t) => {
  const mark: ModifierRule = { ...keepRule, type: "test-cache", limit: ({ bytes, values }) => ({ bytes: bytes + 64, values: values + 4 }), transform: ({ body }) => ({ ...body, tools: [{ ...(body.tools as object[])[0], cache_control: FIVE }] }) };
  await start([MESSAGES], { rules: [mark] });
  serve("a", "my-model");
  move(t, "a", OFFICIAL);
  attach("test-cache");
  const ask = (...markers: (object | null)[]) => setup.ask(MESSAGES, { tools: [tool("f")], messages: user(...markers) }, { headers: session("s-cache") });
  assert.equal((await ask(FIVE, FIVE, FIVE)).status, 200);
  assert.equal((await ask(FIVE, FIVE, FIVE, FIVE)).status, 400);
  assert.equal((await ask(HOUR)).status, 400);
  assert.equal(setup.tried().length, 1);
});

test("valid cache markers, and those that the documentation leaves open, reach the Claude API as they are", async (t) => {
  const cases: Record<string, object> = {
    "four, 1h before 5m": { tools: [tool("f", { cache_control: HOUR }), tool("g", { defer_loading: true })], system: texts(HOUR), messages: user(FIVE, FIVE) },
    "three and the automatic one": { cache_control: FIVE, system: texts(HOUR, FIVE), messages: user(FIVE, null) },
    "the automatic one alone": { cache_control: HOUR, messages: [{ role: "user", content: "hi" }] },
    "the automatic one on a block that has the same already": { cache_control: FIVE, system: texts(FIVE, FIVE), messages: user(FIVE, FIVE) },
    "null is no marker": { cache_control: null, system: texts(FIVE, FIVE, FIVE, FIVE), messages: [{ role: "user", content: [{ type: "text", text: "x", cache_control: null }] }], tools: [tool("f", { defer_loading: true, cache_control: null })] },
    "names in the data of the client": { system: texts(FIVE, FIVE, FIVE, FIVE), tools: [tool("f", { input_schema: { type: "object", properties: { cache_control: { type: "object", properties: {} } } } })], messages: [{ role: "assistant", content: [{ type: "tool_use", id: "t", name: "f", input: { cache_control: FIVE } }] }, ...user(null)] },
    "inside a result": { system: texts(FIVE, FIVE, FIVE, FIVE), messages: [{ role: "assistant", content: [{ type: "tool_use", id: "t", name: "f", input: {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: texts(FIVE) }] }] },
  };
  await start([MESSAGES]);
  serve("a", "my-model");
  move(t, "a", OFFICIAL);
  for (const [name, extra] of Object.entries(cases)) {
    for (const model of ["direct-a", "best"]) {
      const text = JSON.stringify({ model, max_tokens: 16, ...extra });
      assert.equal(await send(MESSAGES, text), text.replace(`"${model}"`, '"my-model"'), `${model}: ${name}`);
    }
  }
  attach();
  for (const [name, extra] of Object.entries(cases)) assert.deepEqual(JSON.parse(await send(MESSAGES, { model: "best", max_tokens: 16, ...extra })), { model: "my-model", max_tokens: 16, ...extra }, name);
});

test("the marker rules of the Claude API skip only its candidates, and another provider gets what the client sent, also for a Claude model", async (t) => {
  await start([CHAT, MESSAGES, MESSAGES]);
  setup.replies.a = down;
  serve("b", "my-model");
  move(t, "b", OFFICIAL);
  serve("c", "anthropic/claude-sonnet-5.6");
  for (const profile of [false, true]) {
    if (profile) attach();
    setup.reset();
    assert.deepEqual(JSON.parse(await send(MESSAGES, { model: "best", ...REFUSED })), { model: "anthropic/claude-sonnet-5.6", ...REFUSED });
    assert.deepEqual(setup.tried(), ["a", "c"]);
  }
});

test("neither a Claude name nor a similar address puts a provider under the marker rules", async (t) => {
  for (const baseUrl of [null, "https://api.anthropic.com.example.net", "https://eu.api.anthropic.com", "https://api.anthropic.com:8443", "https://gateway.example.net/api.anthropic.com", "https://api.deepseek.com/anthropic"]) {
    await start([MESSAGES]);
    serve("a", "claude-opus-5-6");
    if (baseUrl !== null) move(t, "a", baseUrl);
    for (const model of ["direct-a", "best"]) {
      const text = JSON.stringify({ model, ...REFUSED });
      assert.equal(await send(MESSAGES, text), text.replace(`"${model}"`, '"claude-opus-5-6"'), `${baseUrl} ${model}`);
    }
    t.mock.restoreAll();
    await setup.stop();
  }
  setup = undefined as never;
});

test("the markers that this server adds for OpenAI clients are at most three of 5 minutes, and the same for every provider", async (t) => {
  await start([MESSAGES, MESSAGES]);
  serve("a", "my-model");
  move(t, "a", OFFICIAL);
  serve("b", "my-model");
  const definition = { name: "f", parameters: { type: "object", properties: {} } };
  const rounds = Array.from({ length: 6 }, (_, index) => `${index}`);
  const bodies: [Protocol, object][] = [
    [CHAT, {
      tools: [{ type: "function", function: definition }, { type: "function", function: { ...definition, name: "g" } }],
      messages: [{ role: "system", content: "s" }, { role: "developer", content: "d" }, ...rounds.flatMap((id) => [{ role: "user", content: "q" }, { role: "assistant", content: "a", tool_calls: [{ id, type: "function", function: { name: "f", arguments: "{}" } }] }, { role: "tool", tool_call_id: id, content: "r" }])],
    }],
    [RESPONSES, {
      tools: [{ type: "function", ...definition }, { type: "function", ...definition, name: "g" }], instructions: "s",
      input: [{ role: "developer", content: "d" }, ...rounds.flatMap((call_id) => [{ role: "user", content: "q" }, { role: "assistant", content: "a" }, { type: "function_call", call_id, name: "f", arguments: "{}" }, { type: "function_call_output", call_id, output: "r" }])],
    }],
  ];
  for (const [client, body] of bodies) {
    const official = await send(client, { model: "direct-a", max_tokens: client === CHAT ? 16 : undefined, ...body });
    assert.equal(setup.tried().at(-1), "a");
    assert.deepEqual(official.match(/"cache_control":\{[^}]*\}/g), Array(3).fill('"cache_control":{"type":"ephemeral"}'), client);
    assert.equal(await send(client, { model: "direct-b", max_tokens: client === CHAT ? 16 : undefined, ...body }), official);
    assert.equal(setup.tried().at(-1), "b");
  }
});

test("an answer in the client's own protocol is passed on whole, also after a request in the canonical form", async (t) => {
  await start([MESSAGES]);
  attach();
  const decoders = [t.mock.method(DIALECTS[MESSAGES], "decodeResult"), t.mock.method(DIALECTS[MESSAGES], "createDecoder")];
  // No other protocol has a place for any of these.
  const content = [
    { type: "thinking", thinking: "t", signature: "synthetic" }, { type: "server_tool_use", id: "s", name: "web_search", input: { q: 1 } },
    { type: "text", text: "x", citations: [{ type: "char_location", cited_text: "x", document_index: 0, document_title: null, start_char_index: 0, end_char_index: 1 }] }, { type: "vendor_block", x: { b: null, a: [] } },
  ];
  const body = { ...TOOL_ANSWER[MESSAGES].body, content, stop_reason: "end_turn", vendor_field: { b: null, a: [] } };
  setup.replies.a = json(body);
  assert.deepEqual(await (await setup.ask(MESSAGES)).json(), { ...body, model: "best" });
  const events: { type: string; [name: string]: unknown }[] = [
    { type: "message_start", message: { ...body, content: [], stop_reason: null } },
    ...content.flatMap((block, index) => [{ type: "content_block_start", index, content_block: block }, { type: "content_block_stop", index }]),
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 7 } }, { type: "message_stop" },
  ];
  setup.replies.a = sse(events.map(named));
  assert.equal(await (await setup.ask(MESSAGES, { stream: true })).text(), events.map(named).join("").replace('"real-model"', '"best"'));
  assert.deepEqual(decoders.map(({ mock }) => mock.callCount()), [0, 0], "such an answer never becomes a CoreResult");
});

test("account-bound input stays refused with a modifier as well, and thinking without a proof is left out", async () => {
  await start([MESSAGES]);
  attach();
  const ask = (...content: object[]) => setup.ask(MESSAGES, { messages: [{ role: "user", content: "hi" }, { role: "assistant", content }] });
  const response = await ask({ type: "compaction", content: "x", signature: "synthetic" });
  assert.equal(response.status, 400);
  assert.match(await response.text(), /provider account that issued it/);
  const blocks = [{ type: "thinking", thinking: "t", signature: "synthetic" }, { type: "redacted_thinking", data: "synthetic" }];
  // A turn of nothing else is none that the provider can get.
  for (const block of blocks) assert.equal((await ask(block)).status, 400);
  assert.deepEqual(setup.tried(), []);
  const text = { type: "text", text: "x" };
  assert.equal((await ask(...blocks, text)).status, 200);
  assert.deepEqual(setup.upstream.requests[0]!.body.messages[1].content, [text]);
});
