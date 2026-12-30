// What the gateway records about requests and attempts, over real HTTP.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Pricing } from "../../server/pricing.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { startCombo, type ComboSetup } from "../support/combo.ts";
import { chatChunk, data, json, named, sse, TOOL_ANSWER } from "../support/fake-upstream.ts";
import { newest, recorded } from "../support/history.ts";
import { minimal, PROTOCOLS } from "../support/inference.ts";

let setup: ComboSetup;
afterEach(() => setup?.stop());

const [CHAT, RESPONSES, MESSAGES] = PROTOCOLS as [Protocol, Protocol, Protocol];
const COUNTS: Record<Protocol, object> = {
  "openai-chat": { input: 20, uncachedInput: 15, cacheRead: 5, cacheWrite: null, output: 7 },
  "openai-responses": { input: 20, uncachedInput: 15, cacheRead: 5, cacheWrite: null, output: 7, reasoning: 0 },
  "anthropic-messages": { input: 20, uncachedInput: 15, cacheRead: 5, cacheWrite: 0, output: 7 },
};
const picked = (from: object, names: object) => Object.fromEntries(Object.keys(names).map((name) => [name, (from as Record<string, unknown>)[name]]));
const attempts = async (count: number) => (await newest(setup.ting, count)).attempts;

test("usage is read from the provider's own answer, native and translated, streamed or not", async () => {
  setup = await startCombo(PROTOCOLS as Protocol[]);
  let count = 0;
  for (const [index, format] of PROTOCOLS.entries()) {
    const name = "abc"[index]!;
    for (const client of PROTOCOLS) {
      for (const stream of [false, true]) {
        setup.replies[name] = stream ? sse(TOOL_ANSWER[format].events) : json(TOOL_ANSWER[format].body);
        const response = await setup.post(client, { ...minimal(client), model: `direct-${name}`, stream });
        assert.equal(response.status, 200);
        await response.text();
        const { request, attempts } = await newest(setup.ting, ++count);
        const label = `${client} from ${format}, stream ${stream}`;
        assert.deepEqual(picked(attempts[0]!, COUNTS[format]), COUNTS[format], label);
        assert.deepEqual([attempts.length, attempts[0]!.usage, attempts[0]!.reportedModel, attempts[0]!.upstreamModel, attempts[0]!.outcome], [1, "final", "real-model", `real-${name}`, "completed"], label);
        assert.deepEqual([request.outcome, request.protocol, request.stream, request.route!.alias, request.keyName, request.code], ["completed", client, stream, `direct-${name}`, "client", null], label);
      }
    }
  }
  const { totals } = await setup.ting.history.usage({ from: 0, to: Date.now() + 1 });
  assert.deepEqual([totals.requests, totals.attempts, totals.tokens.output.known, totals.tokens.cacheWrite.unknownAttempts], [18, 18, String(18 * 7), 12]);
});

test("what is recorded never changes what the client gets or what the provider is asked", async () => {
  setup = await startCombo([CHAT]);
  const events = TOOL_ANSWER[CHAT].events.filter((event) => !event.includes('"usage"'));
  setup.replies.a = sse(events);
  const text = await (await setup.post(CHAT, { ...minimal(CHAT), model: "direct-a", stream: true })).text();
  assert.equal(text, events.join("").replaceAll('"real-model"', '"direct-a"'));
  assert.equal("stream_options" in setup.upstream.requests.at(-1)!.body, false, "no option is added to get counts");
  const [attempt] = await attempts(1);
  assert.deepEqual([attempt!.usage, attempt!.input, attempt!.output, attempt!.cost], [null, null, null, { usd: null, state: "unknown" }]);
  // A last chunk with counts only is passed on as well, and counted once although it repeats earlier ones.
  const usage = (output: number) => ({ usage: { prompt_tokens: 4, completion_tokens: output, prompt_tokens_details: { cached_tokens: 0 } } });
  const counted = [chatChunk({ content: "a" }, null, usage(1)), chatChunk({ content: "b" }, null, usage(2)), chatChunk({}, "stop", usage(3)), data({ choices: [], model: "real-model", ...usage(3) }), data("[DONE]")];
  setup.replies.a = sse(counted);
  assert.equal(await (await setup.post(CHAT, { ...minimal(CHAT), model: "direct-a", stream: true })).text(), counted.join("").replaceAll('"real-model"', '"direct-a"'));
  assert.deepEqual((await attempts(2))[0]!.output, 3);
});

test("a fallback records each attempt with its own counts, and the request once", async () => {
  setup = await startCombo([CHAT, CHAT, MESSAGES]);
  // Failed, but the provider says that it counted tokens.
  setup.replies.a = json({ error: { message: "x", type: "server_error" }, model: "real-a", usage: { prompt_tokens: 50, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 0 } } });
  setup.replies.b = json({ error: { message: "x" } }, 503);
  setup.replies.c = json(TOOL_ANSWER[MESSAGES].body);
  assert.equal((await setup.ask(CHAT)).status, 200);
  const { request, attempts } = await newest(setup.ting, 1);
  assert.deepEqual(attempts.map(({ position, provider, outcome, code, status, usage, output, contacted }) => [position, provider, outcome, code, status, usage, output, contacted]), [
    [0, "a", "failed", "provider_server_error", 502, "final", 1, true], [1, "b", "failed", "provider_server_error", 503, null, null, true], [2, "c", "completed", null, null, "final", 7, true],
  ]);
  assert.deepEqual([request.outcome, request.attempts, request.route], ["completed", 3, { kind: "combo", id: setup.combo.id, alias: "best" }]);
  const { totals, outcomes, groups } = await setup.ting.history.usage({ from: 0, to: Date.now() + 1 });
  assert.deepEqual([totals.requests, totals.attempts, totals.tokens.output, outcomes], [1, 3, { known: "8", unknownAttempts: 1 }, { completed: 1 }]);
  assert.deepEqual(groups.provider.rows.map(({ label, requests }) => [label, requests]).sort(), [["a", 1], ["b", 1], ["c", 1]]);
  const [row] = await recorded(setup.ting, 1);
  assert.deepEqual([row!.input, row!.output, row!.unknownAttempts, row!.provider], ["70", "8", 1, "c"]);

  // Not contacted: disabled, and a prompt of which nothing is left in this format.
  setup.providers.update(setup.providerId("a"), { enabled: false });
  setup.replies.b = json(TOOL_ANSWER[CHAT].body);
  setup.combos.update(setup.combo.id, { candidates: ["a", "c", "b"].map(setup.modelId) });
  assert.equal((await setup.ask(CHAT, { messages: [{ role: "user", content: [{ type: "input_audio", input_audio: { data: "AA==", format: "wav" } }] }] })).status, 200);
  assert.deepEqual((await newest(setup.ting, 2)).attempts.map(({ outcome, contacted, usage, upstreamModel, cost }) => [outcome, contacted, usage, upstreamModel, cost.state]), [
    ["skipped", false, null, null, null], ["failed", false, null, "real-c", null], ["completed", true, "final", "real-b", "unknown"],
  ]);
});

test("streams that break off or are canceled keep the known counts, and do not take interim output for the result", async () => {
  setup = await startCombo([MESSAGES, RESPONSES]);
  const ask = (name: string, client: Protocol, signal?: AbortSignal) => setup.post(client, { ...minimal(client), model: `direct-${name}`, stream: true }, signal ? { signal } : {});
  setup.replies.a = sse(TOOL_ANSWER[MESSAGES].events.slice(0, 5));
  await (await ask("a", MESSAGES)).text();
  let { request, attempts: [attempt] } = await newest(setup.ting, 1);
  assert.deepEqual([request.outcome, request.code, attempt!.outcome, attempt!.usage, attempt!.input, attempt!.output, attempt!.readyMs !== null], ["interrupted", "provider_stream_incomplete", "failed", "partial", 20, null, true]);

  setup.replies.a = sse(TOOL_ANSWER[MESSAGES].events.slice(0, 5), { end: false });
  for (const client of [MESSAGES, CHAT]) {
    const count = (await recorded(setup.ting, 1)).length;
    const controller = new AbortController();
    const response = await ask("a", client, controller.signal);
    await response.body!.getReader().read();
    controller.abort();
    ({ request, attempts: [attempt] } = await newest(setup.ting, count + 1));
    assert.deepEqual([request.outcome, attempt!.outcome, attempt!.usage, attempt!.input, attempt!.output], ["canceled", "canceled", "partial", 20, null], client);
  }
  // The final event reports a failure and what it cost.
  const failed = named({ type: "response.failed", response: { status: "failed", output: [], error: { code: "server_error", message: "x" }, usage: { input_tokens: 9, output_tokens: 2, input_tokens_details: { cached_tokens: 0 } } } } as never);
  setup.replies.b = sse([...TOOL_ANSWER[RESPONSES].events.slice(0, 7), failed]);
  for (const [client, outcome] of [[RESPONSES, "failed"], [CHAT, "interrupted"]] as const) {
    const count = (await recorded(setup.ting, 1)).length;
    await (await ask("b", client)).text();
    ({ request, attempts: [attempt] } = await newest(setup.ting, count + 1));
    assert.deepEqual([request.outcome, attempt!.outcome, attempt!.code, attempt!.usage, attempt!.output], [outcome, "failed", "provider_server_error", "final", 2], client);
  }
});

test("refused requests are kept without an invented key or attempt, and only a limited number of them", async () => {
  setup = await startCombo([CHAT]);
  setup.replies.a = json(TOOL_ANSWER[CHAT].body);
  const { post } = setup;
  const minimalBody = { ...minimal(CHAT), model: "direct-a" };
  assert.equal((await post(CHAT, minimalBody, { headers: { authorization: "Bearer wrong-synthetic-key" } })).status, 401);
  assert.equal((await fetch(setup.ting.tlsOrigin + "/v1/chat/completions", { method: "POST", body: "{}" })).status, 403);
  assert.equal((await post(CHAT, minimalBody, { headers: { "content-type": "text/plain" } })).status, 415);
  assert.equal((await post(CHAT, { ...minimalBody, model: "private-unknown-name" })).status, 404);
  assert.equal((await post(CHAT, "{")).status, 400);
  const rows = (await recorded(setup.ting, 5)).toReversed();
  assert.deepEqual(rows.map(({ outcome, status, code, keyName, route, attempts }) => [outcome, status, code, keyName, route, attempts]), [
    ["denied", 401, "invalid_api_key", null, null, 0], ["denied", 403, "insecure_transport", null, null, 0], ["denied", 415, "unsupported_media_type", "client", null, 0], ["failed", 404, "model_not_found", "client", null, 0],
    ["failed", 400, "invalid_json", "client", null, 0],
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /private|wrong-synthetic/);
  // Other paths and methods are not requests to a model.
  for (const path of ["/v1/models", "/v1/other", "/v1/chat/completions"]) await fetch(setup.ting.origin + path);
  await Promise.all(Array.from({ length: 200 }, () => post(CHAT, minimalBody, { headers: { authorization: "Bearer wrong" } })));
  await delay(100);
  const refused = (await recorded(setup.ting, 5)).filter(({ keyId }) => keyId === null).length;
  const { suppressed } = await setup.ting.history.status();
  // A new minute can begin meanwhile, which allows for 60 more. A page has at most 200 rows.
  assert.ok(refused <= 120 && refused >= 60 && refused + suppressed === 202, `${refused} recorded, ${suppressed} counted`);
});

test("the price is that of the provider and its billed model at the end of the attempt; later changes do not alter it", async () => {
  setup = await startCombo([CHAT, CHAT]);
  const pricing = new Pricing(setup.ting.db);
  const rates = (input: string, extra: object = {}) => ({ rates: { input, cacheRead: "0.5", output: "10", ...extra } });
  const good = TOOL_ANSWER[CHAT].body as Record<string, unknown>;
  Object.assign(setup.replies, { a: json({ ...good, model: "real-a" }), b: json({ ...good, model: "real-a-2026" }) });
  const ask = async (name: string, count: number) => {
    await setup.post(CHAT, { ...minimal(CHAT), model: `direct-${name}` });
    return (await attempts(count))[0]!;
  };
  assert.deepEqual((await ask("a", 1)).cost, { usd: null, state: "unknown" });
  const price = pricing.create({ providerId: setup.providerId("a"), model: "real-a", ...rates("1") });
  // 15 not cached at 1, 5 cached at 0.5, 7 output at 10, per million.
  const first = await ask("a", 2);
  assert.deepEqual([first.cost, first.price!.version, first.price!.versionId], [{ usd: "0.0000875", state: "complete" }, 1, price.current.id]);
  // Another provider and a public name do not share it.
  pricing.create({ providerId: setup.providerId("a"), model: "direct-b", ...rates("9") });
  assert.equal((await ask("b", 3)).cost.state, "unknown");
  // The configured name is the second choice, the name in the answer the first.
  const configured = pricing.create({ providerId: setup.providerId("b"), model: "real-b", ...rates("2") });
  assert.deepEqual((await ask("b", 4)).price!.versionId, configured.current.id);
  const reported = pricing.create({ providerId: setup.providerId("b"), model: "real-a-2026", ...rates("3", { cacheRead: null }) });
  const served = await ask("b", 5);
  assert.deepEqual([served.price!.versionId, served.cost], [reported.current.id, { usd: "0.000115", state: "partial" }]);

  // During an attempt.
  setup.replies.a = async (res, request) => {
    pricing.update(price.id, { ...rates("100"), basedOn: 1 });
    json({ ...good, model: "real-a" })(res, request);
  };
  const second = await ask("a", 6);
  assert.deepEqual([second.price!.version, second.cost.usd], [2, "0.0015725"]);
  setup.providers.remove(setup.providerId("a"));
  const all = await recorded(setup.ting, 6);
  assert.deepEqual((await setup.ting.history.find(all.at(-2)!.traceId))!.attempts[0], first, "neither a new version nor a deleted provider changes it");
});

test("requests at the same time are recorded once each", async () => {
  setup = await startCombo([CHAT]);
  setup.replies.a = json(TOOL_ANSWER[CHAT].body);
  await Promise.all(Array.from({ length: 30 }, () => setup.ask(CHAT).then((response) => response.text())));
  const rows = await recorded(setup.ting, 30);
  assert.equal(new Set(rows.map(({ traceId }) => traceId)).size, 30);
  assert.equal(rows.length, 30);
});

/** Counts, model and state of the newest request's attempts. */
const seen = async (count: number) => (await attempts(count)).map(({ usage, input, output, reportedModel, outcome }) => [usage, input, output, reportedModel, outcome]);

test("a stream gives its output count only at its real end: several choices, late counts, and a stop without a count", async () => {
  setup = await startCombo([CHAT, MESSAGES]);
  const usage = (output: number) => ({ usage: { prompt_tokens: 4, completion_tokens: output, prompt_tokens_details: { cached_tokens: 0 } } });
  const choice = (index: number, reason: string | null, extra: object = {}) => data({ model: "real-model", choices: [{ index, delta: { content: "x" }, finish_reason: reason }], ...extra });
  const late = data({ model: "real-model", ...usage(9) });
  let count = 0;
  const ask = async (name: string, client: Protocol, events: string[], end = true) => {
    setup.replies[name] = sse(events, { end });
    const response = await setup.post(client, { ...minimal(client), model: `direct-${name}`, stream: true });
    const text = await response.text();
    return { text, attempts: await seen(++count) };
  };
  const two = [choice(0, null, usage(1)), choice(1, null), choice(0, "stop", usage(3))];
  assert.deepEqual((await ask("a", CHAT, two)).attempts, [["partial", 4, null, "real-model", "failed"]], "the second choice did not end");
  const native = await ask("a", CHAT, [...two, choice(1, "stop"), late, data("[DONE]")]);
  assert.deepEqual(native.attempts, [["final", 4, 9, "real-model", "completed"]]);
  assert.equal(native.text, [...two, choice(1, "stop"), late, data("[DONE]")].join("").replaceAll("real-model", "direct-a"), "the client gets everything unchanged");
  assert.deepEqual((await ask("a", CHAT, [...two, choice(1, "stop"), data("[DONE]")])).attempts, [["partial", 4, null, "real-model", "completed"]]);
  for (const client of [RESPONSES, MESSAGES]) {
    assert.deepEqual((await ask("a", client, [choice(0, null, usage(1)), choice(0, "stop"), late, data("[DONE]")])).attempts, [["final", 4, 9, "real-model", "completed"]], client);
    assert.deepEqual((await ask("a", client, [choice(0, null, usage(1)), choice(0, null, usage(2))])).attempts, [["partial", 4, null, "real-model", "failed"]], client);
  }
  const events = TOOL_ANSWER[MESSAGES].events;
  const silent = named({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null } } as never);
  for (const client of [MESSAGES, CHAT]) {
    assert.deepEqual((await ask("b", client, [...events.slice(0, -2), silent, events.at(-1)!])).attempts, [["partial", 20, null, "real-model", "completed"]], client);
    // The final count has arrived, although the end of the stream has not.
    assert.deepEqual((await ask("b", client, events.slice(0, -1))).attempts, [["final", 20, 7, "real-model", "failed"]], client);
  }
});

test("the model next to the final counts is the one that is billed; an earlier name is only the second choice", async () => {
  setup = await startCombo([CHAT, RESPONSES]);
  const pricing = new Pricing(setup.ting.db);
  const id = setup.providerId("a");
  pricing.create({ providerId: id, model: "route-alias", rates: { input: "100", output: "100" } });
  const billed = pricing.create({ providerId: id, model: "served-2026", rates: { input: "1", output: "1" } });
  const chunk = (model: unknown, extra: object) => data({ model, choices: [], ...extra });
  const usage = { usage: { prompt_tokens: 10, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } } };
  const start = chunk("route-alias", { choices: [{ index: 0, delta: { content: "x" }, finish_reason: "stop" }] });
  let count = 0;
  const ask = async (name: string, client: Protocol, events: string[]) => {
    setup.replies[name] = sse(events);
    await (await setup.post(client, { ...minimal(client), model: `direct-${name}`, stream: true })).text();
    return (await attempts(++count))[0]!;
  };
  for (const client of [CHAT, MESSAGES]) {
    const attempt = await ask("a", client, [start, chunk("served-2026", usage), data("[DONE]")]);
    assert.deepEqual([attempt.reportedModel, attempt.price!.versionId, attempt.cost.usd], ["served-2026", billed.current.id, "0.00002"], client);
    // No valid name there: the earlier one counts.
    for (const model of [undefined, "", 5, " x"]) assert.equal((await ask("a", client, [start, chunk(model, usage), data("[DONE]")])).reportedModel, "route-alias");
  }
  // A late name without counts is no evidence.
  assert.equal((await ask("a", CHAT, [start, chunk("other", {}), data("[DONE]")])).reportedModel, "route-alias");
  const events = TOOL_ANSWER[RESPONSES].events;
  const last = events.at(-1)!.replaceAll("real-model", "served-2026");
  assert.equal((await ask("b", RESPONSES, [...events.slice(0, -1), last])).reportedModel, "served-2026");
});

test("an error response with counts is recorded as billed, apart from the attempt that then succeeds", async () => {
  setup = await startCombo([CHAT, MESSAGES, CHAT]);
  const pricing = new Pricing(setup.ting.db);
  pricing.create({ providerId: setup.providerId("a"), model: "billed-a", rates: { input: "1", cacheRead: "0", output: "2" } });
  pricing.create({ providerId: setup.providerId("c"), model: "real-model", rates: { input: "10", cacheRead: "0", output: "10" } });
  setup.replies.a = json({ error: { message: "overloaded", type: "vendor.private-label", code: "private_code_77" }, model: "billed-a", usage: { prompt_tokens: 50, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 0 } } }, 503);
  setup.replies.b = json({ type: "error", error: { type: "overloaded_error", message: "busy" }, usage: { input_tokens: -1, output_tokens: "x" }, model: "" }, 529);
  setup.replies.c = json(TOOL_ANSWER[CHAT].body);
  const response = await setup.ask(CHAT);
  assert.equal(response.status, 200);
  assert.doesNotMatch(await response.text(), /billed-a|private/);
  const { attempts } = await newest(setup.ting, 1);
  assert.deepEqual(attempts.map(({ provider, outcome, code, status, usage, input, output, reportedModel, cost }) => [provider, outcome, code, status, usage, input, output, reportedModel, cost]), [
    ["a", "failed", "provider_server_error", 503, "final", 50, 3, "billed-a", { usd: "0.000056", state: "complete" }],
    ["b", "failed", "provider_overloaded", 529, null, null, null, null, { usd: null, state: "unknown" }],
    ["c", "completed", null, null, "final", 20, 7, "real-model", { usd: "0.00022", state: "complete" }],
  ]);
  const [row] = await recorded(setup.ting, 1);
  assert.deepEqual([row!.input, row!.output, row!.unknownAttempts, row!.cost], ["70", "10", 1, { usd: "0.000276", state: "partial" }]);
  const { totals } = await setup.ting.history.usage({ from: 0, to: Date.now() + 1, providerId: setup.providerId("a") });
  assert.deepEqual([totals.requests, totals.attempts, totals.cost.known], [1, 1, "0.000056"]);

  // The client still gets what the provider said, and an error that cannot be read stays unknown.
  setup.replies.a = json({ error: { message: "m", type: "vendor.private-label", code: "private_code_77" }, usage: { prompt_tokens: 5, completion_tokens: 0 } }, 400);
  const direct = await setup.post(CHAT, { ...minimal(CHAT), model: "direct-a" });
  const body = await direct.json() as { error: { code: string }; usage?: unknown };
  assert.deepEqual([direct.status, body.error.code, body.usage], [400, "private_code_77", undefined]);
  const refused = await newest(setup.ting, 2);
  assert.deepEqual([refused.request.code, refused.attempts[0]!.code, refused.attempts[0]!.input, refused.attempts[0]!.output], ["provider_request_rejected", "provider_request_rejected", 5, 0]);
  setup.replies.a = json({ error: { message: "m" }, usage: { prompt_tokens: 5, completion_tokens: 0 }, padding: "x".repeat(70_000) }, 500);
  assert.equal((await setup.post(CHAT, { ...minimal(CHAT), model: "direct-a" })).status, 500);
  assert.deepEqual(await seen(3), [[null, null, null, null, "failed"]]);
  await setup.ting.history.status();
  assert.doesNotMatch(JSON.stringify([await setup.ting.history.events({}), await recorded(setup.ting, 3)]), /private/, "no label of a provider is kept, also without detail logs");
});
