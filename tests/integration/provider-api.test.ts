import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { startSocksProxy } from "../support/egress-fixtures.ts";
import { json, startUpstream, TOOL_ANSWER, type FakeUpstream } from "../support/fake-upstream.ts";
import { PROTOCOLS, PROVIDER_KEY, providerBase } from "../support/inference.ts";
import { Client, startTing, type TestInstance } from "../support/ting.ts";

let ting: TestInstance;
let upstream: FakeUpstream;
let admin: Client;

beforeEach(async () => {
  upstream = await startUpstream();
  ting = await startTing({ privateUpstreams: new Set([upstream.origin]) });
  admin = new Client(ting.origin);
  await admin.login();
});
afterEach(async () => {
  await ting.stop();
  await upstream.close();
});

const create = async (format: (typeof PROTOCOLS)[number] = "openai-chat", extra: object = {}) =>
  (await admin.send("POST", "/api/providers", { name: format, format, baseUrl: providerBase(upstream.origin, format), apiKey: PROVIDER_KEY, ...extra })).json.provider;

test("provider and egress routes need an admin session, and /setup does not offer them", async () => {
  const { id } = await create();
  const anonymous = new Client(ting.origin);
  const recovery = new Client(`${ting.origin}/setup`);
  await recovery.login();
  const routes: [string, string, object?][] = [
    ["GET", "/api/providers"], ["POST", "/api/providers", {}], ["PATCH", `/api/providers/${id}`, {}], ["DELETE", `/api/providers/${id}`], ["PUT", `/api/providers/${id}/models`, { models: [] }],
    ["POST", `/api/providers/${id}/discover`, {}], ["POST", `/api/providers/${id}/test`, {}], ["GET", "/api/egress"], ["PUT", "/api/egress", {}], ["POST", "/api/egress/test", {}],
  ];
  for (const [method, path, body] of routes) {
    assert.equal((await anonymous.send(method, path, body)).status, 401, `${method} ${path}`);
    assert.equal((await recovery.send(method, path, body)).status, 404, `${method} /setup${path}`);
    if (method !== "GET") assert.equal((await admin.send(method, path, body, { origin: "https://evil.example" })).status, 403, `${method} ${path}`);
  }
  assert.equal(upstream.requests.length, 0);
});

test("a provider can be created, edited, disabled and deleted without ever returning its secrets", async () => {
  const created = await admin.send("POST", "/api/providers", {
    name: "Main", format: "openai-chat", baseUrl: `${upstream.origin}/v1`, apiKey: PROVIDER_KEY, headers: [{ name: "X-Team", mode: "override", value: "synthetic-header-value" }],
  });
  assert.equal(created.status, 201);
  const { id } = created.json.provider;
  assert.equal((await admin.send("PATCH", `/api/providers/${id}`, { name: "Renamed", enabled: false })).json.provider.enabled, false);
  const models = await admin.send("PUT", `/api/providers/${id}/models`, { models: [{ upstreamModel: "m-1", alias: "one" }, { upstreamModel: "m-1" }] });
  assert.deepEqual(models.json.provider.models, [{ id: String(ting.db.prepare("SELECT id FROM provider_models").get()!.id), alias: "one", upstreamModel: "m-1" }]);
  const list = await admin.send("GET", "/api/providers");
  assert.deepEqual([list.json.keyState, list.json.providers.length, list.json.providers[0].name], ["ready", 1, "Renamed"]);
  for (const { text } of [created, models, list]) assert.doesNotMatch(text, /synthetic-provider-key|synthetic-header-value/);
  assert.equal((await admin.send("POST", "/api/providers", { name: "x", format: "openai-chat", baseUrl: "https://10.0.0.1" })).json.error.code, "upstream_not_allowed");
  assert.equal((await admin.send("DELETE", `/api/providers/${id}`)).status, 200);
  assert.equal((await admin.send("DELETE", `/api/providers/${id}`)).status, 404);
});

test("discovery reads each format with the provider's own headers and removes duplicates", async () => {
  const bodies = {
    "openai-chat": { object: "list", data: [{ id: "b" }, { id: "a" }, { id: "b" }] },
    "openai-responses": [{ id: "b" }, { id: "a" }],
    "anthropic-messages": { data: [{ type: "model", id: "b" }, { type: "model", id: "a" }], has_more: false },
  };
  for (const format of PROTOCOLS) {
    const { id } = await create(format, { headers: [{ name: "x-team", mode: "default", value: "blue" }] });
    upstream.reply = json(bodies[format]);
    const { json: result } = await admin.send("POST", `/api/providers/${id}/discover`, {});
    assert.deepEqual(result, { outcome: "complete", models: ["a", "b"], message: null }, format);
    const { method, url, headers } = upstream.requests.at(-1)!;
    assert.deepEqual([method, url], ["GET", format === "anthropic-messages" ? "/api/v1/models?limit=1000" : "/api/v1/models"]);
    assert.equal(headers["x-team"], "blue");
    assert.equal(format === "anthropic-messages" ? headers["x-api-key"] : headers.authorization, format === "anthropic-messages" ? PROVIDER_KEY : `Bearer ${PROVIDER_KEY}`);
    assert.equal(headers.cookie, undefined);
  }
  assert.equal((await admin.send("GET", "/api/providers")).json.providers.every((provider: any) => provider.models.length === 0), true, "discovery stores nothing");
});

test("discovery follows pages and reports what is missing when a later page fails", async () => {
  const { id } = await create("anthropic-messages");
  const page = (res: ServerResponse, body: object, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  upstream.reply = (res, { url }) => (url.includes("after_id=m1") ? page(res, { data: [{ id: "m2" }], has_more: false }) : page(res, { data: [{ id: "m1" }], has_more: true, last_id: "m1" }));
  const discover = async () => (await admin.send("POST", `/api/providers/${id}/discover`, {})).json;
  assert.deepEqual(await discover(), { outcome: "complete", models: ["m1", "m2"], message: null });
  upstream.reply = (res, { url }) => (url.includes("after_id") ? page(res, {}, 500) : page(res, { data: [{ id: "m1" }], has_more: true, last_id: "m1" }));
  const partial = await discover();
  assert.deepEqual([partial.outcome, partial.models], ["partial", ["m1"]]);
  assert.match(partial.message, /500/);
  upstream.reply = (res) => page(res, { data: [{ id: "m1" }], has_more: true, last_id: "m1" });
  assert.equal((await discover()).outcome, "partial", "a provider that repeats a page must not loop");
  upstream.reply = (res) => page(res, { data: [{ id: "ok" }, { name: "no id" }, { id: "bad\nid" }], has_more: false });
  const skipped = await discover();
  assert.deepEqual([skipped.outcome, skipped.models], ["partial", ["ok"]]);
  assert.match(skipped.message, /2 entries/);
});

test("missing discovery is explained and different from a failure", async () => {
  const { id } = await create();
  const discover = async () => (await admin.send("POST", `/api/providers/${id}/discover`, {})).json;
  for (const status of [404, 405, 501]) {
    upstream.reply = json({}, status);
    const result = await discover();
    assert.deepEqual([result.outcome, result.models], ["unsupported", []]);
    assert.match(result.message, /manually/);
  }
  upstream.reply = json("<html></html>");
  assert.equal((await discover()).outcome, "unsupported");
  for (const [reply, message] of [
    [json({ error: { message: PROVIDER_KEY } }, 401), /credential/], [json({ error: { message: `down ${PROVIDER_KEY}` } }, 500), /down \[hidden\]/], [(res: ServerResponse) => res.destroy(), /connection/i],
    [(res: ServerResponse) => res.writeHead(302, { location: "/x" }).end(), /redirect/], [json(`{"data":[{"id":"${"x".repeat(5 * 1024 * 1024)}"}]}`), /larger/],
  ] as const) {
    upstream.reply = reply;
    const result = await discover();
    assert.equal(result.outcome, "failed", String(message));
    assert.match(result.message, message);
    assert.equal(result.message.includes(PROVIDER_KEY), false);
  }
});

test("a model test is a real request that needs an explicit cost confirmation", async () => {
  for (const format of PROTOCOLS) {
    const { id } = await create(format);
    upstream.reply = json(TOOL_ANSWER[format].body);
    const run = (body: object) => admin.send("POST", `/api/providers/${id}/test`, body);
    const before = upstream.requests.length;
    assert.equal((await run({ upstreamModel: "m" })).json.error.code, "cost_not_accepted");
    assert.equal(upstream.requests.length, before);
    const { json: result } = await run({ upstreamModel: "m", acceptCost: true });
    assert.deepEqual([result.outcome, result.status], ["passed", 200]);
    assert.ok(result.durationMs >= 0);
    assert.equal(upstream.requests.at(-1)!.body.model, "m");
    upstream.reply = json({ error: { message: `no such model ${PROVIDER_KEY}` } }, 404);
    const failed = (await run({ upstreamModel: "m", acceptCost: true })).json;
    assert.deepEqual([failed.outcome, failed.status, failed.message], ["failed", 404, "no such model [hidden]"]);
    const canceled = upstream.canceled;
    upstream.reply = (res) => res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" }).write("x");
    assert.equal((await run({ upstreamModel: "m", acceptCost: true })).json.outcome, "failed");
    for (let i = 0; i < 100 && upstream.canceled === canceled; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(upstream.canceled, canceled + 1, "an unusable response must be closed");
    upstream.reply = json({ surprising: true });
    assert.equal((await run({ upstreamModel: "m", acceptCost: true })).json.outcome, "failed", "status 200 alone is not success");
  }
});

test("status 200 with a failed or unfinished answer is not a passed model test", async () => {
  const base = TOOL_ANSWER["openai-responses"].body as { output: object[] };
  const failure = { code: "server_error", message: `broken ${PROVIDER_KEY}` };
  const choice = (finish: string | null, message: object | null = { role: "assistant", content: "OK" }) => ({ choices: [{ index: 0, message, finish_reason: finish }] });
  const cases: [(typeof PROTOCOLS)[number], object, string, RegExp][] = [
    ["openai-responses", { ...base, status: "failed", error: failure }, "failed", /^broken \[hidden\]$/],
    ["openai-responses", { ...base, status: "completed", error: failure }, "failed", /^broken \[hidden\]$/],
    ["openai-responses", { ...base, status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }, "incomplete", /not confirmed/],
    ["openai-responses", { ...base, output: [{ ...base.output[1], status: "incomplete" }] }, "incomplete", /not confirmed/],
    ["openai-responses", { ...base, status: "in_progress" }, "failed", /did not finish/], ["openai-responses", { ...base, status: "cancelled" }, "failed", /did not finish/],
    ["openai-responses", { ...base, status: undefined }, "failed", /did not finish/], ["openai-responses", { ...base, output: [] }, "failed", /did not finish/],
    ["openai-chat", choice("length"), "incomplete", /not confirmed/], ["openai-responses", { ...base, output: [{ type: "reasoning", summary: [] }] }, "failed", /did not finish/],
    ["openai-chat", { choices: [{ ...choice("error").choices[0], error: { code: 502, message: "Upstream failed" } }] }, "failed", /^Upstream failed$/], ["openai-chat", choice("error"), "failed", /protocol/], ["openai-chat", choice(""), "failed", /protocol/],
    ["openai-chat", { choices: [] }, "failed", /protocol/], ["openai-chat", choice("stop", null), "failed", /protocol/],
    ["openai-chat", { ...choice("stop"), error: failure }, "failed", /^broken \[hidden\]$/], ["openai-chat", { error: failure }, "failed", /^broken \[hidden\]$/],
    ["anthropic-messages", { content: [], stop_reason: "max_tokens" }, "incomplete", /not confirmed/], ["anthropic-messages", { content: [], stop_reason: null }, "failed", /protocol/],
    ["anthropic-messages", { content: [{ type: "text", text: "OK" }], stop_reason: "end_turn" }, "passed", /answered/],
  ];
  const ids = new Map<string, string>();
  for (const [format, body, outcome, message] of cases) {
    if (!ids.has(format)) ids.set(format, (await create(format)).id);
    upstream.reply = json(body);
    const response = await admin.send("POST", `/api/providers/${ids.get(format)}/test`, { upstreamModel: "m", acceptCost: true });
    assert.deepEqual([response.json.outcome, response.json.status], [outcome, 200], JSON.stringify(body));
    assert.match(response.json.message, message);
    assert.equal(response.text.includes(PROVIDER_KEY), false);
  }
});

test("listed model names are untrusted: credentials and invisible characters in them are left out", async () => {
  const header = "synthetic-header-secret";
  const { id } = await create("openai-chat", { headers: [{ name: "x-upstream-token", mode: "override", value: header }] });
  const discover = async (...ids: string[]) => {
    upstream.reply = json({ data: ids.map((entry) => ({ id: entry })) });
    return admin.send("POST", `/api/providers/${id}/discover`, {});
  };
  const found = await discover("good", `org/${PROVIDER_KEY}`, PROVIDER_KEY, `x-${header}-y`, "abc\u202egnp", "zero\u200bwidth", "<b>html</b>");
  assert.deepEqual([found.json.outcome, found.json.models], ["partial", ["<b>html</b>", "good"]]);
  assert.match(found.json.message, /3 entries are not shown because they contain/);
  assert.match(found.json.message, /2 entries had no usable/);
  assert.doesNotMatch(found.text, /synthetic/);
  // A short key hides only the name that equals it.
  await admin.send("PATCH", `/api/providers/${id}`, { apiKey: "gpt", headers: [] });
  assert.deepEqual((await discover("gpt", "gpt-large", "other")).json.models, ["gpt-large", "other"]);
});

test("egress settings are stored without revealing the credential and cover discovery and tests", async () => {
  const proxy = await startSocksProxy({ credential: { username: "synthetic-user", password: "synthetic-pass" } });
  try {
    const { id } = await create();
    assert.equal((await admin.send("GET", "/api/egress")).json.testUrl, "https://www.google.com");
    const saved = await admin.send("PUT", "/api/egress", { enabled: true, proxyUrl: proxy.url, testUrl: upstream.origin, credential: { username: "synthetic-user", password: "synthetic-pass" } });
    assert.deepEqual(saved.json, { enabled: true, proxyUrl: proxy.url, hasCredential: true, credentialReadable: true, credentialRequired: false, testUrl: upstream.origin });
    upstream.reply = json({ data: [{ id: "a" }] });
    assert.equal((await admin.send("POST", `/api/providers/${id}/discover`, {})).json.outcome, "complete");
    upstream.reply = json(TOOL_ANSWER["openai-chat"].body);
    assert.equal((await admin.send("POST", `/api/providers/${id}/test`, { upstreamModel: "a", acceptCost: true })).json.outcome, "passed");
    upstream.reply = json({}, 204);
    const probe = (await admin.send("POST", "/api/egress/test", {})).json;
    assert.deepEqual([probe.via, probe.status, probe.error], ["proxy", 204, null]);
    assert.equal(upstream.requests.at(-1)!.headers.authorization, undefined);
    assert.ok(proxy.targets.length >= 1);
    const direct = upstream.requests.length;
    await proxy.close();
    assert.match((await admin.send("POST", "/api/egress/test", {})).json.error, /proxy/i);
    assert.equal((await admin.send("POST", `/api/providers/${id}/discover`, {})).json.outcome, "failed");
    assert.equal((await admin.send("POST", `/api/providers/${id}/test`, { upstreamModel: "a", acceptCost: true })).json.outcome, "failed");
    assert.equal(upstream.requests.length, direct, "nothing may reach the provider directly");
  } finally {
    await proxy.close().catch(() => undefined);
  }
});

test("a missing key file is visible to the admin and blocks new secrets", async () => {
  const { id } = await create();
  rmSync(join(ting.dataDir, "provider.key"));
  const list = (await admin.send("GET", "/api/providers")).json;
  assert.deepEqual([list.keyState, list.providers[0].credentialsReadable], ["missing", false]);
  assert.equal((await admin.send("POST", "/api/providers", { name: "n", format: "openai-chat", baseUrl: upstream.origin, apiKey: "x" })).json.error.code, "secret_key_missing");
  const discovery = await admin.send("POST", `/api/providers/${id}/discover`, {});
  assert.deepEqual([discovery.status, discovery.json.error.code], [503, "secret_unavailable"]);
});
