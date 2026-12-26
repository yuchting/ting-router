// What a test of an unsaved provider leaves on the network. Its place is free again only when nothing of it is left, at
// whatever stage it was canceled, and it neither uses nor disturbs the connections of other requests.
import assert from "node:assert/strict";
import { once } from "node:events";
import https from "node:https";
import net, { type AddressInfo, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createCertificate, startSocksProxy, trust, watchSockets } from "../support/egress-fixtures.ts";
import { PROVIDER_KEY } from "../support/inference.ts";
import { listenLoopback, type Listening } from "../support/proxy.ts";
import { Client, startTing, type TestInstance } from "../support/ting.ts";

/**
 * Where the proxy stops answering: before its own TLS handshake, before it answers CONNECT, or after that, when the
 * client begins the TLS handshake with the provider.
 */
type Stage = "handshake" | "connect" | "origin" | "open";

const proxyCertificate = createCertificate("127.0.0.1");
const originCertificate = createCertificate("origin.example");
let untrust: () => void;
let origin: Listening;
let proxy: Awaited<ReturnType<typeof startStagedProxy>>;
let ting: TestInstance;
let admin: Client;
let watched: ReturnType<typeof watchSockets>;

before(async () => {
  untrust = trust(proxyCertificate, originCertificate);
  origin = await listenLoopback(https.createServer(originCertificate, (req, res) => {
    const isKnown = req.headers.authorization === `Bearer ${PROVIDER_KEY}`;
    res.writeHead(isKnown ? 200 : 401, { "content-type": "application/json", "www-authenticate": "Bearer" }).end(JSON.stringify(isKnown ? { data: [{ id: "real-model" }] } : {}));
  }), { scheme: "https" });
});
after(async () => {
  await origin.close();
  untrust();
});
beforeEach(async () => {
  proxy = await startStagedProxy();
  watched = watchSockets(proxy.port);
});
afterEach(async () => {
  watched.stop();
  await ting.stop();
  await proxy.close();
});

/** An HTTPS proxy that stops at a stage which the test can change. */
async function startStagedProxy() {
  const state = { stage: "open" as Stage, /** Requests that wait at the stage. */ held: 0, waiting: [] as (() => void)[] };
  const sockets = new Set<Socket>();
  const secure = https.createServer(proxyCertificate);
  secure.on("tlsClientError", () => undefined).on("connect", (_req, socket: Duplex) => {
    socket.on("error", () => undefined);
    const open = () => {
      const upstream = net.connect(Number(new URL(origin.origin).port), "127.0.0.1");
      upstream.on("error", () => socket.destroy()).on("close", () => socket.destroy());
      socket.on("close", () => upstream.destroy());
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      socket.pipe(upstream).pipe(socket);
    };
    if (state.stage === "open") return open();
    if (state.stage === "origin") {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      return void socket.once("data", () => (state.held += 1));
    }
    state.held += 1;
    state.waiting.push(open);
  });
  const server = net.createServer((socket) => {
    sockets.add(socket.on("error", () => undefined).on("close", () => sockets.delete(socket)));
    if (state.stage === "handshake") return void socket.once("data", () => (state.held += 1));
    secure.emit("connection", socket);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return Object.assign(state, {
    port,
    url: `https://127.0.0.1:${port}`,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      server.close();
      await once(server, "close");
    },
  });
}

async function start(proxyUrl: string | null, options: Parameters<typeof startTing>[0] = {}): Promise<void> {
  ting = await startTing(options);
  admin = new Client(ting.origin);
  await admin.login();
  if (proxyUrl) assert.equal((await admin.send("PUT", "/api/egress", { enabled: true, proxyUrl, testUrl: "https://origin.example" })).status, 200);
}

/** Waits for something that happens in this process. */
async function until(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 1_000 && !condition(); i++) await delay(5);
  assert.ok(condition(), what);
}

const named = (name = "origin") => `https://${name}.example:${new URL(origin.origin).port}/v1`;
/** A draft that the admin can leave. "code" is that of a refusal, or null after the admin has left. */
function draft(baseUrl: string): { leave(): void; code: Promise<string | null> } {
  const leaving = new AbortController();
  const code = fetch(`${ting.origin}/api/providers/test`, {
    method: "POST", signal: leaving.signal, headers: { "content-type": "application/json", origin: ting.origin, cookie: admin.cookie }, body: JSON.stringify({ format: "openai-chat", baseUrl, apiKey: PROVIDER_KEY }),
  }).then(async (response) => ((await response.json()) as { error?: { code: string } }).error?.code ?? "answered", () => null);
  return { leave: () => leaving.abort(), code };
}
/** Repeats a draft until it gets a place, that is, until "arrived" says that something of it has gone out. */
async function admitted(baseUrl: string, arrived: () => boolean): Promise<ReturnType<typeof draft>> {
  for (let i = 0; i < 1_000; i++) {
    const next = draft(baseUrl);
    let refusal: string | null | undefined;
    void next.code.then((code) => (refusal = code));
    await until(() => refusal !== undefined || arrived(), "the draft is refused or goes out");
    if (refusal === undefined) return next;
    assert.equal(refusal, "draft_tests_busy");
  }
  return assert.fail("no place became free");
}

test("HTTPS proxy: the place of a canceled draft is free only when its connection is closed, at every stage of the setup", async () => {
  await start(proxy.url, { draftLimits: { concurrent: 1 } });
  for (const stage of ["handshake", "connect", "origin"] as const) {
    proxy.stage = stage;
    const [held, opened] = [proxy.held, watched.sockets.length];
    const first = draft(named("first"));
    await until(() => proxy.held === held + 1, `${stage}: the proxy holds the first draft`);
    assert.equal(await draft(named("second")).code, "draft_tests_busy", stage);
    assert.equal(watched.sockets.length, opened + 1, stage);
    first.leave();
    assert.equal(await first.code, null);
    const second = await admitted(named("second"), () => proxy.held === held + 2);
    // Recorded in the moment in which the socket of the second draft was made.
    assert.deepEqual(watched.sockets[opened + 1]!.earlierClosed.slice(opened), [true], `${stage}: nothing is left of the first draft`);
    second.leave();
    await until(() => watched.sockets.every(({ closed }) => closed), `${stage}: every connection is closed`);
  }
});

test("HTTPS proxy: canceling again and again never opens more connections than drafts are allowed", async () => {
  await start(proxy.url);
  proxy.stage = "connect";
  let number = 0;
  for (let round = 0; round < 4; round++) {
    const running: ReturnType<typeof draft>[] = [];
    for (let i = 0; i < 4; i++) {
      const held = proxy.held;
      running.push(await admitted(named(`name-${(number += 1)}`), () => proxy.held === held + 1));
    }
    for (const { leave } of running) leave();
  }
  assert.equal(watched.sockets.length, 16);
  const others = watched.sockets.map(({ earlierClosed }) => earlierClosed.filter((closed) => !closed).length);
  assert.ok(Math.max(...others) < 4, `connections that were open when another one was made: ${others.join()}`);
});

test("a canceled draft is gone from a SOCKS5 proxy and from a direct connection as well", async () => {
  let reached = 0;
  const deaf = net.createServer((socket) => void socket.on("error", () => undefined).once("data", () => (reached += 1))).listen(0, "127.0.0.1");
  await once(deaf, "listening");
  const direct = `https://127.0.0.1:${(deaf.address() as AddressInfo).port}`;
  const socks = await startSocksProxy({ behavior: "silent", onSilence: () => (reached += 1) });
  try {
    await start(null, { draftLimits: { concurrent: 1 }, privateUpstreams: new Set([direct]) });
    for (const [name, port, url] of [["direct", new URL(direct).port, direct], ["SOCKS5", new URL(socks.url).port, named()]] as const) {
      if (name === "SOCKS5") await admin.send("PUT", "/api/egress", { enabled: true, proxyUrl: socks.url, testUrl: "https://origin.example" });
      const own = watchSockets(Number(port));
      const before = reached;
      const first = draft(url);
      await until(() => reached === before + 1, name);
      first.leave();
      const second = await admitted(url, () => reached === before + 2);
      assert.deepEqual(own.sockets.map(({ earlierClosed }) => earlierClosed), [[], [true]], name);
      second.leave();
      await until(() => own.sockets.every(({ closed }) => closed), name);
      own.stop();
    }
  } finally {
    deaf.close();
    await socks.close();
  }
});

test("a draft neither uses nor ends the connections of other requests to the same provider", async () => {
  await start(proxy.url);
  const { provider } = (await admin.send("POST", "/api/providers", { name: "Saved", format: "openai-chat", baseUrl: named(), apiKey: PROVIDER_KEY })).json;
  const discover = async () => (await admin.send("POST", `/api/providers/${provider.id}/discover`, {})).json;
  const open = () => watched.sockets.map(({ closed }) => !closed);

  // One request of the provider is held with a draft beside it. Only the draft is canceled.
  proxy.stage = "connect";
  const saved = discover();
  await until(() => proxy.held === 1, "the request of the provider is held");
  const canceled = draft(named());
  await until(() => proxy.held === 2, "the draft is held");
  canceled.leave();
  await until(() => watched.sockets[1]!.closed, "the draft is gone");
  assert.deepEqual(open(), [true, false]);
  proxy.stage = "open";
  proxy.waiting[0]!();
  assert.deepEqual(await saved, { outcome: "complete", models: ["real-model"], message: null });

  // The connection stays in the pool of the providers: a draft has its own ones, which are closed with its answer.
  const accepted = await admin.send("POST", "/api/providers/test", { format: "openai-chat", baseUrl: named(), apiKey: PROVIDER_KEY });
  assert.equal(accepted.json.outcome, "authenticated");
  const afterDraft = open();
  assert.equal(afterDraft.length > 2, true);
  assert.deepEqual(afterDraft, [true, ...afterDraft.slice(1).map(() => false)]);
  assert.equal((await discover()).outcome, "complete");
  assert.deepEqual(open(), afterDraft, "the next request of the provider uses the same connection again");
});
