// Opaque parts of earlier answers in Combos. What counts is the body that the
// fake provider has recorded: it answers 200 to everything, so a success alone
// never shows that a part was allowed to be there.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import type http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Worker } from "node:worker_threads";
import { ContextAccess } from "../../server/context-access.ts";
import { AppError } from "../../server/errors.ts";
import type { ContextKeys } from "../../server/context-store.ts";
import { canonicalJson } from "../../server/inference/json.ts";
import { digestOf, lineOf } from "../../server/inference/opaque-parts.ts";
import type { ModifierRule } from "../../server/modifier-rules.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { keyOf, startCombo, type ComboSetup } from "../support/combo.ts";
import { configIn } from "../support/context.ts";
import { json, named, sse, TOOL_ANSWER } from "../support/fake-upstream.ts";
import { PROTOCOLS, ROUTES } from "../support/inference.ts";
import { startTing, type TestInstance } from "../support/ting.ts";

type Json = Record<string, any>;
const [CHAT, RESPONSES, MESSAGES] = PROTOCOLS as [Protocol, Protocol, Protocol];
const DOWN = json({ error: { type: "overloaded_error", message: "x" } }, 529);

let setup: ComboSetup;
let second: TestInstance | null;
/** Every thread for the context store, or for its cleanup, that was started since the test began. */
let threads: Worker[];
const watch = (worker: Worker) => void threads.push(worker);

beforeEach(() => {
  second = null;
  threads = [];
  process.on("worker", watch);
});
afterEach(async () => {
  process.off("worker", watch);
  await second?.stop();
  await setup?.stop();
});

const session = (id = "s"): Record<string, string> => ({ "x-ting-session-id": id });
const user = (content: unknown) => ({ role: "user", content });
const assistant = (content: unknown) => ({ role: "assistant", content });
const said = (text: string) => ({ type: "text", text });
/** Opaque strings. They have no structure, and nothing here checks them. */
const thought = (name: string) => ({ type: "thinking", thinking: `about ${name}`, signature: `synthetic-signature-${name}` });
const hidden = (name: string) => ({ type: "redacted_thinking", data: `synthetic-data-${name}` });
const call = (id: string) => ({ type: "tool_use", id, name: "f", input: { b: 1, a: 2 } });
const result = (id: string) => user([{ type: "tool_result", tool_use_id: id, content: "ok" }]);

const message = (content: Json[], extra: Json = {}) => ({ id: "msg_up", type: "message", role: "assistant", model: "real-model", content, stop_reason: content.at(-1)?.type === "tool_use" ? "tool_use" : "end_turn", stop_sequence: null, usage: { input_tokens: 5, output_tokens: 7 }, ...extra });
/** The same answer as events, with every text in two pieces. */
const messageEvents = (content: Json[], extra: Json = {}): Json[] => {
  const full = message(content, extra);
  const halves = (text: string) => [text.slice(0, 3), text.slice(3)];
  return [
    { type: "message_start", message: { ...full, content: [], stop_reason: null } },
    { type: "ping" },
    ...content.flatMap((block, index): Json[] => {
      const [empty, deltas] =
        block.type === "thinking" ? [{ ...block, thinking: "", signature: "" }, [...halves(block.thinking).map((thinking) => ({ type: "thinking_delta", thinking })), { type: "signature_delta", signature: block.signature }]]
        : block.type === "text" ? [{ ...block, text: "" }, halves(block.text).map((text) => ({ type: "text_delta", text }))]
        : block.type === "tool_use" ? [{ ...block, input: {} }, halves(JSON.stringify(block.input)).map((partial_json) => ({ type: "input_json_delta", partial_json }))]
        : [block, []];
      return [{ type: "content_block_start", index, content_block: empty }, ...deltas.map((delta) => ({ type: "content_block_delta", index, delta })), { type: "content_block_stop", index }];
    }),
    { type: "message_delta", delta: { stop_reason: full.stop_reason, stop_sequence: null }, usage: { output_tokens: 7 } },
    { type: "message_stop" },
  ];
};
const events = (list: Json[], options?: { end?: boolean }) => sse(list.map((event) => named(event as { type: string })), options);

const reasoning = (name: string) => ({ id: `rs_${name}`, type: "reasoning", summary: [], encrypted_content: `synthetic-encrypted-${name}` });
const output = (text: string) => ({ id: `msg_${text}`, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] });
const functionCall = (call_id: string) => ({ id: `fc_${call_id}`, type: "function_call", call_id, name: "f", arguments: '{"b":1}', status: "completed" });
const functionOutput = (call_id: string) => ({ type: "function_call_output", call_id, output: "ok" });
const response = (items: Json[], extra: Json = {}) => ({ id: "resp_up", object: "response", created_at: 1, status: "completed", model: "real-model", output: items, error: null, incomplete_details: null, usage: { input_tokens: 5, output_tokens: 7, total_tokens: 12 }, ...extra });
const responseEvents = (items: Json[], extra: Json = {}): Json[] => [
  { type: "response.created", response: response([], { status: "in_progress", usage: null }) },
  ...items.flatMap((item, output_index) => [{ type: "response.output_item.added", output_index, item: { ...item, ...(item.type === "reasoning" ? { encrypted_content: "" } : { status: "in_progress" }) } }, { type: "response.output_item.done", output_index, item }]),
  { type: "response.completed", response: response(items, extra) },
];

/** What a provider of this name got last. */
const received = (name = "a") => setup.upstream.requests.findLast(({ url }) => url.split("/")[1] === name)!.body as Json;
const contentAt = (index: number, name = "a") => received(name).messages[index].content as Json[];
const types = (blocks: Json[]) => blocks.map(({ type }) => type as string);
const anthropic = (messages: Json[], { headers = session(), extra = {} as Json, model = "best" } = {}) => setup.post(MESSAGES, { model, max_tokens: 4096, messages, ...extra }, { headers });
const responses = (input: unknown, { headers = session(), extra = {} as Json, model = "best" } = {}) => setup.post(RESPONSES, { model, input, ...extra }, { headers });
const ok = async (pending: Promise<Response>): Promise<Json> => {
  const reply = await pending;
  const text = await reply.text();
  assert.equal(reply.status, 200, text);
  return reply.headers.get("content-type")!.startsWith("application/json") ? JSON.parse(text) : { text };
};
const file = () => configIn(setup.ting.dataDir).context.path;
const rows = (): Json[] => {
  if (!existsSync(file())) return [];
  const db = new DatabaseSync(file(), { timeout: 5_000 });
  try {
    // The file can be there before its tables are.
    return db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'signature_sidecar'").get() ? db.prepare("SELECT * FROM signature_sidecar ORDER BY rowid").all() : [];
  } finally {
    db.close();
  }
};
const change = (sql: string) => {
  const db = new DatabaseSync(file(), { timeout: 5_000 });
  db.exec(sql);
  db.close();
};
/** Waits for the thread that stores. */
const stored = async (count: number) => {
  for (let i = 0; i < 500 && rows().length < count; i++) await delay(10);
  assert.equal(rows().length, count);
};
const leaks = () => JSON.stringify(setup.upstream.requests.map(({ body }) => body)).match(/synthetic-(?:signature|data|encrypted)-[\w-]+/g) ?? [];

/** Combo with these providers, whose first one has already given this answer to "hi" in the session "s". */
async function begun(answer: Json[], formats: Protocol[] = [MESSAGES], { streamed = false, options = {} as Parameters<typeof startCombo>[1] } = {}) {
  setup = await startCombo(formats, options);
  setup.replies.a = streamed ? events(messageEvents(answer)) : json(message(answer));
  await ok(anthropic([user("hi")], { extra: streamed ? { stream: true } : {} }));
  setup.replies.a = json(message([said("next")]));
}
async function begunResponses(answer: Json[], formats: Protocol[] = [RESPONSES], { extra = {} as Json, headers = session(), events: list = null as Json[] | null } = {}) {
  setup = await startCombo(formats);
  setup.replies.a = list ? events(list) : json(response(answer));
  await ok(responses([user("hi")], { headers, extra: { ...(list ? { stream: true } : {}), ...extra } }));
  setup.replies.a = json(response([output("next")]));
}

// --- The success path ---

test("a signed part returns to the very provider that issued it, whole or streamed, and is stored encrypted", async () => {
  for (const streamed of [false, true]) {
    const answer = [thought("one"), hidden("two"), said("Hello"), call("t1")];
    await begun(answer, [MESSAGES], { streamed });
    // Nothing waits for the thread: the next turn may come at once.
    const messages = [user("hi"), assistant(answer), result("t1")];
    await ok(anthropic(messages, { extra: streamed ? { stream: false } : {} }));
    if (streamed) assert.deepEqual(types(contentAt(1)), ["text", "tool_use"], "another kind of request, with another accept header, is another issuer");
    if (streamed) {
      setup.replies.a = events(messageEvents([said("next")]));
      await ok(anthropic(messages, { extra: { stream: true } }));
    }
    assert.deepEqual(received().messages, messages, `streamed: ${streamed}`);
    await stored(2);
    const [first, next] = rows() as [Json, Json];
    assert.deepEqual([first.block_position, next.block_position, first.rejected, next.rejected], [0, 1, 0, 0]);
    assert.notEqual(first.block_prefix_hash, next.block_prefix_hash);
    assert.equal(first.turn_hash, next.turn_hash);
    assert.deepEqual([first.combo_id, first.provider_id, first.upstream_model, first.protocol, first.issued_endpoint_url], [setup.combo.id, setup.providerId("a"), "real-a", MESSAGES, `${setup.upstream.origin}/a/v1/messages`]);
    const raw = [file(), `${file()}-wal`].filter(existsSync).map((path) => readFileSync(path, "latin1")).join("");
    assert.doesNotMatch(raw, /synthetic-signature|synthetic-data|about one|Hello/);
    await setup.stop();
  }
  setup = undefined as never;
});

test("a long session keeps every part, also with cache markers that move and keys in another order", async () => {
  setup = await startCombo([MESSAGES]);
  const system = [{ ...said("Rules"), cache_control: { type: "ephemeral" } }];
  const tools = [{ name: "f", input_schema: { type: "object", properties: {} } }];
  let messages: Json[] = [user([said("hi")])];
  const marked = () => messages.map((entry, index) => (index === messages.length - 1 && Array.isArray(entry.content) ? { ...entry, content: entry.content.map((block: Json) => ({ ...block, cache_control: { type: "ephemeral" } })) } : entry));
  for (let turn = 0; turn < 6; turn++) {
    const answer = [thought(`${turn}a`), said(`text ${turn}`), thought(`${turn}b`), call(`t${turn}`)];
    setup.replies.a = json(message(answer));
    const sent = marked();
    await ok(anthropic(sent, { extra: { system, tools } }));
    assert.deepEqual(received().messages, sent, `turn ${turn}`);
    const turned = answer.map((block) => Object.fromEntries(Object.entries(block).reverse()));
    messages = [...messages, assistant(turn % 2 ? turned : answer), user([{ type: "tool_result", tool_use_id: `t${turn}`, content: [said("ok")] }])];
  }
  assert.equal(leaks().length, 2 * (0 + 1 + 2 + 3 + 4 + 5));
});

test("a stored reasoning item returns to its issuer, whole or streamed, and whether or not the last event repeats the items", async () => {
  const answer = [reasoning("one"), output("Hello"), reasoning("two"), functionCall("c1")];
  for (const list of [null, responseEvents(answer), responseEvents(answer, { output: [] })]) {
    await begunResponses(answer, [RESPONSES], { events: list });
    const input = [user("hi"), ...answer, functionOutput("c1")];
    if (list) setup.replies.a = events(responseEvents([output("next")]));
    await ok(responses(input, { extra: list ? { stream: true } : {} }));
    assert.deepEqual(received().input, input);
    await stored(2);
    assert.deepEqual(rows().map(({ block_position }) => block_position), [1, 3], "the places in the whole input");
    await setup.stop();
  }
  setup = undefined as never;
});

test("a session with a context modifier has the same proof in the canonical form, for the body that the rule has made", async () => {
  const rule: ModifierRule = {
    type: "test-system", version: 1, description: "Only for tests.",
    validate: (options) => (typeof options.text === "string" ? { text: options.text } : assert.fail()),
    limit: ({ bytes, values }) => ({ bytes: bytes + 64, values: values + 4 }),
    transform: ({ body }, { text }) => ({ ...body, system: text }),
  };
  setup = await startCombo([MESSAGES], { rules: [rule] });
  const { id } = setup.modifiers.create({ name: "P", rules: [{ type: "test-system", version: 1, options: { text: "one" } }] });
  setup.combos.update(setup.combo.id, { profileId: id });
  const answer = [thought("one"), said("Hello")];
  const tools = [{ name: "ping", input_schema: { type: "object", properties: {} } }];
  setup.replies.a = json(message(answer));
  await ok(anthropic([user("hi")], { extra: { tools } }));
  const messages = [user("hi"), assistant(answer), user("more")];
  await ok(anthropic(messages, { extra: { tools } }));
  assert.deepEqual([received().messages, received().system], [messages, "one"]);
  // The prompt of another revision is another prefix, although the client has sent the same.
  setup.modifiers.update(id, { rules: [{ type: "test-system", version: 1, options: { text: "two" } }] });
  await ok(anthropic([user("hi")], { headers: session("later"), extra: { tools } }));
  setup.ting.db.exec("UPDATE session_bindings SET revision = 2");
  await ok(anthropic(messages, { extra: { tools } }));
  assert.deepEqual([contentAt(1), received().system], [[said("Hello")], "two"]);
});

// --- What is not proven is not sent ---

test("whatever the client claims without proof is left out, although the provider would accept it", async () => {
  await begun([thought("one"), said("Hello")]);
  const next = async (content: Json[], expected: Json[]) => {
    await ok(anthropic([user("hi"), assistant(content), user("more")]));
    assert.deepEqual(contentAt(1), expected);
  };
  const [real, text] = [thought("one"), said("Hello")];
  await next([real, text], [real, text]);
  await next([{ ...real, signature: "synthetic-signature-forged" }, text], [text]);
  await next([{ ...real, thinking: "something else" }, text], [text]);
  await next([{ ...real, vendor: 1 }, text], [text]);
  await next([hidden("one"), text], [text]);
  await next([text, real], [text]);
  await next([real, real, text], [real, text]);
  await next([real, said("Changed")], [said("Changed")]);
  await next([real, text, said("added")], [text, said("added")]);
  // The whole prompt before the part counts.
  for (const [messages, extra, at] of [
    [[user("hello"), assistant([real, text]), user("more")], {}, 1],
    [[user("hi"), assistant([real, text]), user("more")], { system: "new" }, 1],
    [[user("hi"), assistant([real, text]), user("more")], { tools: [{ name: "g", input_schema: { type: "object" } }] }, 1],
    [[user("hi"), assistant("x"), user("hi"), assistant([real, text]), user("more")], {}, 3],
  ] as [Json[], Json, number][]) {
    await ok(anthropic(messages, { extra }));
    assert.deepEqual(contentAt(at), [text]);
  }
  await next([real, text], [real, text]);
});

test("in a turn of several parts, a change invalidates what comes after it, and nothing before it", async () => {
  const answer = [thought("0"), said("text 0"), thought("1"), call("t1")];
  await begun(answer);
  const turn = async (content: Json[]) => {
    await ok(anthropic([user("hi"), assistant(content), result(content.find(({ type }) => type === "tool_use")?.id ?? "t1")]));
    return contentAt(1);
  };
  const [t0, text, t1, tool] = answer as Json[] as [Json, Json, Json, Json];
  assert.deepEqual(await turn(answer), answer);
  assert.deepEqual(await turn([t0, said("changed"), t1, tool]), [t0, said("changed"), tool]);
  assert.deepEqual(await turn([t1, text, t0, tool]), [text, tool], "in another order neither is where it was");
  assert.deepEqual(await turn([t0, text, tool, t1]), [t0, text, tool]);
  assert.deepEqual(await turn([t0, text, t1, call("t2")]), [text, call("t2")], "another ID is another turn");
  assert.deepEqual(await turn([t0, text, t1, { ...tool, input: { b: 2 } }]), [t0, text, t1, { ...tool, input: { b: 2 } }], "after both parts");
});

test("a message of which nothing is left is not sent, and costs the turn beside it nothing", async () => {
  const answer = [thought("one"), said("Hello")];
  await begun(answer);
  await ok(anthropic([user("hi"), assistant([thought("forged")]), assistant(answer), user("more")]));
  assert.deepEqual(received().messages, [user("hi"), assistant(answer), user("more")]);
});

test("without a recognized session nothing is looked up, stored or sent", async () => {
  setup = await startCombo([MESSAGES]);
  const answer = [thought("one"), said("Hello")];
  setup.replies.a = json(message(answer));
  const before = threads.length;
  for (const headers of [{}, { "x-claude-code-session-id": "a", "x-session-affinity": "b" }] as Record<string, string>[]) {
    await ok(anthropic([user("hi")], { headers }));
    await ok(anthropic([user("hi"), assistant(answer), user("more")], { headers }));
    assert.deepEqual(contentAt(1), [said("Hello")]);
    await ok(anthropic([user("hi"), assistant([said("Hello")]), user("more")], { headers }));
    assert.deepEqual(contentAt(1), [said("Hello")], "nothing is put back either");
  }
  assert.deepEqual([existsSync(file()), threads.length], [false, before]);
});

test("another session, Combo or API key has no share in what was issued", async () => {
  await begun([thought("one"), said("Hello")]);
  const { id } = setup.combos.create({ alias: "other", candidates: [setup.modelId("a")] });
  assert.ok(id);
  const { secret } = setup.keys.create("another");
  const full = [user("hi"), assistant([thought("one"), said("Hello")]), user("more")];
  const without = [user("hi"), assistant([said("Hello")]), user("more")];
  for (const [name, options] of Object.entries({ session: { headers: session("other") }, combo: { model: "other" }, key: { headers: { ...session(), authorization: `Bearer ${secret}` } } })) {
    for (const messages of [full, without]) {
      await ok(anthropic(messages, options));
      assert.deepEqual(contentAt(1), [said("Hello")], name);
    }
  }
  await ok(anthropic(full));
  assert.deepEqual(received().messages, full);
});

test("another address, key, header, model or connection of the same provider has no share in it either", async () => {
  await begun([thought("one"), said("Hello")]);
  const id = setup.providerId("a");
  const full = [user("hi"), assistant([thought("one"), said("Hello")]), user("more")];
  const without = [user("hi"), assistant([said("Hello")]), user("more")];
  const connection = setup.providers.get(id).connections[0]!.id;
  const base = `${setup.upstream.origin}/a`;
  const steps: [string, () => void, () => void][] = [
    ["path", () => setup.providers.update(id, { baseUrl: `${base}/tenant-b` }), () => setup.providers.update(id, { baseUrl: base })],
    ["key", () => setup.providers.updateConnection(id, connection, { apiKey: "sk-synthetic-rotated" }), () => setup.providers.updateConnection(id, connection, { apiKey: keyOf("a") })],
    ["header", () => setup.providers.update(id, { headers: [{ name: "x-tenant", mode: "override", value: "b" }] }), () => setup.providers.update(id, { headers: [] })],
  ];
  for (const [name, apply, undo] of steps) {
    apply();
    for (const messages of [full, without]) {
      await ok(anthropic(messages));
      assert.deepEqual(contentAt(1), [said("Hello")], name);
    }
    undo();
    await ok(anthropic(full));
    assert.deepEqual(received().messages, full, `${name}: the first issuer again`);
  }
  await ok(anthropic(full, { headers: { ...session(), "anthropic-beta": "synthetic" } }));
  assert.deepEqual(contentAt(1), [said("Hello")], "a header of the client");
  // Two connections take turns, also with the same key.
  setup.providers.addConnection(id, { name: "second", apiKey: keyOf("a") });
  setup.providers.update(id, { roundRobin: true });
  const seen = [];
  for (let i = 0; i < 4; i++) {
    await ok(anthropic(full));
    seen.push(contentAt(1).length);
  }
  assert.deepEqual([...seen].sort(), [1, 1, 2, 2]);
  assert.notEqual(seen[0], seen[1]);
  setup.providers.update(id, { roundRobin: false });
  setup.providers.setModels(id, [{ upstreamModel: "another-model", alias: "direct-a" }]);
  setup.combos.update(setup.combo.id, { candidates: [setup.modelId("a")] });
  await ok(anthropic(full));
  assert.deepEqual([received().model, contentAt(1)], ["another-model", [said("Hello")]]);
});

test("an entry that is gone, or has another digest, proves nothing", async () => {
  await begun([thought("one"), said("Hello")]);
  await stored(1);
  const full = [user("hi"), assistant([thought("one"), said("Hello")]), user("more")];
  for (const sql of [`UPDATE signature_sidecar SET blob_digest = '${"0".repeat(64)}'`, "DELETE FROM signature_sidecar"]) {
    change(sql);
    for (const messages of [full, [full[0]!, assistant([said("Hello")]), full[2]!]]) {
      await ok(anthropic(messages));
      assert.deepEqual(contentAt(1), [said("Hello")], sql);
    }
  }
});

test("a store that is damaged, locked out or too busy costs the parts and never the request", async (t) => {
  t.mock.method(console, "error", () => undefined);
  await begun([thought("one"), said("Hello")]);
  await stored(1);
  const full = [user("hi"), assistant([thought("one"), said("Hello")]), user("more")];
  for (const code of ["context_busy", "context_timeout", "context_unavailable"]) {
    const failing = t.mock.method(ContextAccess.prototype, "issuedWithin", () => Promise.reject(new AppError(503, code, "x")));
    await ok(anthropic(full));
    assert.deepEqual(contentAt(1), [said("Hello")], code);
    failing.mock.restore();
  }
  t.mock.method(ContextAccess.prototype, "put", () => Promise.reject(new AppError(503, "context_busy", "x")));
  setup.replies.a = json(message([thought("lost"), said("x")]));
  await ok(anthropic(full));
  assert.deepEqual(received().messages, full, "reading works again");
  await stored(1);
});

test("without room in the shared allowance, a part is left out and the request goes on", async () => {
  // Room for the requests themselves, but not for the look into the store.
  await begun([thought("one"), said("Hello")], [MESSAGES], { options: { limits: { maxWorkBytes: 1_000_000 } } });
  await stored(1);
  await ok(anthropic([user("hi"), assistant([thought("one"), said("Hello")]), user("more")]));
  assert.deepEqual(contentAt(1), [said("Hello")]);
});

test("whatever was reserved is given back, however a request ends", async () => {
  // Room for one look into the store at a time.
  const answer = [thought("one"), said("Hello")];
  await begun(answer, [MESSAGES], { options: { limits: { maxWorkBytes: 3_000_000 } } });
  const full = [user("hi"), assistant(answer), user("more")];
  const lost = [user("hi"), assistant([said("Hello")]), user("more")];
  const list = messageEvents(answer);
  const hanging: ComboSetup["replies"][string] = (res) => void res.writeHead(200, { "content-type": "text/event-stream" }).write(list.slice(0, 5).map((event) => named(event as { type: string })).join(""));
  const endings: [ComboSetup["replies"][string], Json][] = [
    [json(message(answer)), {}], [json({ error: { type: "invalid_request_error", message: "x" } }, 400), {}], [DOWN, {}], [json("no JSON"), {}], [events(list), { stream: true }], [events(list.slice(0, -2)), { stream: true }], [hanging, { stream: true }],
  ];
  for (let round = 0; round < 3; round++) {
    for (const [reply, extra] of endings) {
      setup.replies.a = reply;
      const leaving = new AbortController();
      const reading = await setup.post(MESSAGES, { model: "best", max_tokens: 9, messages: lost, ...extra }, { headers: session(), signal: leaving.signal });
      if (reply === hanging) {
        await reading.body!.getReader().read();
        leaving.abort();
        await delay(50);
      } else {
        await reading.text();
      }
    }
    setup.replies.a = json(message([said("next")]));
    await ok(anthropic(full));
    assert.deepEqual(received().messages, full, `round ${round}`);
  }
});

// --- Which answers count ---

test("only a complete and unambiguous answer proves its parts", async () => {
  const answer = [thought("one"), said("Hello")];
  const full = messageEvents(answer);
  /** Changes events of one type, for one block if an index is given. */
  const replace = (type: string, change: (event: Json) => Json[], index?: number) => full.flatMap((event) => (event.type === type && (index === undefined || event.index === index) ? change(event) : [event]));
  const add = (at: number, ...list: Json[]) => full.toSpliced(at, 0, ...list);
  const transformed = { input_transformations: [{ type: "synthetic" }] };
  const whole: Record<string, Json> = {
    "": message(answer),
    "cut off by the limit": message(answer, { stop_reason: "max_tokens" }),
    "paused": message(answer, { stop_reason: "pause_turn" }),
    "a reason that is not known here": message(answer, { stop_reason: "vendor_reason" }),
    "a kind of block that is not known here": message([...answer, { type: "vendor_block", x: 1 }]),
    "thinking without a signature beside it": message([{ type: "thinking", thinking: "x", signature: "" }, ...answer]),
    "input that the provider has changed": message(answer, transformed),
  };
  const streamed: Record<string, Json[]> = {
    "": full,
    "broken off": full.slice(0, -2),
    "an error at the end": [...full.slice(0, -1), { type: "error", error: { type: "overloaded_error", message: "x" } }],
    "cut off": replace("message_delta", (event) => [{ ...event, delta: { stop_reason: "max_tokens" } }]),
    "an unknown event": add(3, { type: "vendor_event" }),
    "an unknown delta": replace("content_block_stop", (event) => [{ type: "content_block_delta", index: 1, delta: { type: "vendor_delta" } }, event], 1),
    "a delta of another kind of block": replace("content_block_stop", (event) => [{ type: "content_block_delta", index: 1, delta: { type: "thinking_delta", thinking: "x" } }, event], 1),
    "a block that is missing": full.map((event) => (event.index === 1 ? { ...event, index: 2 } : event)),
    "two signatures": full.flatMap((event) => (event.delta?.type === "signature_delta" ? [event, event] : [event])),
    "content in the opening event": replace("message_start", (event) => [{ ...event, message: { ...event.message, content: [said("x")] } }]),
    "input that the provider has changed": replace("message_delta", (event) => [{ ...event, ...transformed }]),
    "the same, said at the beginning": replace("message_start", (event) => [{ ...event, message: { ...event.message, ...transformed } }]),
  };
  const cases = [...Object.entries(whole).map(([name, body]) => ({ name, reply: json(body), next: json(message([said("next")])), extra: {} })), ...Object.entries(streamed).map(([name, list]) => ({ name, reply: events(list), next: events(messageEvents([said("next")])), extra: { stream: true } }))];
  for (const { name, reply, next, extra } of cases) {
    setup = await startCombo([MESSAGES]);
    setup.replies.a = reply;
    await (await anthropic([user("hi")], { extra })).text().catch(() => undefined);
    setup.replies.a = next;
    await ok(anthropic([user("hi"), assistant(answer), user("more")], { extra }));
    // The empty name is the answer without any defect: the others differ from it in one thing only.
    assert.deepEqual([contentAt(1), rows().length], name === "" ? [answer, 1] : [[said("Hello")], 0], `${JSON.stringify(extra)} ${name}`);
    await setup.stop();
  }
  setup = undefined as never;
});

test("items of a stream that are missing, unfinished, out of order or contradicted at the end prove nothing", async () => {
  const answer = [reasoning("one"), output("Hello")];
  const full = responseEvents(answer);
  const cases: Record<string, Json[]> = {
    "": full,
    "incomplete": [...full.slice(0, -1), { type: "response.incomplete", response: response(answer, { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }) }],
    "failed": [...full.slice(0, -1), { type: "response.failed", response: response([], { status: "failed", error: { code: "server_error", message: "x" } }) }],
    "contradicted": [...full.slice(0, -1), { type: "response.completed", response: response([reasoning("one"), output("Other")]) }],
    "never finished": responseEvents(answer, { output: [] }).filter((event) => !(event.type === "response.output_item.done" && event.output_index === 1)),
    "out of order": [full[0]!, full[3]!, full[4]!, full[1]!, full[2]!, full.at(-1)!],
    "an unknown kind": responseEvents([...answer, { type: "vendor_item", x: 1 }]),
    "an unfinished item": responseEvents([reasoning("one"), { ...output("Hello"), status: "incomplete" }]),
  };
  for (const [name, list] of Object.entries(cases)) {
    setup = await startCombo([RESPONSES]);
    setup.replies.a = events(list);
    await (await responses([user("hi")], { extra: { stream: true } })).text().catch(() => undefined);
    setup.replies.a = events(responseEvents([output("next")]));
    await ok(responses([user("hi"), ...answer, user("more")], { extra: { stream: true } }));
    assert.deepEqual([received().input.slice(1, -1), rows().length], name === "" ? [answer, 1] : [[output("Hello")], 0], name);
    await setup.stop();
  }
  setup = undefined as never;
});

test("an answer that its client has abandoned, or that continues a turn of the client, proves nothing", async () => {
  setup = await startCombo([MESSAGES]);
  const answer = [thought("one"), said("Hello")];
  const list = messageEvents(answer);
  let resume = () => {};
  setup.replies.a = (res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of list.slice(0, 5)) res.write(named(event as { type: string }));
    resume = () => res.end(list.slice(5).map((event) => named(event as { type: string })).join(""));
  };
  const leaving = new AbortController();
  const abandoned = await setup.post(MESSAGES, { model: "best", max_tokens: 9, stream: true, messages: [user("hi")] }, { headers: session(), signal: leaving.signal });
  await abandoned.body!.getReader().read();
  leaving.abort();
  await delay(50);
  resume();
  setup.replies.a = json(message(answer));
  await ok(anthropic([user("hi"), assistant([said("Sure:")])]));
  await delay(100);
  assert.deepEqual(rows(), []);
});

test("two answers to the same prompt at the same time never lend each other a part", async () => {
  setup = await startCombo([MESSAGES]);
  let count = 0;
  const waiting: http.ServerResponse[] = [];
  setup.replies.a = (res, request) => {
    if (request.body.messages.length > 1) return json(message([said("next")]))(res, request);
    waiting.push(res);
    // In the opposite order.
    if (waiting.length === 2) for (const open of waiting.reverse()) json(message([thought(`${++count}`), said(`text ${count}`)]))(open, request);
  };
  const answers = (await Promise.all([ok(anthropic([user("hi")])), ok(anthropic([user("hi")]))])).map(({ content }) => content as Json[]);
  for (const content of answers) {
    await ok(anthropic([user("hi"), assistant(content), user("more")]));
    assert.deepEqual(contentAt(1), content);
    await ok(anthropic([user("hi"), assistant(content.slice(1)), user("more")]));
    assert.deepEqual(contentAt(1), content, "put back into its own turn");
  }
  const mixed = [answers[0]![0]!, answers[1]![1]!];
  await ok(anthropic([user("hi"), assistant(mixed), user("more")]));
  assert.deepEqual(contentAt(1), [mixed[1]]);
});

test("a turn whose call IDs were used before gets nothing of the other one put back", async () => {
  await begun([thought("one"), said("first"), call("call_0")]);
  setup.replies.a = json(message([thought("two"), said("second"), call("call_0")]));
  await ok(anthropic([user("hi")]));
  await stored(1);
  await ok(anthropic([user("hi"), assistant([said("first"), call("call_0")]), result("call_0")]));
  assert.deepEqual(contentAt(1), [said("first"), call("call_0")]);
  await ok(anthropic([user("hi"), assistant([thought("one"), said("first"), call("call_0")]), result("call_0")]));
  assert.deepEqual(contentAt(1), [said("first"), call("call_0")], "its own entry was replaced");
  await ok(anthropic([user("hi"), assistant([said("second"), call("call_0")]), result("call_0")]));
  assert.deepEqual(contentAt(1), [thought("two"), said("second"), call("call_0")]);
});

// --- The readable columns of the store prove nothing ---

/** The same server after a restart, which knows only what is in its files. */
const restarted = async () => {
  await second?.stop();
  second = await startTing({ dataDir: setup.ting.dataDir, bootstrapped: false, privateUpstreams: new Set([setup.upstream.origin]) });
  const { origin } = second;
  return (messages: Json[]) => ok(fetch(origin + ROUTES[MESSAGES], { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${setup.secret}`, "anthropic-version": "2023-06-01", ...session() }, body: JSON.stringify({ model: "best", max_tokens: 4096, messages }) }));
};
/** Other bytes in the place of the authentication tag. Nothing that is listed changes. */
const UNREADABLE = "UPDATE signature_sidecar SET payload_enc = CAST(substr(payload_enc, 1, 21) || zeroblob(16) || substr(payload_enc, 38) AS BLOB)";

test("an entry that cannot be authenticated proves nothing, not even the very part that it lists", async () => {
  const answer = [thought("one"), said("Hello")];
  const listed = () => rows().map(({ blob_digest, rejected, turn_hash, block_prefix_hash, block_position }) => ({ blob_digest, rejected, turn_hash, block_prefix_hash, block_position }));
  for (const [name, sql] of Object.entries({ "an unreadable payload": UNREADABLE, "another expiry": "UPDATE signature_sidecar SET expires_at = expires_at + 1" })) {
    await begun(answer);
    await stored(1);
    const messages = [user("hi"), assistant(answer), user("more")];
    await ok(anthropic(messages));
    assert.deepEqual(received().messages, messages, "the healthy entry does");
    const before = listed();
    change(sql);
    assert.deepEqual(listed(), before);
    for (const content of [answer, [said("Hello")]]) {
      await ok(anthropic([user("hi"), assistant(content), user("more")]));
      assert.deepEqual(contentAt(1), [said("Hello")], name);
    }
    await setup.stop();
  }
  setup = undefined as never;
});

test("an unreadable entry costs its own part and what follows, and none before it", async () => {
  const answer = [thought("0"), said("text 0"), thought("1"), call("t1")];
  await begun(answer);
  await stored(2);
  change(`${UNREADABLE} WHERE block_position = 2`);
  for (const content of [answer, answer.filter(({ type }) => type !== "thinking")]) {
    await ok(anthropic([user("hi"), assistant(content), result("t1")]));
    assert.deepEqual(contentAt(1), [thought("0"), said("text 0"), call("t1")]);
  }
});

test("a digest that was changed in the index proves neither the part that it names now nor the original", async () => {
  const [real, other, text] = [thought("one"), { ...thought("one"), signature: "synthetic-signature-other" }, said("Hello")];
  await begun([real, text]);
  await stored(1);
  change(`UPDATE signature_sidecar SET blob_digest = '${digestOf(lineOf("anthropic-messages", other))}'`);
  for (const content of [[other, text], [real, text], [text]]) {
    await ok(anthropic([user("hi"), assistant(content), user("more")]));
    assert.deepEqual(contentAt(1), [text]);
  }
});

test("a rejection holds after a restart, also if its mark in the index is taken back and the part is issued again", async () => {
  const answer = [thought("one"), said("Hello")];
  const messages = [user("hi"), assistant(answer), user("more")];
  for (const isTakenBack of [false, true]) {
    await begun(answer);
    await stored(1);
    setup.replies.a = json({ type: "error", error: { type: "invalid_request_error", code: "invalid_signature", message: "x" } }, 400);
    assert.equal((await anthropic(messages)).status, 400);
    assert.deepEqual(received().messages, messages);
    for (let i = 0; i < 500 && rows()[0]!.rejected === 0; i++) await delay(10);
    assert.equal(rows()[0]!.rejected, 1);
    if (isTakenBack) change("UPDATE signature_sidecar SET rejected = 0");
    const ask = await restarted();
    for (const reply of [message([said("next")]), message(answer), message([said("next")])]) {
      setup.replies.a = json(reply);
      if (reply.content.length > 1) {
        await ask([user("hi")]);
        continue;
      }
      for (const content of [answer, [said("Hello")]]) {
        await ask([user("hi"), assistant(content), user("more")]);
        assert.deepEqual(contentAt(1), [said("Hello")], `taken back: ${isTakenBack}`);
      }
    }
    await second!.stop();
    second = null;
    await setup.stop();
  }
  setup = undefined as never;
});

test("an entry that disappears after it was listed proves nothing", async (t: TestContext) => {
  const answer = [thought("one"), said("Hello")];
  await begun(answer);
  await stored(1);
  const { issuedWithin } = ContextAccess.prototype;
  t.mock.method(ContextAccess.prototype, "issuedWithin", async function (this: ContextAccess, ...args: Parameters<typeof issuedWithin>) {
    const list = await issuedWithin.apply(this, args);
    assert.equal(list?.entries.length, 1);
    change("DELETE FROM signature_sidecar");
    return list;
  });
  await ok(anthropic([user("hi"), assistant(answer), user("more")]));
  assert.deepEqual(contentAt(1), [said("Hello")]);
});

// --- Fallback and return ---

test("A, B, A: another provider never gets the parts, and the issuer gets them back in their places", async () => {
  for (const format of [CHAT, MESSAGES, RESPONSES]) {
    const answer = [thought("0"), said("text 0"), thought("1"), call("t1")];
    await begun(answer, [MESSAGES, format]);
    const visible = answer.filter(({ type }) => type !== "thinking");
    setup.replies.a = DOWN;
    setup.replies.b = json(format === MESSAGES ? message([said("From B")]) : TOOL_ANSWER[format].body);
    setup.reset();
    await ok(anthropic([user("hi"), assistant(answer), result("t1")]));
    assert.deepEqual(setup.tried(), ["a", "b"]);
    assert.doesNotMatch(JSON.stringify(received("b")), /synthetic-signature|about [01]/, format);
    if (format === MESSAGES) assert.deepEqual(contentAt(1, "b"), visible);
    setup.replies.a = json(message([said("next")]));
    const later = [result("t1"), assistant([said("From B")]), user("more")];
    // A client that has kept the parts, and one that has lost them on the way.
    for (const content of [answer, visible, answer.slice(1), answer.map((block) => (block.type === "thinking" ? { ...block, signature: "" } : block))]) {
      await ok(anthropic([user("hi"), assistant(content), ...later]));
      assert.deepEqual(received().messages, [user("hi"), assistant(answer), ...later], format);
    }
    await setup.stop();
  }
  setup = undefined as never;
});

test("nothing is put back where a part was refused, thinking is off, or the turn is not the original", async () => {
  const answer = [thought("0"), said("text 0"), thought("1"), call("t1")];
  await begun(answer);
  const visible = answer.filter(({ type }) => type !== "thinking");
  const turn = async (content: Json[], extra: Json = {}) => {
    await ok(anthropic([user("hi"), assistant(content), result("t1")], { extra }));
    return contentAt(1);
  };
  assert.deepEqual(await turn(visible, { thinking: { type: "adaptive" } }), answer);
  assert.deepEqual(await turn(visible, { thinking: { type: "disabled" } }), visible);
  assert.deepEqual(await turn([thought("forged"), ...visible]), visible);
  assert.deepEqual(await turn([said("changed"), call("t1")]), [said("changed"), call("t1")]);
});

test("what is stored survives a restart, and a damaged payload is not put back", async () => {
  const answer = [thought("one"), said("Hello")];
  await begun(answer);
  await stored(1);
  second = await startTing({ dataDir: setup.ting.dataDir, bootstrapped: false, privateUpstreams: new Set([setup.upstream.origin]) });
  const ask = async (content: Json[]) => {
    const reply = await fetch(second!.origin + ROUTES[MESSAGES], { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${setup.secret}`, "anthropic-version": "2023-06-01", ...session() }, body: JSON.stringify({ model: "best", max_tokens: 4096, messages: [user("hi"), assistant(content), user("more")] }) });
    assert.equal(reply.status, 200, await reply.text());
    return contentAt(1);
  };
  assert.deepEqual(await ask(answer), answer);
  assert.deepEqual(await ask([said("Hello")]), answer);
  change("UPDATE signature_sidecar SET payload_enc = CAST(substr(payload_enc, 1, length(payload_enc) - 1) || x'00' AS BLOB)");
  assert.deepEqual(await ask([said("Hello")]), [said("Hello")]);
});

test("manual thinking in a running tool loop: proven parts go on, lost ones come back, unproven ones skip the provider", async () => {
  const answer = [thought("one"), call("t1")];
  const extra = { thinking: { type: "enabled", budget_tokens: 2048 }, tools: [{ name: "f", input_schema: { type: "object" } }] };
  setup = await startCombo([MESSAGES, CHAT]);
  setup.replies.a = json(message(answer));
  setup.replies.b = json(TOOL_ANSWER[CHAT].body);
  await ok(anthropic([user("hi")], { extra }));
  setup.replies.a = json(message([said("next")]));
  const tried = async (content: Json[], headers = session()) => {
    setup.reset();
    await ok(anthropic([user("hi"), assistant(content), result("t1")], { extra, headers }));
    return setup.tried();
  };
  assert.deepEqual(await tried(answer), ["a"]);
  assert.deepEqual(contentAt(1), answer);
  assert.deepEqual(await tried([call("t1")]), ["a"]);
  assert.deepEqual(contentAt(1), answer);
  assert.deepEqual(await tried([thought("forged"), call("t1")]), ["b"]);
  assert.deepEqual(await tried(answer, session("other")), ["b"]);
  // A turn that has nothing else is no turn without it.
  setup.reset();
  await ok(anthropic([user("hi"), assistant([thought("forged")]), user("more")]));
  assert.deepEqual(setup.tried(), ["b"]);
  setup.combos.update(setup.combo.id, { candidates: [setup.modelId("a")] });
  setup.reset();
  assert.equal((await anthropic([user("hi"), assistant([thought("forged")]), user("more")])).status, 400);
  assert.deepEqual(setup.tried(), []);
});

test("another protocol, and another provider of the same one, get a Responses conversation without the encrypted items", async () => {
  const encrypted = reasoning("one");
  const answer = [{ ...encrypted, status: "completed" }, output("Hello"), functionCall("c1")];
  const replayed = [encrypted, ...answer.slice(1)];
  for (const format of [CHAT, MESSAGES, RESPONSES]) {
    await begunResponses(answer, [RESPONSES, format]);
    setup.replies.a = DOWN;
    setup.replies.b = json(TOOL_ANSWER[format].body);
    setup.reset();
    await ok(responses([user("hi"), ...replayed, functionOutput("c1")]));
    assert.deepEqual(setup.tried(), ["a", "b"], format);
    assert.doesNotMatch(JSON.stringify(received("b")), /synthetic-encrypted|rs_one/, format);
    setup.replies.a = json(response([output("next")]));
    for (const [items, expected] of [[replayed, replayed], [answer.slice(1), answer]] as const) {
      await ok(responses([user("hi"), ...items, functionOutput("c1")]));
      assert.deepEqual(received().input, [user("hi"), ...expected, functionOutput("c1")], format);
    }
    await setup.stop();
  }
  setup = undefined as never;
});

test("a v2 Responses sidecar opens after restart but cannot admit or restore a part", async () => {
  const prompt = user("hi");
  const part = reasoning("old");
  const tool = functionCall("c1");
  await begunResponses([part, tool]);
  await stored(1);
  // Reuse the actual issuer scope, but seal the entry with the previous prefix rules.
  const old = rows()[0]! as ContextKeys["signature_sidecar"];
  const prefix = canonicalJson(["ting-prefix-v2", "openai-responses", {}, true]);
  const key = { ...old, block_prefix_hash: digestOf(`${prefix}\n${canonicalJson(prompt)}\n`) };
  const payload = Buffer.from(JSON.stringify({ content: digestOf(`${canonicalJson(tool)}\n`), part }));
  const fields = { blob_digest: digestOf(canonicalJson(part)), rejected: 0 as const };
  change("DELETE FROM signature_sidecar");
  const context = new ContextAccess(configIn(setup.ting.dataDir), { readMs: 10_000 });
  try {
    const request = { store: undefined };
    assert.equal(await context.put("signature_sidecar", key, fields, payload, request), true);
    assert.deepEqual(await context.peek("signature_sidecar", key, request), { fields, payload });
  } finally {
    await context.close();
  }

  await restarted();
  const without = [prompt, tool, functionOutput("c1")];
  const withPart = [prompt, part, tool, functionOutput("c1")];
  const ask = (input: Json[]) => ok(fetch(second!.origin + ROUTES[RESPONSES], {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${setup.secret}`, ...session() },
    body: JSON.stringify({ model: "best", input }),
  }));
  for (const input of [withPart, without]) {
    await ask(input);
    assert.deepEqual(received().input, without);
  }
  assert.deepEqual(rows().map(({ block_prefix_hash }) => block_prefix_hash), [key.block_prefix_hash], "the old row is left for normal cleanup");

  setup.replies.a = json(response([part, tool]));
  await ask([prompt]);
  await stored(2);
  setup.replies.a = json(response([output("next")]));
  await ask(withPart);
  assert.deepEqual(received().input, withPart, "a new proof works in the same database");
});

// --- store: false ---

test("store: false touches no file and starts no thread, but the issuer gets back what it has just issued", async () => {
  const answer = [reasoning("one"), output("Hello"), reasoning("two"), functionCall("c1")];
  const extra = { store: false, include: ["reasoning.encrypted_content"] };
  const before = threads.length;
  await begunResponses(answer, [RESPONSES, CHAT], { extra });
  const started = threads.length;
  const input = [user("hi"), ...answer, functionOutput("c1")];
  const turn = async (items: Json[], headers = session()) => {
    await ok(responses([user("hi"), ...items, functionOutput("c1")], { extra, headers }));
    return received().input.slice(1, -1);
  };
  await ok(responses(input, { extra }));
  assert.deepEqual(received().input, input);
  assert.deepEqual(await turn([{ ...reasoning("one"), encrypted_content: "synthetic-encrypted-forged" }, ...answer.slice(1)]), [output("Hello"), functionCall("c1")]);
  assert.deepEqual(await turn(answer, session("other")), [output("Hello"), functionCall("c1")]);
  // A, B, A: nothing was kept that could be put back.
  setup.replies.a = DOWN;
  setup.replies.b = json(TOOL_ANSWER[CHAT].body);
  // "include" is a field that Chat Completions cannot express, so that provider would be skipped.
  await ok(responses(input, { extra: { store: false } }));
  assert.doesNotMatch(JSON.stringify(received("b")), /synthetic-encrypted/);
  setup.replies.a = json(response([output("next")]));
  assert.deepEqual(await turn([output("Hello"), functionCall("c1")]), [output("Hello"), functionCall("c1")]);
  assert.deepEqual(await turn(answer), answer);
  // The two ways of keeping never help each other out.
  await ok(responses(input));
  assert.deepEqual(received().input, [user("hi"), output("Hello"), functionCall("c1"), functionOutput("c1")]);
  assert.equal(existsSync(file()), false);
  assert.deepEqual(threads.length - started, 0);
  assert.ok(before <= started);
  // Another process knows nothing of it, as after a restart.
  second = await startTing({ dataDir: setup.ting.dataDir, bootstrapped: false, privateUpstreams: new Set([setup.upstream.origin]) });
  const reply = await fetch(second.origin + ROUTES[RESPONSES], { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${setup.secret}`, ...session() }, body: JSON.stringify({ model: "best", input, ...extra }) });
  assert.equal(reply.status, 200, await reply.text());
  assert.deepEqual(received().input, [user("hi"), output("Hello"), functionCall("c1"), functionOutput("c1")]);
});

test("store: false neither reads nor touches what other turns of the session have stored", async () => {
  const answer = [reasoning("one"), output("Hello")];
  await begunResponses(answer);
  await stored(1);
  const before = JSON.stringify(rows());
  const reached = threads.length;
  await ok(responses([user("hi"), ...answer, user("more")], { extra: { store: false } }));
  assert.deepEqual(received().input, [user("hi"), output("Hello"), user("more")]);
  setup.replies.a = json(response([reasoning("two"), output("x")]));
  await ok(responses([user("hi")], { extra: { store: false } }));
  await delay(100);
  assert.deepEqual([JSON.stringify(rows()), threads.length], [before, reached]);
});

// --- Rejection ---

const REJECTIONS: [string, Json][] = [
  ["as a code", { type: "invalid_request_error", code: "invalid_signature", message: "x" }],
  ["as a type", { type: "prefix_binding_mismatch", message: "x" }],
  ["in the details", { type: "invalid_request_error", message: "x", details: { error_code: "invalid_signature" } }],
];

test("what the provider has declared invalid is never sent again, and any other error says nothing about it", async () => {
  const answer = [thought("one"), said("Hello")];
  const messages = [user("hi"), assistant(answer), user("more")];
  for (const [name, error] of REJECTIONS) {
    await begun(answer);
    for (const other of [{ type: "invalid_request_error", message: "The signature of your request, invalid_signature, is odd." }, { type: "invalid_request_error", code: "vendor_code", message: "x" }]) {
      setup.replies.a = json({ type: "error", error: other }, 400);
      assert.equal((await anthropic(messages)).status, 400);
      assert.deepEqual(received().messages, messages);
    }
    assert.deepEqual(rows().map(({ rejected }) => rejected), [0]);
    setup.replies.a = json({ type: "error", error }, 400);
    assert.equal((await anthropic(messages)).status, 400, "the client learns of it");
    assert.deepEqual(received().messages, messages);
    setup.replies.a = json(message([said("next")]));
    for (const content of [answer, [said("Hello")]]) {
      await ok(anthropic([user("hi"), assistant(content), user("more")]));
      assert.deepEqual(contentAt(1), [said("Hello")], name);
    }
    assert.deepEqual(rows().map(({ rejected }) => rejected), [1]);
    // Issued once more, it is still the part that was rejected.
    setup.replies.a = json(message(answer));
    await ok(anthropic([user("hi")]));
    setup.replies.a = json(message([said("next")]));
    await ok(anthropic(messages));
    assert.deepEqual([contentAt(1), rows().map(({ rejected }) => rejected)], [[said("Hello")], [1]], name);
    await setup.stop();
  }
  setup = undefined as never;
});

test("a rejection concerns the parts that were sent, and no others", async () => {
  await begun([thought("one"), said("Hello")]);
  setup.replies.a = json(message([thought("two"), said("Other")]));
  await ok(anthropic([user("hey")]));
  setup.replies.a = json({ type: "error", error: REJECTIONS[0]![1] }, 400);
  await anthropic([user("hi"), assistant([thought("one"), said("Hello")]), user("more")]);
  // A request without any such part cannot reject one.
  await anthropic([user("hey"), assistant([thought("forged"), said("Other")]), user("more")]);
  setup.replies.a = json(message([said("next")]));
  await ok(anthropic([user("hey"), assistant([thought("two"), said("Other")]), user("more")]));
  assert.deepEqual(contentAt(1), [thought("two"), said("Other")]);
  assert.deepEqual(rows().map(({ rejected }) => rejected), [1, 0]);
});

test("a part counts as rejected too if the provider reports that it has changed the input", async () => {
  const answer = [thought("one"), said("Hello")];
  const messages = [user("hi"), assistant(answer), user("more")];
  await begun(answer);
  setup.replies.a = json(message([said("next")], { input_transformations: [{ type: "synthetic" }] }));
  await ok(anthropic(messages));
  assert.deepEqual(received().messages, messages);
  await ok(anthropic(messages));
  assert.deepEqual([contentAt(1), rows().map(({ rejected }) => rejected)], [[said("Hello")], [1]]);
});

test("a rejection holds although it could not be stored, and is stored later", async (t: TestContext) => {
  const answer = [thought("one"), said("Hello")];
  const messages = [user("hi"), assistant(answer), user("more")];
  await begun(answer);
  await stored(1);
  const failing = t.mock.method(ContextAccess.prototype, "reject", () => Promise.reject(new AppError(503, "context_busy", "x")));
  setup.replies.a = json({ type: "error", error: REJECTIONS[0]![1] }, 400);
  await anthropic(messages);
  setup.replies.a = json(message([said("next")]));
  await ok(anthropic(messages));
  assert.deepEqual([contentAt(1), rows()[0]!.rejected], [[said("Hello")], 0]);
  failing.mock.restore();
  await ok(anthropic(messages));
  assert.deepEqual(contentAt(1), [said("Hello")]);
  for (let i = 0; i < 500 && rows()[0]!.rejected === 0; i++) await delay(10);
  assert.equal(rows()[0]!.rejected, 1);
});

test("a rejection inside a stream counts, and so does one of a turn with store: false", async () => {
  const answer = [reasoning("one"), output("Hello")];
  const input = [user("hi"), ...answer, user("more")];
  const error = { code: "invalid_encrypted_content", message: "x" };
  const [created] = responseEvents(answer) as [Json];
  for (const reply of [json({ error: { ...error, type: "invalid_request_error" } }, 400), events([{ type: "error", ...error }]), events([created, { type: "error", ...error }]), events([created, { type: "response.failed", response: response([], { status: "failed", error }) }])]) {
    for (const extra of [{ store: false, stream: true }, { stream: true }]) {
      await begunResponses(answer, [RESPONSES], { events: responseEvents(answer), extra });
      setup.replies.a = reply;
      await (await responses(input, { extra })).text();
      assert.deepEqual(received().input, input);
      setup.replies.a = events(responseEvents([output("next")]));
      await ok(responses(input, { extra }));
      assert.deepEqual(received().input, [user("hi"), output("Hello"), user("more")], JSON.stringify(extra));
      await setup.stop();
    }
  }
  setup = undefined as never;
});

/** As the Claude API documents it: without a code, and with the hint that only one sentence of the text is stable. */
const BOUND = "messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. Remove the block, or set `thinking.block_binding.prefix_mismatch_behavior` to \"drop_block\".";
const refusal = (error: Json = {}) => ({ type: "error", error: { type: "invalid_request_error", message: BOUND, ...error } });

test("thinking that the Claude API calls bound to a different conversation is neither sent nor put back again", async () => {
  const answer = [thought("0"), said("text 0"), thought("1"), call("t1")];
  const visible = answer.filter(({ type }) => type !== "thinking");
  const turn = (content: Json[]) => [user("hi"), assistant(content), result("t1")];
  for (const extra of [{}, { stream: true }, { store: false }, { store: false, stream: true }] as Json[]) {
    const name = JSON.stringify(extra);
    const reply = (content: Json[]) => (extra.stream ? events(messageEvents(content)) : json(message(content)));
    setup = await startCombo([MESSAGES]);
    setup.replies.a = reply(answer);
    await ok(anthropic([user("hi")], { extra }));
    setup.replies.a = json(refusal(), 400);
    const refused = await anthropic(turn(answer), { extra });
    assert.deepEqual([refused.status, ((await refused.json()) as Json).error.message], [400, BOUND], "the client learns of it as before");
    assert.deepEqual(received().messages, turn(answer), name);
    assert.equal(setup.upstream.requests.length, 2, "the server repeats nothing by itself");
    setup.replies.a = reply([said("next")]);
    // First as a client that has removed the parts, and then as one that has not.
    for (const content of [visible, answer]) {
      await ok(anthropic(turn(content), { extra }));
      assert.deepEqual(contentAt(1), visible, name);
    }
    if (extra.store === false) assert.equal(existsSync(file()), false, name);
    else assert.deepEqual(rows().map(({ rejected }) => rejected), [1, 1], name);
    // What is issued after that is proven as always.
    setup.replies.a = reply([thought("2"), said("later")]);
    await ok(anthropic(turn(visible), { extra }));
    setup.replies.a = reply([said("next")]);
    const later = [...turn(visible), assistant([thought("2"), said("later")]), user("more")];
    await ok(anthropic(later, { extra }));
    assert.deepEqual(received().messages, later, name);
    await setup.stop();
  }
  setup = undefined as never;
});

test("no other error of the Messages protocol, and no similar text, rejects thinking", async () => {
  const answer = [thought("one"), said("Hello")];
  const messages = [user("hi"), assistant(answer), user("more")];
  await begun(answer);
  await stored(1);
  const similar = [
    "messages.1.content.0: Invalid `signature` in `thinking` block",
    "messages.1.content.0: `thinking` blocks cannot be modified.",
    "The request is bound to a different conversation.",
    "the block is bound to a different conversation",
    "prefix_binding_mismatch",
  ];
  const cases: [string, ComboSetup["replies"][string]][] = [
    ...similar.map((text): (typeof cases)[number] => [text, json(refusal({ message: text }), 400)]),
    ...["api_error", "rate_limit_error", "vendor_error", undefined].map((type): (typeof cases)[number] => [`type ${type}`, json(refusal({ type }), 400)]),
    ...[401, 413, 422, 429, 500, 529].map((status): (typeof cases)[number] => [`status ${status}`, json(refusal(), status)]),
    ["another code", json(refusal({ code: "vendor_code" }), 400)],
    ["another detail", json(refusal({ details: { error_code: "vendor_code" } }), 400)],
    ["another field", json(refusal({ message: "x", param: BOUND, reason: BOUND }), 400)],
    ["no JSON", json(BOUND, 400)],
    ["inside an answer with status 200", json(refusal())],
  ];
  for (const [name, reply] of cases) {
    setup.replies.a = reply;
    await (await anthropic(messages)).text();
    assert.deepEqual(received().messages, messages, name);
    setup.replies.a = json(message([said("next")]));
    await ok(anthropic([messages[0]!, assistant([said("Hello")]), messages[2]!]));
    assert.deepEqual(received().messages, messages, `${name}: still put back`);
  }
  assert.deepEqual(rows().map(({ rejected }) => rejected), [0]);
});

test("the same text says nothing about the encrypted items of the Responses protocol", async () => {
  const answer = [reasoning("one"), output("Hello")];
  const input = [user("hi"), ...answer, user("more")];
  for (const extra of [{}, { store: false }]) {
    await begunResponses(answer, [RESPONSES], { extra });
    setup.replies.a = json(refusal(), 400);
    assert.equal((await responses(input, { extra })).status, 400);
    setup.replies.a = json(response([output("next")]));
    await ok(responses(input, { extra }));
    assert.deepEqual(received().input, input);
    await setup.stop();
  }
  setup = undefined as never;
});

// --- What stays as it was ---

test("a direct model forwards such parts as before, and nothing is looked up or stored for it", async () => {
  setup = await startCombo([MESSAGES]);
  setup.replies.a = json(message([thought("one"), said("Hello")]));
  const before = threads.length;
  const messages = [user("hi"), assistant([thought("any"), hidden("any"), said("x")]), user("more")];
  await ok(anthropic(messages, { model: "direct-a" }));
  assert.deepEqual(received().messages, messages);
  assert.deepEqual([existsSync(file()), threads.length], [false, before]);
});

test("the last requests of a server are stored before it ends", async () => {
  setup = await startCombo([MESSAGES]);
  setup.replies.a = json(message([thought("one"), said("Hello")]));
  second = await startTing({ dataDir: setup.ting.dataDir, bootstrapped: false, privateUpstreams: new Set([setup.upstream.origin]) });
  const reply = await fetch(second.origin + ROUTES[MESSAGES], { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${setup.secret}`, "anthropic-version": "2023-06-01", ...session() }, body: JSON.stringify({ model: "best", max_tokens: 9, messages: [user("hi")] }) });
  await reply.text();
  await second.stop();
  second = null;
  assert.equal(rows().length, 1);
});

test("without a provider key file, signed thinking creates the key on first capture and survives the next turn, while plain turns and store:false create nothing", async () => {
  setup = await startCombo([MESSAGES], { keyless: true });
  const keyFile = configIn(setup.ting.dataDir).keyFile;

  // Plain answer with no signed thinking creates no key and no context.db.
  setup.replies.a = json(message([said("plain")]));
  await ok(anthropic([user("plain")]));
  assert.deepEqual([existsSync(keyFile), existsSync(file())], [false, false]);

  // First signed thinking block creates provider.key (0600), stores the sidecar entry, and survives turn 2.
  const answer = [thought("first"), said("Hello")];
  setup.replies.a = json(message(answer));
  await ok(anthropic([user("hi")]));
  await stored(1);
  assert.deepEqual([existsSync(keyFile), statSync(keyFile).mode & 0o777], [true, 0o600]);
  const createdKey = readFileSync(keyFile, "utf8");

  setup.replies.a = json(message([said("next")]));
  const turn2 = [user("hi"), assistant(answer), user("more")];
  await ok(anthropic(turn2));
  assert.deepEqual(types(contentAt(1)), ["thinking", "text"]);
  assert.equal(readFileSync(keyFile, "utf8"), createdKey);

  // If the key is lost while context.db ciphertext exists, never replace it and fail closed (strip unproven blocks).
  rmSync(keyFile);
  await ok(anthropic(turn2));
  assert.equal(existsSync(keyFile), false);
  assert.deepEqual(types(contentAt(1)), ["text"]);
  await setup.stop();

  // store: false on a fresh keyless directory creates nothing (no key, no context.db).
  setup = await startCombo([RESPONSES], { keyless: true });
  const respKeyFile = configIn(setup.ting.dataDir).keyFile;
  setup.replies.a = json(response([reasoning("v1"), output("Hello")]));
  await ok(responses([user("hi")], { extra: { store: false } }));
  assert.deepEqual([existsSync(respKeyFile), existsSync(file())], [false, false]);
});

// --- A text, and a list with this one text ---

test("a client that writes its prompt once as a text and once as a list keeps its parts, and the provider gets the form that was sent", async () => {
  const forms: [string, unknown, unknown][] = [["list, then text", [said("hi")], "hi"], ["text, then list", "hi", [said("hi")]], ["with a marker", [{ ...said("hi"), cache_control: { type: "ephemeral" } }], "hi"]];
  for (const [name, first, later] of forms) {
    for (const streamed of [false, true]) {
      setup = await startCombo([MESSAGES, CHAT]);
      const extra = streamed ? { stream: true } : {};
      const answer = [thought("one"), said("Hello"), call("t1")];
      setup.replies.a = streamed ? events(messageEvents(answer)) : json(message(answer));
      await ok(anthropic([user(first)], { extra }));
      await stored(1);
      assert.deepEqual(received().messages, [user(first)], name);
      const second = [user(later), assistant(answer), result("t1")];
      setup.replies.a = streamed ? events(messageEvents([said("next")])) : json(message([said("next")]));
      await ok(anthropic(second, { extra }));
      assert.deepEqual(received().messages, second, `${name}, ${streamed}`);

      // A is down for a turn, and then gets back what the client has lost.
      setup.replies.a = DOWN;
      setup.replies.b = streamed ? sse(TOOL_ANSWER[CHAT].events) : json(TOOL_ANSWER[CHAT].body);
      await ok(anthropic(second, { extra }));
      assert.deepEqual(JSON.stringify(received("b")).match(/synthetic-signature/g), null);
      setup.replies.a = streamed ? events(messageEvents([said("back")])) : json(message([said("back")]));
      const turn = [said("Looking up."), { ...call("call_2"), name: "get_weather", input: { city: "Rome" } }];
      for (const form of [first, later]) {
        await ok(anthropic([user(form), assistant(answer.slice(1)), result("t1"), assistant(turn), result("call_2")], { extra }));
        assert.deepEqual(received().messages.slice(0, 2), [user(form), assistant(answer)], `${name}, ${streamed}: put back`);
      }
      await setup.stop();
    }
  }
  setup = undefined as never;
});

test("no other change of a prompt is taken for that one, and an answer that came back as a text gets nothing", async () => {
  const answer = [thought("one"), said("Hello")];
  await begun(answer);
  await stored(1);
  const more = user("more");
  await ok(anthropic([user([said("hi")]), assistant(answer), more]));
  assert.deepEqual(contentAt(1), answer, "control");
  const others: [string, Json[], Json?][] = [
    ["another text", [user("Hi")]], ["two texts", [user([said("h"), said("i")])]], ["an empty text more", [user([said("hi"), said("")])]], ["citations", [user([{ ...said("hi"), citations: [] }])]],
    ["another role", [{ role: "system", content: "hi" }]], ["instructions", [user("hi")], { system: "s" }],
  ];
  for (const [name, start, extra = {}] of others) {
    await ok(anthropic([...start, assistant(answer), more], { extra }));
    assert.deepEqual(contentAt(1), [said("Hello")], name);
  }
  await ok(anthropic([user("hi"), assistant("Hello"), more]));
  assert.deepEqual(received().messages, [user("hi"), assistant("Hello"), more], "the text stays a text, without the part");
});

test("a part that was rejected stays out in both forms of the prompt", async () => {
  const answer = [thought("one"), said("Hello"), call("t1")];
  await begun(answer);
  await stored(1);
  const turn = (content: unknown) => [user(content), assistant(answer), result("t1")];
  setup.replies.a = json({ type: "error", error: { type: "invalid_request_error", message: "x", details: { error_code: "prefix_binding_mismatch" } } }, 400);
  assert.equal((await anthropic(turn([said("hi")]))).status, 400);
  assert.deepEqual(contentAt(1), answer, "it was sent with the other form of the prompt");
  setup.replies.a = json(message([said("next")]));
  for (const content of ["hi", [said("hi")]]) {
    await ok(anthropic(turn(content)));
    assert.deepEqual(contentAt(1), answer.slice(1));
  }
});
