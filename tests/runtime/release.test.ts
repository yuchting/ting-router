// What a client and an admin rely on after an installation: the real server/main.ts process behind a TLS proxy
// that keeps the prefix, the examples of the README, and the official SDKs.
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { INITIAL_PASSWORD } from "../../server/admin-auth.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { createCertificate, trust } from "../support/egress-fixtures.ts";
import { json, sse, startUpstream, TOOL_ANSWER, type FakeUpstream } from "../support/fake-upstream.ts";
import { PROTOCOLS, providerBase } from "../support/inference.ts";
import { startProxy, type ProxyFixture } from "../support/proxy.ts";
import { tempDir } from "../support/temp.ts";
import { Client, freePort, PASSWORD } from "../support/ting.ts";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../..", import.meta.url));
const certificate = createCertificate("127.0.0.1");
const dir = tempDir();
const ca = join(dir.path, "ca.pem");
const messages = [{ role: "user" as const, content: "hi" }];
let env: NodeJS.ProcessEnv;
let origin: string;
let proxy: ProxyFixture;
let untrust: () => void;
let child: ChildProcess;
let output = "";
let upstream: FakeUpstream;
let secret: string;
let openai: OpenAI;
let anthropic: Anthropic;

const base = () => `${proxy.origin}/ting`;
const cli = async (...args: string[]) => (await run(process.execPath, ["server/cli.ts", ...args], { cwd: root, env })).stdout.trim();
const formatOf = (url: string): Protocol => (url.endsWith("/chat/completions") ? "openai-chat" : url.endsWith("/responses") ? "openai-responses" : "anthropic-messages");
const until = async (check: () => boolean | Promise<boolean>, what: string) => {
  for (let i = 0; i < 300; i++) {
    if (await check()) return;
    await delay(20);
  }
  assert.fail(what);
};

async function start(): Promise<void> {
  child = spawn(process.execPath, ["server/main.ts"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout!.on("data", (chunk) => (output += chunk));
  child.stderr!.on("data", (chunk) => (output += chunk));
  await until(() => fetch(`${origin}/setup`).then((response) => response.ok, () => false), "the server did not start");
}

async function stop(): Promise<void> {
  if (!child || child.exitCode !== null) return;
  const exit = once(child, "exit");
  child.kill("SIGTERM");
  assert.deepEqual(await exit, [0, null]);
}

before(async () => {
  upstream = await startUpstream();
  untrust = trust(certificate);
  writeFileSync(ca, certificate.cert);
  const [port, tlsPort] = [await freePort(), await freePort()];
  origin = `http://127.0.0.1:${port}`;
  env = { PATH: process.env.PATH, NODE_ENV: "production", TING_HOST: "127.0.0.1", TING_PORT: String(port), TING_TLS_PROXY_PORT: String(tlsPort), TING_DATA_DIR: join(dir.path, "data"), TING_PRIVATE_UPSTREAMS: upstream.origin };
  proxy = await startProxy(() => `http://127.0.0.1:${tlsPort}`, () => "/ting", certificate);
  await cli("set-public-url", base());
  await start();
  const admin = new Client(base());
  assert.equal((await admin.send("POST", "/api/bootstrap", { initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD })).status, 200);
  assert.equal((await admin.login()).status, 200);
  for (const format of PROTOCOLS) {
    const { id } = (await admin.send("POST", "/api/providers", { name: format, format, baseUrl: providerBase(upstream.origin, format), apiKey: `sk-synthetic-key-${format}` })).json.provider;
    await admin.send("PUT", `/api/providers/${id}/models`, { models: [{ upstreamModel: "real-model", alias: `via-${format}` }] });
  }
  const { models } = (await admin.send("GET", "/api/combos")).json;
  assert.equal((await admin.send("POST", "/api/combos", { alias: "my-model", candidates: models.map(({ id }: any) => id) })).status, 201);
  secret = (await admin.send("POST", "/api/keys", { name: "sdk" })).json.secret;
  openai = new OpenAI({ apiKey: secret, baseURL: `${base()}/v1`, maxRetries: 0 });
  anthropic = new Anthropic({ apiKey: secret, baseURL: base(), maxRetries: 0 });
});

beforeEach(() => {
  upstream.reply = (res, request) => {
    const answer = TOOL_ANSWER[formatOf(request.url)];
    return (request.body.stream ? sse(answer.events) : json(answer.body))(res, request);
  };
});

after(async () => {
  await stop();
  await proxy?.close();
  await upstream?.close();
  untrust?.();
  dir.remove();
});

test("the client examples of the README work as they are written, apart from the address", async () => {
  const examples = [...readFileSync(join(root, "README.md"), "utf8").matchAll(/^```js\n(.*?)^```/gms)].map(([, code]) => code!);
  assert.equal(examples.length, 2);
  for (const example of examples) {
    const code = example.replace("https://example.com/ting", base());
    assert.notEqual(code, example);
    const { stdout } = await run(process.execPath, ["--input-type=module", "-e", code], { cwd: root, env: { ...env, NODE_EXTRA_CA_CERTS: ca, TING_API_KEY: secret } });
    assert.equal(stdout, "Looking up.");
  }
});

test("the first event reaches an SDK while the provider is still answering, and a cancellation reaches the provider", async () => {
  // Everything up to the first piece of text; then the provider goes on without an end.
  upstream.reply = (res, request) => {
    const { events } = TOOL_ANSWER[formatOf(request.url)];
    return sse(events.slice(0, events.findIndex((event) => event.includes("Looking ")) + 1), { end: false })(res, request);
  };
  const signal = () => AbortSignal.timeout(10_000);
  const streams: [name: string, open: (model: string) => Promise<AsyncIterable<unknown> & { controller: AbortController }>][] = [
    ["Chat Completions", (model) => openai.chat.completions.create({ model, messages, stream: true }, { signal: signal() })],
    ["Responses", (model) => openai.responses.create({ model, input: "hi", stream: true }, { signal: signal() })],
    ["Messages", (model) => anthropic.messages.create({ model, max_tokens: 9, messages, stream: true }, { signal: signal() })],
  ];
  let canceled = upstream.canceled;
  for (const [name, open] of streams) {
    for (const format of PROTOCOLS) {
      const stream = await open(`via-${format}`);
      let text = "";
      for await (const event of stream) {
        text += JSON.stringify(event);
        if (text.includes("Looking ")) break;
      }
      assert.match(text, /Looking /, `${name} to ${format}`);
      stream.controller.abort();
      canceled += 1;
      await until(() => upstream.canceled === canceled, `${name} to ${format}: the provider was not told`);
    }
  }
  const admin = new Client(base());
  await admin.login();
  await until(async () => (await admin.send("GET", "/api/usage")).json.outcomes.canceled === streams.length * PROTOCOLS.length, "canceled requests are recorded as such");
});

test("a stop ends open streams after a pause, and still records them with what the provider had reported", async () => {
  upstream.reply = sse(TOOL_ANSWER["anthropic-messages"].events.slice(0, 5), { end: false });
  const streams = await Promise.all([1, 2, 3].map(() => anthropic.messages.create({ model: "via-anthropic-messages", max_tokens: 9, messages, stream: true })));
  const reading = Promise.allSettled(streams.map(async (stream) => {
    for await (const event of stream) assert.ok(event);
  }));
  await stop();
  assert.ok((await reading).every(({ status }) => status === "rejected"), "no client takes a cut answer for a complete one");
  assert.doesNotMatch(output, /not recorded/);
  await start();
  const admin = new Client(base());
  await admin.login();
  const { requests } = (await admin.send("GET", "/api/usage/requests?limit=3")).json;
  assert.deepEqual(requests.map(({ outcome, input, output }: any) => [outcome, input, output]), Array(3).fill(["canceled", "20", null]));
});

test("options that a provider format or this server cannot honor are refused by name, and nothing is sent", async () => {
  const before = upstream.requests.length;
  const chat = (model: string, extra: object) => openai.chat.completions.create({ model, messages, ...extra } as OpenAI.ChatCompletionCreateParamsNonStreaming);
  const refused: [request: () => Promise<unknown>, status: number, message: RegExp][] = [
    [() => chat("via-anthropic-messages", { response_format: { type: "json_object" } }), 400, /response_format/],
    [() => chat("via-openai-responses", { stop: ["x"] }), 400, /stop/],
    [() => chat("via-openai-chat", { base_url: "https://elsewhere.example" }), 400, /base_url/],
    [() => openai.responses.create({ model: "via-openai-responses", input: "hi", previous_response_id: "resp_1" }), 400, /previous_response_id/],
    [() => anthropic.messages.create({ model: "via-openai-chat", max_tokens: 2048, messages, thinking: { type: "enabled", budget_tokens: 1024 } }), 400, /thinking/],
    [() => chat("unknown-model", {}), 404, /unknown-model/],
    // Wrong options of the client itself.
    [() => new OpenAI({ apiKey: secret, baseURL: base(), maxRetries: 0 }).chat.completions.create({ model: "my-model", messages }), 404, /Not found/],
    [() => new Anthropic({ apiKey: secret, baseURL: `${base()}/v1/v1`, maxRetries: 0 }).models.list(), 404, /./],
    [() => new Anthropic({ apiKey: secret, baseURL: base(), maxRetries: 0, defaultHeaders: { authorization: "Bearer another-token" } }).models.list(), 401, /./],
    [() => new Anthropic({ apiKey: secret, baseURL: base(), maxRetries: 0, defaultHeaders: { "anthropic-version": "2020-01-01" } }).messages.create({ model: "my-model", max_tokens: 9, messages }), 400, /anthropic-version/],
    [() => anthropic.messages.countTokens({ model: "via-anthropic-messages", messages }), 404, /./],
  ];
  for (const [request, status, message] of refused) {
    await assert.rejects(request(), (error: any) => {
      assert.equal(error.status, status, `${request}: ${error.message}`);
      assert.match(error.message, message);
      return true;
    }, String(request));
  }
  assert.equal(upstream.requests.length, before);
  // Both ways of the Anthropic SDK to present one credential, and both base URL forms, are fine.
  assert.equal((await new Anthropic({ apiKey: null, authToken: secret, baseURL: base(), maxRetries: 0 }).models.list()).data.length, 4);
  assert.equal((await new Anthropic({ apiKey: secret, baseURL: `${base()}/v1`, maxRetries: 0 }).models.list()).data.length, 4);
});

test("a new password ends every other sign-in and the old password; API keys go on working", async () => {
  const [admin, other] = [new Client(base()), new Client(base())];
  await admin.login();
  await other.login();
  const next = "synthetic-password-2";
  assert.equal((await admin.send("POST", "/api/password", { currentPassword: PASSWORD, newPassword: next })).status, 200);
  assert.equal((await admin.send("GET", "/api/keys")).status, 200);
  assert.equal((await other.send("GET", "/api/keys")).status, 401);
  assert.equal((await other.login()).status, 401);
  assert.equal((await other.login(INITIAL_PASSWORD)).status, 401);
  assert.equal((await other.login(next)).status, 200);
  await assert.rejects(cli("bootstrap-token"), /Usage/, "no command makes a token any more");
  assert.equal((await openai.chat.completions.create({ model: "my-model", messages })).choices[0]!.message.content, "Looking up.");
  for (const value of [secret, PASSWORD, next, "sk-synthetic"]) assert.equal(output.includes(value), false);
});
