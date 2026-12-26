import assert from "node:assert/strict";
import type http from "node:http";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startSocksProxy } from "../support/egress-fixtures.ts";
import { json, named, sse, startUpstream, TOOL_ANSWER, type FakeUpstream } from "../support/fake-upstream.ts";
import { chatgptAt, startVendor, TOKEN_PATH, type FakeVendor } from "../support/fake-vendor.ts";
import { newest, recorded } from "../support/history.ts";
import { minimal, ROUTES } from "../support/inference.ts";
import { Client, startTing, type TestInstance } from "../support/ting.ts";
import type { Protocol } from "../../shared/provider-types.ts";

const PLAN = TOOL_ANSWER["openai-responses"];
let vendor: FakeVendor;
let upstream: FakeUpstream;
let ting: TestInstance;
let admin: Client;
let secret: string;
let account: { id: string };
let provider: { id: string };

beforeEach(async () => {
  vendor = await startVendor();
  upstream = await startUpstream();
  ting = await startTing({ privateUpstreams: new Set([vendor.origin, upstream.origin]), vendors: [chatgptAt(vendor)] });
  admin = new Client(ting.origin);
  await admin.login();
  ({ secret } = (await admin.send("POST", "/api/keys", { name: "client" })).json);
  await signIn();
  [account] = (await admin.send("GET", "/api/accounts")).json.accounts;
  provider = (await admin.send("POST", `/api/accounts/${account.id}/provider`, { name: "Plan" })).json.provider;
  await admin.send("PUT", `/api/providers/${provider.id}/models`, { models: [{ upstreamModel: "real-model", alias: "plan" }] });
  vendor.api = answer(PLAN.events);
});
afterEach(async () => {
  await ting.stop();
  await vendor.close();
  await upstream.close();
});

async function signIn(accountId?: string): Promise<void> {
  const { url } = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "chatgpt", flow: "callback", confirmed: true, ...(accountId ? { accountId } : { label: "Mine" }) })).json.authorization;
  const back = await vendor.approve(url);
  assert.equal((await admin.send("POST", "/api/accounts/authorizations/callback", { response: back.search.slice(1) })).json.authorization.state, "completed");
}

/** Accepts what the real endpoint documents, and nothing else. */
function answer(events: string[], { end = true } = {}) {
  return (res: http.ServerResponse, { path, method, headers, body }: { path: string; method: string; headers: http.IncomingHttpHeaders; body: any }) => {
    if (!vendor.access.has(String(headers.authorization).replace("Bearer ", ""))) return void res.writeHead(401).end();
    if (path === "/v1/models") return json({ models: [{ slug: "real-model", display_name: "Real", visibility: "list" }, { slug: "internal", visibility: "hide" }] })(res, null as never);
    assert.deepEqual([method, path, body.store, body.stream, Array.isArray(body.input)], ["POST", "/v1/responses", false, true, true]);
    for (const name of ["max_output_tokens", "temperature", "top_p", "tools", "metadata"]) assert.equal(name in body, false, name);
    return sse(events, { end })(res, null as never);
  };
}
const post = (protocol: Protocol, body: object) =>
  fetch(ting.origin + ROUTES[protocol], { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, ...(protocol === "anthropic-messages" ? { "anthropic-version": "2023-06-01" } : {}) }, body: JSON.stringify({ ...body, model: "plan" }), signal: AbortSignal.timeout(20_000) });
const inferences = () => vendor.to("/v1/responses");

// The adapter used here is not part of the release. These tests keep a dormant
// implementation from rotting; they say nothing about the real endpoint.

test("OpenAI clients get the answer of a plan, streamed or not, without credentials of the account", async () => {
  for (const protocol of ["openai-chat", "openai-responses"] as const) {
    for (const stream of [false, true]) {
      const response = await post(protocol, minimal(protocol, protocol, { stream }));
      const text = await response.text();
      assert.equal(response.status, 200, text);
      assert.match(text, /Looking /, `${protocol} ${stream}`);
      assert.match(text, /get_weather|city/);
      assert.equal(response.headers.get("content-type")?.startsWith(stream ? "text/event-stream" : "application/json"), true);
      assert.doesNotMatch(text, /synthetic-(?:access|refresh)|real-model/);
      const { headers } = inferences().at(-1)!;
      assert.match(headers.authorization!, /^Bearer synthetic-access-/);
      assert.deepEqual([headers["user-agent"], headers.accept, headers["x-api-key"], headers.cookie], ["ting-router", "text/event-stream", undefined, undefined]);
    }
  }
  const rows = await recorded(ting, 4);
  assert.deepEqual([...new Set(rows.map(({ outcome, provider }) => `${outcome} ${provider}`))], ["completed Plan"]);
  assert.ok(rows.every(({ input, output }) => input !== null && output !== null), "usage comes from the end of the stream");
});

test("a finished response is put together when its last event leaves the output out", async () => {
  const last = PLAN.events.at(-1)!;
  const value = JSON.parse(/data: (.*)/.exec(last)![1]!);
  vendor.api = answer([...PLAN.events.slice(0, -1), named({ ...value, response: { ...value.response, output: [] } })]);
  const body = await (await post("openai-responses", { input: "hi" })).json() as any;
  assert.deepEqual(body.output, (PLAN.body as any).output);
  // An item that was begun and never finished cannot be put together.
  vendor.api = answer([...PLAN.events.slice(0, -1).filter((event) => !/response\.output_item\.done.*"type":"message"/s.test(event)), named({ ...value, response: { ...value.response, output: [] } })]);
  assert.equal((await post("openai-responses", { input: "hi" })).status, 502);
  // A stream that breaks off is no answer.
  vendor.api = answer(PLAN.events.slice(0, -1));
  const broken = await post("openai-responses", { input: "hi" });
  assert.equal(broken.status, 502);
  assert.equal((await broken.json() as any).error.code, "provider_stream_incomplete");
});

test("what a plan does not accept is refused before anything is sent", async () => {
  for (const [protocol, body, param] of [
    ["openai-responses", { input: "hi", max_output_tokens: 5 }, "max_output_tokens"], ["openai-responses", { input: "hi", store: true }, "store"], ["openai-responses", { input: "hi", tools: [{ type: "code_interpreter", container: { type: "auto" } }] }, "tools[0].type"],
    ["openai-chat", { messages: [{ role: "user", content: "hi" }], temperature: 0.2 }, "temperature"], ["openai-chat", { messages: [{ role: "user", content: "hi" }], max_tokens: 5 }, "max_output_tokens"],
  ] as const) {
    const response = await post(protocol, body);
    const { error } = await response.json() as any;
    assert.deepEqual([response.status, error.param], [400, param]);
  }
  // The Messages protocol demands a limit that the plan would ignore, so its clients cannot use one.
  const limited = await post("anthropic-messages", minimal("anthropic-messages"));
  assert.equal(limited.status, 400);
  assert.match(await limited.text(), /max_output_tokens/);
  assert.equal(inferences().length, 0);
  const tools = [{ type: "function", function: { name: "get_weather", parameters: { type: "object", properties: {} } } }];
  assert.equal((await post("openai-chat", { messages: [{ role: "system", content: "Be brief." }, { role: "user", content: "hi" }], tools })).status, 200);
  const { input } = inferences()[0]!.body;
  assert.deepEqual(input.map(({ type, role }: any) => [type, role]), [["additional_tools", "developer"], ["message", "developer"], ["message", "user"]]);
});

test("models are discovered and tested with the account; its connection cannot be edited", async () => {
  assert.deepEqual((await admin.send("POST", `/api/providers/${provider.id}/discover`, {})).json, { outcome: "complete", models: ["real-model"], message: null });
  const result = (await admin.send("POST", `/api/providers/${provider.id}/test`, { upstreamModel: "real-model", acceptCost: true })).json;
  assert.deepEqual([result.outcome, result.status], ["passed", 200]);
  const { json: list, text } = await admin.send("GET", "/api/providers");
  assert.deepEqual([list.providers[0].account, list.providers[0].hasApiKey], [{ id: account.id, label: "Mine", vendor: "chatgpt", available: true }, false]);
  assert.doesNotMatch(text, /synthetic-(?:access|refresh)/);
  assert.equal((await admin.send("PATCH", `/api/providers/${provider.id}`, { baseUrl: upstream.origin })).json.error.code, "provider_uses_account");
  assert.equal((await admin.send("DELETE", `/api/accounts/${account.id}`)).json.error.code, "account_in_use");
});

test("the use of a plan is counted, but never shown as a cost of the API", async () => {
  const price = { model: "real-model", rates: { input: "1", output: "1", cacheRead: "1" }, assumeUncached: true };
  assert.equal((await admin.send("POST", "/api/pricing", { providerId: provider.id, ...price })).json.error.code, "provider_uses_account");
  // One that was stored before is not applied either.
  ting.db.prepare("INSERT INTO price_templates VALUES ('t', ?, 'real-model', 1)").run(provider.id);
  ting.db.exec("INSERT INTO price_versions VALUES ('v', 't', 1, 1000000, 1000000, NULL, NULL, NULL, 1000000, 1, 1)");
  assert.equal((await post("openai-responses", { input: "hi" })).status, 200);
  await recorded(ting, 1);
  const { attempts } = await newest(ting, 1);
  assert.ok(attempts[0]!.output! > 0);
  assert.deepEqual([attempts[0]!.price, attempts[0]!.cost], [null, { usd: null, state: "unknown" }]);
});

test("a refused token is renewed for the next request, never for a repetition of the same one", async () => {
  vendor.access.clear();
  ting.db.prepare("UPDATE accounts SET checked_at = checked_at - 120000").run();
  const refused = await post("openai-responses", { input: "hi" });
  assert.equal(refused.status, 502);
  assert.equal(inferences().length, 1);
  assert.equal((await post("openai-responses", { input: "hi" })).status, 200);
  assert.equal(vendor.to(TOKEN_PATH).at(-1)!.form.grant_type, "refresh_token");
  // Refused right after a renewal: another one would not help.
  vendor.access.clear();
  const renewals = vendor.to(TOKEN_PATH).length;
  for (let i = 0; i < 3; i++) assert.equal((await post("openai-responses", { input: "hi" })).status, 502);
  assert.equal(vendor.to(TOKEN_PATH).length, renewals);
});

test("a renewal goes on when the client that needed it leaves", async () => {
  ting.db.prepare("UPDATE accounts SET expires_at = 1").run();
  const gate = Promise.withResolvers<void>();
  vendor.gate = gate.promise;
  const leaving = new AbortController();
  const gone = fetch(`${ting.origin}/v1/responses`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}` }, body: JSON.stringify({ model: "plan", input: "hi" }), signal: leaving.signal });
  while (vendor.to(TOKEN_PATH).length < 2) await delay(5);
  leaving.abort();
  await assert.rejects(gone);
  gate.resolve();
  vendor.gate = null;
  assert.equal((await post("openai-responses", { input: "hi" })).status, 200);
  assert.equal(vendor.to(TOKEN_PATH).length, 2, "the new refresh token was stored");
});

test("a used-up plan is reported with OpenAI's own code and not repeated", async () => {
  const error = { type: "rate_limit_error", code: "subscription_sharing_usage_limit_exceeded", message: "Limit reached." };
  vendor.api = json({ error }, 429) as never;
  const response = await post("openai-responses", { input: "hi" });
  assert.deepEqual([response.status, response.headers.get("x-should-retry"), (await response.json() as any).error.code], [429, "false", error.code]);
  const base = JSON.parse(/data: (.*)/.exec(PLAN.events[0]!)![1]!).response;
  vendor.api = sse([PLAN.events[0]!, named({ type: "response.failed", response: { ...base, status: "failed", error } } as never)]) as never;
  const late = await (await post("openai-responses", { input: "hi" })).json() as any;
  assert.deepEqual([late.status, late.error.code], ["failed", error.code]);
  const rows = await recorded(ting, 2);
  assert.ok(rows.every(({ code }) => code === "provider_quota_exhausted"));
});

test("without a sign-in nothing is sent; a Combo goes on with its next model and keeps its session", async () => {
  const { id } = (await admin.send("POST", "/api/providers", { name: "Key", format: "openai-chat", baseUrl: `${upstream.origin}/v1`, apiKey: "sk-synthetic" })).json.provider;
  await admin.send("PUT", `/api/providers/${id}/models`, { models: [{ upstreamModel: "other", alias: "other" }] });
  upstream.reply = json(TOOL_ANSWER["openai-chat"].body);
  const { models } = (await admin.send("GET", "/api/combos")).json;
  const byAlias = (alias: string) => models.find((model: any) => model.alias === alias).id;
  assert.equal((await admin.send("POST", "/api/combos", { alias: "best", candidates: [byAlias("plan"), byAlias("other")] })).status, 201);
  const ask = () => fetch(`${ting.origin}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, "x-ting-session-id": "synthetic-session" }, body: JSON.stringify({ model: "best", messages: [{ role: "user", content: "hi" }] }) });
  assert.equal((await ask()).status, 200);
  assert.equal(upstream.requests.length, 0);
  assert.equal((await admin.send("POST", `/api/accounts/${account.id}/disconnect`, {})).json.revocation, "confirmed");
  const before = inferences().length;
  assert.equal((await ask()).status, 200);
  assert.equal(upstream.requests.length, 1);
  assert.equal(ting.db.prepare("SELECT count(*) AS n FROM session_bindings").get()?.n, 1);
  const direct = await post("openai-responses", { input: "hi" });
  assert.deepEqual([direct.status, (await direct.json() as any).error.code], [503, "provider_unavailable"]);
  assert.equal(inferences().length, before);
  await signIn(account.id);
  assert.equal((await post("openai-responses", { input: "hi" })).status, 200, "the provider and its models are used again");
});

test("requests of a plan use the proxy and never go out directly", async () => {
  const proxy = await startSocksProxy();
  await admin.send("PUT", "/api/egress", { enabled: true, proxyUrl: proxy.url, testUrl: vendor.origin });
  assert.equal((await post("openai-responses", { input: "hi" })).status, 200);
  assert.deepEqual([...new Set(proxy.targets)], [new URL(vendor.origin).host]);
  await proxy.close();
  const before = vendor.requests.length;
  assert.equal((await post("openai-responses", { input: "hi" })).status, 502);
  const { json: started } = await admin.send("POST", "/api/accounts/authorizations", { vendor: "chatgpt", flow: "callback", confirmed: true, label: "Second" });
  const back = await vendor.approve(started.authorization.url);
  const finished = (await admin.send("POST", "/api/accounts/authorizations/callback", { response: back.search.slice(1) })).json.authorization;
  assert.deepEqual([finished.state, /proxy/.test(finished.message)], ["failed", true]);
  assert.equal(vendor.requests.length, before);
});
