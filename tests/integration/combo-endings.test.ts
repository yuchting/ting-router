// When an answer counts as begun, how it ended, and what is reported about it.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import type { AttemptReady, AttemptRecord, RequestRecord } from "../../server/inference/telemetry.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { keyOf, startCombo, type ComboSetup } from "../support/combo.ts";
import { chatChunk, data, json, named, sse, TOOL_ANSWER, type FakeUpstream } from "../support/fake-upstream.ts";
import { minimal, PROTOCOLS } from "../support/inference.ts";

type Reply = FakeUpstream["reply"];
let setup: ComboSetup;
afterEach(() => setup?.stop());

const [CHAT, RESPONSES, MESSAGES] = PROTOCOLS as [Protocol, Protocol, Protocol];
const COMPLETE = /\[DONE\]|message_stop|response\.completed/;
const event = (type: string, fields: object = {}) => named({ type, ...fields });

/** Everything reported, in order. */
type Report = ["ready", AttemptReady] | ["attempt", AttemptRecord] | ["request", RequestRecord];
let reports: Report[];
const hooks = {
  ready: (record: AttemptReady) => void reports.push(["ready", record]),
  attempt: (record: AttemptRecord) => void reports.push(["attempt", record]),
  request: (record: RequestRecord) => void reports.push(["request", structuredClone(record)]),
};
const start = async (formats: Protocol[], options: Parameters<typeof startCombo>[1] = {}) => {
  reports = [];
  setup = await startCombo(formats, { hooks, ...options });
};
/** The reports of the next request once it is over: the level, the position, the outcome and the error code. */
const reported = async () => {
  for (let i = 0; i < 400 && reports.at(-1)?.[0] !== "request"; i++) await delay(5);
  const list = reports.splice(0);
  assert.equal(new Set(list.map(([, { traceId }]) => traceId)).size, 1);
  return list.map(([level, record]) => {
    if (level === "ready") return `ready ${record.position}`;
    if (level === "request") return `request ${record.outcome}`;
    return `attempt ${record.position} ${record.outcome}${record.failure ? ` ${record.failure.code}` : ""}`;
  });
};
const choice = (fields: object) => data({ id: "x", object: "chat.completion.chunk", model: "real-a", choices: [fields] });
const chatBody = (fields: object) => ({ ...TOOL_ANSWER[CHAT].body, choices: [{ index: 0, message: { role: "assistant", content: "Hi" }, finish_reason: "stop", ...fields }] });
const responsesBody = (fields: object) => ({ ...TOOL_ANSWER[RESPONSES].body, ...fields });

test("a stream that starts with a failed, empty or contradictory event has not started", async () => {
  const created = (fields: object) => event("response.created", { response: { id: "r", output: [], ...fields } });
  const starts: [Protocol, string, string[]][] = [
    [CHAT, "choice with an error", [choice({ index: 0, delta: { content: "" }, finish_reason: null, error: { code: 502, message: "x" } })]],
    [CHAT, "choice that ends with an error", [choice({ index: 0, delta: {}, finish_reason: "error" }), data("[DONE]")]],
    [CHAT, "empty choice", [choice({}), data("[DONE]")]], [CHAT, "choice without a delta", [choice({ index: 0, content_filter_results: {} }), data({ error: { message: "x", type: "server_error" } })]],
    [CHAT, "reason that is no text", [choice({ index: 0, delta: {}, finish_reason: 5 }), data("[DONE]")]],
    [RESPONSES, "created as failed", [created({ status: "failed", error: { code: "server_error", message: "x" } })]], [RESPONSES, "created as completed", [created({ status: "completed" })]],
    [RESPONSES, "created with an error", [created({ status: "in_progress", error: { code: "server_error", message: "x" } })]], [RESPONSES, "bare terminal", [event("response.completed", { response: { status: "completed", output: [] } })]],
    [MESSAGES, "bare terminal", [event("message_stop")]], [MESSAGES, "content first", [event("content_block_start", { index: 0, content_block: { type: "text", text: "" } })]],
  ];
  for (const [format, label, events] of starts) {
    await start([format, format]);
    Object.assign(setup.replies, { a: sse(events), b: sse(TOOL_ANSWER[format].events) });
    assert.match(await (await setup.ask(format, { stream: true })).text(), COMPLETE, label);
    assert.deepEqual(setup.tried(), ["a", "b"], label);
    const [failed, ...rest] = await reported();
    assert.match(failed!, /^attempt 0 failed /, label);
    assert.deepEqual(rest, ["ready 1", "attempt 1 completed", "request completed"], label);
    // A direct model has nobody else to ask. The client gets an ordinary error.
    assert.ok((await setup.post(format, { ...minimal(format), model: "direct-a", stream: true })).status >= 429, label);
    await setup.stop();
  }
  setup = undefined as never;
});

test("a single answer that failed, is still in progress or has no regular end leads to the next candidate", async () => {
  const cases: [Protocol, string, object][] = [
    [CHAT, "failed choice", chatBody({ error: { code: 502, message: "x" } })], [CHAT, "choice that ends with an error", chatBody({ finish_reason: "error" })], [CHAT, "no choices", { ...chatBody({}), choices: [] }],
    [CHAT, "no finish reason", chatBody({ finish_reason: null })], [CHAT, "no message", chatBody({ message: null })],
    [RESPONSES, "in progress", responsesBody({ status: "in_progress" })], [RESPONSES, "queued", responsesBody({ status: "queued", output: [] })], [RESPONSES, "failed", responsesBody({ status: "failed", error: { code: "server_error", message: "x" } })],
    [RESPONSES, "unknown status", responsesBody({ status: "paused" })], [RESPONSES, "nothing at all", { output: [] }], [MESSAGES, "no stop reason", { ...TOOL_ANSWER[MESSAGES].body, stop_reason: null }],
  ];
  for (const [format, label, body] of cases) {
    for (const client of PROTOCOLS) {
      await start([format, format]);
      Object.assign(setup.replies, { a: json(body), b: json(TOOL_ANSWER[format].body) });
      assert.equal((await setup.ask(client)).status, 200, `${label}, ${client}`);
      assert.deepEqual(setup.tried(), ["a", "b"], `${label}, ${client}`);
      assert.deepEqual((await reported()).slice(1), ["ready 1", "attempt 1 completed", "request completed"], `${label}, ${client}`);
      await setup.stop();
    }
  }
  // An unfinished response is no answer for a direct model either.
  await start([RESPONSES]);
  setup.replies.a = json(responsesBody({ status: "in_progress" }));
  assert.equal((await setup.post(RESPONSES, { ...minimal(RESPONSES), model: "direct-a" })).status, 502);
  assert.deepEqual(await reported(), ["attempt 0 failed provider_invalid_response", "request failed"]);
});

test("cut-off and unusual but regular endings are delivered unchanged and reported as what they are", async () => {
  const stop = (reason: string) => [...TOOL_ANSWER[MESSAGES].events.slice(0, 6), event("message_delta", { delta: { stop_reason: reason } }), event("message_stop")];
  const response = TOOL_ANSWER[RESPONSES].events;
  const incomplete = event("response.incomplete", { response: responsesBody({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }) });
  const cases: [Protocol, string[] | object, string][] = [
    [CHAT, [chatChunk({ content: "a" }), choice({ index: 0, content_filter_offsets: {} }), chatChunk({}, "length"), data("[DONE]")], "incomplete"], [CHAT, [chatChunk({ content: "a" }), chatChunk({}, "content_filter")], "incomplete"],
    [CHAT, [chatChunk({ content: "a" }), chatChunk({}, "vendor_reason"), data("[DONE]")], "unknown"], [CHAT, [chatChunk({}, "stop"), data("[DONE]")], "completed"], [CHAT, [chatChunk({ function_call: {} }), chatChunk({}, "function_call")], "completed"],
    [CHAT, chatBody({ finish_reason: "length", native_finish_reason: "MAX" }), "incomplete"], [CHAT, chatBody({ finish_reason: "vendor_reason" }), "unknown"], [CHAT, chatBody({}), "completed"],
    [RESPONSES, [...response.slice(0, -1), incomplete], "incomplete"], [RESPONSES, response, "completed"], [RESPONSES, responsesBody({ status: "incomplete" }), "incomplete"], [RESPONSES, responsesBody({ status: undefined }), "unknown"],
    [MESSAGES, stop("max_tokens"), "incomplete"], [MESSAGES, stop("pause_turn"), "incomplete"], [MESSAGES, stop("refusal"), "incomplete"], [MESSAGES, stop("end_turn"), "completed"], [MESSAGES, stop("vendor_reason"), "unknown"],
    [MESSAGES, { ...TOOL_ANSWER[MESSAGES].body, stop_reason: "model_context_window_exceeded" }, "incomplete"],
  ];
  for (const [format, answer, outcome] of cases) {
    await start([format, format]);
    const stream = Array.isArray(answer);
    setup.replies.a = stream ? sse(answer) : json(answer);
    const text = await (await setup.ask(format, { stream })).text();
    if (stream) assert.ok(text.startsWith(answer.join("").replaceAll(/"model":"real-(?:a|model)"/g, '"model":"best"')), text);
    else assert.deepEqual(JSON.parse(text), { ...JSON.parse(JSON.stringify(answer)), model: "best" });
    assert.deepEqual([setup.tried(), await reported()], [["a"], ["ready 0", `attempt 0 ${outcome}`, `request ${outcome}`]], JSON.stringify(answer).slice(-200));
    await setup.stop();
  }
  // The same for a translated answer.
  await start([MESSAGES]);
  setup.replies.a = sse(stop("max_tokens"));
  assert.match(await (await setup.ask(CHAT, { stream: true })).text(), /"finish_reason":"length"/);
  assert.deepEqual(await reported(), ["ready 0", "attempt 0 incomplete", "request incomplete"]);
});

test("a native response.failed after the start is delivered, and reported as a failure without any secret", async () => {
  await start([RESPONSES, RESPONSES]);
  const failed = event("response.failed", { response: responsesBody({ status: "failed", error: { code: "server_error", message: `down ${keyOf("a")}` } }) });
  setup.replies.a = sse([...TOOL_ANSWER[RESPONSES].events.slice(0, 7), failed]);
  const text = await (await setup.ask(RESPONSES, { stream: true })).text();
  assert.match(text, /event: response\.failed/);
  assert.doesNotMatch(text, /event: error|response\.completed|sk-synthetic/);
  assert.deepEqual(setup.tried(), ["a"]);
  assert.deepEqual(await reported(), ["ready 0", "attempt 0 failed provider_server_error", "request failed"]);
  setup.replies.a = sse([TOOL_ANSWER[RESPONSES].events[0]!, event("response.failed", { response: { status: "failed", error: { code: keyOf("a"), message: "x" } } })]);
  await (await setup.ask(RESPONSES, { stream: true })).text();
  assert.deepEqual(await reported(), ["ready 0", "attempt 0 failed provider_error", "request failed"]);
  // A completed response that carries an error is no success.
  setup.replies.a = sse([...TOOL_ANSWER[RESPONSES].events.slice(0, 7), event("response.completed", { response: { status: "completed", output: [], error: { code: "server_error", message: "x" } } })]);
  assert.doesNotMatch(await (await setup.ask(RESPONSES, { stream: true })).text(), COMPLETE);
  assert.deepEqual(await reported(), ["ready 0", "attempt 0 failed provider_server_error", "request interrupted"]);

  // A single answer of a direct model is passed on as it is.
  const direct = { ...minimal(RESPONSES), model: "direct-a" };
  setup.replies.a = json(responsesBody({ status: "failed", error: { code: "server_error", message: "x" } }));
  assert.equal((await setup.post(RESPONSES, direct)).status, 200);
  assert.deepEqual(await reported(), ["ready 0", "attempt 0 failed provider_server_error", "request failed"]);
  setup.replies.a = json(responsesBody({ status: "cancelled" }));
  assert.equal((await setup.post(RESPONSES, direct)).status, 200);
  assert.deepEqual(await reported(), ["ready 0", "attempt 0 canceled", "request canceled"]);
  // Somebody stopped it at the provider, so a Combo does not start it again elsewhere.
  setup.reset();
  assert.equal((await setup.ask(RESPONSES)).status, 502);
  assert.deepEqual([setup.tried(), await reported()], [["a"], ["attempt 0 canceled provider_canceled", "request failed"]]);
});

test("errors after the start, timeouts and clients that leave have one final report each", async () => {
  await start([CHAT, CHAT], { limits: { idleTimeoutMs: 1_000 } });
  const first = chatChunk({ content: "a" });
  const broken: [string, Reply, string][] = [
    ["error in a choice", sse([first, choice({ index: 0, delta: {}, finish_reason: "error", error: { code: "server_error", message: "x" } })]), "provider_server_error"],
    ["error event", sse([first, data({ error: { message: "x", type: "overloaded_error" } })]), "provider_overloaded"], ["early end", sse([first]), "provider_stream_incomplete"], ["no more data", sse([first], { end: false }), "timeout"],
  ];
  for (const [label, reply, code] of broken) {
    setup.reset();
    setup.replies.a = reply;
    const text = await (await setup.ask(CHAT, { stream: true })).text();
    assert.match(text.trim().split("\n\n").at(-1)!, /^data: \{"error"/, label);
    assert.doesNotMatch(text, COMPLETE, label);
    assert.deepEqual([setup.tried(), await reported()], [["a"], ["ready 0", `attempt 0 failed ${code}`, "request interrupted"]], label);
  }
  // The client leaves: before the answer, and in the middle of it.
  for (const begun of [false, true]) {
    setup.reset();
    const controller = new AbortController();
    const arrived = new Promise<void>((resolve) => {
      setup.replies.a = (res, request) => {
        if (begun) sse([first], { end: false })(res, request);
        resolve();
      };
    });
    const pending = setup.ask(CHAT, { stream: true }, { signal: controller.signal });
    await arrived;
    if (begun) await (await pending).body!.getReader().read();
    controller.abort();
    if (!begun) await assert.rejects(pending);
    assert.deepEqual([setup.tried(), await reported()], [["a"], [...(begun ? ["ready 0"] : []), "attempt 0 canceled", "request canceled"]]);
  }
  // Skipped candidates and refused requests.
  setup.providers.update(setup.providerId("a"), { enabled: false });
  setup.replies.b = json(TOOL_ANSWER[CHAT].body);
  await setup.ask(CHAT);
  assert.deepEqual(await reported(), ["attempt 0 skipped provider_unavailable", "ready 1", "attempt 1 completed", "request completed"]);
  await setup.ask(CHAT, { messages: 5 });
  assert.deepEqual(await reported(), ["request failed"]);
});

test("exhausted quota and spend limits end the request, and neither this server nor the SDKs repeat it", async () => {
  await start([CHAT, MESSAGES, CHAT]);
  setup.replies.c = json(TOOL_ANSWER[CHAT].body);
  const quota = { message: "x", type: "insufficient_quota", code: "insufficient_quota" };
  const spend = { type: "rate_limit_error", message: "x", details: { error_code: "enforced_spend_limit_reached", other: "y" } };
  const order = (...names: string[]) => setup.combos.update(setup.combo.id, { candidates: names.map(setup.modelId) });
  const options = { apiKey: setup.secret, maxRetries: 2 };
  const openai = new OpenAI({ ...options, baseURL: `${setup.ting.origin}/v1` });
  const anthropic = new Anthropic({ ...options, baseURL: setup.ting.origin });
  const messages = [{ role: "user" as const, content: "hi" }];
  const asks = [() => openai.chat.completions.create({ model: "best", messages }), () => anthropic.messages.create({ model: "best", max_tokens: 9, messages })];
  for (const [name, error] of [["a", quota], ["a", { message: "x", type: "server_error", code: "insufficient_quota" }], ["b", spend], ["b", { ...spend, type: "api_error" }]] as const) {
    order(name, "c");
    for (const status of [408, 409, 429, 500, 503, 529]) {
      setup.replies[name] = json({ type: "error", error }, status, { "retry-after": "0" });
      for (const ask of asks) {
        setup.reset();
        await assert.rejects(ask(), (thrown: any) => thrown.status === status && thrown.headers.get("x-should-retry") === "false");
        assert.deepEqual(setup.tried(), [name], `${status} ${JSON.stringify(error)}`);
      }
    }
    // Also inside a response with status 200.
    setup.reset();
    setup.replies[name] = json({ type: "error", error });
    const response = await setup.ask(CHAT);
    assert.deepEqual([response.status, response.headers.get("x-should-retry"), setup.tried()], [429, "false", [name]].with(0, error.type === "api_error" || error.type === "server_error" ? response.status : 429));
    await response.text();
  }
  // Ordinary limits, and words that only look alike, are still temporary.
  for (const [name, error] of [["a", { message: "insufficient_quota", type: "rate_limit_error" }], ["a", { ...quota, type: "tokens", code: "rate_limit_exceeded" }], ["b", { type: "rate_limit_error", message: "enforced_spend_limit_reached", details: { error_code: "other" } }], ["b", { type: "overloaded_error", message: "x" }]] as const) {
    order(name, "c");
    setup.reset();
    setup.replies[name] = json({ type: "error", error }, 429);
    assert.equal((await setup.ask(CHAT)).status, 200);
    assert.deepEqual(setup.tried(), [name, "c"]);
  }
});
