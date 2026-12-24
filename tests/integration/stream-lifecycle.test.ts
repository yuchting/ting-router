import assert from "node:assert/strict";
import type http from "node:http";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { StreamState, WorkBudget } from "../../server/inference/budget.ts";
import { DEFAULT_LIMITS } from "../../server/inference/gateway.ts";
import { openaiResponses } from "../../server/inference/openai-responses.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { chatChunk, data, json, named, sse, TOOL_ANSWER } from "../support/fake-upstream.ts";
import { minimal, PROTOCOLS, startInference, type InferenceSetup } from "../support/inference.ts";

let setup: InferenceSetup;
before(async () => (setup = await startInference()));
after(() => setup.stop());

const event = (type: string, fields: object = {}) => named({ type, ...fields });
const open = (client: Protocol, format: Protocol) => setup.post(client, minimal(client, format, { stream: true }));
const COMPLETE = /\[DONE\]|message_stop|response\.completed/;
const OTHERS = PROTOCOLS.filter((protocol) => protocol !== "openai-responses");

/** Failure before the first event, or an error event after it. Never a success marker. */
async function assertFails(client: Protocol, format: Protocol, events: string[], label: string): Promise<string> {
  setup.upstream.reply = sse(events);
  const response = await open(client, format);
  const text = await response.text();
  assert.doesNotMatch(text, COMPLETE, `${label}: ${client}`);
  if (response.status === 200) assert.match(text.trim().split("\n\n").at(-1)!, /"error"/, `${label}: ${client}`);
  else assert.equal(response.status, 502, `${label}: ${client}`);
  return text;
}

// --- Responses provider: deltas, closing events and the final snapshot ---

const text = (value: string, extra: object = {}) => ({ type: "output_text", text: value, annotations: [], ...extra });
const message = (...content: object[]) => ({ id: "m", type: "message", role: "assistant", status: "completed", content });
const call = (args: string, extra: object = {}) => ({ id: "fc", type: "function_call", call_id: "c", name: "f", arguments: args, status: "completed", ...extra });
const added = (index: number, item: object) => event("response.output_item.added", { output_index: index, item });
const done = (index: number, item: object) => event("response.output_item.done", { output_index: index, item });
const delta = (value: string, index = 0, extra: object = {}) => event("response.output_text.delta", { output_index: index, content_index: 0, delta: value, ...extra });
const args = (value: string, index = 0) => event("response.function_call_arguments.delta", { output_index: index, delta: value });
const argsDone = (value: string, index = 0) => event("response.function_call_arguments.done", { output_index: index, arguments: value });
const completed = (output: object[] | undefined, extra: object = {}) => event("response.completed", { response: { status: "completed", output, usage: null, ...extra } });
const incomplete = (output: object[], reason = "max_output_tokens") => event("response.incomplete", { response: { status: "incomplete", incomplete_details: { reason }, output, usage: null } });

async function viaChat(events: string[]) {
  setup.upstream.reply = sse(events);
  const response = await open("openai-chat", "openai-responses");
  const chunks = (await response.text()).split("\n\n").filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(6)));
  const deltas = chunks.map((chunk) => chunk.choices?.[0]);
  return {
    text: deltas.map((choice) => choice?.delta.content ?? "").join(""),
    args: deltas.map((choice) => choice?.delta.tool_calls?.[0].function.arguments ?? "").join(""),
    finish: deltas.at(-1)?.finish_reason,
    error: chunks.at(-1)?.error,
  };
}

test("content that a Responses provider sends only at the end reaches the client once", async () => {
  const item = message(text("whole"));
  const cases: [string, string[], string, string][] = [
    ["snapshot only", [completed([item, call('{"a":1}')])], "whole", '{"a":1}'],
    ["snapshot after opening", [added(0, message()), completed([item])], "whole", ""],
    ["content_part.done only", [added(0, message()), event("response.content_part.done", { output_index: 0, content_index: 0, part: text("whole") }), completed([item])], "whole", ""],
    ["arguments.done only", [added(0, call("")), argsDone('{"a":1}'), done(0, call('{"a":1}')), completed([call('{"a":1}')])], "", '{"a":1}'],
    ["item announced with its content", [added(0, call('{"a":1}')), completed([call('{"a":1}')])], "", '{"a":1}'],
    ["done events continue the deltas", [added(0, message()), delta("who"), event("response.output_text.done", { output_index: 0, content_index: 0, text: "whol" }), completed(undefined)], "whol", ""],
    ["snapshot continues the deltas", [added(0, message()), delta("who"), completed([item])], "whole", ""],
    ["snapshot adds the last item", [added(0, message()), delta("whole"), done(0, item), completed([item, call("{}")])], "whole", "{}"],
    ["snapshot without the reasoning item", [added(0, { type: "reasoning", summary: [] }), added(1, message()), delta("whole", 1), completed([item])], "whole", ""],
    ["empty snapshot", [added(0, message()), delta("whole"), done(0, item), completed([])], "whole", ""],
    ["split character", [added(0, message()), delta("\ud83d"), delta("\ude00"), completed([message(text("\u{1f600}"))])], "\ud83d\ude00", ""],
  ];
  for (const [label, events, expectedText, expectedArgs] of cases) {
    const result = await viaChat(events);
    assert.deepEqual([result.text, result.args, result.finish], [expectedText, expectedArgs, expectedArgs ? "tool_calls" : "stop"], label);
  }
});

test("a Responses provider that contradicts itself is a failure, not a success", async () => {
  const start = [added(0, message()), delta("whole")];
  const calling = [added(0, call("")), args('{"a":1}')];
  const cases: Record<string, string[]> = {
    "different text": [...start, completed([message(text("other"))])],
    "shorter text": [...start, completed([message(text("who"))])],
    "different done text": [...start, event("response.output_text.done", { output_index: 0, content_index: 0, text: "WHOLE" }), completed(undefined)],
    "text missing at the end": [...start, completed([message()])],
    "item missing at the end": [...start, done(0, message(text("whole"))), added(1, call("")), args("{}", 1), completed([message(text("whole"))])],
    "other kind of item": [...start, completed([call("{}")])],
    "different arguments": [...calling, argsDone('{"a":2}'), completed(undefined)],
    "different arguments at the end": [...calling, completed([call('{"a":2}')])],
    "different call": [...calling, done(0, call('{"a":1}', { call_id: "other" })), completed(undefined)],
    "text after its end": [...start, event("response.output_text.done", { output_index: 0, content_index: 0, text: "whole" }), delta("more"), completed(undefined)],
    "unfinished item": [...start, done(0, { ...message(text("whole")), status: "incomplete" }), completed(undefined)],
    "status of another event": [...start, event("response.completed", { response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] } })],
    "error in a completed response": [...start, completed([message(text("whole"))], { error: { code: "server_error", message: "x" } })],
    "no response": [...start, event("response.completed")],
    "announced content that never came": [added(0, message(text("lost"))), completed(undefined)],
    "earlier item continues": [added(0, message()), delta("a"), added(1, message()), delta("b", 1), delta("c", 0), completed(undefined)],
  };
  for (const [label, events] of Object.entries(cases)) for (const client of OTHERS) await assertFails(client, "openai-responses", events, label);
});

test("annotations and log probabilities are refused in a stream as in a single response", async () => {
  const annotations = [{ type: "url_citation", url: "https://example.com", title: "t", start_index: 0, end_index: 1 }];
  const logprobs = [{ token: "a", logprob: -1, bytes: [97], top_logprobs: [] }];
  const start = added(0, message());
  const cases: Record<string, string[]> = {
    "annotation event": [start, delta("a"), event("response.output_text.annotation.added", { output_index: 0, content_index: 0, annotation: annotations[0] })],
    "annotation in part": [start, delta("a"), event("response.content_part.done", { output_index: 0, content_index: 0, part: text("a", { annotations }) })],
    "annotation in item": [start, delta("a"), done(0, message(text("a", { annotations })))],
    "annotation in snapshot": [start, delta("a"), completed([message(text("a", { annotations }))])],
    "logprobs in delta": [start, delta("a", 0, { logprobs })],
    "logprobs in done": [start, delta("a"), event("response.output_text.done", { output_index: 0, content_index: 0, text: "a", logprobs })],
    "logprobs in snapshot": [start, delta("a"), completed([message(text("a", { logprobs }))])],
  };
  for (const client of OTHERS) {
    for (const [label, events] of Object.entries(cases)) assert.match(await assertFails(client, "openai-responses", events, label), /cannot be expressed/, label);
    for (const part of [text("a", { annotations }), text("a", { logprobs })]) {
      setup.upstream.reply = json({ ...TOOL_ANSWER["openai-responses"].body, output: [message(part)] });
      assert.equal((await setup.post(client, minimal(client, "openai-responses"))).status, 502);
    }
  }
});

// --- Same protocol on both sides ---

const START: Record<Protocol, string> = { "openai-chat": chatChunk({ role: "assistant", content: "" }), "openai-responses": TOOL_ANSWER["openai-responses"].events[0]!, "anthropic-messages": TOOL_ANSWER["anthropic-messages"].events[0]! };
const PING: Record<Protocol, string> = { "openai-chat": data({ object: "vendor.heartbeat" }), "openai-responses": event("vendor.heartbeat"), "anthropic-messages": event("ping") };

test("heartbeats and unknown events do not start an answer, so an early failure keeps its status", async () => {
  const failures: Record<Protocol, string> = {
    "openai-chat": data({ error: { message: "busy", type: "rate_limit_error" } }),
    "openai-responses": event("error", { code: "rate_limit_exceeded", message: "busy" }),
    "anthropic-messages": event("error", { error: { type: "rate_limit_error", message: "busy" } }),
  };
  for (const format of PROTOCOLS) {
    for (const client of PROTOCOLS) {
      setup.upstream.reply = sse([": hello\n\n", PING[format], event("vendor.extension", { a: 1 }), PING[format], failures[format]]);
      const response = await open(client, format);
      assert.equal(response.status, 429, `${client} via ${format}`);
      assert.match(await response.text(), /busy/);
      setup.upstream.reply = sse([PING[format]]);
      assert.equal((await open(client, format)).status, 502, `${client} via ${format}: only a heartbeat`);
    }
  }
});

test("a valid native lifecycle is forwarded unchanged, with heartbeats and extensions around its start", async () => {
  for (const format of PROTOCOLS) {
    const events = [PING[format], ...TOOL_ANSWER[format].events];
    events.splice(4, 0, PING[format]);
    if (format !== "openai-chat") events.splice(1, 0, event("vendor.extension", { a: [1] }));
    setup.upstream.reply = sse(events);
    const response = await open(format, format);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), events.join("").replaceAll('"model":"real-model"', `"model":"via-${format}"`), format);
  }
});

test("a native stream without a valid beginning or end is a failure", async () => {
  const messages = TOOL_ANSWER["anthropic-messages"].events;
  const responses = TOOL_ANSWER["openai-responses"].events;
  const cases: [Protocol, string, string[]][] = [
    ["anthropic-messages", "bare terminal", [messages.at(-1)!]], ["anthropic-messages", "content first", messages.slice(1)], ["anthropic-messages", "second start", [messages[0]!, messages[0]!]],
    ["anthropic-messages", "no stop reason", [messages[0]!, messages.at(-1)!]], ["anthropic-messages", "open tool call", messages.filter((entry) => !entry.includes('"content_block_stop"'))],
    ["openai-responses", "bare terminal", [responses.at(-1)!]], ["openai-responses", "content first", responses.slice(2)], ["openai-responses", "terminal without a response", [responses[0]!, event("response.completed")]],
    ["openai-responses", "terminal with another status", [responses[0]!, event("response.completed", { response: { status: "failed" } })]],
    ["openai-responses", "open tool call", responses.filter((entry) => !entry.includes("output_item.done"))],
    ["openai-chat", "bare terminal", [data("[DONE]")]], ["openai-chat", "no finish reason", [START["openai-chat"], data("[DONE]")]],
    ["openai-chat", "one of two choices unfinished", [START["openai-chat"], chatChunk({}, null, { choices: [{ index: 1, delta: { content: "x" }, finish_reason: null }] }), chatChunk({}, "stop"), data("[DONE]")]],
  ];
  for (const [format, label, events] of cases) await assertFails(format, format, events, label);
});

test("a failed attempt has closed its provider connection before the client hears about it", async () => {
  for (const format of PROTOCOLS) {
    for (const [label, events] of [["bad data", [PING[format], data("{broken")]], ["wrong start", [data("[DONE]"), data([1])]]] as const) {
      let closed = false;
      setup.upstream.reply = (res: http.ServerResponse) => {
        res.on("close", () => (closed = true));
        sse([...events], { end: false })(res, null as never);
      };
      const response = await open(format, format);
      assert.equal(response.status, 502, `${format} ${label}`);
      // The socket of this fixture closes one network round trip later.
      for (let i = 0; i < 20 && !closed; i++) await delay(5);
      assert.ok(closed, `${format} ${label}`);
      await response.body!.cancel();
    }
  }
});

test("an empty finish reason is no finish reason", async () => {
  await assertFails("openai-chat", "openai-chat", [chatChunk({ content: "Hel" }, "")], "native");
  for (const client of PROTOCOLS) {
    setup.upstream.reply = sse([chatChunk({ content: "Hello" }, ""), chatChunk({}, "stop"), data("[DONE]")]);
    assert.match(await (await open(client, "openai-chat")).text(), COMPLETE, client);
  }
});

test("calls that share one index are told apart by their IDs", async () => {
  const piece = (id: string, value: string) => chatChunk({ tool_calls: [{ index: 0, id, type: "function", function: { name: `f_${id}`, arguments: value } }] });
  setup.upstream.reply = sse([piece("a", '{"a":'), piece("a", "1}"), piece("b", '{"b":2}'), chatChunk({}, "tool_calls"), data("[DONE]")]);
  const anthropic = new Anthropic({ apiKey: setup.secret, baseURL: setup.ting.origin, maxRetries: 0 });
  const { content } = await anthropic.messages.stream({ model: "via-openai-chat", max_tokens: 5, messages: [{ role: "user", content: "x" }] }).finalMessage();
  assert.deepEqual(content.map((block) => block.type === "tool_use" && [block.id, block.name, block.input]), [["a", "f_a", { a: 1 }], ["b", "f_b", { b: 2 }]]);
});

test("many small content parts take linear time", () => {
  const measure = (count: number) => {
    const state = new StreamState(DEFAULT_LIMITS, new WorkBudget(DEFAULT_LIMITS.maxWorkBytes));
    const decoder = openaiResponses.createDecoder(state);
    const started = performance.now();
    for (let index = 0; index < count; index++) decoder.step({ event: null, data: "" }, { type: "response.output_text.delta", output_index: 0, content_index: index, delta: "a" });
    return performance.now() - started;
  };
  measure(2_000);
  const small = Math.min(measure(2_000), measure(2_000), measure(2_000));
  // Eight times the parts took 60 times as long when every part was visited again.
  assert.ok(measure(16_000) < Math.max(small, 1) * 30);
});

// --- Tool calls that the provider did not finish ---

/** A tool call with the given arguments, then the given end, in every provider format. */
const toolStream = (format: Protocol, pieces: string[], finish: "tool" | "length"): string[] => {
  const all = pieces.join("");
  if (format === "openai-chat") {
    const piece = (value: string, extra: object = {}) => chatChunk({ tool_calls: [{ index: 0, ...extra, function: { ...(extra ? { name: "f" } : {}), arguments: value } }] });
    return [piece("", { id: "c", type: "function" }), ...pieces.map((value) => piece(value)), chatChunk({}, finish === "tool" ? "tool_calls" : "length"), data("[DONE]")];
  }
  if (format === "anthropic-messages") {
    return [
      START[format], event("content_block_start", { index: 0, content_block: { type: "tool_use", id: "c", name: "f", input: {} } }),
      ...pieces.map((value) => event("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: value } })), event("content_block_stop", { index: 0 }),
      event("message_delta", { delta: { stop_reason: finish === "tool" ? "tool_use" : "max_tokens" }, usage: { output_tokens: 1 } }), event("message_stop"),
    ];
  }
  const item = call(all, { status: finish === "tool" ? "completed" : "incomplete" });
  return [added(0, call("", { status: "in_progress" })), ...pieces.map((value) => args(value)), done(0, item), finish === "tool" ? completed([item]) : incomplete([item])];
};

test("a tool call with broken arguments never ends as a completed call", async () => {
  for (const format of PROTOCOLS) {
    for (const client of PROTOCOLS.filter((protocol) => protocol !== format)) {
      for (const pieces of [['{"a":'], ['{"a":1}', "}"], ["[1]"], ["nonsense"]]) {
        const sent = await assertFails(client, format, toolStream(format, pieces, "tool"), `${format} ${pieces}`);
        assert.doesNotMatch(sent, /function_call_arguments\.done|"finish_reason":"tool_calls"|"stop_reason":"tool_use"/, `${client} via ${format}`);
      }
    }
  }
  // Something that follows an unfinished call cannot repair it.
  await assertFails("anthropic-messages", "openai-chat", [...toolStream("openai-chat", ['{"a":'], "length").slice(0, 2), chatChunk({ content: "text" }), chatChunk({}, "length"), data("[DONE]")], "text after an unfinished call");
});

test("a tool call that the output limit cut off is reported as cut off", async () => {
  const openai = new OpenAI({ apiKey: setup.secret, baseURL: `${setup.ting.origin}/v1`, maxRetries: 0 });
  const anthropic = new Anthropic({ apiKey: setup.secret, baseURL: setup.ting.origin, maxRetries: 0 });
  for (const pieces of [['{"a":'], []]) {
    for (const format of PROTOCOLS) {
      setup.upstream.reply = sse(toolStream(format, pieces, "length"));
      if (format !== "openai-chat") {
        const sent = await (await open("openai-chat", format)).text();
        assert.match(sent, /"finish_reason":"length"/);
        assert.doesNotMatch(sent, /"arguments":"\{\}"/, "missing arguments are not invented");
      }
      if (format !== "anthropic-messages") {
        const result = await anthropic.messages.stream({ model: `via-${format}`, max_tokens: 5, messages: [{ role: "user", content: "x" }] }).finalMessage();
        assert.equal(result.stop_reason, "max_tokens");
      }
      if (format !== "openai-responses") {
        const response = await openai.responses.stream({ model: `via-${format}`, input: "x" }).finalResponse();
        assert.deepEqual([response.status, response.incomplete_details?.reason], ["incomplete", "max_output_tokens"]);
        const [item] = response.output;
        assert.deepEqual([item?.type, item?.type === "function_call" && item.status, item?.type === "function_call" && item.arguments], ["function_call", "incomplete", pieces.join("")]);
      }
    }
  }
});

test("single responses follow the same rules for tool arguments", async () => {
  const chat = (value: string, finish: string) => ({ ...TOOL_ANSWER["openai-chat"].body, choices: [{ index: 0, finish_reason: finish, message: { role: "assistant", content: null, tool_calls: [{ id: "c", type: "function", function: { name: "f", arguments: value } }] } }] });
  const responses = (value: string, status: string) => ({ ...TOOL_ANSWER["openai-responses"].body, status, incomplete_details: status === "completed" ? null : { reason: "max_output_tokens" }, output: [call(value, { status })] });
  for (const value of ['{"a":', "[1]"]) {
    setup.upstream.reply = json(chat(value, "tool_calls"));
    for (const client of ["openai-responses", "anthropic-messages"] as const) assert.equal((await setup.post(client, minimal(client, "openai-chat"))).status, 502);
    setup.upstream.reply = json(responses(value, "completed"));
    for (const client of OTHERS) assert.equal((await setup.post(client, minimal(client, "openai-responses"))).status, 502);
  }
  setup.upstream.reply = json(chat('{"a":', "length"));
  const cut = (await (await setup.post("openai-responses", minimal("openai-responses", "openai-chat"))).json()) as any;
  assert.deepEqual([cut.status, cut.output[0].status, cut.output[0].arguments], ["incomplete", "incomplete", '{"a":']);
  setup.upstream.reply = json(responses('{"a":', "incomplete"));
  assert.equal(((await (await setup.post("openai-chat", minimal("openai-chat", "openai-responses"))).json()) as any).choices[0].finish_reason, "length");
  setup.upstream.reply = json({ ...responses("{}", "completed"), output: [call("{}", { status: "in_progress" })] });
  assert.equal((await setup.post("openai-chat", minimal("openai-chat", "openai-responses"))).status, 502, "an unfinished item in a completed response");
});

test("unfinished items in the history are refused by name when they would lose that state", async () => {
  const history = (item: object) => ({ input: [{ role: "user", content: "hi" }, item] });
  const requests = setup.upstream.requests.length;
  for (const format of OTHERS) {
    for (const status of ["in_progress", "incomplete"]) {
      for (const item of [
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Par" }], status }, { type: "function_call", call_id: "c", name: "f", arguments: "{", status },
        { type: "function_call_output", call_id: "c", output: "x", status },
      ]) {
        const response = await setup.post("openai-responses", minimal("openai-responses", format, history(item)));
        assert.equal(response.status, 400);
        assert.equal(((await response.json()) as any).error.param, "input[1].status");
      }
    }
  }
  assert.equal(setup.upstream.requests.length, requests);
  setup.upstream.reply = json(TOOL_ANSWER["openai-chat"].body);
  const finished = { type: "message", role: "assistant", content: [{ type: "output_text", text: "Par" }], status: "completed" };
  assert.equal((await setup.post("openai-responses", minimal("openai-responses", "openai-chat", history(finished)))).status, 200);
  setup.upstream.reply = json(TOOL_ANSWER["openai-responses"].body);
  assert.equal((await setup.post("openai-responses", minimal("openai-responses", "openai-responses", history({ ...finished, status: "incomplete" })))).status, 200, "a Responses provider keeps the state");
});
