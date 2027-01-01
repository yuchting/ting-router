// Whole sessions with the prompt pack "caveman", judged by the referees. The client is this file and the providers are
// local fixtures. The same cases with real clients are in tests/harness/real-clients.ts, which "npm test" does not run.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { renderSystemInjection } from "../../server/modifier-injection.ts";
import { PromptPacks } from "../../server/prompt-packs.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { startCombo, type ComboSetup } from "../support/combo.ts";
import { json, TOOL_ANSWER } from "../support/fake-upstream.ts";
import { PROTOCOLS } from "../support/inference.ts";
import { BindingFixture, comparePrefix, messagesAnswer, overloaded, script, type MismatchMode } from "../support/referees.ts";

type Json = Record<string, any>;
const [CHAT, , MESSAGES] = PROTOCOLS as [Protocol, Protocol, Protocol];
const MODES: MismatchMode[] = ["error", "drop_block", "accept_mismatched"];

let setup: ComboSetup | null = null;
afterEach(async () => {
  await setup?.stop();
  setup = null;
});

const said = (text: string) => ({ type: "text", text });
/** Opaque strings without any structure. */
const thought = (name: string) => ({ type: "thinking", thinking: `about ${name}`, signature: `synthetic-signature-${name}` });
const call = (id: string) => ({ type: "tool_use", id, name: "f", input: { b: 1, a: 2 } });
const user = (...content: Json[]) => ({ role: "user", content });
const assistant = (...content: Json[]) => ({ role: "assistant", content });
const result = (id: string, extra: Json = {}) => ({ type: "tool_result", tool_use_id: id, content: "ok", ...extra });
const IMAGE = { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } };
const MARKER = { cache_control: { type: "ephemeral" } };
const BASE = { max_tokens: 4096, system: [{ ...said("Rules"), ...MARKER }], tools: [{ name: "f", description: "x", input_schema: { type: "object", properties: {} } }] };

async function start(formats: Protocol[]): Promise<{ setup: ComboSetup; pack: Json }> {
  const started = (setup = await startCombo(formats));
  const { id } = started.modifiers.create({ name: "P", rules: [{ type: "prompt-pack", version: 1, options: { pack: "caveman" } }] });
  started.combos.update(started.combo.id, { profileId: id });
  const text = new PromptPacks(started.ting.db).snapshot("caveman", 1)!.text;
  return { setup: started, pack: said(renderSystemInjection({ skills: [{ mode: "inline", slug: "caveman", content: text }] }).systemContainer!) };
}
const ask = (messages: Json[], extra: Json = {}) => setup!.post(MESSAGES, { model: "best", ...BASE, messages, ...extra }, { headers: { "x-ting-session-id": "s" } });
const ok = async (pending: Promise<Response>) => {
  const reply = await pending;
  assert.equal(reply.status, 200, await reply.text());
};
const bodies = (name: string) => setup!.upstream.requests.filter(({ url }) => url.startsWith(`/${name}/`)).map(({ body }) => body as Json);
const last = (name: string) => bodies(name).at(-1)!;

// --- The referees themselves ---

test("the prefix referee sees each change of an earlier prompt, and none in what is added or in cache markers", () => {
  const first = { ...BASE, messages: [user({ ...said("hi"), ...MARKER })] };
  const later = (messages: Json[], extra: Json = {}) => ({ ...BASE, system: [said("Rules")], messages: [...messages, assistant(said("Hello")), user(said("more"))], ...extra });
  assert.equal(comparePrefix(MESSAGES, first, later([user(said("hi"))])), null);
  assert.equal(comparePrefix(MESSAGES, first, later([user(said("Hi"))])), 2);
  assert.equal(comparePrefix(MESSAGES, first, later([user({ text: "hi", type: "text" })])), 2, "a cache compares text, so the order of keys counts");
  assert.equal(comparePrefix(MESSAGES, first, later([user(said("hi"))], { system: [said("Rules"), said("x")] })), 1);
  assert.equal(comparePrefix(MESSAGES, first, later([user(said("hi"))], { tools: [] })), 0);
  assert.equal(comparePrefix(MESSAGES, later([]), first), 2, "a prompt that became shorter");
  const short = later([{ role: "user", content: "hi" }]);
  assert.deepEqual([comparePrefix(MESSAGES, first, short), comparePrefix(MESSAGES, first, short, { shorthand: true })], [2, null]);
  assert.equal(comparePrefix("openai-responses", { instructions: "a", input: [1] }, { instructions: "b", input: [1, 2] }), 1);
  assert.equal(comparePrefix(CHAT, { messages: [1] }, { messages: [1, 2] }), null);
});

test("the binding fixture knows a part only after the same parsed JSON, and has three separate outcomes", async () => {
  const send = async (fixture: BindingFixture, body: Json, content: Json[]) => {
    let status = 0;
    let text = "";
    const res = { writeHead: (code: number) => ((status = code), res), write: (chunk: string) => (text += chunk), end: (chunk = "") => (text += chunk) };
    await fixture.answer(content)(res as never, { body } as never);
    return { status, body: JSON.parse(text) as Json };
  };
  const answer = [thought("0"), said("text"), thought("1"), call("t1")];
  const first = { ...BASE, messages: [user({ ...said("hi"), ...MARKER })] };
  const next = (content: Json[], extra: Json = {}) => ({ ...BASE, messages: [user(said("hi")), assistant(...content), user(result("t1"))], ...extra });
  const states = (fixture: BindingFixture, body: Json) => fixture.inspect(body).map(({ path, state }) => [path, state]);
  const [zero, one] = ["messages.1.content.0", "messages.1.content.2"];
  for (const mode of MODES) {
    const fixture = new BindingFixture(mode);
    await send(fixture, first, answer);
    assert.deepEqual(states(fixture, next(answer)), [[zero, "matches"], [one, "matches"]]);
    assert.deepEqual(states(fixture, next(answer.map((block) => Object.fromEntries(Object.entries(block).reverse())))), [[zero, "matches"], [one, "matches"]], "the order of keys");
    assert.deepEqual(states(fixture, next(answer.slice(1))), [["messages.1.content.1", "matches"]], "the oldest may be missing");
    assert.deepEqual(states(fixture, next([answer[0]!, said("changed"), ...answer.slice(2)])), [[zero, "matches"], [one, "differs"]]);
    assert.deepEqual(states(fixture, next(answer, { system: [] })), [[zero, "differs"], [one, "differs"]]);
    assert.deepEqual(states(fixture, next([thought("other"), ...answer.slice(1)])), [[zero, "unknown"], [one, "matches"]]);
    // A part between two others that is gone.
    const longer = [...next(answer).messages, assistant(thought("2"), said("x")), user(said("more"))];
    await send(fixture, next(answer), [thought("2"), said("x")]);
    assert.deepEqual(states(fixture, { ...BASE, messages: longer }).map(([, state]) => state), ["matches", "matches", "matches"]);
    assert.deepEqual(states(fixture, { ...BASE, messages: longer.with(1, assistant(answer[0]!, answer[1]!, answer[3]!)) }).map(([, state]) => state), ["matches", "differs"]);

    const reply = await send(fixture, next(answer, { system: [] }), [said("next")]);
    assert.equal(reply.status, mode === "error" ? 400 : 200, mode);
    if (mode === "error") assert.match(reply.body.error.message, /^messages\.1\.content\.0: .*bound to a different conversation/);
    const reported = [zero, one].map((path) => ({ type: "thinking_dropped", path, reason: "prefix_binding_mismatch" }));
    assert.deepEqual(reply.body.input_transformations, mode === "drop_block" ? reported : undefined, mode);
  }
});

// --- The server, judged by them ---

test("a session with images, errors and cache markers keeps every value, and each referee agrees", async () => {
  for (const mode of MODES) {
    const { setup, pack } = await start([MESSAGES]);
    const fixture = new BindingFixture(mode);
    const answers = [[thought("0"), said("text"), thought("1"), call("t1")], [thought("2"), call("t2")], [said("done")]];
    const results = [user(result("t1", { is_error: true })), user(result("t2", { content: [IMAGE, said("seen")] }))];
    let messages: Json[] = [user(IMAGE, said("See"))];
    for (const [turn, answer] of answers.entries()) {
      setup.replies.a = fixture.answer(answer);
      const { content, role } = messages.at(-1)!;
      const sent = messages.with(-1, { role, content: content.map((block: Json, index: number) => (index === content.length - 1 ? { ...block, ...MARKER } : block)) });
      await ok(ask(sent, { stream: turn % 2 === 1 ? false : undefined }));
      assert.deepEqual(last("a"), JSON.parse(JSON.stringify({ model: "real-a", ...BASE, system: [...BASE.system, pack], messages: sent, stream: turn % 2 === 1 ? false : undefined })), `${mode} ${turn}`);
      if (results[turn]) messages = [...messages, assistant(...answer), results[turn]];
    }
    const sent = bodies("a");
    assert.deepEqual(fixture.inspect(sent.at(-1)!).map(({ state }) => state), ["matches", "matches", "matches"]);
    for (const [index, body] of sent.slice(1).entries()) assert.equal(comparePrefix(MESSAGES, sent[index]!, body), null);
    await setup.stop();
  }
  setup = null;
});

test("a part without proof is left out for a provider that would accept it", async () => {
  const { setup } = await start([MESSAGES]);
  const fixture = new BindingFixture("accept_mismatched");
  setup.replies.a = fixture.answer([thought("0"), call("t1")]);
  await ok(ask([user(said("hi"))]));
  setup.replies.a = fixture.answer([said("next")]);
  const messages = [user(said("hi")), assistant(thought("foreign"), call("t1")), user(result("t1"))];
  assert.deepEqual(fixture.inspect({ messages }).map(({ state }) => state), ["unknown"]);
  await ok(ask(messages));
  assert.deepEqual(last("a").messages[1], assistant(call("t1")));
});

test("A, B, A by script: OpenAI gets no part of A, and A gets each one back in its place", async () => {
  const { setup, pack } = await start([MESSAGES, CHAT]);
  const fixture = new BindingFixture("error");
  const answer = [thought("0"), said("text"), thought("1"), call("t1")];
  const a = script(fixture.answer(answer), overloaded, fixture.answer([said("back")]), fixture.answer([said("again")]));
  const b = script(json(TOOL_ANSWER[CHAT].body));
  [setup.replies.a, setup.replies.b] = [a.reply, b.reply];
  await ok(ask([user(said("hi"))]));
  const second = [user(said("hi")), assistant(...answer), user(result("t1"))];
  await ok(ask(second));
  assert.deepEqual(setup.tried(), ["a", "a", "b"]);
  assert.doesNotMatch(JSON.stringify(last("b")), /synthetic-signature|about [01]/);
  assert.deepEqual(last("b").messages, [
    { role: "system", content: [said("Rules"), pack] },
    { role: "user", content: "hi" },
    { role: "assistant", content: "text", tool_calls: [{ id: "t1", type: "function", function: { name: "f", arguments: '{"b":1,"a":2}' } }] },
    { role: "tool", tool_call_id: "t1", content: "ok" },
  ]);
  const later = [...second, assistant(said("Looking up."), { ...call("call_2"), name: "get_weather" }), user(result("call_2"))];
  // A client that has kept the parts, and one that has lost them.
  for (const messages of [later, later.with(1, assistant(answer[1]!, answer[3]!))]) {
    await ok(ask(messages));
    assert.deepEqual(last("a").messages, later);
    assert.deepEqual(fixture.inspect(last("a")).map(({ state }) => state), ["matches", "matches"]);
  }
  assert.deepEqual([a.left(), a.surplus(), b.left(), b.surplus()], [0, 0, 0, 0]);
});

test("an image, a result that is an error, and cache markers are no reason to pass a provider of another protocol over", async () => {
  const { setup, pack } = await start([CHAT, MESSAGES]);
  setup.replies.b = messagesAnswer([said("next")], false);
  const history = (extra: Json) => [user(said("hi")), assistant(call("t1")), user(result("t1", extra))];
  const cases: [string, Json[], Json[]][] = [
    ["image", [user(IMAGE, said("See"))], [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }, said("See")] }]],
    ["error", history({ is_error: true }), [{ role: "user", content: "hi" }, { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "f", arguments: '{"b":1,"a":2}' } }] }, { role: "tool", tool_call_id: "t1", content: "ok" }]],
  ];
  for (const [name, messages, translated] of cases) {
    setup.reset();
    setup.replies.a = json(TOOL_ANSWER[CHAT].body);
    await ok(ask(messages));
    assert.deepEqual(setup.tried(), ["a"], name);
    assert.deepEqual(last("a").messages, [{ role: "system", content: [said("Rules"), pack] }, ...translated], name);
    assert.doesNotMatch(JSON.stringify(last("a")), /cache_control|is_error/, name);
    // If it fails, the provider of the client's protocol gets everything.
    setup.reset();
    setup.replies.a = overloaded;
    await ok(ask(messages));
    assert.deepEqual(setup.tried(), ["a", "b"], name);
    assert.deepEqual([last("b").messages, last("b").system], [messages, [...BASE.system, pack]], name);
  }
});
