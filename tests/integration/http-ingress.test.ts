// The main listener takes plain HTTP: directly, from a LAN, and from a TLS reverse proxy on the same machine.
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import { afterEach, test } from "node:test";
import { INITIAL_PASSWORD } from "../../server/admin-auth.ts";
import { ApiKeys } from "../../server/api-keys.ts";
import type { Renderer } from "../../server/ting-server.ts";
import { createCertificate } from "../support/egress-fixtures.ts";
import { startProxy, type ProxyFixture } from "../support/proxy.ts";
import { PASSWORD, startTing, type StartOptions, type TestInstance } from "../support/ting.ts";

const LAN_PEER = "192.0.2.10";
const FORGED = { forwarded: "host=evil.example;proto=https", via: "1.1 evil", "x-forwarded-for": "127.0.0.1", "x-forwarded-host": "evil.example", "x-forwarded-proto": "https", "x-forwarded-prefix": "/evil", "x-real-ip": "127.0.0.1" };

let ting: TestInstance;
let proxy: ProxyFixture | undefined;
afterEach(async () => {
  await proxy?.close();
  proxy = undefined;
  await ting.stop();
});

const renderer: Renderer = {
  page: async (_req, res, page) => void res.end(`page ${page.path} sign-in=${page.signInAllowed}`),
  asset: async (_req, res) => void res.end("asset"),
};
const start = async (options: StartOptions = {}) => (ting = await startTing({ renderer, peerAddress: LAN_PEER, ...options }));

interface Answer { status: number; location: string | undefined; cookies: string[]; text: string; json: any }

/** Like a browser at `opened`, whose connection ends at `target`. Unlike fetch(), it sends any Host. */
class Browser {
  cookie = "";
  readonly target: string;
  readonly opened: URL;
  readonly ca: string | undefined;

  constructor(target: string, opened: string, ca?: string) {
    this.target = target;
    this.opened = new URL(opened);
    this.ca = ca;
  }

  send(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
    const url = new URL(this.target);
    const mount = this.opened.pathname.replace(/\/$/, "");
    return new Promise((resolve, reject) => {
      const options = {
        method, path: mount + path, ...(this.ca ? { ca: this.ca } : {}),
        headers: {
          host: this.opened.host, ...(method === "GET" ? {} : { origin: this.opened.origin }), ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(this.cookie ? { cookie: this.cookie } : {}), ...headers,
        },
      };
      const req = (url.protocol === "https:" ? https : http).request(url, options, (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (chunk) => (text += chunk)).on("end", () => {
          const cookies = res.headers["set-cookie"] ?? [];
          const live = cookies.find((cookie) => !cookie.includes("Max-Age=0"));
          if (live) this.cookie = live.split(";")[0]!;
          resolve({ status: res.statusCode!, location: res.headers.location, cookies, text, json: text.startsWith("{") ? JSON.parse(text) : null });
        });
      });
      req.on("error", reject).end(body === undefined ? undefined : JSON.stringify(body));
    });
  }

  login = (headers?: Record<string, string>, password = PASSWORD) => this.send("POST", "/api/login", { password }, headers);
}
const code = ({ status, json }: Answer) => (status === 200 ? "ok" : json.error.code);

test("without a public URL, a LAN browser sets up and signs in over plain HTTP at the server's IP address", async () => {
  await start({ bootstrapped: false });
  for (const address of [`http://192.0.2.1:${ting.port}`, `http://[2001:db8::1]:${ting.port}`]) {
    const setup = new Browser(ting.origin, `${address}/setup`);
    assert.match((await setup.send("GET", "")).text, /<form id="bootstrap"/);
    const browser = new Browser(ting.origin, address);
    assert.equal((await browser.send("GET", "/login")).text, "page /login sign-in=true");
    if (!ting.auth.isInitialized()) {
      assert.equal(code(await browser.login({}, INITIAL_PASSWORD)), "bootstrap_required");
      const input = { initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD };
      assert.equal(code(await setup.send("POST", "/api/bootstrap", { ...input, token: "guess" })), "bootstrap_rejected");
      const token = ting.auth.issueBootstrapToken();
      assert.equal((await setup.send("POST", "/api/bootstrap", { ...input, token, newPassword: INITIAL_PASSWORD })).status, 422, "the initial password must be replaced");
      assert.equal(code(await setup.send("POST", "/api/bootstrap", { ...input, token })), "ok");
    }
    assert.equal((await browser.send("GET", "/api/keys")).status, 401);
    assert.equal((await browser.send("GET", "/keys")).location, "/login");
    assert.equal((await browser.login({}, "wrong-password")).status, 401);
    const login = await browser.login();
    assert.match(login.cookies[0]!, /^ting_session=[\w-]{43}; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Strict$/);
    assert.equal((await browser.send("GET", "/keys")).text, "page /keys sign-in=true");
    assert.equal((await browser.send("POST", "/api/keys", { name: "lan" })).status, 201);
  }
});

test("plain HTTP accepts only the exact Origin of the address that was opened", async () => {
  await start();
  const opened = `http://192.0.2.1:${ting.port}`;
  const browser = new Browser(ting.origin, opened);
  for (const origin of ["null", "http://evil.example", `http://192.0.2.2:${ting.port}`, "http://192.0.2.1", `https://192.0.2.1:${ting.port}`, `http://192.0.2.1.evil.example:${ting.port}`, `http://127.0.0.1:${ting.port}`]) {
    assert.equal(code(await browser.login({ origin })), "origin_rejected", origin);
  }
  for (const site of ["cross-site", "same-site", "none"]) assert.equal(code(await browser.login({ "sec-fetch-site": site })), "origin_rejected", site);
  assert.equal(code(await browser.login({ "sec-fetch-site": "same-origin" })), "ok");
  // A name could be pointed at this server by its owner, so names have to be configured.
  for (const host of [`rebound.example:${ting.port}`, "192.0.2.1:1", "192.0.2.1", `user@192.0.2.1:${ting.port}`, `0xC0.0.2.1:${ting.port}`, `192.0.2.1:${ting.port}/x`]) {
    assert.equal(code(await browser.login({ host, origin: `http://${host}` })), "origin_rejected", host);
    assert.equal(code(await browser.send("GET", "/api/session", undefined, { host })), "origin_rejected", host);
  }
  assert.equal((await browser.send("GET", "/login", undefined, { host: "rebound.example" })).text, "page /login sign-in=false");
});

test("a configured HTTP URL works from the LAN with its prefix, and no other network address does", async () => {
  await start();
  for (const configured of [`http://192.0.2.1:${ting.port}/tools/ting`, "http://router.lan:8080/ting"]) {
    ting.publicUrl.set(configured);
    const { pathname } = new URL(configured);
    const browser = new Browser(ting.origin, configured);
    assert.equal((await browser.send("GET", "/keys")).location, `${pathname}/login`);
    const login = await browser.login();
    assert.match(login.cookies[0]!, new RegExp(`^ting_session=[\\w-]{43}; Path=${pathname}; Max-Age=\\d+; HttpOnly; SameSite=Strict$`));
    assert.equal((await browser.send("GET", "/keys")).text, "page /keys sign-in=true");
    assert.equal((await browser.send("GET", "/api/public-url")).json.effective, configured);
    assert.equal(code(await browser.login({ origin: "http://evil.example" })), "origin_rejected");
    const other = new Browser(ting.origin, `http://192.0.2.2:${ting.port}${pathname}`);
    assert.equal(code(await other.login()), "origin_rejected");
    assert.equal((await new Browser(ting.origin, new URL(configured).origin).send("GET", "/login")).status, 404, "the prefix is part of the address");
  }
});

test("forwarding headers change neither the accepted Origin nor a redirect or cookie", async () => {
  await start();
  const opened = `http://192.0.2.1:${ting.port}`;
  const direct = new Browser(ting.origin, opened);
  assert.equal(code(await direct.login({ ...FORGED, origin: "https://evil.example" })), "origin_rejected");
  assert.equal(code(await direct.login({ ...FORGED, origin: `https://192.0.2.1:${ting.port}` })), "origin_rejected");
  assert.doesNotMatch((await direct.login(FORGED)).cookies[0]!, /Secure/);
  ting.publicUrl.set("https://example.com/ting");
  const browser = new Browser(ting.origin, "https://example.com/ting");
  for (const [path, location] of [["", "/ting/"], ["/keys", "/ting/login"]] as const) {
    assert.equal((await browser.send("GET", path, undefined, { ...FORGED, host: "evil.example" })).location, location);
  }
  assert.equal(code(await browser.login({ ...FORGED, origin: "https://evil.example" })), "origin_rejected");
  assert.match((await browser.login(FORGED)).cookies[0]!, /; Secure$/);
});

test("API keys work over plain HTTP at any address, and are still required", async () => {
  await start();
  const { secret, key } = new ApiKeys(ting.db).create("lan");
  const list = async (host: string, headers: Record<string, string>) => {
    const answer = await new Browser(ting.origin, `http://${host}`).send("GET", "/v1/models", undefined, headers);
    return answer.status === 200 ? "ok" : answer.json.error.code;
  };
  for (const host of [`192.0.2.1:${ting.port}`, "router.lan", `127.0.0.1:${ting.port}`]) {
    for (const extra of [{}, FORGED]) {
      assert.equal(await list(host, { authorization: `Bearer ${secret}`, ...extra }), "ok");
      assert.equal(await list(host, { "x-api-key": secret, ...extra }), "ok");
      assert.equal(await list(host, { authorization: "Bearer wrong", ...extra }), "invalid_api_key");
      assert.equal(await list(host, { ...extra }), "invalid_api_key");
    }
  }
  new ApiKeys(ting.db).revoke(key.id);
  assert.equal(await list("router.lan", { authorization: `Bearer ${secret}` }), "invalid_api_key");
});

for (const [name, forwarded] of [["keeps Host", {}], ["replaces Host, as nginx does by default", { host: "" }], ["sends forwarding headers", FORGED]] as const) {
  test(`an HTTPS reverse proxy to the main listener works without the extra listener: it ${name}`, async () => {
    await start({ peerAddress: "127.0.0.1" });
    const certificate = createCertificate("127.0.0.1");
    const mount = "/tools/ting";
    proxy = await startProxy(() => ting.origin, () => mount, certificate, "host" in forwarded ? { host: new URL(ting.origin).host } : forwarded);
    const publicUrl = proxy.origin + mount;
    const browser = new Browser(proxy.origin, publicUrl, certificate.cert);

    ting.publicUrl.set(null);
    assert.equal((await new Browser(proxy.origin, publicUrl, certificate.cert).send("GET", "/login")).status, 404);
    ting.publicUrl.set(publicUrl);
    assert.equal((await browser.send("GET", "")).location, `${mount}/`);
    assert.equal((await browser.send("GET", "/keys")).location, `${mount}/login`);
    assert.equal((await browser.send("GET", "/login")).text, "page /login sign-in=true");
    for (const origin of [proxy.origin.replace("https:", "http:"), "https://evil.example"]) assert.equal(code(await browser.login({ origin })), "origin_rejected", origin);
    assert.equal(code(await browser.login({ "sec-fetch-site": "cross-site" })), "origin_rejected");
    const login = await browser.login();
    assert.match(login.cookies[0]!, /^__Secure-ting_session=[\w-]{43}; Path=\/tools\/ting; Max-Age=\d+; HttpOnly; SameSite=Strict; Secure$/);
    assert.equal((await browser.send("GET", "/keys")).text, "page /keys sign-in=true");
    const { secret } = (await browser.send("POST", "/api/keys", { name: "proxied" })).json;
    const client = new Browser(proxy.origin, publicUrl, certificate.cert);
    assert.equal((await client.send("GET", "/v1/models", undefined, { "x-api-key": secret })).status, 200);
    assert.equal((await client.send("GET", "/v1/models")).status, 401);
    assert.deepEqual(proxy.strayRequests, []);
  });
}

test("before the public URL is configured, a proxied address cannot set anything up; /setup on loopback can", async () => {
  await start({ bootstrapped: false, peerAddress: "127.0.0.1" });
  const input = { token: ting.auth.issueBootstrapToken(), initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD };
  for (const host of ["example.com", new URL(ting.origin).host]) {
    const proxied = new Browser(ting.origin, "https://example.com/setup");
    assert.equal(code(await proxied.send("POST", "/api/bootstrap", input, { ...FORGED, "x-forwarded-host": "example.com", host })), "origin_rejected");
  }
  assert.equal(code(await new Browser(ting.origin, `${ting.origin}/setup`).send("POST", "/api/bootstrap", input)), "ok");
});

test("with an HTTPS URL, plain HTTP is used only for recovery on loopback, with a cookie that works there", async () => {
  await start({ peerAddress: "127.0.0.1" });
  ting.publicUrl.set("https://typo.example/ting");
  for (const address of [`http://192.0.2.1:${ting.port}`, `http://typo.example:${ting.port}`, "http://typo.example"]) {
    assert.equal(code(await new Browser(ting.origin, `${address}/ting`).login()), "origin_rejected", address);
    assert.equal(code(await new Browser(ting.origin, `${address}/setup`).login()), "origin_rejected", address);
  }
  for (const name of ["127.0.0.1", "localhost", "[::1]"]) {
    ting.publicUrl.set("https://typo.example/ting");
    const recovery = new Browser(ting.origin, `http://${name}:${ting.port}/setup`);
    assert.match((await recovery.send("GET", "")).text, /<form id="login"/);
    assert.match((await recovery.login()).cookies[0]!, /^ting_session=[\w-]{43}; Path=\/setup; Max-Age=\d+; HttpOnly; SameSite=Strict$/);
    assert.equal(code(await recovery.send("PUT", "/api/public-url", { url: "https://example.com/ting" })), "ok");
  }
  assert.match((await new Browser(ting.origin, "https://example.com/ting").login()).cookies[0]!, /; Secure$/);
});
