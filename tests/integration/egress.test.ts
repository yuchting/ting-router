import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { openDatabase } from "../../server/database.ts";
import { Egress } from "../../server/egress.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { parseUpstreamUrl } from "../../server/upstream-url.ts";
import { createCertificate, startConnectProxy, startSocksProxy, trust, watchSockets, type TunnelProxy } from "../support/egress-fixtures.ts";
import { listenLoopback, type Listening } from "../support/proxy.ts";
import { tempDir } from "../support/temp.ts";
import type { TlsClientInput } from "../support/tls-client.ts";

const CREDENTIAL = { username: "synthetic-user", password: "synthetic-pass" };
const originCertificate = createCertificate("origin.example", "127.0.0.1");
const proxyCertificate = createCertificate("127.0.0.1");
const otherName = createCertificate("proxy.example");
const untrusted = createCertificate("origin.example", "127.0.0.1");
let untrust: () => void;
let origin: Listening;
let requests: { url: string; headers: http.IncomingHttpHeaders }[] = [];
let connections = 0;
let dir: ReturnType<typeof tempDir>;
let db: DatabaseSync;
let egress: Egress;
const proxies: TunnelProxy[] = [];

before(async () => {
  untrust = trust(originCertificate, proxyCertificate, otherName);
  const server = https.createServer(originCertificate, (req, res) => {
    requests.push({ url: req.url!, headers: req.headers });
    if (req.url === "/redirect") return void res.writeHead(302, { location: "/landing" }).end();
    if (req.url === "/stream") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: first\n\n");
      return void setTimeout(() => res.end("data: last\n\n"), 50);
    }
    res.writeHead(200).end("ok");
  });
  server.on("connection", () => (connections += 1));
  origin = await listenLoopback(server, { scheme: "https" });
});
after(async () => {
  await origin.close();
  untrust();
});

beforeEach(() => {
  dir = tempDir();
  db = openDatabase(join(dir.path, "ting.db"));
  requests = [];
  connections = 0;
  egress = create();
});
afterEach(async () => {
  await egress.close();
  await Promise.all(proxies.splice(0).map((proxy) => proxy.close()));
  db.close();
  dir.remove();
});

function create(options: { allowed?: string[]; answers?: string[] } = {}): Egress {
  return new Egress(db, new SecretStore(db, join(dir.path, "provider.key")), new Set(options.allowed), {
    connectTimeoutMs: 500,
    resolve: (_name, _options, callback) => callback(null, (options.answers ?? ["127.0.0.1"]).map((address) => ({ address, family: 4 }))),
  });
}
const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;
const port = () => new URL(origin.origin).port;
/** A public-looking name that only a proxy fixture can reach. */
const named = (path = "/v1") => `https://origin.example:${port()}${path}`;
const get = async (target: Egress, url: string) => {
  const response = await target.request({ url: parseUpstreamUrl(url), method: "GET", headers: { "x-test": "1" }, signal: AbortSignal.timeout(5_000) });
  return { status: response.statusCode, text: await response.body.text() };
};
const use = async (starting: Promise<TunnelProxy>, credential?: typeof CREDENTIAL) => {
  const proxy = await starting;
  proxies.push(proxy);
  egress.update({ enabled: true, proxyUrl: proxy.url, testUrl: "https://www.google.com", ...(credential ? { credential } : {}) });
  return proxy;
};

test("defaults are direct with the documented test URL", () => {
  assert.deepEqual(egress.state(), { enabled: false, proxyUrl: null, hasCredential: false, credentialReadable: true, credentialRequired: false, testUrl: "https://www.google.com" });
});

test("direct requests reach an allowed origin, verify TLS and never follow redirects", async () => {
  await egress.close();
  egress = create({ allowed: [origin.origin] });
  assert.deepEqual(await get(egress, `${origin.origin}/v1`), { status: 200, text: "ok" });
  assert.equal((await get(egress, `${origin.origin}/redirect`)).status, 302);
  assert.deepEqual(requests.map((request) => request.url), ["/v1", "/redirect"]);

  const other = await listenLoopback(https.createServer(untrusted, (_req, res) => res.end("no")), { scheme: "https" });
  try {
    const strict = create({ allowed: [other.origin] });
    await assert.rejects(get(strict, `${other.origin}/v1`), code("tls_failed"));
    await strict.close();
  } finally {
    await other.close();
  }
});

test("direct requests never connect to a private address behind a public name", async () => {
  await assert.rejects(get(egress, named()), code("upstream_not_allowed"));
  await assert.rejects(get(egress, `${origin.origin}/v1`), code("upstream_not_allowed"));
  const mixed = create({ answers: ["8.8.8.8", "127.0.0.1"] });
  await assert.rejects(get(mixed, named()), code("upstream_not_allowed"));
  await mixed.close();
  assert.equal(connections, 0);
});

for (const [name, start] of [
  ["SOCKS5", (options?: Parameters<typeof startSocksProxy>[0]) => startSocksProxy(options)],
  ["HTTPS", (options?: Parameters<typeof startSocksProxy>[0]) => startConnectProxy(proxyCertificate, options)],
] as const) {
  test(`${name}: requests and streams pass through, and the proxy resolves the name`, async () => {
    const proxy = await use(start());
    assert.deepEqual(await get(egress, named()), { status: 200, text: "ok" });
    assert.equal((await get(egress, named("/stream"))).text, "data: first\n\ndata: last\n\n");
    assert.deepEqual([...new Set(proxy.targets)], [`origin.example:${port()}`]);
    assert.equal(proxy.credentials.length, 0);
  });

  test(`${name}: credentials authenticate to the proxy and stay out of requests, state and errors`, async () => {
    const proxy = await use(start({ credential: CREDENTIAL }), CREDENTIAL);
    assert.equal((await get(egress, named())).status, 200);
    assert.deepEqual([...new Set(proxy.credentials)], ["synthetic-user:synthetic-pass"]);
    assert.equal(JSON.stringify([requests, egress.state()]).includes("synthetic-pass"), false);
    egress.update({ enabled: true, proxyUrl: proxy.url, testUrl: "https://www.google.com", credential: { username: "synthetic-user", password: "wrong-pass" } });
    const failure = await get(egress, named()).catch((error: Error) => error);
    assert.equal((failure as { code?: string }).code, "proxy_failed");
    assert.doesNotMatch(`${(failure as Error).message}${(failure as Error).stack}`, /wrong-pass|synthetic-user/);
  });

  test(`${name}: a failing proxy fails the request without any direct connection`, async () => {
    for (const behavior of ["refuse", "silent"] as const) {
      await use(start({ behavior }));
      await assert.rejects(get(egress, named()), behavior === "refuse" ? code("proxy_failed") : (error) => ["proxy_failed", "timeout"].includes((error as { code: string }).code), behavior);
    }
    const gone = await use(start());
    await gone.close();
    await assert.rejects(get(egress, named()), code("proxy_failed"));
    const allowed = create({ allowed: [origin.origin] });
    await assert.rejects(get(allowed, `${origin.origin}/v1`), code("proxy_failed"), "an allowed private origin also uses the proxy");
    await allowed.close();
    assert.equal(connections, 0);
  });

  test(`${name}: literal private addresses are refused before the proxy is contacted`, async () => {
    const proxy = await use(start());
    await assert.rejects(get(egress, `${origin.origin}/v1`), code("upstream_not_allowed"));
    assert.equal(proxy.connections, 0);
  });

  test(`${name}: the origin certificate is verified through the tunnel`, async () => {
    await use(start());
    await assert.rejects(get(egress, `https://wrong-name.example:${port()}/v1`), code("tls_failed"));
    assert.equal(requests.length, 0);
  });
}

test("an HTTPS proxy with an untrusted certificate or wrong name is refused", async () => {
  await use(startConnectProxy(untrusted));
  await assert.rejects(get(egress, named()), code("tls_failed"));
  await use(startConnectProxy(originCertificate));
  egress.update({ enabled: true, proxyUrl: proxies.at(-1)!.url.replace("127.0.0.1", "localhost"), testUrl: "https://www.google.com" });
  await assert.rejects(get(egress, named()), code("tls_failed"));
  await use(startConnectProxy(otherName));
  await assert.rejects(get(egress, named()), code("tls_failed"), "a trusted certificate must also cover the proxy's IP address");
  assert.equal(proxies.at(-1)!.targets.length, 0);
  assert.equal(connections, 0);
});

test("settings are validated and a credential stays with its proxy address", async () => {
  const base = { enabled: true, proxyUrl: "socks5://proxy.example:1080", testUrl: "https://www.google.com" };
  egress.update({ ...base, credential: CREDENTIAL });
  assert.equal(egress.update({ ...base, enabled: false }).hasCredential, true);
  const cases: [object, string][] = [
    [{ proxyUrl: "https://other.example" }, "credentials_required"], [{ proxyUrl: null }, "invalid_proxy_url"], [{ proxyUrl: "http://proxy.example" }, "invalid_proxy_url"],
    [{ enabled: 1 }, "invalid_field"], [{ testUrl: "http://www.google.com" }, "upstream_not_allowed"], [{ testUrl: "https://127.0.0.1" }, "upstream_not_allowed"],
    [{ credential: { username: "", password: "x" } }, "invalid_credential"], [{ credential: { username: "a:b", password: "x" } }, "invalid_credential"],
    [{ credential: { username: "a", password: "x".repeat(256) } }, "invalid_credential"], [{ credential: "x" }, "invalid_credential"],
  ];
  for (const [change, expected] of cases) assert.throws(() => egress.update({ ...base, ...change }), code(expected), JSON.stringify(change));
  assert.equal(egress.update({ ...base, proxyUrl: "https://other.example", credential: null }).hasCredential, false);
});

test("an unreadable credential or damaged setting blocks traffic instead of going direct", async () => {
  const allowed = create({ allowed: [origin.origin] });
  const proxy = await use(startSocksProxy({ credential: CREDENTIAL }), CREDENTIAL);
  assert.equal((await get(allowed, `${origin.origin}/v1`)).status, 200);
  const used = [proxy.connections, connections];
  rmSync(join(dir.path, "provider.key"));
  assert.equal(allowed.state().credentialReadable, false);
  await assert.rejects(get(allowed, `${origin.origin}/v1`), code("secret_unavailable"), "an open connection to the proxy must not be reused either");
  db.exec("UPDATE egress SET credential = NULL, proxy_url = 'nonsense'");
  await assert.rejects(get(allowed, `${origin.origin}/v1`), code("invalid_proxy_url"));
  await allowed.close();
  assert.deepEqual([proxy.connections, connections], used);
});

test("the generic probe reports status and time and carries no credentials", async () => {
  const proxy = await use(startSocksProxy({ credential: CREDENTIAL }), CREDENTIAL);
  egress.update({ enabled: true, proxyUrl: proxy.url, testUrl: named("/redirect") });
  const result = await egress.probe(AbortSignal.timeout(5_000));
  assert.deepEqual({ ...result, durationMs: 0 }, { via: "proxy", status: 302, durationMs: 0, error: null });
  assert.ok(result.durationMs >= 0);
  assert.deepEqual(Object.keys(requests[0]!.headers).sort(), ["accept", "accept-encoding", "connection", "host", "user-agent"]);
  await proxy.close();
  const failed = await egress.probe(AbortSignal.timeout(5_000));
  assert.equal(failed.status, null);
  assert.match(failed.error!, /proxy/i);
  assert.doesNotMatch(failed.error!, /synthetic/);
  assert.equal(requests.length, 1);
});

test("a settings change applies to the next request and lets a running stream finish", async () => {
  const first = await use(startSocksProxy());
  const running = await egress.request({ url: parseUpstreamUrl(named("/stream")), method: "GET", headers: {}, signal: AbortSignal.timeout(5_000) });
  const second = await use(startConnectProxy(proxyCertificate));
  assert.equal((await get(egress, named())).status, 200);
  assert.deepEqual([first.targets.length, second.targets.length], [1, 1]);
  assert.equal(await running.body.text(), "data: first\n\ndata: last\n\n");
});

test("an abort is reported as such", async () => {
  await use(startSocksProxy({ behavior: "silent" }));
  await assert.rejects(egress.request({ url: parseUpstreamUrl(named()), method: "GET", headers: {}, signal: AbortSignal.timeout(100) }), code("timeout"));
  const controller = new AbortController();
  const pending = egress.request({ url: parseUpstreamUrl(named()), method: "GET", headers: {}, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, code("aborted"));
});

/** A promise and the function that fulfills it. */
const signalOf = () => {
  let fire = () => {};
  const fired = new Promise<void>((resolve) => (fire = resolve));
  return { fire: () => fire(), fired };
};

test("SOCKS5: an aborted request has closed its socket when it fails, at every stage of the connection", async () => {
  // Accepts connections and never speaks TLS.
  const reached = signalOf();
  const deaf = net.createServer((socket) => void socket.on("error", () => undefined).once("data", reached.fire)).listen(0, "127.0.0.1");
  await once(deaf, "listening");
  try {
    const stages = [["greeting", "mute", named()], ["request", "silent", named()], ["TLS", "normal", `https://origin.example:${(deaf.address() as AddressInfo).port}/v1`]] as const;
    for (const [stage, behavior, url] of stages) {
      const silence = signalOf();
      const proxy = await use(startSocksProxy({ behavior, onSilence: silence.fire }));
      const watched = watchSockets(Number(new URL(proxy.url).port));
      const controller = new AbortController();
      const pending = egress.request({ url: parseUpstreamUrl(url), method: "GET", headers: {}, signal: controller.signal });
      await (stage === "TLS" ? reached.fired : silence.fired);
      assert.deepEqual(watched.sockets.map(({ closed }) => closed), [false], stage);
      // Looked at in the very step in which the caller learns of the failure, before anything else can run.
      const outcome = pending.then(() => assert.fail(stage), (error: { code: string }) => [error.code, ...watched.sockets.map(({ closed }) => closed)]);
      controller.abort();
      assert.deepEqual(await outcome, ["aborted", true], stage);
      watched.stop();
    }
    assert.equal(connections, 0, "nothing went out directly");
  } finally {
    deaf.close();
  }
});

test("SOCKS5: a handshake without an answer ends in time and leaves no socket", async () => {
  for (const behavior of ["mute", "silent", "refuse"] as const) {
    const proxy = await use(startSocksProxy({ behavior }));
    const watched = watchSockets(Number(new URL(proxy.url).port));
    await assert.rejects(get(egress, named()), code("proxy_failed"), behavior);
    assert.deepEqual(watched.sockets.map(({ closed }) => closed), [true], behavior);
    watched.stop();
  }
  assert.equal(connections, 0);
});

test("SOCKS5: aborting one request does not disturb others to the same origin", async () => {
  const silence = signalOf();
  await use(startSocksProxy({ behavior: (connection) => (connection === 1 ? "silent" : "normal"), onSilence: silence.fire }));
  const controller = new AbortController();
  const aborted = egress.request({ url: parseUpstreamUrl(named()), method: "GET", headers: {}, signal: controller.signal });
  await silence.fired;
  const running = get(egress, named("/stream"));
  controller.abort();
  const later = get(egress, named());
  await assert.rejects(aborted, code("aborted"));
  assert.deepEqual([(await running).status, (await get(egress, named())).status], [200, 200]);
  // It may have been given the pending connection, which then ends by its own time limit.
  assert.ok((await later.catch((error: { code: string }) => error.code)) !== "aborted");
});

test("certificates are verified in a process whose own defaults accept any of them", async () => {
  const hits: string[] = [];
  const start = async (certificate: typeof untrusted, name: string) =>
    listenLoopback(https.createServer(certificate, (_req, res) => {
      hits.push(name);
      res.end("x");
    }), { scheme: "https" });
  const stranger = await start(untrusted, "untrusted");
  const wrong = await start(otherName, "wrong name");
  const socks = await startSocksProxy();
  const trustedProxy = await startConnectProxy(proxyCertificate);
  const untrustedProxy = await startConnectProxy(untrusted);
  const wrongProxy = await startConnectProxy(otherName);
  proxies.push(socks, trustedProxy, untrustedProxy, wrongProxy);
  const ca = join(dir.path, "ca.pem");
  writeFileSync(ca, [originCertificate, proxyCertificate, otherName].map(({ cert }) => cert).join("\n"));
  const calls: TlsClientInput["calls"] = {};
  const expected: Record<string, string> = { control: "accepted 200" };
  for (const [route, proxyUrl] of [["direct", null], ["SOCKS5", socks.url], ["CONNECT", trustedProxy.url]] as const) {
    for (const [target, url, outcome] of [
      ["trusted", origin.origin, "status 200"], ["untrusted", stranger.origin, "tls_failed"], ["wrong IP", wrong.origin, "tls_failed"],
      ...(proxyUrl ? [["trusted name", named().replace("/v1", ""), "status 200"], ["wrong name", `https://wrong-name.example:${port()}`, "tls_failed"]] : []),
    ] as [string, string, string][]) {
      calls[`${route} ${target}`] = { proxyUrl, url: `${url}/v1` };
      expected[`${route} ${target}`] = outcome;
    }
  }
  for (const [label, proxy] of [["untrusted proxy", untrustedProxy], ["wrong proxy", wrongProxy]] as const) {
    calls[label] = { proxyUrl: proxy.url, url: `${origin.origin}/v1` };
    expected[label] = "tls_failed";
  }
  try {
    const input: TlsClientInput = { control: stranger.origin, calls };
    const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(new URL("../support/tls-client.ts", import.meta.url)), JSON.stringify(input)], {
      env: { PATH: process.env.PATH, NODE_ENV: "test", NODE_EXTRA_CA_CERTS: ca, NODE_TLS_REJECT_UNAUTHORIZED: "0" },
    });
    assert.deepEqual(JSON.parse(stdout), expected);
    assert.deepEqual(hits, ["untrusted"], "only the control request, which used Node's defaults");
    assert.deepEqual([untrustedProxy.targets, wrongProxy.targets], [[], []]);
  } finally {
    await stranger.close();
    await wrong.close();
  }
});

for (const [name, start] of [["SOCKS5", () => startSocksProxy()], ["HTTPS", () => startConnectProxy(proxyCertificate)]] as const) {
  test(`${name}: a discarded credential blocks traffic until the proxy is configured explicitly`, async () => {
    const allowed = create({ allowed: [origin.origin] });
    // This proxy would accept connections without a credential.
    const proxy = await use(start(), CREDENTIAL);
    assert.equal((await get(allowed, `${origin.origin}/v1`)).status, 200);
    const used = [proxy.connections, connections];
    allowed.discardCredential();
    const blocked = async (target: Egress) => {
      await assert.rejects(get(target, `${origin.origin}/v1`), code("proxy_credential_required"));
      const probe = await target.probe(AbortSignal.timeout(5_000));
      assert.deepEqual([probe.via, probe.status], ["proxy", null]);
      assert.match(probe.error!, /credential.*discarded/);
      assert.deepEqual([proxy.connections, connections], used);
    };
    await blocked(allowed);
    // The state is stored: a new process, or another settings change, does not end it.
    const restarted = create({ allowed: [origin.origin] });
    const settings = { enabled: true, proxyUrl: proxy.url, testUrl: "https://www.google.com" };
    assert.deepEqual([restarted.state().credentialRequired, restarted.state().hasCredential, restarted.state().enabled], [true, false, true]);
    assert.throws(() => restarted.update(settings), code("credentials_required"));
    assert.throws(() => restarted.update({ ...settings, enabled: false, proxyUrl: "socks5://other.example:1080" }), code("credentials_required"));
    assert.equal(restarted.update({ ...settings, enabled: false }).credentialRequired, true, "turning the proxy off keeps the note");
    assert.throws(() => restarted.update(settings), code("credentials_required"));
    db.exec("UPDATE egress SET enabled = 1");
    await blocked(restarted);

    assert.deepEqual([restarted.update({ ...settings, credential: null }).credentialRequired, (await get(restarted, `${origin.origin}/v1`)).status], [false, 200]);
    restarted.update({ ...settings, credential: CREDENTIAL });
    restarted.discardCredential();
    await assert.rejects(get(restarted, `${origin.origin}/v1`), code("proxy_credential_required"));
    assert.equal(restarted.update({ ...settings, credential: CREDENTIAL }).credentialRequired, false);
    assert.equal((await get(restarted, `${origin.origin}/v1`)).status, 200);
    assert.equal(new Set(proxy.targets).size, 1);
    await allowed.close();
    await restarted.close();
  });
}
