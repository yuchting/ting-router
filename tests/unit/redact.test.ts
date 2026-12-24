import assert from "node:assert/strict";
import { test } from "node:test";
import { describeEvent } from "../../server/history/events.ts";
import { DetailRecord } from "../../server/history/detail.ts";
import { DETAIL_LIMITS, PROJECTION_COST, Redactor } from "../../server/history/redact.ts";
import { WorkBudget } from "../../server/inference/budget.ts";
import { parseJsonObject } from "../../server/inference/json.ts";

const SESSION = "0f8fad5b-d9cb-469f-a165-70867728950e";
const redactor = new Redactor({ secrets: ["tr_synthetic-client-key", "short"], sessions: [SESSION] });
const text = (input: string) => redactor.text(input).text;

test("well-known forms of credentials are removed from texts", () => {
  const cases: [input: string, secret: RegExp, kept?: RegExp][] = [
    ["my key is tr_synthetic-client-key ok", /synthetic/, /my key is .* ok/],
    [`session ${SESSION}!`, /0f8fad5b/],
    ["Authorization: Bearer abc.def.ghi\nnext line", /abc/, /next line/],
    ["Cookie: a=first; b=second", /first|second/],
    ['curl -H "x-api-key: plainvalue" done', /plainvalue/, /done/],
    ["use sk-ant-synthetic-0123456789 or ghp_0123456789abcdef", /synthetic|0123/],
    ['{"password":"hunter two","user":"kim"}', /hunter|two/, /kim/],
    ['{\\"api_key\\":\\"hunter2\\",\\"a\\":1}', /hunter2/, /a/],
    ["DB_PASSWORD=hunter2 PORT=80", /hunter2/, /PORT=80/],
    ["https://user:pass@example.com/path?token=abc&x=private#frag", /user|pass|abc|private|frag/, /https:\/\/example\.com\/path/],
    ["-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----\nafter", /MIIabc/, /after/],
    ["-----BEGIN PRIVATE KEY-----\nMIIabc", /MIIabc/],
    ["eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl", /eyJ|c2ln/],
    ["data:image/png;base64,iVBORw0KGgo=", /iVBOR/, /binary omitted/],
    [`blob ${"QUJD".repeat(100)} end`, /QUJD/, /end/],
  ];
  for (const [input, secret, kept] of cases) {
    const result = text(input);
    assert.doesNotMatch(result, secret, input);
    if (kept) assert.match(result, kept, input);
  }
  assert.equal(text("Set max_tokens=100 and write a short story about tokens."), "Set max_tokens=100 and write a short story about tokens.");
});

test("a secret at the point where a text is cut does not appear in part", () => {
  const secret = "tr_synthetic-client-key";
  for (let shift = 0; shift < 40; shift++) {
    const { text: result, shortened } = redactor.text(`${"word ".repeat(1_830)}${"x".repeat(shift)} ${secret} ${"tail ".repeat(3_000)}`);
    assert.equal(shortened, true);
    assert.doesNotMatch(result, /tr_|synthetic/);
    assert.ok(result.length < DETAIL_LIMITS.text + 100);
  }
  // Removed data makes the text shorter, so that what was behind the limit moves into it.
  for (let shift = 0; shift < 40; shift++) {
    const { text: result } = redactor.text(`${"QUJD".repeat(1_000)} ${"word ".repeat(1_038)}${"x".repeat(shift)} ${secret} ${"tail ".repeat(3_000)}`);
    assert.doesNotMatch(result, /tr_|synthetic/, String(shift));
  }
  // Without any space the end cannot be judged. Text in other scripts has none, and is kept.
  assert.doesNotMatch(redactor.text("A".repeat(9_000) + "b".repeat(9_000)).text, /AAAA|bbbb/);
  assert.match(redactor.text("\u6587".repeat(20_000)).text, /^\u6587{8192}\[shortened, 20000/);
});

test("only known fields are copied; accounts, sessions, signatures and binary data are not", () => {
  const { value, shortened } = redactor.body({
    model: "m", user: "private-user", metadata: { user_id: "private-meta" }, prompt_cache_key: "private-cache", vendor_field: { x: "private-vendor" }, temperature: 0.5, stream: false,
    messages: [
      { role: "user", content: [{ type: "text", text: "Hello" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }, { type: "input_audio", input_audio: { data: "UFJJVkFURQ==", format: "wav" } }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "hm", signature: "private-signature" }], tool_calls: [{ id: `x${"y".repeat(300)}`, type: "function", function: { name: "f", arguments: '{"token":"hidden-value"}' } }] },
      { role: "user", content: [{ type: "tool_use", id: "call_1", input: { session_token: "hidden-value", city: "Rome", nested: { password: ["hidden-value"] } } }] },
    ],
  });
  const json = JSON.stringify(value);
  assert.doesNotMatch(json, /private|hidden-value|AAAA|UFJJ|yyyy/);
  assert.match(json, /"Hello".*Rome/);
  assert.equal((value as Record<string, unknown>)["[other fields]"], 4);
  assert.equal(shortened, false);
  assert.match(JSON.stringify(redactor.body(parseJsonObject('{"seed":12345678901234567890}')!).value), /"seed":"12345678901234567890"/);
});

test("a copy stays small whatever the input is, keeps the newest messages, and says what is missing", () => {
  const large = (size: number) => ({ tools: Array.from({ length: 500 }, (_, index) => ({ type: "function", function: { name: `tool${index}`, description: "d ".repeat(500), parameters: { a: "b ".repeat(200) } } })), messages: Array.from({ length: size }, (_, index) => ({ role: "user", content: `message ${index} ${"word ".repeat(100)}` })) });
  const { value, shortened } = redactor.body(large(5_000));
  const json = JSON.stringify(value);
  assert.equal(shortened, true);
  assert.ok(json.length < DETAIL_LIMITS.body * 1.5, String(json.length));
  assert.match(json, /message 0 .*omitted: \d+ entries.*message 4999 /);
  assert.match(json, /tool0/);
  let deep: object = {};
  for (let depth = 0; depth < 200; depth++) deep = { content: [deep] };
  assert.ok(JSON.stringify(redactor.body(deep as never).value).length < 5_000);
  const wide = { input: Object.fromEntries(Array.from({ length: 100_000 }, (_, index) => [`k${index}`, index])) };
  assert.ok(JSON.stringify(redactor.body(wide).value).length < DETAIL_LIMITS.body * 1.5);
  const started = performance.now();
  redactor.body({ messages: Array.from({ length: 50 }, () => ({ role: "user", content: "token".repeat(4_000) })) });
  redactor.body({ messages: Array.from({ length: 50 }, () => ({ role: "user", content: "a-".repeat(8_000) })) });
  redactor.body({ messages: Array.from({ length: 50 }, () => ({ role: "user", content: '"\\ '.repeat(4_000) })) });
  assert.ok(performance.now() - started < 1_000, "no pattern takes excessive time");
});

test("console events contain nothing but their own text and fields of a fixed form", () => {
  const event = describeEvent("request.problem", 5, { outcome: "failed", ms: 12.6, attempts: 2, code: "secret with spaces\nand lines", status: null, other: "ignored" }, "trace");
  assert.deepEqual(event, { at: 5, level: "warn", source: "inference", event: "request.problem", summary: "Request failed after 13 ms and 2 attempts: ?, status none.", traceId: "trace" });
});

test("everything below a secret name is left out before anything is read there, and so is encoded data", () => {
  const value = {
    messages: [{ role: "user", content: [{ type: "tool_use", id: "call_1", name: "f", input: {
      credentials: { user: "PRIVATE-1", nested: [{ value: "PRIVATE-2" }] }, authToken: ["PRIVATE-3"], sessionInfo: { a: { b: "PRIVATE-4" } }, api_key: 12345, city: "Rome",
      upload: { data: "PRIVATE-5", file_data: "PRIVATE-6", imageBase64: "PRIVATE-7", bytes: [80, 82, 73], buffer: { type: "Buffer", data: [80, 82, 73] }, size: 42, b64_json: "PRIVATE-8" },
    } }] }],
    tools: [{ name: "f", input_schema: { type: "object", properties: { password: { default: "PRIVATE-9" }, city: { type: "string" } } } }],
  };
  // Reading below a secret name would fail.
  Object.defineProperty(value.messages[0]!.content[0]!.input.credentials, "trap", { enumerable: true, get: () => assert.fail("read") });
  const json = JSON.stringify(redactor.body(value).value);
  assert.doesNotMatch(json, /PRIVATE|12345|80,82/);
  assert.match(json, /"credentials":"\[redacted\]".*"city":"Rome".*"data":"\[binary omitted: 9 characters\]".*"bytes":"\[binary omitted: 3 values\]".*"size":42/);
  assert.match(json, /"city":\{"type":"string"\}/);
});

test("JSON inside a text follows the same rules; what cannot be read as JSON is cut at a secret name", () => {
  const content = (text: string) => ((redactor.body({ messages: [{ role: "tool", content: text }] }).value as any).messages[0].content as string);
  const secret = { token: { value: "PRIVATE" }, list: [{ password: { deep: ["PRIVATE"] } }], data: "UFJJVkFURQ", city: "Rome" };
  const once = JSON.stringify(secret);
  assert.deepEqual(JSON.parse(content(once)), { token: "[redacted]", list: [{ password: "[redacted]" }], data: "[binary omitted: 10 characters]", city: "Rome" });
  assert.doesNotMatch(content(JSON.stringify({ arguments: once, more: JSON.stringify([once]) })), /PRIVATE|UFJJ/);
  for (const broken of [once.slice(0, -1), `Result: ${once}`, `${once} ${once}`, `x ${JSON.stringify(once)}`, "secrets: { a: PRIVATE }"]) assert.doesNotMatch(content(broken), /PRIVATE/, broken);
  assert.match(content(`Result: ${once}`), /^Result: .*the rest of this text is omitted/);
  assert.equal(content("[see the notes](notes.md) {ok}"), "[see the notes](notes.md) {ok}", "ordinary text in brackets stays");
  assert.equal(content('{"city":"Rome","n":1}'), '{"city":"Rome","n":1}');
  assert.equal(redactor.text("token=tr_synthetic-client-key-more").text.includes("more"), false);
});

test("a session ID never appears, however short it is; a short one takes the words with it that contain it", () => {
  const show = (id: string, text: string) => new Redactor({ secrets: [], sessions: [id] }).text(text).text;
  assert.equal(show("a1", "run a1 (session-a1!) in Rome xa1y"), "run [redacted] [redacted] in Rome [redacted]");
  assert.equal(show("7", "7 of 17 are done"), "[redacted] of [redacted] are done");
  assert.equal(show("private-session", "x-private-session-y"), "x-[redacted]-y", "a long one is cut out exactly");
  assert.doesNotMatch(show('a"b\\c', String.raw`{"id":"a\"b\\c"} a%22b%5Cc a"b\c end`), /a.{1,4}b.{1,4}c/);
  const { value } = new Redactor({ secrets: ["bob"], sessions: ["42", "k9"] }).body({ max_tokens: 42, seed: 7, messages: [{ role: "user", content: [{ type: "tool_use", id: "call_k9", name: "k9", input: { n: 42, k9: "bob", list: ["k9"] } }] }] });
  const json = JSON.stringify(value);
  assert.doesNotMatch(json, /42|k9/);
  assert.match(json, /"seed":7/);
  assert.match(json, /bob/, "a short name of a user is an ordinary word");
});

test("the detail of a request knows every place of its session ID", () => {
  const messages = [{ role: "user", content: "s1 s2 s3 s4 s5 s6 s7 kept" }];
  const budget = new WorkBudget(32 * 1024 * 1024);
  const body = { model: "m", messages, prompt_cache_key: "s4", session_id: "s5", metadata: { session_id: "s6", lang: "kept" }, conversation: { id: "s7" } };
  const detail = new DetailRecord(budget.reservation(), { "x-ting-session-id": "s1", "x-session-affinity": "s2, s3" }, body);
  detail.original(body, 100);
  detail.attempt(0, { format: "openai-chat", endpoint: "/chat/completions", translated: false, upstreamModel: "model-s1" });
  detail.failed(0, "no session s5 here");
  const json = detail.finish({ stream: false, modifier: null })!;
  assert.doesNotMatch(json, /s[1-7]/);
  const parsed = JSON.parse(json);
  assert.match(parsed.original.value.messages[0].content, / kept$/);
  assert.deepEqual([parsed.modified, parsed.answer, parsed.attempts[0].message], ["unchanged", null, "no session [redacted] here"]);
  assert.equal(new DetailRecord(budget.reservation(), {}, { metadata: Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`k${index}`, "x"])) }).state, "lost", "more than can be looked for");
});

test("memory is reserved before anything is read or built; a record without room, or revoked, is inert and holds nothing", () => {
  let reads = 0;
  const body = { get model() { reads += 1; return "text"; } } as unknown as Record<string, unknown>;
  const context = { format: "openai-chat" as const, endpoint: "/x", translated: false, upstreamModel: "m" };
  const small = new WorkBudget(PROJECTION_COST);
  const lost = new DetailRecord(small.reservation(), { authorization: "Bearer synthetic" }, {});
  assert.ok(small.reserved > 0, "the words to look for");
  lost.original(body, 1);
  assert.deepEqual([reads, lost.state, small.reserved], [0, "lost", 0]);
  const none = new WorkBudget(100);
  assert.equal(new DetailRecord(none.reservation(), { authorization: "Bearer synthetic" }, {}).state, "lost");
  assert.equal(none.reserved, 0);

  const budget = new WorkBudget(PROJECTION_COST + 100_000);
  const make = () => {
    const record = new DetailRecord(budget.reservation(), {}, {});
    record.original(body, 1);
    return record;
  };
  const revoked = make();
  assert.ok(reads === 1 && budget.reserved > 0 && budget.reserved < 5_000, "after the copy only what is kept");
  revoked.revoke();
  assert.equal(budget.reserved, 0);
  for (const record of [lost, revoked]) {
    record.modified(body);
    record.answer(body);
    record.attempt(0, context);
    record.failed(0, "x");
    record.giveUp();
    assert.equal(record.finish({ stream: false, modifier: null }), null);
  }
  assert.deepEqual([reads, budget.reserved, small.reserved, revoked.state, lost.state], [1, 0, 0, "revoked", "lost"]);

  // The finished JSON: for all its copies, until the new owner gives the memory back.
  const done = make();
  const json = done.finish({ stream: false, modifier: null })!;
  assert.ok(budget.reserved >= json.length * 9);
  done.revoke();
  assert.equal(done.state, "finished");
  assert.ok(budget.reserved > 0, "it is not this record's any more");
  done.memory.release();
  // A body that fails to be read.
  const failing = make();
  assert.throws(() => failing.answer({ get model() { throw new Error("x"); } } as never));
  assert.deepEqual([failing.state, budget.reserved], ["lost", 0]);
});

test("what is read of a body is limited too, and the reserved amount covers the result", () => {
  // Texts that leave almost nothing behind, so that the limit of the result alone would not stop.
  const messages = Array.from({ length: 1_400 }, () => ({ role: "user", content: "QUJD".repeat(2_000) }));
  const { value, shortened } = redactor.body({ messages });
  assert.equal(shortened, true);
  assert.ok((JSON.stringify(value).match(/binary omitted/g) ?? []).length < 20);
  const worst = [
    { messages: Array.from({ length: 1_400 }, () => ({ role: "\u0001\u0002", content: '"\\\n'.repeat(3_000) })) },
    { input: Object.fromEntries(Array.from({ length: 9_000 }, (_, index) => [`token${index}`, index])) },
    { messages: Array.from({ length: 1_400 }, () => ({ role: "user", content: "\ud800".repeat(9_000) })) },
    { messages: Array.from({ length: 100 }, () => ({ role: "user", content: JSON.stringify(Array.from({ length: 900 }, () => ({ a: '"'.repeat(20) }))) })) },
  ];
  for (const [index, body] of worst.entries()) assert.ok(JSON.stringify(redactor.body(body).value).length * 2 < PROJECTION_COST / 2, String(index));
});
