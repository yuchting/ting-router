// The test of a provider that is not saved yet: what it proves, what it refuses, and that it leaves nothing behind.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import http, { type ServerResponse } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startSocksProxy } from "../support/egress-fixtures.ts";
import { json, startUpstream, type FakeUpstream, type RecordedRequest } from "../support/fake-upstream.ts";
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

const LIST = { object: "list", data: [{ id: "secret-model-name" }] };
const presented = ({ headers }: RecordedRequest) => headers["x-api-key"] ?? headers.authorization?.replace("Bearer ", "");
/** An explicit demand for authentication, valid in all three formats. */
const NO_KEY = { type: "error", error: { type: "authentication_error", code: "invalid_api_key", message: "no key" } };
/** A provider that lists its models only with the right key. */
const guarded = (body: unknown = LIST) => (res: ServerResponse, request: RecordedRequest) => json(presented(request) === PROVIDER_KEY ? body : NO_KEY, presented(request) === PROVIDER_KEY ? 200 : 401)(res, request);
/** The list with a key, and the given reply without one. */
const without = (reply: (res: ServerResponse, request: RecordedRequest) => unknown) => (res: ServerResponse, request: RecordedRequest) => (presented(request) ? json(LIST) : reply)(res, request);
const draft = (extra: object = {}, format: (typeof PROTOCOLS)[number] = "openai-chat") =>
  admin.send("POST", "/api/providers/test", { format, baseUrl: providerBase(upstream.origin, format), apiKey: PROVIDER_KEY, ...extra });

test("a key counts as accepted only if the provider lists models with it and refuses without it, and nothing is stored", async () => {
  for (const format of PROTOCOLS) {
    upstream.requests.length = 0;
    upstream.reply = guarded();
    const answer = await draft({}, format);
    assert.deepEqual([answer.status, answer.json.outcome], [200, "authenticated"], format);
    assert.match(answer.json.message, /no model was asked/i);
    assert.doesNotMatch(answer.text, /synthetic-provider-key|secret-model-name/);
    const path = format === "anthropic-messages" ? "/api/v1/models?limit=1000" : "/api/v1/models";
    assert.deepEqual(upstream.requests.map(({ method, url }) => [method, url]), [["GET", path], ["GET", path]], "two bounded reads, and no inference");
    assert.deepEqual(upstream.requests.map(presented), [PROVIDER_KEY, undefined]);
    assert.equal(upstream.requests.every(({ headers }) => headers.cookie === undefined), true);
  }
  assert.deepEqual((await admin.send("GET", "/api/providers")).json, { keyState: "unused", providers: [] });
  assert.equal(existsSync(join(ting.dataDir, "provider.key")), false, "not even a key file is created");
  assert.doesNotMatch((await admin.send("GET", "/api/console")).text, /synthetic-provider-key/);
});

test("a list that anybody can read, or a draft without a key, proves the connection only", async () => {
  upstream.reply = json(LIST);
  const open = (await draft()).json;
  assert.equal(open.outcome, "reachable");
  assert.match(open.message, /key is not confirmed/);
  const before = upstream.requests.length;
  for (const apiKey of [null, undefined]) {
    const keyless = (await draft({ apiKey })).json;
    assert.equal(keyless.outcome, "reachable");
    assert.match(keyless.message, /without a key/);
  }
  assert.equal(upstream.requests.length, before + 2, "without a key there is nothing to compare");
  // The second request says nothing about the key unless it is refused.
  for (const status of [400, 404, 429, 500]) {
    upstream.reply = (res, request) => json(presented(request) ? LIST : {}, presented(request) ? 200 : status)(res, request);
    assert.equal((await draft()).json.outcome, "reachable", String(status));
  }
});

test("a healthy answer that is no model list, and a missing list, are not a successful test", async () => {
  const bodies = [{ status: "ok" }, { data: [{ status: "ok" }] }, { data: [] }, [], "<html>welcome</html>", { data: "x" }];
  for (const body of bodies) {
    upstream.reply = guarded(body);
    const result = (await draft()).json;
    assert.deepEqual([result.outcome, result.status], ["unsupported", 200], JSON.stringify(body));
    assert.match(result.message, /neither .* confirmed|not confirmed/i);
  }
  for (const status of [404, 405, 501]) {
    upstream.reply = json({}, status);
    const result = (await draft()).json;
    assert.deepEqual([result.outcome, result.status], ["unsupported", status]);
  }
});

test("a refused key, a redirect and failures are told apart, without repeating the key or following anything", async () => {
  for (const status of [401, 403]) {
    upstream.reply = json({ error: { message: `bad ${PROVIDER_KEY}` } }, status);
    const answer = await draft();
    assert.deepEqual([answer.json.outcome, answer.json.status], ["refused", status]);
    assert.doesNotMatch(answer.text, /synthetic-provider-key/);
  }
  const before = upstream.requests.length;
  upstream.reply = (res) => res.writeHead(302, { location: `${upstream.origin}/elsewhere` }).end();
  assert.match((await draft()).json.message, /redirect/);
  assert.equal(upstream.requests.length, before + 1);
  for (const [reply, message] of [[json({ error: { message: `down ${PROVIDER_KEY}` } }, 500), /status 500/], [(res: ServerResponse) => res.destroy(), /connection/i], [json(`{"data":[{"id":"${"x".repeat(5 * 1024 * 1024)}"}]}`), /larger/]] as const) {
    upstream.reply = reply;
    const answer = await draft();
    assert.equal(answer.json.outcome, "failed", String(message));
    assert.match(answer.json.message, message);
    assert.doesNotMatch(answer.text, /synthetic-provider-key|down/, "no text of the provider is repeated");
  }
});

test("only an explicit demand for a key without one proves the key; every other refusal, failure or silence does not", async () => {
  const OPENAI = ["openai-chat", "openai-responses"] as const;
  const ALL = PROTOCOLS;
  const proof: [string, readonly (typeof PROTOCOLS)[number][], Parameters<typeof without>[0]][] = [
    ["error type of Anthropic", ["anthropic-messages"], json({ type: "error", error: { type: "authentication_error", message: "x-api-key header is required" } }, 401)],
    ["error code of OpenAI", OPENAI, json({ error: { message: "m", type: "invalid_request_error", param: null, code: "invalid_api_key" } }, 401)],
    ["explicit code with status 403", OPENAI, json({ error: { message: "m", type: "invalid_request_error", code: "missing_api_key" } }, 403)],
    ["protocol challenge", ALL, (res) => res.writeHead(401, { "www-authenticate": 'Bearer realm="api"' }).end()],
  ];
  for (const [name, formats, reply] of proof) for (const format of formats) {
    upstream.reply = without(reply);
    assert.equal((await draft({}, format)).json.outcome, "authenticated", `${name}, ${format}`);
  }

  const unproven: [string, RegExp, Parameters<typeof without>[0]][] = [
    ["bare 401", /denied/, (res) => res.writeHead(401).end()],
    ["bare 403", /denied/, (res) => res.writeHead(403).end()],
    ["web page of a firewall", /denied/, json("<html>synthetic-page</html>", 403)],
    ["blocked region", /denied/, json({ error: { type: "permission_error", message: "synthetic-page region" } }, 403)],
    ["empty error", /denied/, json({ error: {} }, 401)],
    ["another challenge", /denied/, (res) => res.writeHead(401, { "www-authenticate": 'Basic realm="proxy"' }).end()],
    ["compressed error", /denied/, (res) => res.writeHead(401, { "content-encoding": "gzip" }).end("x")],
    ["authentication error with another status", /status 500/, json(NO_KEY, 500)],
    ["rate limit", /status 429/, json({ error: { message: "synthetic-page" } }, 429)],
    ["redirect", /status 302/, (res) => res.writeHead(302, { location: `${upstream.origin}/login` }).end()],
    ["lost connection", /no answer/, (res) => res.destroy()],
    ["the same list", /also shown without/, json(LIST)],
    ["another body", /not with a list/, json({ status: "ok" })],
  ];
  const messages = new Set<string>();
  for (const [name, message, reply] of unproven) for (const format of ALL) {
    upstream.reply = without(reply);
    const answer = await draft({}, format);
    assert.deepEqual([answer.json.outcome, answer.json.status], ["reachable", 200], `${name}, ${format}`);
    assert.match(answer.json.message, /key is not confirmed/, name);
    assert.match(answer.json.message, message, name);
    assert.doesNotMatch(answer.text, /synthetic-/, name);
    messages.add(answer.json.message);
  }
  assert.equal(messages.size, 8, "refusals and failures by status, silence, a public list and another answer are told apart");
  assert.equal(upstream.requests.some(({ url }) => url === "/login"), false);

  // With the key itself: a denial is reported as one, but the key is only blamed if the provider does.
  upstream.reply = json(NO_KEY, 401);
  assert.match((await draft()).json.message, /refused the API key/);
  upstream.reply = json("<html>synthetic-page</html>", 403);
  const denied = await draft();
  assert.equal(denied.json.outcome, "refused");
  assert.match(denied.json.message, /not confirmed/);
  assert.doesNotMatch(denied.text, /synthetic-/);
});

test("a challenge counts by its schemes alone: neither its parameters nor any text can stand in for one", async () => {
  const challenge = (value: string | string[]) => without((res) => res.writeHead(401, { "www-authenticate": value }).end());
  const [OPENAI, ANTHROPIC] = [["openai-chat", "openai-responses"], ["anthropic-messages"]] as const;
  const authentic: [readonly (typeof PROTOCOLS)[number][], string | string[]][] = [
    [PROTOCOLS, "Bearer"], [PROTOCOLS, 'bearer realm="api"'], [PROTOCOLS, 'Basic realm="one, two", Bearer realm="api", error="invalid_token"'], [PROTOCOLS, 'Digest realm="say \\"hi\\"", algorithm=MD5 , Bearer'],
    [PROTOCOLS, "Negotiate YWJj==, Bearer"], [PROTOCOLS, ['Basic realm="a"', 'Bearer realm="b"']], [ANTHROPIC, "x-api-key"], [ANTHROPIC, 'ApiKey realm="api"'],
  ];
  for (const [formats, value] of authentic) for (const format of formats) {
    upstream.reply = challenge(value);
    assert.equal((await draft({}, format)).json.outcome, "authenticated", `${JSON.stringify(value)}, ${format}`);
  }

  const unrelated: [readonly (typeof PROTOCOLS)[number][], string | string[]][] = [
    [PROTOCOLS, 'Basic realm="staff, Bearer or x-api-key , only"'], [PROTOCOLS, 'Digest realm="say \\", Bearer , \\"", nonce="n"'], [PROTOCOLS, 'Basic realm="proxy", bearer = "x", x-api-key = "y"'], [PROTOCOLS, 'Basic realm="proxy", Bearer="x"'],
    [PROTOCOLS, 'Basic realm="not closed, Bearer '], [PROTOCOLS, "BearerToken, Bearer-Like"], [PROTOCOLS, ['Basic realm="a, Bearer "', "Negotiate"]], [PROTOCOLS, "Please send a token, Bearer , or a key"], [PROTOCOLS, ""],
    [OPENAI, "x-api-key"],
  ];
  for (const [formats, value] of unrelated) for (const format of formats) {
    upstream.reply = challenge(value);
    const answer = (await draft({}, format)).json;
    assert.deepEqual([answer.outcome, answer.status], ["reachable", 200], `${JSON.stringify(value)}, ${format}`);
    assert.match(answer.message, /denied \(status 401\)/);
  }

  const texts = ["You didn't provide an API key.", "Missing bearer authentication in header", "This region requires authorization by your company", "No authentication service is available", `invalid_api_key ${PROVIDER_KEY}`];
  for (const message of texts) for (const type of ["invalid_request_error", "permission_error", undefined]) for (const format of PROTOCOLS) {
    upstream.reply = without(json({ error: { message, type, param: null, code: null } }, 401));
    const answer = await draft({}, format);
    assert.equal(answer.json.outcome, "reachable", `${type}: ${message}, ${format}`);
    assert.doesNotMatch(answer.text, /synthetic-provider-key|region|invalid_api_key/);
  }
  // With the key as well: a proxy that mentions Bearer in its realm has not judged the key.
  upstream.reply = (res) => res.writeHead(401, { "www-authenticate": 'Basic realm="staff, Bearer , only"' }).end();
  const refused = (await draft()).json;
  assert.equal(refused.outcome, "refused");
  assert.match(refused.message, /not confirmed/);
});

const body = () => ({ format: "openai-chat", baseUrl: `${upstream.origin}/v1`, apiKey: PROVIDER_KEY });
/** Waits for something that happens in this process. */
async function until(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 500 && !condition(); i++) await delay(10);
  assert.ok(condition(), what);
}

test("at most four drafts are tested at once: a fifth is refused before its body is read, and every ending frees its place", async () => {
  const held: ServerResponse[] = [];
  upstream.reply = (res) => void held.push(res);
  const running = Array.from({ length: 3 }, () => draft());
  await until(() => held.length === 3, "three are running");
  const leaving = new AbortController();
  const left = fetch(`${ting.origin}/api/providers/test`, { method: "POST", signal: leaving.signal, headers: { "content-type": "application/json", origin: ting.origin, cookie: admin.cookie }, body: JSON.stringify(body()) });
  await until(() => held.length === 4, "a fourth is accepted below the bound");

  // Only the head is sent. An answer can therefore not have waited for the draft.
  const busy = await new Promise<{ status: number; retry: string | undefined; text: string }>((resolve, reject) => {
    const req = http.request(`${ting.origin}/api/providers/test`, { method: "POST", headers: { "content-type": "application/json", "content-length": "1000", origin: ting.origin, cookie: admin.cookie } }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (chunk) => (text += chunk)).on("end", () => {
        resolve({ status: res.statusCode!, retry: res.headers["retry-after"], text });
        req.destroy();
      });
    });
    req.on("error", reject).setTimeout(5_000, () => req.destroy(new Error("no answer before the body")));
    req.flushHeaders();
  });
  assert.deepEqual([busy.status, JSON.parse(busy.text).error.code, busy.retry], [503, "draft_tests_busy", "5"]);
  assert.equal((await draft()).json.error.code, "draft_tests_busy");
  assert.equal(upstream.requests.length, 4, "nothing was sent for them");
  assert.equal((await admin.send("GET", "/api/providers")).status, 200, "other admin work goes on");

  // The admin leaves: the place is free once the request to the provider is closed.
  leaving.abort();
  await assert.rejects(left);
  await until(() => upstream.canceled === 1, "the provider's request was canceled");
  const next = draft();
  await until(() => held.length === 5, "the place of a canceled test is used again");
  assert.equal((await draft()).json.error.code, "draft_tests_busy", "but only that one");

  for (const res of held) if (!res.destroyed) json({}, 404)(res, null as never);
  for (const answer of await Promise.all([...running, next])) assert.equal(answer.json.outcome, "unsupported");
  // Refused, failed and invalid drafts give their places back as well.
  for (let i = 0; i < 5; i++) {
    assert.equal((await draft({ baseUrl: "" })).status, 422);
    assert.equal((await admin.send("POST", "/api/providers/test", "{")).status, 400);
    upstream.reply = (res) => res.destroy();
    assert.equal((await draft()).json.outcome, "failed");
  }
  upstream.reply = guarded();
  assert.deepEqual((await Promise.all(Array.from({ length: 4 }, () => draft()))).map(({ json: result }) => result.outcome), Array(4).fill("authenticated"));
});

test("a draft whose body does not arrive gives its place back", async () => {
  const slow = await startTing({ privateUpstreams: new Set([upstream.origin]), draftLimits: { concurrent: 1, bodyMs: 50 } });
  try {
    const client = new Client(slow.origin);
    await client.login();
    const answer = await new Promise<{ status: number; text: string; connection: string | undefined }>((resolve, reject) => {
      const req = http.request(`${slow.origin}/api/providers/test`, { method: "POST", headers: { "content-type": "application/json", "content-length": "1000", origin: slow.origin, cookie: client.cookie } }, (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (chunk) => (text += chunk)).on("end", () => resolve({ status: res.statusCode!, text, connection: res.headers.connection }));
      });
      req.on("error", reject).setTimeout(5_000, () => req.destroy(new Error("the wait for the body has no end")));
      req.write('{"format":');
    });
    assert.deepEqual([answer.status, JSON.parse(answer.text).error.code, answer.connection], [408, "body_timeout", "close"]);
    upstream.reply = guarded();
    assert.equal((await client.send("POST", "/api/providers/test", body())).json.outcome, "authenticated");
    assert.equal(upstream.requests.length, 2);
  } finally {
    await slow.stop();
  }
});

test("drafts are checked like providers: address, format, key, session and origin", async () => {
  for (const [input, code] of [
    [{ baseUrl: "https://10.0.0.1/v1" }, "upstream_not_allowed"], [{ baseUrl: "http://api.example.com/v1" }, "upstream_not_allowed"], [{ baseUrl: "https://user:pass@api.example.com" }, "invalid_upstream_url"], [{ baseUrl: "" }, "invalid_upstream_url"],
    [{ format: "other" }, "invalid_format"], [{ apiKey: "two words" }, "invalid_api_key"],
  ] as const) {
    const answer = await draft(input);
    assert.deepEqual([answer.status, answer.json.error.code], [422, code]);
  }
  const body = { format: "openai-chat", baseUrl: `${upstream.origin}/v1`, apiKey: PROVIDER_KEY };
  const recovery = new Client(`${ting.origin}/setup`);
  await recovery.login();
  assert.equal((await new Client(ting.origin).send("POST", "/api/providers/test", body)).status, 401);
  assert.equal((await recovery.send("POST", "/api/providers/test", body)).status, 404);
  assert.equal((await admin.send("POST", "/api/providers/test", body, { origin: "https://evil.example" })).status, 403);
  assert.equal(upstream.requests.length, 0);
});

test("a draft is tested through the configured proxy, and never directly when that fails", async () => {
  const proxy = await startSocksProxy();
  try {
    await admin.send("PUT", "/api/egress", { enabled: true, proxyUrl: proxy.url, testUrl: upstream.origin });
    upstream.reply = guarded();
    assert.equal((await draft()).json.outcome, "authenticated");
    assert.ok(proxy.connections > 0);
    const direct = upstream.requests.length;
    await proxy.close();
    assert.equal((await draft()).json.outcome, "failed");
    assert.equal(upstream.requests.length, direct);
  } finally {
    await proxy.close().catch(() => undefined);
  }
});
