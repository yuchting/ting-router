import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { Protocol } from "../../shared/provider-types.ts";
import { checkCacheMarkers, hasClaudeCache } from "../../server/inference/anthropic-messages.ts";
import { JsonWork, WorkBudget } from "../../server/inference/budget.ts";
import { claudeOAuthBody } from "../../server/inference/claude-oauth.ts";
import { DEFAULT_LIMITS, DIALECTS } from "../../server/inference/gateway.ts";
import { encodeCloudCodeBody } from "../../server/inference/google-cloudcode.ts";
import { encodeInteractionsBody } from "../../server/inference/google-interactions.ts";
import { parseJson, type JsonObject } from "../../server/inference/json.ts";
import { codexBody, xaiGrokBody } from "../../server/inference/vendor-routes.ts";
import { parseUpstreamUrl } from "../../server/upstream-url.ts";
import { NATIVE, reversed } from "../support/native-requests.ts";

const PROTOCOLS = Object.keys(DIALECTS) as Protocol[];
const json = () => new JsonWork(DEFAULT_LIMITS, new WorkBudget(DEFAULT_LIMITS.maxWorkBytes), "request");
const copy = (value: object) => JSON.parse(JSON.stringify(value)) as JsonObject;
const encode = (request: unknown, protocol: Protocol) => DIALECTS[protocol].encodeRequest(request as never, "up", json());

/** Values that only an account can use. Gateways refuse them for Combos; the codecs must still not lose them. */
const SIGNED: Record<Protocol, JsonObject> = {
  "openai-chat": { messages: [{ role: "user", content: "hi" }, { role: "assistant", content: null, audio: { id: "audio_synthetic" } }] },
  "openai-responses": { input: [{ role: "user", content: "hi" }, { type: "reasoning", id: "rs_synthetic", summary: [], encrypted_content: "synthetic" }, { type: "compaction", id: "cmp_synthetic", encrypted_content: "synthetic" }] },
  "anthropic-messages": {
    max_tokens: 9, thinking: { type: "enabled", budget_tokens: 1024 },
    messages: [{ role: "user", content: "hi" }, { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "synthetic-1" }, { type: "text", text: "a" }, { type: "redacted_thinking", data: "synthetic-2" }, { type: "thinking", thinking: "t", signature: "synthetic-3" }, { type: "text", text: "b" }] }, { role: "user", content: "more" }],
  },
};

/** The same small conversation, which every protocol can express. */
const PORTABLE: Record<Protocol, JsonObject> = {
  "openai-chat": {
    model: "m", messages: [{ role: "system", content: "s" }, { role: "user", content: "q" }, { role: "assistant", content: "a", tool_calls: [{ id: "c", type: "function", function: { name: "f", arguments: '{"x":1}' } }] }, { role: "tool", tool_call_id: "c", content: "r" }],
    tools: [{ type: "function", function: { name: "f", parameters: { type: "object", properties: { x: { type: "number" } } } } }],
  },
  "openai-responses": {
    model: "m", instructions: "s", input: [{ role: "user", content: "q" }, { role: "assistant", content: "a" }, { type: "function_call", call_id: "c", name: "f", arguments: '{"x":1}' }, { type: "function_call_output", call_id: "c", output: "r" }],
    tools: [{ type: "function", name: "f", parameters: { type: "object", properties: { x: { type: "number" } } } }],
  },
  "anthropic-messages": {
    model: "m", max_tokens: 9, system: "s", messages: [{ role: "user", content: "q" }, { role: "assistant", content: [{ type: "text", text: "a" }, { type: "tool_use", id: "c", name: "f", input: { x: 1 } }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "c", content: "r" }] }],
    tools: [{ name: "f", input_schema: { type: "object", properties: { x: { type: "number" } } } }],
  },
};

test("a request decoded and encoded in its own protocol is the same JSON value, whatever it contains", () => {
  for (const protocol of PROTOCOLS) {
    for (const body of [NATIVE[protocol], SIGNED[protocol], PORTABLE[protocol]]) {
      const encoded = encode(DIALECTS[protocol].decodeRequest({ model: "m", ...copy(body) }), protocol);
      assert.deepEqual(copy(encoded), { ...copy(body), model: "up" }, protocol);
    }
  }
});

test("what another protocol cannot express stays in its place and is refused by name for that protocol only", () => {
  const cases: [Protocol, JsonObject, string][] = [
    ["openai-chat", { messages: [{ role: "user", content: [{ type: "text", text: "a" }, { type: "image_url", image_url: { url: "x" } }, { type: "text", text: "b" }] }] }, "messages[0].content[1].type"],
    ["openai-responses", { input: [{ role: "user", content: [{ type: "input_text", text: "a" }, { type: "input_image", image_url: "x" }, { type: "input_text", text: "b" }] }] }, "input[0].content[1].type"],
    ["anthropic-messages", { max_tokens: 9, messages: [{ role: "user", content: [{ type: "text", text: "a" }, { type: "image", source: { type: "url", url: "x" } }, { type: "text", text: "b" }] }] }, "messages[0].content[1].type"],
  ];
  for (const [protocol, body, param] of cases) {
    const request = DIALECTS[protocol].decodeRequest({ model: "m", ...body });
    const [first, slot, last] = request.turns[0]!.blocks as any[];
    assert.deepEqual([first.text, last.text], ["a", "b"], protocol);
    const raw = ((body.messages ?? body.input) as any)[0].content[1];
    assert.deepEqual([slot.kind, slot.protocol, slot.tag, slot.raw], ["opaque", protocol, raw.type, raw]);
    const refused = { status: 400, code: "unsupported_parameter", param, kind: "candidate" };
    for (const other of PROTOCOLS.filter((name) => name !== protocol)) assert.throws(() => encode(request, other), refused, `${protocol} to ${other}`);
    assert.throws(() => encodeInteractionsBody(request, "gemini-3.5-flash-lite"), refused);
    assert.throws(() => encodeCloudCodeBody(request, "gemini-3.5-flash-lite", { antigravity: true }), refused);
    assert.deepEqual(copy(encode(request, protocol)), { model: "up", ...body }, "its own protocol still gets it");
  }
  // Fields next to readable content are kept next to it.
  const { turns, tools, opaque } = DIALECTS["anthropic-messages"].decodeRequest({ model: "m", ...copy(NATIVE["anthropic-messages"]) }) as any;
  assert.deepEqual(turns.find((turn: any) => turn.role === "tool").blocks[0].opaque.map(({ tag, raw }: any) => [tag, raw]), [["is_error", true]]);
  assert.deepEqual(tools.map((tool: any) => tool.kind ?? tool.opaque?.map(({ tag }: any) => tag)), [["cache_control"], ["defer_loading"], "opaque", "opaque"]);
  assert.deepEqual(opaque.map(({ tag }: any) => tag).filter((tag: string) => tag.includes(".")), ["thinking.block_binding", "output_config.format"]);
});

test("provider-bound reasoning is kept for its own protocol and never reaches another one", () => {
  const request = DIALECTS["anthropic-messages"].decodeRequest({ model: "m", ...copy(SIGNED["anthropic-messages"]) });
  assert.deepEqual((request.turns[1]!.blocks as any[]).map((block) => [block.type ?? block.tag, block.opaque?.[0].raw ?? null]), [["thinking", "synthetic-1"], ["text", null], ["redacted_thinking", null], ["thinking", "synthetic-3"], ["text", null]]);
  for (const other of PROTOCOLS.filter((name) => name !== "anthropic-messages")) {
    const text = JSON.stringify(encode(request, other));
    assert.doesNotMatch(text, /synthetic|opaque/);
    assert.ok(text.includes('"a"') && text.includes('"b"'));
  }
  const responses = DIALECTS["openai-responses"].decodeRequest({ model: "m", ...copy(SIGNED["openai-responses"]) });
  assert.throws(() => encode(responses, "anthropic-messages"), { code: "unsupported_parameter", param: "input[1].encrypted_content" });
});

test("a decoded request is deeply frozen, and encoding it for one provider changes nothing for the next", () => {
  for (const protocol of PROTOCOLS) {
    const body = copy(PORTABLE[protocol]);
    const request = DIALECTS[protocol].decodeRequest(body);
    const open: object[] = [request];
    for (let value = open.pop(); value; value = open.pop()) {
      assert.ok(Object.isFrozen(value), `${protocol}: ${JSON.stringify(value)}`);
      for (const child of Object.values(value) as unknown[]) if (typeof child === "object" && child !== null) open.push(child);
    }
    const before = JSON.stringify(request);
    const run = () => PROTOCOLS.map((other) => JSON.stringify(encode(request, other)));
    assert.deepEqual(run(), run(), "no attempt sees an earlier one");
    assert.equal(JSON.stringify(request), before);
    assert.deepEqual(body, PORTABLE[protocol]);
  }
});

test("the adaptations of OAuth routes work on the canonical form as on a forwarded request, and leave it alone", () => {
  const messages = DIALECTS["anthropic-messages"].decodeRequest({ model: "m", ...copy(NATIVE["anthropic-messages"]) });
  const before = JSON.stringify(messages);
  const { system, ...rest } = JSON.parse(claudeOAuthBody(encode(messages, "anthropic-messages"), undefined, { accountId: "a", keyId: "k", sessionDigest: Buffer.alloc(32) }).serialized);
  assert.match(system[0].text, /^x-anthropic-billing-header:/);
  assert.equal("cache_control" in system[0], false);
  assert.deepEqual(system.slice(1), NATIVE["anthropic-messages"].system);
  assert.deepEqual([rest.messages, rest.tools], [NATIVE["anthropic-messages"].messages, NATIVE["anthropic-messages"].tools]);
  assert.equal(JSON.stringify(messages), before);
  const responses = DIALECTS["openai-responses"].decodeRequest({ model: "m", ...copy(NATIVE["openai-responses"]) });
  const forwarded = { ...copy(NATIVE["openai-responses"]), model: "up" };
  for (const adapt of [codexBody, xaiGrokBody]) assert.deepEqual(copy(adapt(encode(responses, "openai-responses"))), copy(adapt(forwarded)));
});

test("only a Claude account and the exact origin of the Claude API are known to follow the rules for cache markers", () => {
  const isKnown = (url: string, route?: Parameters<typeof hasClaudeCache>[0]["route"]) => hasClaudeCache({ baseUrl: parseUpstreamUrl(url), ...(route === undefined ? {} : { route }) });
  for (const url of ["https://api.anthropic.com", "https://api.anthropic.com:443/", "https://API.anthropic.com/path"]) assert.equal(isKnown(url), true, url);
  assert.equal(isKnown("http://127.0.0.1:9000", "claude-oauth"), true, "the route is enough");
  for (const url of ["http://api.anthropic.com", "https://api.anthropic.com:8443", "https://anthropic.com", "https://eu.api.anthropic.com", "https://api.anthropic.com.example.net", "https://xapi.anthropic.com", "https://gateway.example.net/api.anthropic.com", "https://api.deepseek.com/anthropic"]) assert.equal(isKnown(url), false, url);
  for (const route of [null, "codex", "github-copilot", "xai-grok"] as const) assert.equal(isKnown("https://gateway.example.net", route), false, String(route));
});

test("cache markers are counted by the documented rules, and the adaptation for Claude accounts adds none", () => {
  const marker = { type: "ephemeral" };
  const body = (count: number) => ({ max_tokens: 9, system: Array.from({ length: count }, (_, index) => ({ type: "text", text: `${index}`, cache_control: marker })), messages: [{ role: "user", content: "hi" }] });
  assert.throws(() => checkCacheMarkers(body(5)), { status: 400, code: "invalid_parameter", param: "system[4].cache_control", kind: "candidate" });
  checkCacheMarkers(body(4));
  // Blocks that cannot have a breakpoint are passed over when the automatic one looks for its place.
  const tail = [{ type: "text", text: "a", cache_control: marker }, { type: "thinking", thinking: "t", signature: "synthetic" }];
  const ending = (...more: object[]) => ({ ...body(3), cache_control: marker, messages: [{ role: "user", content: "hi" }, { role: "assistant", content: [...tail, ...more] }] });
  checkCacheMarkers(ending());
  assert.throws(() => checkCacheMarkers(ending({ type: "text", text: "b" })), { param: "cache_control" });
  const adapted = JSON.parse(claudeOAuthBody(copy(body(4)), undefined, { accountId: "a", keyId: "k", sessionDigest: Buffer.alloc(32) }).serialized) as JsonObject;
  assert.equal("cache_control" in (adapted.system as object[])[0]!, false);
  assert.deepEqual((adapted.system as object[]).slice(1), body(4).system);
  checkCacheMarkers(adapted);
});

test("the digest of a slot depends on its JSON value alone", () => {
  const slotOf = (text: string) => (DIALECTS["openai-chat"].decodeRequest(parseJson(`{"model":"m","messages":[{"role":"user","content":[${text}]}]}`) as JsonObject).turns[0]!.blocks as any[])[0];
  const slot = slotOf('{"type":"vendor","b":[1,{"d":null,"c":"\u00e9"}],"a":9007199254740993}');
  const canonical = '{"a":9007199254740993,"b":[1,{"c":"\u00e9","d":null}],"type":"vendor"}';
  assert.equal(slot.digest, createHash("sha256").update(canonical, "utf8").digest("hex"));
  assert.equal(slotOf(' { "a" : 9007199254740993 , "b":[1,{"c":"\\u00e9","d":null}],"type":"vendor"}').digest, slot.digest);
  for (const other of ['{"type":"vendor","b":[{"d":null,"c":"\u00e9"},1],"a":9007199254740993}', '{"type":"vendor","b":[1,{"d":null,"c":"\u00e9"}],"a":9007199254740992}', '{"type":"vendor","b":[1,{"c":"\u00e9"}],"a":9007199254740993}']) assert.notEqual(slotOf(other).digest, slot.digest);
});

test("numbers that a double cannot hold stay as they are, also where a protocol has its own objects", () => {
  const item = '{"type":"vendor","content":[0.1234567890123456789,{"text":9007199254740993}],"output":1.5000000000000000001}';
  const encoded = encode(DIALECTS["openai-responses"].decodeRequest(parseJson(`{"model":"m","input":[${item}]}`) as JsonObject), "openai-responses");
  assert.equal(JSON.stringify(encoded), `{"model":"up","input":[${item}]}`);
});

test("the canonical text does not depend on the order in which a client writes the keys of a protocol", () => {
  for (const protocol of PROTOCOLS) {
    const text = (body: JsonObject) => JSON.stringify(encode(DIALECTS[protocol].decodeRequest(body), protocol));
    const body = { model: "m", ...copy(NATIVE[protocol]) };
    assert.equal(text(reversed(body)), text(body));
  }
});
