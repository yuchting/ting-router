import assert from "node:assert/strict";
import http from "node:http";
import { afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { chatChunk, data, json, named, sse, TOOL_ANSWER } from "../support/fake-upstream.ts";
import { minimal, PROTOCOLS, PROVIDER_KEY, ROUTES, startInference, type InferenceSetup } from "../support/inference.ts";
import { rawRequest } from "../support/ting.ts";

let setup: InferenceSetup;
afterEach(() => setup.stop());

const until = async (condition: () => boolean) => {
  for (let i = 0; i < 300 && !condition(); i++) await delay(10);
  assert.ok(condition(), "condition was not reached in time");
};
const errorOf = async (response: Response) => {
  const body = (await response.json()) as any;
  return { status: response.status, type: body.error.type, code: body.error.code, message: body.error.message as string, param: body.error.param, envelope: body.type };
};

test("inference needs one valid managed key, in the envelope of each protocol", async () => {
  setup = await startInference();
  const { ting, keys, secret, upstream } = setup;
  upstream.reply = json(TOOL_ANSWER["openai-chat"].body);
  const send = (path: string, headers: Record<string, string>) =>
    fetch(ting.origin + path, { method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", ...headers }, body: "{}" });
  const disabled = keys.create("disabled");
  keys.update(disabled.key.id, { enabled: false });
  const revoked = keys.create("revoked");
  keys.revoke(revoked.key.id);
  for (const protocol of PROTOCOLS) {
    for (const headers of [
      {}, { authorization: "Bearer wrong" }, { authorization: `Basic ${secret}` }, { "x-api-key": "wrong" }, { authorization: `Bearer ${disabled.secret}` }, { "x-api-key": revoked.secret },
      { authorization: `Bearer ${secret}`, "x-api-key": disabled.secret }, { cookie: `ting_session=${secret}` },
    ] as Record<string, string>[]) {
      const error = await errorOf(await send(ROUTES[protocol], headers));
      assert.equal(error.status, 401, JSON.stringify(headers));
      assert.equal(error.envelope, protocol === "anthropic-messages" ? "error" : undefined);
      assert.equal(error.type, protocol === "anthropic-messages" ? "authentication_error" : "invalid_request_error");
    }
    for (const headers of [{ authorization: `Bearer ${secret}` }, { "x-api-key": secret }, { authorization: `Bearer ${secret}`, "x-api-key": secret }] as Record<string, string>[]) {
      assert.equal((await errorOf(await send(ROUTES[protocol], headers))).status, 400, "authenticated, then the empty body is refused");
    }
  }
  assert.equal(upstream.requests.length, 0);
});

test("a repeated credential header is refused, even when Node shows only one of them", async () => {
  setup = await startInference();
  const { ting, secret, upstream } = setup;
  upstream.reply = json(TOOL_ANSWER["openai-chat"].body);
  const body = JSON.stringify(minimal("openai-chat"));
  const send = (path: string, method: string, headers: string[]) =>
    rawRequest(ting.origin, { method, path, headers: ["Host", new URL(ting.origin).host, "Content-Type", "application/json", "Content-Length", String(method === "POST" ? Buffer.byteLength(body) : 0), ...headers] as never }, method === "POST" ? body : undefined);
  const bearer = `Bearer ${secret}`;
  const repeated = [
    ["Authorization", bearer, "Authorization", "Bearer other"], ["Authorization", bearer, "authorization", bearer], ["AUTHORIZATION", "Bearer other", "Authorization", bearer],
    ["X-Api-Key", secret, "x-api-key", secret], ["X-Api-Key", secret, "X-Api-Key", "other"], ["Authorization", bearer, "X-Api-Key", secret, "Authorization", bearer], ["Authorization", bearer, "Authorization", ""],
  ];
  for (const headers of repeated) {
    for (const [path, method] of [["/v1/chat/completions", "POST"], ["/v1/models", "GET"]] as const) {
      const response = await send(path, method, headers);
      assert.equal(response.status, 401, headers.join(" "));
      assert.match(response.body, /more than once/);
    }
  }
  assert.equal(upstream.requests.length, 0);
  for (const headers of [["Authorization", bearer], ["X-Api-Key", secret], ["Authorization", bearer, "X-Api-Key", secret]]) assert.equal((await send("/v1/chat/completions", "POST", headers)).status, 200, headers.join(" "));
  // Node drops headers after the 2,000th by default, which would hide a second one.
  const many = Array.from({ length: 2_100 }, () => ["a", ""]).flat();
  assert.equal((await send("/v1/models", "GET", ["Authorization", bearer, ...many, "Authorization", bearer])).status, 401);
});

test("a key revoked while the request is still being sent is refused", async () => {
  setup = await startInference();
  const { ting, keys } = setup;
  const { secret, key } = keys.create("short-lived");
  const body = JSON.stringify(minimal("openai-chat"));
  const status = await new Promise<number>((resolve, reject) => {
    const req = http.request(ting.origin + ROUTES["openai-chat"], { method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => resolve(res.resume().statusCode!));
    req.on("error", reject);
    req.write(body.slice(0, 5));
    setTimeout(() => {
      keys.revoke(key.id);
      req.end(body.slice(5));
    }, 50);
  });
  assert.equal(status, 401);
  assert.equal(setup.upstream.requests.length, 0);
});

test("a client on the network uses a model over plain HTTP, but only with a valid key", async () => {
  setup = await startInference({ peerAddress: "192.0.2.10" });
  setup.upstream.reply = json(TOOL_ANSWER["openai-chat"].body);
  for (const headers of [{}, { "x-forwarded-proto": "http", "x-forwarded-for": "192.0.2.10" }] as Record<string, string>[]) {
    assert.equal((await setup.post("openai-chat", minimal("openai-chat"), { headers })).status, 200);
    const error = await errorOf(await setup.post("openai-chat", minimal("openai-chat"), { headers: { ...headers, authorization: "Bearer wrong" } }));
    assert.deepEqual([error.status, error.code], [401, "invalid_api_key"]);
  }
  assert.equal(setup.upstream.requests.length, 2);
});

test("the main listener ignores proxy headers and Host, and the TLS listener needs the proxy's statement", async () => {
  setup = await startInference();
  const { ting, secret } = setup;
  const list = (origin: string, headers: Record<string, string> = {}) => fetch(`${origin}/v1/models`, { headers: { authorization: `Bearer ${secret}`, ...headers } }).then((r) => r.status);
  assert.equal(await list(ting.origin), 200);
  for (const name of ["x-forwarded-for", "x-forwarded-proto", "forwarded", "via"]) assert.equal(await list(ting.origin, { [name]: "https" }), 200, name);
  assert.equal((await rawRequest(ting.origin, { path: "/v1/models", headers: { host: "lan.example", authorization: `Bearer ${secret}` } })).status, 200);
  assert.equal(await list(ting.tlsOrigin, { "x-forwarded-proto": "https" }), 403, "no public HTTPS URL is configured");
  ting.publicUrl.set("https://example.com");
  assert.equal(await list(ting.tlsOrigin, { "x-forwarded-proto": "https" }), 200);
  assert.equal(await list(ting.tlsOrigin), 403);
  assert.equal(await list(ting.tlsOrigin, { "x-forwarded-proto": "http" }), 403);
});

test("the model list shows public names only, in the shape each SDK expects", async () => {
  setup = await startInference();
  const { ting, secret, providers } = setup;
  const list = async (search = "", headers: Record<string, string> = {}) => {
    const response = await fetch(`${ting.origin}/v1/models${search}`, { headers: { authorization: `Bearer ${secret}`, ...headers } });
    return { status: response.status, body: (await response.json()) as any };
  };
  const openai = await list();
  assert.equal(openai.body.object, "list");
  assert.deepEqual(openai.body.data.map((model: any) => model.id), ["via-anthropic-messages", "via-openai-chat", "via-openai-responses"]);
  assert.equal(JSON.stringify(openai.body).includes("real-model"), false);
  const version = { "anthropic-version": "2023-06-01" };
  const first = (await list("?limit=2", version)).body;
  assert.deepEqual([first.data.length, first.has_more, first.last_id], [2, true, "via-openai-chat"]);
  const rest = (await list(`?limit=2&after_id=${first.last_id}`, version)).body;
  assert.deepEqual([rest.data[0].id, rest.data[0].type, rest.has_more], ["via-openai-responses", "model", false]);
  for (const search of ["?limit=0", "?limit=x", "?after_id=none", "?other=1"]) assert.equal((await list(search, version)).status, 400, search);
  providers.update(providers.list()[0]!.id, { enabled: false });
  assert.equal((await list()).body.data.length, 2);
});

test("same-protocol requests keep every supported field and only the model changes", async () => {
  setup = await startInference();
  const { upstream, post } = setup;
  const extras = {
    "openai-chat": { seed: 7, response_format: { type: "json_object" }, vendor_option: { deep: [1, null, "x"] }, temperature: 0.1, store: false },
    "openai-responses": { reasoning: { effort: "low" }, include: ["reasoning.encrypted_content"], store: false, text: { verbosity: "low" } },
    "anthropic-messages": { system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }], thinking: { type: "enabled", budget_tokens: 1024 }, metadata: { user_id: "u" }, top_k: 5 },
  };
  for (const protocol of PROTOCOLS) {
    upstream.reply = json({ ...TOOL_ANSWER[protocol].body, vendor_field: { a: 1 } });
    const body = minimal(protocol, protocol, extras[protocol]);
    const response = await post(protocol, body);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ...TOOL_ANSWER[protocol].body, vendor_field: { a: 1 }, model: `via-${protocol}` });
    assert.deepEqual(upstream.requests.at(-1)!.body, { ...body, model: "real-model" });
  }
  assert.deepEqual(upstream.requests.map((request) => request.url), ["/api/v1/chat/completions", "/api/v1/responses", "/api/v1/messages"]);
});

test("numbers beyond double precision survive in both directions", async () => {
  setup = await startInference();
  setup.upstream.reply = json('{"id":"x","object":"chat.completion","model":"real-model","choices":[],"big":12345678901234567890}');
  const response = await setup.post("openai-chat", '{"model":"via-openai-chat","messages":[],"seed":9007199254740993,"p":0.1234567890123456789}');
  assert.match(await response.text(), /"big":12345678901234567890/);
  assert.match(setup.upstream.requests[0]!.text, /"seed":9007199254740993,"p":0\.1234567890123456789/);
});

test("provider requests carry the provider credential and nothing about the client", async () => {
  setup = await startInference();
  const { upstream, post, secret } = setup;
  const client = { cookie: "ting_session=x", "user-agent": "VendorApp/1", "x-stainless-lang": "js", "openai-organization": "org", origin: "https://app.example", "x-custom": "1", "anthropic-beta": "beta-1", "x-api-key": secret };
  for (const protocol of PROTOCOLS) {
    upstream.reply = json(TOOL_ANSWER[protocol].body);
    assert.equal((await post(protocol, minimal(protocol), { headers: client })).status, 200);
    const { headers } = upstream.requests.at(-1)!;
    const auth: Record<string, string> = protocol === "anthropic-messages" ? { "x-api-key": PROVIDER_KEY, "anthropic-version": "2023-06-01", "anthropic-beta": "beta-1" } : { authorization: `Bearer ${PROVIDER_KEY}` };
    assert.deepEqual(headers, {
      ...auth, accept: "application/json", "accept-encoding": "identity", connection: "keep-alive", "content-length": headers["content-length"], "content-type": "application/json",
      host: new URL(upstream.origin).host, "user-agent": "ting-router",
    });
  }
});

test("same-protocol streams keep event names, order and unknown events", async () => {
  setup = await startInference();
  const { upstream, post } = setup;
  for (const protocol of PROTOCOLS) {
    const unknown = protocol === "openai-chat" ? chatChunk({ reasoning_content: "thinking" }) : named({ type: "vendor.event", detail: { a: [1] } } as never);
    const events = [...TOOL_ANSWER[protocol].events];
    events.splice(2, 0, unknown, ": keep-alive\n\n");
    upstream.reply = sse(events);
    const response = await post(protocol, minimal(protocol, protocol, { stream: true }));
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type")!, /^text\/event-stream/);
    const text = await response.text();
    assert.equal(text, events.join("").replaceAll('"model":"real-model"', `"model":"via-${protocol}"`).replace(": keep-alive\n\n", ":\n\n"), protocol);
  }
});

test("stream events split anywhere, with any line ending, are reassembled", async () => {
  setup = await startInference();
  const text = [chatChunk({ content: "h\u00e9\u{1f600}" }), chatChunk({}, "stop"), data("[DONE]")].join("").replaceAll("\n", "\r\n");
  setup.upstream.reply = async (res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const byte of Buffer.from(text)) {
      res.write(Buffer.from([byte]));
      if (byte % 16 === 0) await delay(1);
    }
    res.end();
  };
  const body = await (await setup.post("openai-chat", minimal("openai-chat", "openai-chat", { stream: true }))).text();
  assert.match(body, /h\u00e9\u{1f600}/u);
  assert.ok(body.endsWith("data: [DONE]\n\n"));
});

test("the first event arrives before the stream ends, and a client disconnect cancels the provider", async () => {
  setup = await startInference();
  const { upstream, post } = setup;
  for (const format of PROTOCOLS) {
    const before = upstream.canceled;
    upstream.reply = sse(TOOL_ANSWER[format].events.slice(0, 7), { end: false });
    const controller = new AbortController();
    const response = await post("openai-chat", minimal("openai-chat", format, { stream: true }), { signal: controller.signal });
    const { value } = await response.body!.getReader().read();
    assert.match(new TextDecoder().decode(value), /^data: /);
    assert.equal(upstream.canceled, before);
    controller.abort();
    await until(() => upstream.canceled === before + 1);
  }
});

test("a client that leaves before the answer also cancels the provider", async () => {
  setup = await startInference();
  setup.upstream.reply = () => undefined;
  const controller = new AbortController();
  const pending = setup.post("openai-chat", minimal("openai-chat"), { signal: controller.signal });
  await until(() => setup.upstream.requests.length === 1);
  controller.abort();
  await assert.rejects(pending);
  await until(() => setup.upstream.canceled === 1);
});

test("a slow client slows the provider down instead of filling memory", async () => {
  setup = await startInference();
  const chunk = chatChunk({ content: "x".repeat(60_000) });
  let written = 0;
  setup.upstream.reply = async (res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    while (written < 200 * chunk.length && !res.destroyed) {
      written += chunk.length;
      if (!res.write(chunk)) await new Promise<void>((resolve) => { res.once("drain", resolve); res.once("close", resolve); });
    }
    res.end(chatChunk({}, "stop") + data("[DONE]"));
  };
  const req = http.request(setup.ting.origin + ROUTES["openai-chat"], { method: "POST", headers: { authorization: `Bearer ${setup.secret}`, "content-type": "application/json" } });
  req.end(JSON.stringify(minimal("openai-chat", "openai-chat", { stream: true })));
  const res = await new Promise<http.IncomingMessage>((resolve) => req.on("response", resolve));
  await delay(700);
  const stalled = written;
  await delay(300);
  assert.equal(written, stalled, "the provider must stop once buffers are full");
  // Kernel socket buffers take several MiB on loopback; the whole stream is 12 MB.
  assert.ok(stalled < 200 * chunk.length, `${stalled} bytes were accepted without a reader`);
  let size = 0;
  for await (const part of res) size += (part as Buffer).length;
  assert.ok(size > 200 * 60_000);
});

test("provider errors keep their meaning, and credentials or addresses in them are removed", async () => {
  setup = await startInference();
  const { upstream, post } = setup;
  for (const protocol of PROTOCOLS) {
    const failure = { error: { message: `Slow down ${PROVIDER_KEY} at ${upstream.origin}/api`, type: "rate_limit_error", code: "rate", param: "model" } };
    upstream.reply = json(failure, 429, { "retry-after": "7", "x-secret": "1", "set-cookie": "a=b" });
    for (const stream of [false, true]) {
      const response = await post(protocol, minimal(protocol, protocol, { stream }));
      assert.equal(response.headers.get("retry-after"), "7");
      assert.equal(response.headers.get("x-secret"), null);
      assert.equal(response.headers.get("set-cookie"), null);
      const error = await errorOf(response);
      assert.deepEqual([error.status, error.type], [429, "rate_limit_error"]);
      assert.match(error.message, /^Slow down/);
      assert.equal(error.message.includes(PROVIDER_KEY) || error.message.includes(upstream.origin), false);
    }
  }
  for (const [reply, status, expected] of [
    [json({ error: { message: "bad key" } }, 401), 502, "provider_auth_failed"], [json({}, 403), 502, "provider_auth_failed"],
    [(res: http.ServerResponse) => res.writeHead(302, { location: `${upstream.origin}/other` }).end(), 502, "provider_redirect"],
    [json("<html>", 503), 503, "provider_error"], [json("not json"), 502, "provider_invalid_response"], [json([1]), 502, "provider_invalid_response"], [json({ unexpected: true }), 502, "provider_invalid_response"],
    [json({ error: { message: "inside 200" } }), 502, "provider_error"], [(res: http.ServerResponse) => res.destroy(), 502, "connection_failed"],
    [(res: http.ServerResponse) => res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" }).end("x"), 502, "provider_invalid_response"],
  ] as const) {
    upstream.reply = reply;
    const error = await errorOf(await post("openai-chat", minimal("openai-chat")));
    assert.deepEqual([error.status, error.code], [status, expected]);
    assert.doesNotMatch(error.message, /bad key/);
  }
  assert.ok(upstream.requests.every((request) => request.url !== "/other"));
});

test("no part of a provider answer can carry its credential to the client", async () => {
  setup = await startInference();
  const { upstream, post } = setup;
  const everywhere = { message: `${"x".repeat(490)}${PROVIDER_KEY}`, code: PROVIDER_KEY, param: `${upstream.origin} ${PROVIDER_KEY}` };
  for (const protocol of PROTOCOLS) {
    upstream.reply = json({ error: everywhere }, 400, { "x-request-id": PROVIDER_KEY });
    const failed = await post(protocol, minimal(protocol));
    upstream.reply = json(TOOL_ANSWER[protocol].body, 200, { "x-request-id": PROVIDER_KEY });
    const succeeded = await post(protocol, minimal(protocol));
    for (const response of [failed, succeeded]) {
      const text = JSON.stringify([...response.headers]) + (await response.text());
      assert.equal(text.includes(PROVIDER_KEY.slice(0, 8)) || text.includes(upstream.origin), false, protocol);
    }
  }
});

test("a failed native response keeps valid JSON and loses only the secrets", async () => {
  setup = await startInference();
  const { upstream, post, providers } = setup;
  const { id } = providers.list().find((provider) => provider.format === "openai-responses")!;
  providers.update(id, { headers: [{ name: "x-feature", mode: "override", value: "true" }, { name: "x-count", mode: "override", value: "1" }] });
  const failed = { ...TOOL_ANSWER["openai-responses"].body, status: "failed", store: true, error: { code: "server_error", message: `down ${PROVIDER_KEY}` } };
  const expected = { ...failed, model: "via-openai-responses", error: { code: "server_error", message: "down [hidden]" } };
  upstream.reply = json(failed);
  assert.deepEqual(await (await post("openai-responses", minimal("openai-responses"))).json(), expected);
  upstream.reply = sse([TOOL_ANSWER["openai-responses"].events[0]!, named({ type: "response.failed", sequence_number: 1, response: failed } as never)]);
  const text = await (await post("openai-responses", minimal("openai-responses", "openai-responses", { stream: true }))).text();
  assert.deepEqual(JSON.parse(text.trim().split("\ndata: ").at(-1)!).response, expected);
});

test("a client that stops reading a complete answer loses its slot", async () => {
  setup = await startInference({ limits: { maxActive: 1, stallTimeoutMs: 300 } });
  setup.upstream.reply = json({ ...TOOL_ANSWER["openai-chat"].body, pad: "x".repeat(20 * 1024 * 1024) });
  const req = http.request(setup.ting.origin + ROUTES["openai-chat"], { method: "POST", headers: { authorization: `Bearer ${setup.secret}`, "content-type": "application/json" } });
  req.on("error", () => undefined).end(JSON.stringify(minimal("openai-chat")));
  await new Promise((resolve) => req.on("response", (res) => resolve(res.on("error", () => undefined))));
  setup.upstream.reply = json(TOOL_ANSWER["openai-chat"].body);
  let status = 503;
  for (let i = 0; i < 40 && status === 503; i++) {
    await delay(100);
    status = (await setup.post("openai-chat", minimal("openai-chat"))).status;
  }
  assert.equal(status, 200);
  req.destroy();
});

test("a stream that fails before its first event is an ordinary error response", async () => {
  setup = await startInference();
  const { upstream, post } = setup;
  const openaiError = data({ error: { message: "overloaded", type: "server_error", code: "busy" } });
  for (const [format, reply] of [
    ["openai-chat", sse([openaiError])], ["openai-chat", sse([": waiting\n\n"])], ["openai-chat", sse([data("{broken")])], ["openai-chat", json(TOOL_ANSWER["openai-chat"].body)],
    ["anthropic-messages", sse([named({ type: "error", error: { type: "overloaded_error", message: "overloaded" } } as never)])],
    ["openai-responses", sse([named({ type: "error", code: "server_error", message: "overloaded", param: null, sequence_number: 0 } as never)])],
    ["openai-responses", sse([named({ type: "response.failed", sequence_number: 0, response: { error: { code: "server_error", message: "overloaded" } } } as never)])],
  ] as const) {
    upstream.reply = reply;
    for (const protocol of PROTOCOLS) {
      const response = await post(protocol, minimal(protocol, format, { stream: true }));
      assert.ok(response.status >= 500, `${protocol} via ${format}: ${response.status}`);
      assert.match(response.headers.get("content-type")!, /^application\/json/);
      await response.body!.cancel();
    }
  }
});

test("a stream that fails later ends with a protocol error, never with a success marker", async () => {
  setup = await startInference();
  const { upstream, post } = setup;
  for (const format of PROTOCOLS) {
    // Enough for the first text in each format, but not for a finish reason.
    const start = TOOL_ANSWER[format].events.slice(0, format === "openai-responses" ? 7 : 6);
    const broken = [
      sse(start), sse([...start, data("{broken")]), ((res: http.ServerResponse) => { sse(start, { end: false })(res, null as never); setTimeout(() => res.destroy(), 30); }),
      sse([...start, format === "openai-chat" ? data({ error: { message: PROVIDER_KEY } }) : named({ type: "error", error: { type: "api_error", message: PROVIDER_KEY }, message: PROVIDER_KEY } as never)]),
    ];
    for (const [index, reply] of broken.entries()) {
      upstream.reply = reply;
      for (const protocol of PROTOCOLS) {
        const response = await post(protocol, minimal(protocol, format, { stream: true }));
        assert.equal(response.status, 200);
        const text = await response.text();
        const label = `${protocol} via ${format} case ${index}`;
        const last = text.trim().split("\n\n").at(-1)!;
        if (protocol === "openai-chat") assert.match(last, /^data: \{"error":\{/, label);
        else assert.match(last, /^event: error\ndata: \{"type":"error"/, label);
        assert.doesNotMatch(text, /\[DONE\]|message_stop|response\.completed/, label);
        assert.equal(text.includes(PROVIDER_KEY), false, label);
      }
    }
  }
});

test("a finished answer is complete without [DONE], and nothing after the end is forwarded", async () => {
  setup = await startInference();
  setup.upstream.reply = sse([chatChunk({ content: "a" }), chatChunk({}, "stop")]);
  const open = () => setup.post("openai-chat", minimal("openai-chat", "openai-chat", { stream: true })).then((response) => response.text());
  assert.ok((await open()).endsWith("data: [DONE]\n\n"));
  setup.upstream.reply = sse([chatChunk({ content: "a" }, "stop"), data("[DONE]"), chatChunk({ content: "late" })], { end: false });
  const text = await open();
  assert.ok(text.endsWith("data: [DONE]\n\n"));
  assert.doesNotMatch(text, /late/);
});

test("timeouts are errors before the answer and stream errors after it started", async () => {
  setup = await startInference({ limits: { headersTimeoutMs: 1_000, idleTimeoutMs: 1_000 } });
  const { upstream, post } = setup;
  upstream.reply = () => undefined;
  const silent = await errorOf(await post("anthropic-messages", minimal("anthropic-messages")));
  assert.deepEqual([silent.status, silent.type], [504, "timeout_error"]);
  upstream.reply = sse([chatChunk({ content: "a" })], { end: false });
  assert.match(await (await post("openai-chat", minimal("openai-chat", "openai-chat", { stream: true }))).text(), /"error":\{.*"code":"timeout"/);
  await until(() => upstream.canceled === 2);
});

test("sizes and concurrency are bounded", async () => {
  setup = await startInference({ limits: { maxRequestBytes: 2_000, maxResponseBytes: 5_000, maxEventChars: 5_000, maxActive: 1 } });
  const { upstream, post, secret, ting } = setup;
  const large = minimal("openai-chat", "openai-chat", { pad: "x".repeat(3_000) });
  assert.equal((await post("openai-chat", large)).status, 413);
  const chunked = await rawRequest(ting.origin, { method: "POST", path: "/v1/messages", headers: { "x-api-key": secret, "anthropic-version": "2026-10-21", "content-type": "application/json", "transfer-encoding": "chunked" } }, JSON.stringify(large));
  assert.equal(chunked.status, 413);
  assert.equal(JSON.parse(chunked.body).error.type, "request_too_large");
  assert.equal(upstream.requests.length, 0);

  upstream.reply = json({ ...TOOL_ANSWER["openai-chat"].body, pad: "x".repeat(6_000) });
  assert.equal((await errorOf(await post("openai-chat", minimal("openai-chat")))).code, "provider_response_too_large");
  upstream.reply = sse([chatChunk({ content: "a" }), `data: ${"x".repeat(6_000)}`], { end: false });
  assert.match(await (await post("openai-chat", minimal("openai-chat", "openai-chat", { stream: true }))).text(), /provider_response_too_large/);

  upstream.reply = () => undefined;
  const controller = new AbortController();
  const busy = post("openai-chat", minimal("openai-chat"), { signal: controller.signal }).catch(() => undefined);
  await until(() => upstream.requests.length === 3);
  const refused = await post("openai-chat", minimal("openai-chat"));
  assert.equal(refused.status, 503);
  assert.equal(refused.headers.get("retry-after"), "1");
  controller.abort();
  await busy;
  upstream.reply = json(TOOL_ANSWER["openai-chat"].body);
  await until(() => upstream.canceled >= 1);
  assert.equal((await post("openai-chat", minimal("openai-chat"))).status, 200, "the slot is free again");
});

test("malformed, stateful and routing input is refused before any provider is contacted", async () => {
  setup = await startInference();
  const { post, ting, secret, upstream, providers } = setup;
  const refused = async (response: Promise<Response>, status: number, expected: string, label: string) => {
    const error = await errorOf(await response);
    assert.deepEqual([error.status, error.code ?? error.type], [status, expected], label);
  };
  await refused(post("openai-chat", "{"), 400, "invalid_json", "syntax");
  await refused(post("openai-chat", "[]"), 400, "invalid_json", "array");
  await refused(post("openai-chat", `{"model":"via-openai-chat","messages":${"[".repeat(200_000)}`), 413, "request_too_complex", "depth");
  await refused(post("openai-chat", { messages: [] }), 400, "invalid_parameter", "no model");
  await refused(post("openai-chat", minimal("openai-chat", "openai-chat", { stream: "yes" })), 400, "invalid_parameter", "stream");
  await refused(post("openai-chat", { ...minimal("openai-chat"), model: "real-model" }), 404, "model_not_found", "private name");
  await refused(post("anthropic-messages", { ...minimal("anthropic-messages"), model: "nope" }), 404, "not_found_error", "unknown name");
  await refused(post("openai-chat", minimal("openai-chat"), { headers: { "content-type": "text/plain" } }), 415, "unsupported_media_type", "type");
  await refused(post("openai-chat", minimal("openai-chat"), { headers: { "content-encoding": "gzip" } }), 415, "unsupported_media_type", "encoding");
  await refused(post("openai-chat", minimal("openai-chat"), { search: "?base_url=https://evil.example" }), 400, "invalid_parameter", "query");
  await refused(post("anthropic-messages", minimal("anthropic-messages"), { headers: { "anthropic-version": "1999-01-01" } }), 400, "invalid_request_error", "version");
  for (const field of ["models", "provider", "route", "base_url", "api_base", "api_key", "headers", "extra_headers", "fallbacks"]) {
    for (const protocol of PROTOCOLS) {
      const expected = protocol === "anthropic-messages" ? "invalid_request_error" : "unsupported_parameter";
      await refused(post(protocol, minimal(protocol, protocol, { [field]: ["x"] })), 400, expected, `${protocol} ${field}`);
    }
  }
  for (const extra of [{ previous_response_id: "resp_1" }, { conversation: "conv_1" }, { background: true }, { input: [{ type: "item_reference", id: "x" }] }, { prompt: { id: "x" } }]) {
    await refused(post("openai-responses", minimal("openai-responses", "openai-responses", extra)), 400, "unsupported_parameter", JSON.stringify(extra));
  }
  providers.update(providers.list().find((provider) => provider.format === "openai-chat")!.id, { enabled: false });
  await refused(post("openai-chat", minimal("openai-chat")), 404, "model_not_found", "disabled provider");
  const auth = { authorization: `Bearer ${secret}` };
  const call = (method: string, path: string) => fetch(ting.origin + path, { method, headers: auth }).then((response) => response.status);
  assert.equal(await call("GET", "/v1/messages"), 405);
  assert.equal(await call("POST", "/v1/models"), 405);
  for (const path of ["/v1/messages/count_tokens", "/v1/responses/resp_1", "/v1/embeddings", "/v1/models/via-openai-chat"]) assert.equal(await call("POST", path), 404, path);
  assert.equal(upstream.requests.length, 0);
});

test("both Anthropic versions are accepted and forwarded, and error details survive", async () => {
  setup = await startInference();
  const { upstream, post } = setup;
  for (const version of ["2023-06-01", "2026-10-21"]) {
    upstream.reply = json({ type: "error", error: { type: "rate_limit_error", message: "limit", details: { error_code: "enforced_spend_limit_reached", note: PROVIDER_KEY } } }, 429);
    const response = await post("anthropic-messages", minimal("anthropic-messages"), { headers: { "anthropic-version": version } });
    assert.deepEqual(((await response.json()) as any).error.details, { error_code: "enforced_spend_limit_reached" });
    assert.equal(upstream.requests.at(-1)!.headers["anthropic-version"], version);
  }
});

test("only the documented beta query reaches an Anthropic provider", async () => {
  setup = await startInference();
  setup.upstream.reply = json(TOOL_ANSWER["anthropic-messages"].body);
  assert.equal((await setup.post("anthropic-messages", minimal("anthropic-messages"), { search: "?beta=true" })).status, 200);
  assert.equal(setup.upstream.requests[0]!.url, "/api/v1/messages?beta=true");
});

test("one redundant /v1 prefix is collapsed for inference and model listing", async () => {
  setup = await startInference();
  const { ting, secret, upstream } = setup;
  const send = (path: string, method: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(ting.origin + path, {
      method,
      headers: {
        authorization: `Bearer ${secret}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  // POST /v1/v1/messages with both Anthropic versions and ?beta=true
  for (const version of ["2023-06-01", "2026-10-21"]) {
    upstream.reply = json(TOOL_ANSWER["anthropic-messages"].body);
    const res = await send("/v1/v1/messages?beta=true", "POST", minimal("anthropic-messages"), { "anthropic-version": version });
    assert.equal(res.status, 200, version);
    assert.equal(upstream.requests.at(-1)!.url, "/api/v1/messages?beta=true");
    assert.equal(upstream.requests.at(-1)!.headers["anthropic-version"], version);
  }
  const missingVersion = await send("/v1/v1/messages", "POST", minimal("anthropic-messages"));
  const missingErr = await errorOf(missingVersion);
  assert.deepEqual([missingErr.status, missingErr.envelope, missingErr.type], [400, "error", "invalid_request_error"]);

  // POST /v1/v1/chat/completions and /v1/v1/responses
  upstream.reply = json(TOOL_ANSWER["openai-chat"].body);
  assert.equal((await send("/v1/v1/chat/completions", "POST", minimal("openai-chat"))).status, 200);
  assert.equal(upstream.requests.at(-1)!.url, "/api/v1/chat/completions");
  upstream.reply = json(TOOL_ANSWER["openai-responses"].body);
  assert.equal((await send("/v1/v1/responses", "POST", minimal("openai-responses"))).status, 200);
  assert.equal(upstream.requests.at(-1)!.url, "/api/v1/responses");

  // GET /v1/v1/models adapts by anthropic-version header
  const openaiModels = (await (await send("/v1/v1/models", "GET")).json()) as any;
  assert.equal(openaiModels.object, "list");
  assert.deepEqual(openaiModels.data.map((m: any) => m.id), ["via-anthropic-messages", "via-openai-chat", "via-openai-responses"]);
  const anthropicModels = (await (await send("/v1/v1/models?limit=1", "GET", undefined, { "anthropic-version": "2023-06-01" })).json()) as any;
  assert.deepEqual([anthropicModels.data.length, anthropicModels.has_more, anthropicModels.first_id, anthropicModels.last_id], [1, true, "via-anthropic-messages", "via-anthropic-messages"]);

  // Method mismatches preserve Allow headers
  const getMsg = await send("/v1/v1/messages", "GET");
  assert.deepEqual([getMsg.status, getMsg.headers.get("allow")], [405, "POST"]);
  const postModels = await send("/v1/v1/models", "POST", {});
  assert.deepEqual([postModels.status, postModels.headers.get("allow")], [405, "GET"]);

  // Only one redundant /v1 is collapsed
  const countBefore = upstream.requests.length;
  for (const [method, path] of [
    ["POST", "/v1/v1/v1/messages"],
    ["GET", "/v1/v1/v1/models"],
    ["POST", "/v1/v1/messages/count_tokens"],
    ["POST", "/v1/v1/embeddings"],
    ["GET", "/v1/v1"],
    ["POST", "/v1/v1"],
  ] as const) {
    assert.equal((await send(path, method, method === "POST" ? {} : undefined)).status, 404, `${method} ${path}`);
  }
  assert.equal(upstream.requests.length, countBefore);
});

test("keys, prompts and provider errors never reach process output", async (t) => {
  const lines: string[] = [];
  for (const method of ["log", "warn", "error", "info"] as const) t.mock.method(console, method, (...args: unknown[]) => void lines.push(args.join(" ")));
  setup = await startInference();
  setup.upstream.reply = json({ error: { message: `private ${PROVIDER_KEY}` } }, 500);
  await (await setup.post("openai-chat", { ...minimal("openai-chat"), messages: [{ role: "user", content: "private prompt" }] })).text();
  setup.upstream.reply = (res) => res.destroy();
  await (await setup.post("openai-chat", minimal("openai-chat"))).text();
  assert.doesNotMatch(lines.join("\n"), /private|tr_|sk-/);
});
