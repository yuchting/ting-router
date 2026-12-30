// A Combo asks its models in the configured order, whatever protocol they speak. What a model of another protocol gets is a
// valid request of its own protocol with everything that has a place there, and nothing that only the client's has.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { AttemptRecord } from "../../server/inference/telemetry.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { CLAUDE_HEADERS, CLAUDE_QUERY, CLAUDE_TOOL_TURN, claudeRequest, INSTRUCTIONS, PIXEL, READ_TOOL, SOURCE_ONLY } from "../support/claude-code.ts";
import { startCombo, type ComboSetup } from "../support/combo.ts";
import { chatChunk, data, json, named, sse, TOOL_ANSWER } from "../support/fake-upstream.ts";
import { minimal, PROTOCOLS } from "../support/inference.ts";
import { NATIVE } from "../support/native-requests.ts";

type Json = Record<string, any>;
const [CHAT, RESPONSES, MESSAGES] = PROTOCOLS as [Protocol, Protocol, Protocol];
let setup: ComboSetup;
afterEach(() => setup?.stop());

let attempts: AttemptRecord[] = [];
async function start(formats: Protocol[]): Promise<void> {
  attempts = [];
  setup = await startCombo(formats, { hooks: { attempt: (record) => void attempts.push(record) } });
  for (const [index, format] of formats.entries()) {
    setup.replies[String.fromCharCode(97 + index)] = (res, request) => (request.body.stream ? sse(TOOL_ANSWER[format].events) : json(TOOL_ANSWER[format].body))(res, request);
  }
}
const down = json({ error: { type: "overloaded_error", message: "x" } }, 529);
const sent = (name: string) => setup.upstream.requests.findLast(({ url }) => url.startsWith(`/${name}/`))!;
/** Sends a request to the Combo and returns what the provider "a" has got. */
async function translated(client: Protocol, extra: Json): Promise<Json> {
  setup.reset();
  const reply = await setup.ask(client, extra);
  assert.equal(reply.status, 200, await reply.clone().text());
  assert.deepEqual(setup.tried(), ["a"]);
  return sent("a").body as Json;
}
async function refused(client: Protocol, extra: Json): Promise<string> {
  setup.reset();
  const reply = await setup.ask(client, extra);
  assert.deepEqual([reply.status, setup.tried()], [400, []], JSON.stringify(extra).slice(0, 200));
  return ((await reply.json()) as Json).error.message as string;
}
const askClaude = () => setup.post(MESSAGES, claudeRequest(CLAUDE_TOOL_TURN), { headers: CLAUDE_HEADERS, search: CLAUDE_QUERY });

const ARGUMENTS = JSON.stringify({ file_path: "/work/missing.txt" });
const IMAGE_URL = `data:image/png;base64,${PIXEL}`;
/** The recorded request of Claude Code, as each other protocol says it. */
const CLAUDE_AS: Partial<Record<Protocol, Json>> = {
  [CHAT]: {
    messages: [
      { role: "system", content: INSTRUCTIONS.map((text) => ({ type: "text", text })) },
      { role: "user", content: [{ type: "image_url", image_url: { url: IMAGE_URL } }, { type: "text", text: "Read the file." }] },
      { role: "assistant", content: "Reading.", tool_calls: [{ id: "toolu_1", type: "function", function: { name: "Read", arguments: ARGUMENTS } }] },
      { role: "tool", tool_call_id: "toolu_1", content: "File does not exist." },
    ],
    tools: [{ type: "function", function: { name: "Read", description: READ_TOOL.description, parameters: READ_TOOL.input_schema } }],
    reasoning_effort: "high", max_tokens: 32000, stream: true, stream_options: { include_usage: true },
  },
  [RESPONSES]: {
    input: [
      { type: "message", role: "system", content: INSTRUCTIONS.map((text) => ({ type: "input_text", text })) },
      { type: "message", role: "user", content: [{ type: "input_image", image_url: IMAGE_URL, detail: "auto" }, { type: "input_text", text: "Read the file." }] },
      { type: "message", role: "assistant", content: "Reading." },
      { type: "function_call", call_id: "toolu_1", name: "Read", arguments: ARGUMENTS },
      { type: "function_call_output", call_id: "toolu_1", output: "File does not exist." },
    ],
    store: false, tools: [{ type: "function", name: "Read", description: READ_TOOL.description, parameters: READ_TOOL.input_schema, strict: false }],
    reasoning: { effort: "high", summary: "auto" }, max_output_tokens: 32000, stream: true,
  },
};

// --- The order ---

test("a request of Claude Code reaches the OpenAI model that is next in the order, and its answer ends the search", async () => {
  for (const other of [CHAT, RESPONSES]) {
    await start([MESSAGES, other, MESSAGES]);
    setup.replies.a = down;
    const reply = await askClaude();
    assert.equal(reply.status, 200);
    assert.match(await reply.text(), /Looking[\s\S]*message_stop/);
    assert.deepEqual(setup.tried(), ["a", "b"], other);
    const { url, headers, body, text } = sent("b");
    assert.deepEqual(body, { model: "real-b", ...CLAUDE_AS[other] });
    assert.doesNotMatch(text, SOURCE_ONLY);
    assert.doesNotMatch(url, /\?/, "the query of the client is not for this provider");
    assert.doesNotMatch(JSON.stringify(headers), SOURCE_ONLY);
    assert.deepEqual(attempts.map(({ position, contacted, outcome }) => [position, contacted, outcome]), [[0, true, "failed"], [1, true, "completed"]]);
    await setup.stop();
  }
  setup = undefined as never;
});

test("a temporary failure of the translated attempt leads to the next model, which gets exactly what the client sent", async () => {
  await start([CHAT, RESPONSES, MESSAGES]);
  [setup.replies.a, setup.replies.b] = [down, json({ error: { message: "x" } }, 503)];
  assert.equal((await askClaude()).status, 200);
  assert.deepEqual(setup.tried(), ["a", "b", "c"]);
  const expected = structuredClone(claudeRequest(CLAUDE_TOOL_TURN));
  // Signed thinking that this Combo has not seen before is left out, as always.
  expected.messages[1].content = expected.messages[1].content.filter(({ type }: Json) => type !== "thinking");
  assert.deepEqual(sent("c").body, { ...expected, model: "real-c" });
  assert.equal(sent("c").headers["anthropic-beta"], CLAUDE_HEADERS["anthropic-beta"]);
  assert.match(sent("c").url, /\?beta=true$/);
  assert.deepEqual(attempts.map(({ contacted, failure }) => [contacted, failure?.kind ?? null]), [[true, "transient"], [true, "transient"], [true, null]]);
});

test("a permanent refusal by the translated attempt ends the request, and so does a failure after its first output", async () => {
  await start([MESSAGES, CHAT, MESSAGES]);
  setup.replies.a = down;
  for (const status of [401, 403, 404, 413, 422]) {
    setup.reset();
    setup.replies.b = json({ error: { message: "x" } }, status);
    assert.notEqual((await askClaude()).status, 200);
    assert.deepEqual(setup.tried(), ["a", "b"], String(status));
  }
  setup.reset();
  setup.replies.b = sse([chatChunk({ content: "Hel" }), data({ error: { message: "busy", type: "overloaded_error" } })]);
  const text = await (await askClaude()).text();
  assert.match(text, /Hel[\s\S]*event: error/);
  assert.doesNotMatch(text, /message_stop|Looking/);
  assert.deepEqual(setup.tried(), ["a", "b"]);
});

const bad = (error: Json = {}) => json({ error: { message: "Unknown parameter.", type: "invalid_request_error", ...error } }, 400);
/** The same inside a response with status 200: as its body, or as the first event of a stream. */
const inside = (error: Json = {}): ComboSetup["replies"][string] => (res, request) => {
  const body = { type: "error", error: { message: "Unknown parameter.", type: "invalid_request_error", ...error } };
  return (request.body.stream ? sse([request.url.endsWith("/chat/completions") ? data(body) : named(body)]) : json(body))(res, request);
};

test("status 400 for a translated request leads to the next model, whether it is that of the response or of an error inside", async () => {
  await start([CHAT, RESPONSES, MESSAGES]);
  setup.replies.a = bad({ param: "reasoning_effort" });
  // Also without any error in the body, in the form of no protocol, and with a status that says nothing.
  const forms: [string, ComboSetup["replies"][string]][] = [
    ["a code of the vendor", bad({ code: "vendor_code" })], ["no JSON", json("<html>", 400)], ["another form", json({ message: "x" }, 400)], ["inside status 200", inside()],
  ];
  for (const [name, second] of forms) {
    for (const stream of [true, false]) {
      setup.reset();
      attempts.length = 0;
      setup.replies.b = second;
      const request = { ...claudeRequest(CLAUDE_TOOL_TURN.slice(0, 1)), stream };
      const reply = await setup.post(MESSAGES, request, { headers: CLAUDE_HEADERS, search: CLAUDE_QUERY });
      assert.equal(reply.status, 200, name);
      assert.match(await reply.text(), /Looking/);
      assert.deepEqual(setup.tried(), ["a", "b", "c"], name);
      assert.deepEqual(sent("c").body, { ...request, model: "real-c" }, "the original request");
      assert.deepEqual(attempts.map(({ outcome, contacted, failure }) => [outcome, contacted, failure]), [
        ["failed", true, { kind: "candidate", status: 400, code: "provider_request_rejected" }], ["failed", true, { kind: "candidate", status: 400, code: "provider_request_rejected" }], ["completed", true, null],
      ], name);
    }
  }
});

test("a refusal by policy, permission or billing stays final, also with status 400 for a translated request", async () => {
  await start([CHAT, MESSAGES]);
  const refusals = [
    { code: "content_policy_violation" }, { code: "content_filter" }, { type: "safety_error" }, { type: "permission_error" }, { type: "authentication_error" }, { code: "invalid_api_key" }, { type: "billing_error" }, { code: "insufficient_quota" }, { code: "invalid_prompt" },
    { details: { error_code: "enforced_spend_limit_reached" } },
  ];
  for (const error of refusals) {
    for (const [form, reply] of Object.entries({ bad, inside })) {
      setup.reset();
      setup.replies.a = reply(error);
      assert.notEqual((await askClaude()).status, 200, `${JSON.stringify(error)} ${form}`);
      assert.deepEqual(setup.tried(), ["a"], `${JSON.stringify(error)} ${form}`);
    }
  }
  // A word that only looks like one of them is none.
  setup.reset();
  setup.replies.a = bad({ code: "enforced_spend_limit_reached" });
  assert.equal((await askClaude()).status, 200);
  assert.deepEqual(setup.tried(), ["a", "b"]);
});

test("status 400 of the client's own protocol is final, and with all models failed the client gets the most useful error", async () => {
  await start([MESSAGES, CHAT]);
  for (const reply of [bad(), inside()]) {
    setup.reset();
    setup.replies.a = reply;
    assert.equal((await askClaude()).status, 400);
    assert.deepEqual(setup.tried(), ["a"]);
  }
  await setup.stop();

  const busy = json({ error: { message: "busy" } }, 503);
  const cases: [string, Protocol[], ComboSetup["replies"][string][], number, string][] = [
    ["B 400 alone", [CHAT], [bad({ message: "of B" })], 400, "of B"],
    ["A 529, then B 400", [MESSAGES, CHAT], [json({ error: { type: "overloaded_error", message: "of A" } }, 529), bad({ message: "of B" })], 529, "of A"],
    ["B 400, then C 503", [CHAT, RESPONSES], [bad({ message: "of B" }), busy], 503, "busy"],
    ["B 400, then 400 of the own protocol", [CHAT, MESSAGES], [bad({ message: "of B" }), bad({ message: "of C" })], 400, "of C"],
    ["B 400, then another translated 400", [CHAT, RESPONSES], [bad({ message: "of B" }), bad({ message: "of C" })], 400, "of B"],
  ];
  for (const [name, formats, replies, status, message] of cases) {
    await start(formats);
    for (const [index, reply] of replies.entries()) setup.replies[String.fromCharCode(97 + index)] = reply;
    const reply = await askClaude();
    assert.deepEqual([reply.status, ((await reply.json()) as Json).error.message, setup.tried().length], [status, message, formats.length], name);
    await setup.stop();
  }
  // A direct model has nobody else to ask.
  await start([CHAT, MESSAGES]);
  setup.replies.a = bad();
  assert.equal((await setup.post(MESSAGES, { ...minimal(MESSAGES), model: "direct-a" })).status, 400);
  assert.deepEqual([setup.tried(), attempts.map(({ failure }) => failure?.kind)], [["a"], ["terminal"]], "and its record stays as it was");
});

test("everything that only one protocol has is no reason to pass a model over, in every pair", async () => {
  for (const client of PROTOCOLS) {
    for (const other of PROTOCOLS.filter((protocol) => protocol !== client)) {
      await start([other, client]);
      // What a server does in its own account is not the newest turn, so the last item of the client is a text.
      const body = { ...structuredClone(NATIVE[client]) } as Json;
      if (client === MESSAGES) body.messages.push({ role: "user", content: "last" });
      const first = await setup.post(client, { model: "best", ...body });
      assert.equal(first.status, 200, await first.clone().text());
      assert.deepEqual(setup.tried(), ["a"], `${client} to ${other}`);
      const { text } = sent("a");
      assert.doesNotMatch(text, /vendor|opaque|"digest"/, `${client} to ${other}`);
      await setup.post(client, { model: "best", ...body });
      assert.equal(sent("a").text, text, "the same request gives the same text, or no prompt cache could work");
      await setup.stop();
    }
  }
  setup = undefined as never;
});

// --- What has a place in the other protocol ---

const user = (...content: Json[]) => ({ role: "user", content });
const PDF = "JVBERi0=";

test("images and PDF files keep their place among the texts", async () => {
  const png = { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } };
  const web = { type: "image", source: { type: "url", url: "https://images.example/a.png" } };
  const pdf = { type: "document", title: "a.pdf", source: { type: "base64", media_type: "application/pdf", data: PDF }, citations: { enabled: true } };
  const linked = { type: "document", source: { type: "url", url: "https://files.example/b" } };
  const plain = { type: "document", source: { type: "text", media_type: "text/plain", data: "plain text" } };
  const said = (text: string) => ({ type: "text", text });
  const messages = [user(said("a"), png, said("b"), web, pdf, linked, plain), { role: "assistant", content: [{ type: "tool_use", id: "t", name: "f", input: {} }] }, user({ type: "tool_result", tool_use_id: "t", content: [said("seen"), png] })];

  await start([CHAT]);
  const chat = (await translated(MESSAGES, { messages })).messages;
  assert.deepEqual(chat[0].content, [
    said("a"), { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }, said("b"), { type: "image_url", image_url: { url: "https://images.example/a.png" } },
    { type: "file", file: { filename: "a.pdf", file_data: `data:application/pdf;base64,${PDF}` } }, said("plain text"),
  ], "Chat Completions has no files by address");
  assert.deepEqual(chat[2], { role: "tool", tool_call_id: "t", content: "seen" }, "and only texts in results");
  await setup.stop();

  await start([RESPONSES]);
  const { input } = await translated(MESSAGES, { messages });
  const picture = { type: "input_image", image_url: "data:image/png;base64,AA==", detail: "auto" };
  const text = (value: string) => ({ type: "input_text", text: value });
  assert.deepEqual(input[0].content, [
    text("a"), picture, text("b"), { ...picture, image_url: "https://images.example/a.png" }, { type: "input_file", filename: "a.pdf", file_data: `data:application/pdf;base64,${PDF}` }, { type: "input_file", file_url: "https://files.example/b" }, text("plain text"),
  ]);
  assert.deepEqual(input[2], { type: "function_call_output", call_id: "t", output: [text("seen"), picture] });
  await setup.stop();

  await start([MESSAGES]);
  const parts = [
    { type: "image_url", image_url: { url: "data:image/png;base64,AA==", detail: "low" } }, { type: "image_url", image_url: { url: "https://images.example/a.png" } }, { type: "file", file: { filename: "a.pdf", file_data: `data:application/pdf;base64,${PDF}` } },
    { type: "image_url", image_url: { url: "data:image/tiff;base64,AA==" } }, { type: "input_audio", input_audio: { data: "AA==", format: "wav" } }, said("a"),
  ];
  const expected = [png, web, { type: "document", title: "a.pdf", source: pdf.source }, said("a")];
  assert.deepEqual((await translated(CHAT, { messages: [user(...parts)] })).messages[0].content, expected, "without a type of image that this protocol does not know, and without sound");
  const items = [{ type: "input_image", image_url: "data:image/png;base64,AA==" }, { type: "input_image", image_url: "https://images.example/a.png" }, { type: "input_file", filename: "a.pdf", file_data: `data:application/pdf;base64,${PDF}` }, { type: "input_file", filename: "a.xlsx", file_data: "AA==" }, text("a")];
  assert.deepEqual((await translated(RESPONSES, { input: [user(...items)] })).messages[0].content, expected);
});

test("instructions in the middle of a conversation stay instructions, in their place or at the end of the first ones", async () => {
  const conversation = [{ role: "system", content: "first" }, { role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "c" }, { role: "developer", content: "late", name: "n" }];
  await start([MESSAGES]);
  for (const [client, extra] of [[CHAT, { messages: conversation }], [RESPONSES, { input: conversation }]] as const) {
    const { system, messages } = await translated(client, extra);
    assert.deepEqual(system.map(({ text }: Json) => text), ["first", "late"], client);
    assert.deepEqual(messages.map(({ role }: Json) => role), ["user", "assistant", "user"], client);
  }
  await setup.stop();
  await start([CHAT]);
  assert.deepEqual((await translated(RESPONSES, { input: conversation })).messages.map(({ role, content }: Json) => [role, content]), [["system", "first"], ["user", "a"], ["assistant", "b"], ["user", "c"], ["system", "late"]]);
  // A reminder for one turn is over once the next prompt has come.
  const reminder = (content: string) => ({ role: "system", content, clear_at: "next_user_message" });
  const { messages } = await translated(MESSAGES, { messages: [{ role: "user", content: "a" }, reminder("old"), { role: "assistant", content: "b" }, { role: "user", content: "c" }, reminder("new")] });
  assert.deepEqual(messages.map(({ content }: Json) => content), ["a", "b", "c", "new"]);
});

test("a schema for the answer is kept, and a rule about tools never allows more than the client did", async () => {
  const schema = { type: "object", properties: { zebra: { type: "string" }, apple: { type: "string" } }, required: ["zebra", "apple"], additionalProperties: false };
  const named = { name: "r", description: "d", strict: true, schema };
  const f = (name: string) => ({ name, parameters: { type: "object", properties: {} } });
  const chatTools = [...["f", "g"].map((name) => ({ type: "function", function: f(name) })), { type: "custom", custom: { name: "h" } }];
  const responseTools = [...["f", "g"].map((name) => ({ type: "function", ...f(name) })), { type: "web_search" }];

  await start([MESSAGES]);
  assert.deepEqual((await translated(CHAT, { response_format: { type: "json_schema", json_schema: named }, reasoning_effort: "low", max_tokens: 4096 })).output_config, { format: { type: "json_schema", schema } });
  assert.deepEqual((await translated(RESPONSES, { text: { format: { type: "json_schema", ...named }, verbosity: "low" } })).output_config, { format: { type: "json_schema", schema } });
  const only = (mode: string) => ({ type: "allowed_tools", allowed_tools: { mode, tools: [{ type: "function", function: { name: "g" } }] } });
  for (const [mode, type] of [["auto", "auto"], ["required", "any"]] as const) {
    const body = await translated(CHAT, { tools: chatTools, tool_choice: only(mode) });
    assert.deepEqual([body.tools.map(({ name }: Json) => name), body.tool_choice], [["g"], { type }]);
  }
  assert.deepEqual((await translated(CHAT, { tools: chatTools, tool_choice: "none" })).tool_choice, { type: "none" });
  // A tool that is not there cannot be demanded, and without any tool there is nothing to choose.
  assert.equal((await translated(CHAT, { tools: chatTools, tool_choice: { type: "custom", custom: { name: "h" } } })).tool_choice, undefined);
  const bare = await translated(RESPONSES, { tools: [{ type: "web_search" }], tool_choice: "required", parallel_tool_calls: false });
  assert.deepEqual([bare.tools, bare.tool_choice], [undefined, undefined]);
  await setup.stop();

  await start([CHAT]);
  const search = await translated(MESSAGES, { tools: [READ_TOOL, { type: "web_search_20250305", name: "web_search" }], tool_choice: { type: "tool", name: "web_search" } });
  assert.deepEqual([search.tools.length, search.tool_choice], [1, undefined]);
  assert.deepEqual((await translated(MESSAGES, { output_config: { effort: "low", format: { type: "json_schema", schema } } })).response_format, { type: "json_schema", json_schema: { name: "response", schema } });
  assert.deepEqual((await translated(RESPONSES, { text: { format: { type: "json_schema", ...named } } })).response_format, { type: "json_schema", json_schema: named });
  const allowed = await translated(RESPONSES, { tools: responseTools, tool_choice: { type: "allowed_tools", mode: "auto", tools: [{ type: "function", name: "f" }, { type: "web_search" }] } });
  assert.deepEqual([allowed.tools.map((tool: Json) => tool.function.name), allowed.tool_choice], [["f"], "auto"]);
  await setup.stop();

  await start([RESPONSES]);
  assert.deepEqual((await translated(CHAT, { response_format: { type: "json_object" } })).text, { format: { type: "json_object" } });
  assert.deepEqual((await translated(CHAT, { response_format: { type: "json_schema", json_schema: named } })).text, { format: { type: "json_schema", ...named } });
});

test("each result keeps its call, also if calls of other kinds stood between them", async () => {
  const call = (id: string, name = "f") => ({ type: "function_call", call_id: id, name, arguments: "{}" });
  const output = (id: string, type = "function_call_output") => ({ type, call_id: id, output: `r${id}` });
  const input = [{ role: "user", content: "a" }, call("1"), { type: "custom_tool_call", call_id: "2", name: "patch", input: "*** raw\ntext" }, { type: "web_search_call", id: "w", status: "completed" }, call("3"), output("1"), output("2", "custom_tool_call_output"), output("3")];
  await start([CHAT]);
  const [, turn, ...results] = (await translated(RESPONSES, { input })).messages;
  assert.deepEqual(turn.tool_calls.map(({ id, function: { name, arguments: args } }: Json) => [id, name, args]), [["1", "f", "{}"], ["2", "patch", '{"input":"*** raw\\ntext"}'], ["3", "f", "{}"]]);
  assert.deepEqual(results, ["1", "2", "3"].map((id) => ({ role: "tool", tool_call_id: id, content: `r${id}` })));
  // Texts after a call belong to the same answer.
  const { messages } = await translated(MESSAGES, { messages: [{ role: "user", content: "a" }, { role: "assistant", content: [{ type: "text", text: "x" }, { type: "tool_use", id: "t", name: "f", input: {} }, { type: "text", text: "y" }] }, user({ type: "text", text: "before" }, { type: "tool_result", tool_use_id: "t", content: "r" })] });
  assert.deepEqual(messages.slice(1).map(({ role, content }: Json) => [role, content]), [["assistant", [{ type: "text", text: "x" }, { type: "text", text: "y" }]], ["tool", "r"], ["user", "before"]]);
  await setup.stop();

  await start([MESSAGES]);
  const chatCall = (id: string, args: string) => ({ id, type: "function", function: { name: "f", arguments: args } });
  const history = (...calls: Json[]) => [{ role: "user", content: "a" }, { role: "assistant", content: "b", tool_calls: calls }, ...calls.map(({ id }) => ({ role: "tool", tool_call_id: id, content: `r${id}` })), { role: "user", content: "c" }];
  const [, answer, next] = (await translated(CHAT, { messages: history(chatCall("functions.f:0", '{"x":1}'), chatCall("ok", "{broken")) })).messages;
  assert.equal(answer.content.length, 2, "a call without valid arguments cannot be sent there, and neither can its result");
  assert.match(answer.content[1].id, /^call_[0-9a-f]{32}$/);
  assert.deepEqual(next.content.map(({ type, tool_use_id: id, text }: Json) => [type, id ?? text]), [["tool_result", answer.content[1].id], ["text", "c"]]);
  const again = (await translated(CHAT, { messages: history(chatCall("functions.f:0", '{"x":1}')) })).messages[1];
  assert.equal(again.content[1].id, answer.content[1].id, "the same ID in each turn");
});

test("a setting that the model of the other protocol does not have is left out, and the request goes on", async () => {
  await start([MESSAGES, RESPONSES]);
  const plain = await translated(CHAT, { temperature: 1.5, stop: "END", seed: 1, logprobs: true, n: 2 });
  assert.deepEqual(plain, { model: "real-a", max_tokens: 8192, messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], stop_sequences: ["END"] });
  // No room for thinking within the limit of the client, which is never raised.
  const small = await translated(CHAT, { reasoning_effort: "high", max_tokens: 100 });
  assert.deepEqual([small.max_tokens, small.thinking], [100, undefined]);
  assert.equal((await translated(RESPONSES, { reasoning: { summary: "auto" } })).thinking, undefined);
  // In a tool loop, thinking with a budget needs a signature that only an answer of this provider has.
  const loop = [{ role: "user", content: "a" }, { role: "assistant", content: null, tool_calls: [{ id: "1", type: "function", function: { name: "f", arguments: "{}" } }] }, { role: "tool", tool_call_id: "1", content: "r" }];
  assert.equal((await translated(CHAT, { reasoning_effort: "high", messages: loop })).thinking, undefined);
  assert.deepEqual((await translated(CHAT, { reasoning_effort: "high", messages: [...loop, { role: "assistant", content: "b" }, { role: "user", content: "c" }] })).thinking, { type: "enabled", budget_tokens: 16384 });
  setup.replies.a = down;
  setup.reset();
  assert.equal((await setup.ask(CHAT, { stop: "END" })).status, 200);
  assert.deepEqual([setup.tried(), sent("b").body.stop], [["a", "b"], undefined]);
});

// --- What stays a reason not to ask ---

test("a model is passed over, and the client told why, only where a request would be false, empty or without protection", async () => {
  const token = "synthetic-service-token";
  const cases: [Protocol, Protocol, Json, RegExp][] = [
    [MESSAGES, CHAT, { mcp_servers: [{ type: "url", name: "s", url: "https://mcp.example", authorization_token: token }] }, /^"mcp_servers" .*credential/],
    [RESPONSES, CHAT, { tools: [{ type: "mcp", server_label: "s", server_url: "https://mcp.example", authorization: token }] }, /^"tools" .*credential/],
    [RESPONSES, MESSAGES, { tools: [{ type: "mcp", server_label: "s", server_url: "https://mcp.example", headers: { "x-key": token } }] }, /^"tools" .*credential/],
    [RESPONSES, MESSAGES, { tools: [{ type: "shell", environment: { type: "container_auto", network_policy: { type: "allowlist", domain_secrets: [{ domain: "x.example", name: "n", value: token }] } } }] }, /^"tools" .*credential/],
    [MESSAGES, CHAT, { max_tokens: 0 }, /^"max_tokens"/],
    [MESSAGES, CHAT, { messages: [user({ type: "text", text: "a" }), { role: "assistant", content: "b" }, user({ type: "audio", source: { type: "base64", media_type: "audio/wav", data: "AA==" } })] }, /^"messages" .*newest/],
    [CHAT, MESSAGES, { messages: [user({ type: "input_audio", input_audio: { data: "AA==", format: "wav" } })] }, /^"messages" .*newest/],
    [RESPONSES, CHAT, { input: [{ role: "user", content: "a" }, { type: "local_shell_call", id: "l", call_id: "1", status: "completed", action: { type: "exec", command: ["ls"], env: {} } }, { type: "local_shell_call_output", id: "o", output: "x" }] }, /^"input" .*newest/],
    [CHAT, MESSAGES, { messages: [{ role: "user", content: "" }] }, /^"messages"/],
  ];
  for (const [client, other, extra, message] of cases) {
    await start([other]);
    const text = await refused(client, extra);
    assert.match(text, message);
    assert.equal(text.includes(token), false);
    assert.deepEqual(attempts.map(({ contacted, failure }) => [contacted, failure?.kind]), [[false, "candidate"]], "it is recorded, not hidden");
    await setup.stop();
    // The next model still gets its turn, and everything.
    await start([other, client]);
    assert.equal((await setup.ask(client, extra)).status, 200);
    assert.deepEqual([setup.tried(), sent("b").body], [["b"], { ...minimal(client), ...extra, model: "real-b" }]);
    await setup.stop();
  }
  setup = undefined as never;
});

test("a provider that demands earlier reasoning is still passed over if there is none, and nothing is made up", async () => {
  await start([CHAT, MESSAGES]);
  setup.providers.update(setup.providerId("a"), { thinkingCompat: true });
  const [prompt, answer, result] = CLAUDE_TOOL_TURN as [Json, Json, Json];
  const ask = (messages: Json[]) => (setup.reset(), setup.post(MESSAGES, claudeRequest(messages), { headers: CLAUDE_HEADERS, search: CLAUDE_QUERY }));
  assert.equal((await ask([prompt, { ...answer, content: answer.content.slice(1) }, result])).status, 200);
  assert.deepEqual(setup.tried(), ["b"]);
  assert.equal((await ask([prompt, answer, result])).status, 200);
  assert.deepEqual([setup.tried(), sent("a").body.messages[2].reasoning_content], [["a"], "about one"]);
});

test("a direct model still refuses by name what the other protocol does not have", async () => {
  await start([CHAT]);
  const ask = async (extra: Json, options = {}) => {
    const reply = await setup.post(MESSAGES, { ...minimal(MESSAGES), model: "direct-a", ...extra }, options);
    return [reply.status, /^"([^"]+)"/.exec(((await reply.json()) as Json).error.message)?.[1]];
  };
  const [prompt] = CLAUDE_TOOL_TURN as [Json];
  const expected: [Json, object, string][] = [
    [{}, { headers: { "anthropic-beta": "x" } }, "anthropic-beta"], [{}, { search: CLAUDE_QUERY }, "beta"], [{ metadata: { user_id: "u" } }, {}, "metadata"], [{ thinking: { type: "adaptive", display: "updates" } }, {}, "thinking.display"],
    [{ output_config: { effort: "x" } }, {}, "output_config.effort"], [{ messages: [prompt] }, {}, "messages[0].content[0].type"], [{ messages: CLAUDE_TOOL_TURN.slice(1) }, {}, "messages[1].content[0].is_error"],
  ];
  for (const [extra, options, name] of expected) assert.deepEqual(await ask(extra, options), [400, name]);
  assert.deepEqual(setup.tried(), []);
});
