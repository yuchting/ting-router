// A reverse proxy that removes the prefix from the path and names it in X-Forwarded-Prefix.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Renderer } from "../../server/ting-server.ts";
import { createCertificate } from "../support/egress-fixtures.ts";
import { Browser, code } from "../support/http-browser.ts";
import { startProxy, type ProxyFixture } from "../support/proxy.ts";
import { rawRequest, startTing, type StartOptions, type TestInstance } from "../support/ting.ts";

const MOUNT = "/ting-router";
const HOST = "proxy.example.test:8182";
const PUBLIC_URL = `https://${HOST}${MOUNT}`;
/** What nginx sends for a request to PUBLIC_URL with rules that do not send the original address. */
const FORWARDED = { host: HOST, "x-forwarded-host": HOST, "x-forwarded-proto": "https", "x-forwarded-prefix": MOUNT };

let ting: TestInstance;
let proxy: ProxyFixture | undefined;
afterEach(async () => {
  await proxy?.close();
  proxy = undefined;
  await ting.stop();
});

const renderer: Renderer = {
  page: async (_req, res, page) => void res.end(`page ${page.path} sign-in=${page.signInAllowed}`),
  asset: async (_req, res, path) => void res.end(`asset ${path}`),
};
const start = async (options: StartOptions = {}) => (ting = await startTing({ renderer, ...options }));
/** A request as it arrives from the proxy, with the prefix removed. */
const arrive = (path: string, headers: Record<string, string> = {}, method = "GET") =>
  new Browser(ting.origin, ting.origin).send(method, path, undefined, { ...FORWARDED, ...headers });

test("landing: the app root leads to the login page below the external prefix, before and after the first setup", async () => {
  await start({ bootstrapped: false });
  assert.equal((await arrive("/")).location, `${MOUNT}/login`);
  assert.equal((await arrive("/login")).text, "page /login sign-in=true");
  assert.equal((await arrive("/keys")).location, `${MOUNT}/login`);
  assert.equal((await arrive("/keys/?status=revoked")).location, `${MOUNT}/keys?status=revoked`);
  await ting.stop();
  await start();
  for (const configured of [null, PUBLIC_URL]) {
    ting.publicUrl.set(configured);
    assert.equal((await arrive("/")).location, `${MOUNT}/login`);
    assert.equal((await arrive("/keys")).location, `${MOUNT}/login`);
    assert.equal((await arrive("/keys/")).location, `${MOUNT}/keys`);
    assert.equal((await arrive("/_next/static/a.js")).text, "asset /_next/static/a.js");
  }
});

test("with a session, the app root leads to the console without a loop, on every kind of mount", async () => {
  await start();
  for (const mount of ["", MOUNT]) {
    for (const strip of mount ? [true, false] : [false]) {
      proxy = await startProxy(() => ting.origin, () => mount, undefined, {}, strip);
      ting.publicUrl.set(proxy.origin + mount);
      const browser = new Browser(proxy.origin, proxy.origin + mount);
      assert.equal((await browser.send("GET", "/")).location, `${mount}/login`);
      assert.equal(code(await browser.login()), "ok");
      assert.equal((await browser.send("GET", "/")).location, `${mount}/management`);
      assert.equal((await browser.send("GET", "/login")).location, `${mount}/management`);
      assert.equal((await browser.send("GET", "/management")).text, "page /management sign-in=true");
      assert.equal((await browser.send("GET", "/endpoint")).text, "page /endpoint sign-in=true");
      if (mount) assert.equal((await browser.send("GET", "?a=1")).location, `${mount}/?a=1`);
      await proxy.close();
    }
  }
  proxy = undefined;
});

test("the received path never decides whether the prefix was removed, so no page has a second address", async () => {
  await start();
  for (const configured of [null, PUBLIC_URL]) {
    ting.publicUrl.set(configured);
    // The browser has opened /ting-router/ting-router/keys.
    for (const path of [`${MOUNT}/keys`, `${MOUNT}/login`, `${MOUNT}/api/session`, `${MOUNT}/v1/models`]) assert.equal((await arrive(path)).status, 404, path);
    const said = (original: string) => ({ "x-ting-original-uri": original });
    assert.equal((await arrive(`${MOUNT}/login`, said(`${MOUNT}${MOUNT}/login`))).status, 404);
    // The original address says that the proxy has kept the prefix, or removed it.
    assert.match((await arrive(`${MOUNT}/login?a=1`, said(`${MOUNT}/login?a=1`))).text, /^page \/login /);
    assert.equal((await arrive("/keys/?a=%2F", said(`${MOUNT}/keys/?a=%2F`))).location, `${MOUNT}/keys?a=%2F`);
    for (const original of [`${MOUNT}//login`, `${MOUNT}/%6cogin`, `${MOUNT}/x/../login`, "/login/", "/evil/login", "", `https://${HOST}${MOUNT}/login`]) {
      assert.equal(code(await arrive("/login", said(original))), "bad_original_uri", original);
    }
    const spelled = await arrive("/v1/messages", said(`${MOUNT}//v1/messages`), "POST");
    assert.deepEqual([code(spelled), spelled.location], ["bad_original_uri", undefined]);
  }
});

test("only the configured prefix is put back", async () => {
  await start();
  ting.publicUrl.set(PUBLIC_URL);
  // Another prefix counts for nothing, so the path has to be complete.
  for (const prefix of ["/evil", "not a path"]) {
    assert.equal((await arrive(`${MOUNT}/keys`, { "x-forwarded-prefix": prefix })).location, `${MOUNT}/login`);
    assert.equal((await arrive(MOUNT, { "x-forwarded-prefix": prefix })).location, `${MOUNT}/`);
  }
  for (const prefix of ["/evil", "/ting", "/ting-router/x", "/TING-ROUTER"]) assert.equal((await arrive("/login", { "x-forwarded-prefix": prefix })).status, 404, prefix);
  assert.equal((await arrive("/ting-routers/login")).status, 404);
  assert.equal((await rawRequest(ting.origin, { path: "/login" })).status, 404, "without the header, the path must have the prefix");
  assert.equal((await rawRequest(ting.origin, { path: "//evil.example/", headers: FORWARDED })).status, 400);
});

test("recovery stays at the server root and is not published below the prefix", async () => {
  await start({ bootstrapped: false });
  for (const configured of [null, PUBLIC_URL]) {
    ting.publicUrl.set(configured);
    for (const path of ["/setup", "/setup/api/session"]) assert.equal((await arrive(path)).status, 404, path);
    assert.equal((await new Browser(ting.origin, `${ting.origin}/setup`).send("GET", "")).status, 200);
  }
});

test("a malformed or ambiguous prefix is refused, and never becomes part of a redirect", async () => {
  await start();
  const malformed = ["ting", "/a, /b", "//evil.example", "/a//b", "/a/../b", "/a/%2e", "/a\\b", "/a?b", "/a#b", "https://evil.example", "/api", "/setup", "/v1", "/a;b", `/${"a".repeat(300)}`];
  for (const prefix of malformed) {
    const answer = await arrive("/", { "x-forwarded-prefix": prefix });
    assert.deepEqual([answer.status, answer.location, answer.json.error.code], [400, undefined, "bad_prefix"], prefix);
  }
  for (const prefix of ["", "/"]) assert.equal((await arrive("/", { "x-forwarded-prefix": prefix })).location, "/login");
  assert.equal((await arrive("/", { "x-forwarded-prefix": "/tools/ting/" })).location, "/tools/ting/login");
  // API clients do not depend on the prefix as long as none is configured.
  assert.equal(code(await arrive("/v1/models", { "x-forwarded-prefix": "/a, /b" })), "invalid_api_key");
  ting.publicUrl.set(PUBLIC_URL);
  for (const prefix of malformed) assert.equal((await arrive("/", { "x-forwarded-prefix": prefix })).status, 404, prefix);
});

test("inference requests are never redirected and keep needing an API key", async () => {
  await start();
  for (const configured of [null, PUBLIC_URL]) {
    ting.publicUrl.set(configured);
    for (const path of ["/v1/messages", "/v1/chat/completions", "/v1/responses", "/v1/v1/messages", "/v1/v1/chat/completions", "/v1/v1/responses"]) {
      const { status, location } = await arrive(path, {}, "POST");
      assert.deepEqual([status, location], [401, undefined], path);
    }
    for (const path of ["/v1/models", "/v1/v1/models"]) {
      assert.equal(code(await arrive(path)), "invalid_api_key", path);
    }
    for (const path of ["/v1/messages/", "/v1/v1/messages/"]) {
      const slash = await arrive(path, {}, "POST");
      assert.deepEqual([slash.status, slash.location], [404, undefined], path);
    }
  }
});

test("after configuration, forwarding headers add no origin and do not weaken the cookie", async () => {
  await start();
  const certificate = createCertificate("127.0.0.1");
  proxy = await startProxy(() => ting.origin, () => MOUNT, certificate, {}, true);
  const publicUrl = proxy.origin + MOUNT;
  ting.publicUrl.set(publicUrl);
  const browser = new Browser(proxy.origin, publicUrl, certificate.cert);
  for (const origin of ["https://evil.example", proxy.origin.replace("https:", "http:")]) assert.equal(code(await browser.login({ origin })), "origin_rejected", origin);
  const forged = { host: "evil.example", "x-forwarded-host": "evil.example", "x-forwarded-proto": "http", "x-forwarded-prefix": MOUNT };
  const direct = new Browser(ting.origin, ting.origin);
  for (const origin of ["https://evil.example", "http://evil.example"]) assert.equal(code(await direct.login({ ...forged, origin })), "origin_rejected");
  assert.match((await direct.login({ ...forged, origin: proxy.origin })).cookies[0]!, /; Secure$/, "the configured origin decides");
  const login = await browser.login();
  assert.match(login.cookies[0]!, /^__Secure-ting_session=[\w-]{43}; Path=\/ting-router; Max-Age=\d+; HttpOnly; SameSite=Strict; Secure$/);
  const session = browser.cookie;
  const logout = await browser.send("POST", "/api/logout", {});
  assert.equal(logout.cookies.length, 2);
  for (const cookie of logout.cookies) assert.match(cookie, /; Path=\/ting-router; Max-Age=0; HttpOnly; SameSite=Strict/);
  browser.cookie = session;
  assert.equal((await browser.send("GET", "/api/keys")).status, 401, "the server has forgotten the session");
  assert.deepEqual(proxy.strayRequests, []);
});
