import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { INITIAL_PASSWORD } from "../../server/admin-auth.ts";
import type { Renderer } from "../../server/ting-server.ts";
import { Client, PASSWORD, rawRequest, startTing, type TestInstance } from "../support/ting.ts";

const PUBLIC_ORIGIN = "https://example.com";
const HTTPS = { "x-forwarded-proto": "https" };
const REMOTE_PEER = "192.0.2.10";

let ting: TestInstance;
afterEach(() => ting.stop());

const renderer: Renderer = {
  page: async (_req, res, page) => void res.end(`page ${page.path} sign-in=${page.signInAllowed}`),
  asset: async (_req, res) => void res.end("asset"),
};

/** Sends a login with full control over Host, which fetch() does not allow. */
function rawLogin(origin: string, headers: Record<string, string>) {
  const body = JSON.stringify({ password: PASSWORD });
  return rawRequest(origin, { method: "POST", path: "/api/login", headers: { "content-type": "application/json", ...headers } }, body);
}
const errorCode = (response: { body: string }) => JSON.parse(response.body).error?.code;

test("a remote plaintext peer gets a landing page but no credential or session use", async () => {
  ting = await startTing({ renderer, peerAddress: REMOTE_PEER });
  const { token } = await ting.auth.login(PASSWORD);
  const local = { host: new URL(ting.origin).host, origin: ting.origin };
  assert.equal(errorCode(await rawLogin(ting.origin, local)), "insecure_transport", "local Host and Origin text prove nothing");
  assert.equal(errorCode(await rawLogin(ting.origin, { ...local, ...HTTPS })), "insecure_transport");

  const client = new Client(ting.origin);
  client.cookie = `ting_session=${token}`;
  for (const path of ["/api/session", "/api/keys", "/api/public-url", "/setup/api/session", "/setup/api/public-url"]) {
    const response = await client.send("GET", path);
    assert.equal(response.status, 403, path);
    assert.equal(response.json.error.code, "insecure_transport", path);
  }
  assert.equal((await client.send("PUT", "/setup/api/public-url", { url: null })).json.error.code, "insecure_transport");
  assert.equal((await client.send("GET", "/keys")).headers.get("location"), "/login");
  assert.equal(ting.auth.findSession([token]), token, "refusal must not consume the session");

  assert.equal((await client.send("GET", "/login")).text, "page /login sign-in=false");
  const setup = await client.send("GET", "/setup");
  assert.equal(setup.status, 200);
  assert.doesNotMatch(setup.text, /<form|<input|<script/);
  assert.match(setup.text, /SSH tunnel/);
  assert.equal((await client.send("GET", "/_next/static/a.js")).text, "asset");
});

test("a loopback peer alone does not prove a local browser", async () => {
  ting = await startTing({ renderer });
  const { host } = new URL(ting.origin);
  const local = { host, origin: ting.origin };
  assert.equal((await rawLogin(ting.origin, local)).status, 200);
  for (const name of ["x-forwarded-for", "x-forwarded-proto", "x-forwarded-host", "forwarded", "x-real-ip", "via"]) {
    assert.equal(errorCode(await rawLogin(ting.origin, { ...local, [name]: "https" })), "insecure_transport", name);
  }
  for (const foreign of ["example.com", "192.0.2.10:9175", "127.0.0.1:1", `127.0.0.1.example.com:${ting.port}`]) {
    assert.equal(errorCode(await rawLogin(ting.origin, { ...local, host: foreign })), "insecure_transport", foreign);
  }
});

test("a local Origin must match the address that was opened", async () => {
  ting = await startTing({ renderer });
  const hosts = ["127.0.0.1", "localhost", "[::1]"].map((name) => `${name}:${ting.port}`);
  for (const host of hosts) {
    for (const other of hosts) {
      const response = await rawLogin(ting.origin, { host, origin: `http://${other}` });
      assert.equal(response.status, host === other ? 200 : 403, `${host} ${other}`);
    }
  }
});

test("the TLS ingress needs the proxy's https statement and the exact public origin", async () => {
  ting = await startTing({ renderer });
  const attempt = async (headers: Record<string, string>) => {
    const response = await rawLogin(ting.tlsOrigin, { host: "example.com", ...headers });
    return response.status === 200 ? "ok" : errorCode(response);
  };
  assert.equal(await attempt({ ...HTTPS, origin: PUBLIC_ORIGIN }), "insecure_transport", "no public HTTPS URL is configured yet");
  ting.publicUrl.set(PUBLIC_ORIGIN);
  assert.equal(await attempt({ ...HTTPS, origin: PUBLIC_ORIGIN }), "ok");
  for (const proto of ["http", "https, http", "http, https", "HTTPS "]) {
    assert.equal(await attempt({ "x-forwarded-proto": proto.trimEnd(), origin: PUBLIC_ORIGIN }), "insecure_transport", proto);
  }
  assert.equal(await attempt({ origin: PUBLIC_ORIGIN }), "insecure_transport");
  assert.equal(await attempt({ ...HTTPS, origin: ting.origin }), "origin_rejected");
  assert.equal(await attempt({ ...HTTPS, origin: "https://other.example", "x-forwarded-host": "other.example" }), "origin_rejected");
  assert.equal(await attempt(HTTPS), "origin_rejected");

  const client = new Client(ting.tlsOrigin, PUBLIC_ORIGIN, HTTPS);
  assert.match((await client.login()).setCookies[0]!, /; Secure$/);
  assert.equal((await client.send("GET", "/api/keys")).status, 200);
  assert.equal((await client.send("GET", "/keys")).text, "page /keys sign-in=true");
  const plain = new Client(ting.tlsOrigin, PUBLIC_ORIGIN);
  plain.cookie = client.cookie;
  assert.equal((await plain.send("GET", "/api/keys")).json.error.code, "insecure_transport");
});

test("the TLS ingress refuses a peer that is not on loopback", async () => {
  ting = await startTing({ renderer, peerAddress: REMOTE_PEER });
  ting.publicUrl.set(PUBLIC_ORIGIN);
  const response = await rawLogin(ting.tlsOrigin, { host: "example.com", origin: PUBLIC_ORIGIN, ...HTTPS });
  assert.equal(errorCode(response), "insecure_transport");
});

test("bootstrap works over the TLS ingress and still needs every factor", async () => {
  ting = await startTing({ renderer, bootstrapped: false });
  ting.publicUrl.set(`${PUBLIC_ORIGIN}/ting`);
  const token = ting.auth.issueBootstrapToken();
  const input = { token, initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD };
  const plain = new Client(`${ting.tlsOrigin}/ting`, PUBLIC_ORIGIN);
  assert.equal((await plain.send("POST", "/api/bootstrap", input)).json.error.code, "insecure_transport");
  const secure = new Client(`${ting.tlsOrigin}/ting`, PUBLIC_ORIGIN, HTTPS);
  assert.equal((await secure.send("POST", "/api/bootstrap", { ...input, token: "wrong" })).status, 403);
  assert.equal((await secure.send("POST", "/api/bootstrap", { ...input, initialPassword: "wrong" })).status, 403);
  assert.equal((await secure.send("POST", "/api/bootstrap", { ...input, newPassword: INITIAL_PASSWORD })).status, 422);
  const done = await secure.send("POST", "/api/bootstrap", input);
  assert.equal(done.status, 200, "refused attempts must not consume the token");
  assert.equal(done.setCookies.length, 0);
  assert.equal((await secure.login(INITIAL_PASSWORD)).status, 401);
  assert.equal((await secure.login()).status, 200);
});

test("a wrong public URL blocks the TLS ingress and stays recoverable locally", async () => {
  ting = await startTing({ renderer });
  ting.publicUrl.set("https://typo.example");
  const remote = new Client(`${ting.tlsOrigin}/setup`, PUBLIC_ORIGIN, HTTPS);
  assert.equal((await remote.login()).json.error.code, "origin_rejected");
  const recovery = new Client(`${ting.origin}/setup`);
  assert.equal((await recovery.login()).status, 200);
  assert.equal((await recovery.send("PUT", "/api/public-url", { url: PUBLIC_ORIGIN })).status, 200);
  assert.equal((await remote.login()).status, 200);
});
