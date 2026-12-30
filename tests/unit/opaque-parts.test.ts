// The rule that says when two prompts are the same, without a server.
import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkBudget } from "../../server/inference/budget.ts";
import { AnswerReader } from "../../server/inference/answer-reader.ts";
import { parseJson, type JsonObject } from "../../server/inference/json.ts";
import { groupsOf, kindOf, lineOf, Prefix, startsTurn, TurnMark, withoutOpaque, withParts, type OpaqueProtocol } from "../../server/inference/opaque-parts.ts";

type Json = Record<string, any>;
const [MESSAGES, RESPONSES] = ["anthropic-messages", "openai-responses"] as const;
const digest = (protocol: OpaqueProtocol, body: Json) => {
  const prefix = Prefix.of(protocol, body);
  for (const { header, parts } of groupsOf(protocol, body)) {
    prefix.add(header);
    for (const part of parts) prefix.add(lineOf(protocol, part));
  }
  return prefix.digest();
};
const marker = { cache_control: { type: "ephemeral" } };
const signed = { type: "thinking", thinking: "t", signature: "synthetic" };
const base = {
  system: [{ type: "text", text: "s" }],
  tools: [{ name: "f", input_schema: { type: "object", properties: { cache_control: { type: "string" } } } }],
  messages: [
    { role: "user", content: [{ type: "text", text: "hi" }] },
    { role: "assistant", content: [signed, { type: "tool_use", id: "t1", name: "f", input: { cache_control: "x", a: 1 } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "ok" }] }] },
  ],
};
const edited = (edit: (body: Json) => void): Json => {
  const body = structuredClone(base) as Json;
  edit(body);
  return body;
};

test("neither the order of keys nor cache markers count, wherever the protocol has them", () => {
  const same = digest(MESSAGES, base);
  const reversed = (value: unknown): unknown => (Array.isArray(value) ? value.map(reversed) : typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).reverse().map(([name, member]) => [name, reversed(member)])) : value);
  assert.equal(digest(MESSAGES, reversed(base) as Json), same);
  const marked = edited(({ system, tools, messages }) => {
    for (const holder of [system[0], tools[0], messages[0].content[0], messages[1].content[1], messages[2].content[0], messages[2].content[0].content[0]]) Object.assign(holder, marker);
  });
  assert.equal(digest(MESSAGES, marked), same);
  assert.equal(digest(MESSAGES, { ...base, model: "x", max_tokens: 5, ...marker }), same, "settings are no part of the prompt");
  assert.equal(digest(MESSAGES, parseJson(JSON.stringify(base, null, 2)) as Json), same);
});

test("every other difference counts, also one that only looks like another spelling", () => {
  const edits: ((body: Json) => void)[] = [
    (body) => (body.system = "s"), (body) => delete body.system, (body) => (body.system = null), (body) => body.system.push({ type: "text", text: "" }),
    (body) => (body.tools[0].name = "g"), (body) => (body.tools[0].input_schema.properties = {}), (body) => delete body.tools,
    (body) => (body.messages[0].role = "system"), (body) => (body.messages[0].name = "x"), (body) => (body.messages[0].content[0].citations = null),
    (body) => (body.messages[1].content[0].signature = "other"), (body) => body.messages[1].content.reverse(), (body) => (body.messages[1].content[1].id = "t2"),
    // Data of the client that has the name of a marker.
    (body) => (body.messages[1].content[1].input.cache_control = "y"), (body) => delete body.messages[1].content[1].input.cache_control,
    (body) => body.messages.splice(1, 1, { role: "assistant", content: [body.messages[1].content[0]] }, { role: "assistant", content: [body.messages[1].content[1]] }),
    (body) => (body.messages[2].content[0].is_error = false),
  ];
  const digests = [base, ...edits.map(edited)].map((body) => digest(MESSAGES, body));
  assert.equal(new Set(digests).size, digests.length);
  const input = (...items: unknown[]) => digest(RESPONSES, { input: items });
  const distinct = [digest(RESPONSES, { input: "hi" }), input("hi"), input({ role: "user", content: "hi" }), input({ type: "message", role: "user", content: "hi" }), digest(RESPONSES, { input: [], instructions: "" }), digest(RESPONSES, { input: [], instructions: null }), digest(MESSAGES, {})];
  assert.equal(new Set(distinct).size, distinct.length);
  // Numbers that a double cannot hold, and half of a character.
  assert.notEqual(input(parseJson("9007199254740993")), input(parseJson("9007199254740992")));
  assert.notEqual(input("\ud800"), input("\ufffd"));
});

test("the text of a message and a list with this one text are the same in the Messages protocol, and nothing else is", () => {
  const same = digest(MESSAGES, base);
  const text = { type: "text", text: "hi" };
  const as = (content: unknown) => digest(MESSAGES, edited((body) => (body.messages[0].content = content)));
  for (const content of ["hi", [text], [{ ...text, ...marker }], [{ text: "hi", type: "text" }]]) assert.equal(as(content), same, JSON.stringify(content));
  const others = [
    "Hi", "", "hi ", ["hi"], [], null, [{ type: "text", text: null }], { type: "text", text: "hi" }, [text, text], [{ type: "text", text: "h" }, { type: "text", text: "i" }], [text, { type: "text", text: "" }], [{ ...text, citations: null }], [{ ...text, citations: [] }], [{ ...text, x: 1 }],
    [{ type: "input_text", text: "hi" }], [{ text: "hi" }], [[text]], '[{"type":"text","text":"hi"}]',
  ];
  assert.equal(new Set([same, ...others.map(as)]).size, others.length + 1);
  // The statement is about the content of messages: not about instructions, nor results, nor the other protocol.
  assert.notEqual(digest(MESSAGES, { ...base, system: "s" }), same);
  assert.notEqual(digest(MESSAGES, edited((body) => (body.messages[2].content[0].content = "ok"))), same);
  assert.notEqual(digest(RESPONSES, { input: [{ role: "user", content: "hi" }] }), digest(RESPONSES, { input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }] }));
  // A text is no answer whose parts could be put back, and is compared without being rewritten.
  const body = { messages: [{ role: "assistant", content: "hi" }, { role: "assistant", content: [text] }] };
  assert.deepEqual(groupsOf(MESSAGES, body).map(({ isAnswer }) => isAnswer), [false, true]);
  assert.equal(withoutOpaque(MESSAGES, body), body);
  assert.deepEqual(body.messages[0], { role: "assistant", content: "hi" });
});

test("a turn of the Responses protocol has all items of one answer, and only these", () => {
  const item = (type: string, extra: Json = {}) => ({ type, ...extra });
  const answer = [item("reasoning", { encrypted_content: "x" }), item("message", { role: "assistant" }), item("function_call", { call_id: "c" })];
  const input = [item("message", { role: "user" }), ...answer, item("function_call_output", { call_id: "c" }), item("message", { role: "assistant" }), item("vendor_item"), { role: "assistant", content: "x" }];
  assert.deepEqual(groupsOf(RESPONSES, { input }).map(({ parts, isAnswer }) => [parts.length, isAnswer]), [[1, false], [3, true], [1, false], [1, true], [1, false], [1, false]]);
  assert.deepEqual([startsTurn(RESPONSES, { input: input.slice(0, 5) }), startsTurn(RESPONSES, { input: input.slice(0, 4) }), startsTurn(RESPONSES, { input: "hi" }), startsTurn(RESPONSES, { input: [] })], [true, false, false, false]);
  assert.deepEqual([startsTurn(MESSAGES, base), startsTurn(MESSAGES, { messages: base.messages.slice(0, 2) }), startsTurn(MESSAGES, { messages: [{ role: "assistant", content: "x" }] }), startsTurn(MESSAGES, {})], [true, false, false, false]);
});

test("whatever could be opaque is taken for it, and removed without touching the original", () => {
  for (const [protocol, part, kind] of [
    [MESSAGES, signed, "opaque"], [MESSAGES, { type: "redacted_thinking" }, "opaque"], [MESSAGES, { type: "thinking", thinking: "x" }, "unsigned"], [MESSAGES, { type: "thinking", signature: "" }, "unsigned"], [MESSAGES, { type: "thinking", signature: 5 }, "unsigned"],
    [MESSAGES, { type: "text", text: "x", signature: "x" }, "visible"], [MESSAGES, "x", "visible"],
    [RESPONSES, { type: "reasoning", encrypted_content: "x" }, "opaque"], [RESPONSES, { type: "reasoning", encrypted_content: 5 }, "opaque"], [RESPONSES, { type: "reasoning", encrypted_content: { a: 1 } }, "opaque"], [RESPONSES, { type: "reasoning", encrypted_content: null }, "visible"], [RESPONSES, { type: "reasoning", encrypted_content: "" }, "visible"],
  ] as [OpaqueProtocol, unknown, string][]) assert.equal(kindOf(protocol, part), kind, JSON.stringify(part));
  const body = Object.freeze(structuredClone(base)) as unknown as JsonObject;
  const before = JSON.stringify(body);
  assert.deepEqual(withoutOpaque(MESSAGES, body), edited(({ messages }) => messages[1].content.shift()));
  assert.equal(JSON.stringify(body), before);
  const clean = withoutOpaque(MESSAGES, body);
  assert.equal(withoutOpaque(MESSAGES, clean), clean, "nothing is copied without need");
  assert.equal(withParts(RESPONSES, clean, new Map()), clean);
});

test("a turn is known by its calls, or by its content without any", () => {
  const mark = (...parts: Json[]) => {
    const turn = new TurnMark(MESSAGES);
    for (const part of parts) turn.add(part, lineOf(MESSAGES, part));
    return turn.end();
  };
  const [text, other] = ["x", "y"].map((value): Json => ({ type: "text", text: value })) as [Json, Json];
  const call = (id: string) => ({ type: "tool_use", id, name: "f", input: {} });
  assert.equal(mark(text, call("1")).turn, mark(other, call("1")).turn);
  assert.notEqual(mark(text, call("1")).content, mark(other, call("1")).content);
  const turns = [mark(text, call("1")), mark(text, call("2")), mark(text, call("1"), call("2")), mark(text, call("2"), call("1")), mark(text), mark(other), mark()].map(({ turn }) => turn);
  assert.equal(new Set(turns).size, turns.length);
});

test("a reader without room for a block gives up, keeps nothing, and does not begin again", () => {
  const work = new WorkBudget(1_000);
  const seen: JsonObject[] = [];
  const reader = new AnswerReader(MESSAGES, work.reservation(), (part) => seen.push(part) > 0);
  const send = (...events: Json[]) => events.forEach((event) => reader.event(event));
  const text = (value: string) => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: value } });
  send({ type: "message_start", message: { role: "assistant" } }, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, text("x".repeat(100)));
  assert.ok(work.reserved >= 400);
  send(text("x".repeat(500)));
  assert.equal(work.reserved, 0);
  send(text("x"), { type: "content_block_stop", index: 0 }, { type: "message_stop" });
  assert.deepEqual([reader.isComplete, seen, work.reserved], [false, [], 0]);
});
