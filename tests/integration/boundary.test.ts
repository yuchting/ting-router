import assert from "node:assert/strict";
import http from "node:http";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { createBoundary, sendError } from "../../server/http-boundary.ts";
import { createFixtureRoutes, type FixtureState } from "../support/fixture-routes.ts";
import { listenLoopback, startProxy, type Listening, type ProxyFixture } from "../support/proxy.ts";

const KEY = "synthetic-fixture-key";
const MOUNTS = ["", "/ting", "/tools/ting", ""];
const state: FixtureState = { aborted: 0, authorize: (secret) => secret === KEY };
let mount = "";
let upstream: Listening;
let proxy: ProxyFixture;

before(async () => {
  const fixtures = createFixtureRoutes(state);
  const listener = createBoundary({
    getMountPath: () => mount,
    recovery: ({ res, path }) => void res.end(`recovery ${path}`),
    app: async (context) => {
      if (context.path === "/boom") throw new Error("sensitive detail");
      if (!(await fixtures(context))) sendError(context.res, 404, "not_found", "Not found.");
    },
  });
  upstream = await listenLoopback(http.createServer(listener));
  proxy = await startProxy(() => upstream.origin, () => mount);
});

after(async () => {
  await proxy.close();
  await upstream.close();
});

test("method, body and query survive every mount through the proxy", async () => {
  for (mount of MOUNTS) {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const body = JSON.stringify({ text: "h\u00e9llo", method });
      const response = await fetch(`${proxy.origin}${mount}/fixture/echo?a=1&b=%2Fx`, {
        method, body, headers: { "content-type": "application/json" },
      });
      assert.deepEqual(await response.json(), { method, search: "?a=1&b=%2Fx", body, type: "application/json" });
    }
  }
});

test("the first SSE chunk arrives early and a client abort reaches the server", async () => {
  for (mount of MOUNTS) {
    const abortedBefore = state.aborted;
    const controller = new AbortController();
    const response = await fetch(`${proxy.origin}${mount}/fixture/slow-stream`, { signal: controller.signal });
    const reader = response.body!.getReader();
    const { value } = await reader.read();
    assert.equal(new TextDecoder().decode(value), "data: first\n\n");
    assert.equal(state.aborted, abortedBefore, "stream must still be open when the first chunk is read");
    controller.abort();
    await assert.rejects(reader.read());
    for (let i = 0; i < 100 && state.aborted === abortedBefore; i++) await delay(10);
    assert.equal(state.aborted, abortedBefore + 1);
  }
});

test("official SDKs stream with OpenAI at /v1 and Anthropic at the mount root", async () => {
  for (mount of MOUNTS) {
    const openai = new OpenAI({ apiKey: KEY, baseURL: `${proxy.origin}${mount}/v1`, maxRetries: 0 });
    const parts: string[] = [];
    for await (const chunk of await openai.chat.completions.create({ model: "fixture", stream: true, messages: [{ role: "user", content: "hi" }] })) {
      parts.push(chunk.choices[0]?.delta.content ?? "");
    }
    assert.deepEqual(parts, ["Hel", "lo", ""]);

    const anthropic = new Anthropic({ apiKey: KEY, baseURL: `${proxy.origin}${mount}`, maxRetries: 0 });
    const types: string[] = [];
    const stream = anthropic.messages.stream({ model: "fixture", max_tokens: 8, messages: [{ role: "user", content: "hi" }] });
    for await (const event of stream) types.push(event.type);
    assert.equal(types[0], "message_start");
    assert.equal(types.at(-1), "message_stop");
    assert.equal(types.filter((type) => type === "content_block_delta").length, 2);
    assert.equal(await stream.finalText(), "Hello");
  }
});

test("mount root gains a slash once; old and unrelated prefixes are refused", async () => {
  mount = "/ting";
  const get = (path: string, method = "GET") => fetch(upstream.origin + path, { method, redirect: "manual" });
  const root = await get("/ting?x=1");
  assert.equal(root.status, 308);
  assert.equal(root.headers.get("location"), "/ting/?x=1");
  assert.equal((await get("/ting", "POST")).status, 404);
  for (const path of ["/", "/fixture/echo", "/tingle/", "/tools/ting/", "/_next/static/x.js"]) {
    assert.equal((await get(path)).status, 404, path);
  }
  assert.equal(await (await get("/setup")).text(), "recovery /");
  mount = "/tools/ting";
  assert.equal((await get("/ting/")).status, 404);
  assert.equal(await (await get("/setup")).text(), "recovery /");
});

test("forwarding headers cannot influence mount or redirects", async () => {
  mount = "/ting";
  const response = await fetch(`${upstream.origin}/ting`, {
    redirect: "manual",
    headers: { "x-forwarded-host": "evil.example", "x-forwarded-prefix": "/evil", "x-forwarded-proto": "https", forwarded: "host=evil.example" },
  });
  assert.equal(response.headers.get("location"), "/ting/");
});

test("encoded targets are refused and handler errors stay private", async () => {
  mount = "/ting";
  assert.equal((await fetch(`${upstream.origin}/ting/%5fnext/x`)).status, 400);
  const response = await fetch(`${upstream.origin}/ting/boom`);
  assert.equal(response.status, 500);
  assert.doesNotMatch(await response.text(), /sensitive/);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("cache-control"), "no-store");
});
