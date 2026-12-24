import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { INITIAL_PASSWORD } from "../../server/admin-auth.ts";
import { Client, PASSWORD, rawRequest, startTing, type TestInstance } from "../support/ting.ts";

let ting: TestInstance;
afterEach(() => ting.stop());

test("before bootstrap nothing but bootstrap is possible", async () => {
  ting = await startTing({ bootstrapped: false });
  const client = new Client(ting.origin);
  assert.deepEqual((await client.send("GET", "/api/session")).json, { initialized: false, authenticated: false });
  assert.equal((await client.login(INITIAL_PASSWORD)).json.error.code, "bootstrap_required");
  assert.equal((await client.send("GET", "/api/keys")).status, 401);
  assert.equal((await client.send("GET", "/")).headers.get("location"), "/login");
  const input = { initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD };
  assert.equal((await client.send("POST", "/api/bootstrap", input)).status, 400);
  assert.equal((await client.send("POST", "/api/bootstrap", { ...input, token: "guess" })).status, 403);
  const token = ting.auth.issueBootstrapToken();
  const done = await client.send("POST", "/api/bootstrap", { ...input, token });
  assert.equal(done.status, 200);
  assert.equal(done.setCookies.length, 0, "bootstrap must not sign anyone in");
  assert.equal((await client.send("POST", "/api/bootstrap", { ...input, token })).status, 409);
  assert.equal((await client.login()).status, 200);
  assert.equal((await client.send("GET", "/api/keys")).status, 200);
});

test("pages redirect to login under the mount and back once signed in", async () => {
  ting = await startTing();
  const root = new Client(ting.origin);
  assert.equal((await root.send("GET", "/keys")).headers.get("location"), "/login");
  await root.login();
  assert.equal((await root.send("GET", "/keys")).text, "page /keys");
  assert.equal((await root.send("GET", "/login")).headers.get("location"), "/");
  assert.equal((await root.send("PUT", "/api/public-url", { url: `${ting.origin}/ting` })).status, 200);

  const mounted = new Client(`${ting.origin}/ting`);
  assert.equal((await mounted.send("GET", "/keys")).headers.get("location"), "/ting/login");
  const login = await mounted.login();
  assert.match(login.setCookies[0]!, /; Path=\/ting(;|$)/);
  assert.equal((await mounted.send("GET", "/keys")).text, "page /keys");
  assert.equal((await mounted.send("GET", "/login")).headers.get("location"), "/ting/");
  assert.equal((await mounted.send("GET", "/unknown")).status, 404);
  assert.equal((await mounted.send("POST", "/keys", {})).status, 405);
});

test("cookie flags follow the verified browser origin", async () => {
  ting = await startTing();
  const local = await new Client(ting.origin).login();
  assert.match(local.setCookies[0]!, /^ting_session=[\w-]{43}; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Strict$/);
  const admin = new Client(ting.origin);
  await admin.login();
  await admin.send("PUT", "/api/public-url", { url: "https://example.com/ting" });
  const secure = await new Client(`${ting.tlsOrigin}/ting`, "https://example.com", { "x-forwarded-proto": "https" }).login();
  assert.match(secure.setCookies[0]!, /^__Secure-ting_session=[\w-]{43}; Path=\/ting; Max-Age=\d+; HttpOnly; SameSite=Strict; Secure$/);
});

test("mutations need an exact allowed origin and a JSON body", async () => {
  ting = await startTing();
  const port = new URL(ting.origin).port;
  const attempt = (headers: Record<string, string>) =>
    fetch(`${ting.origin}/api/login`, { method: "POST", body: JSON.stringify({ password: PASSWORD }), headers }).then((r) => r.status);
  const json = { "content-type": "application/json" };
  assert.equal(await attempt(json), 403);
  for (const origin of ["null", "https://evil.example", `http://127.0.0.1.evil.example:${port}`, "http://127.0.0.1:1", `https://127.0.0.1:${port}`]) {
    assert.equal(await attempt({ ...json, origin }), 403, origin);
  }
  assert.equal(await attempt({ ...json, origin: ting.origin, "sec-fetch-site": "cross-site" }), 403);
  assert.equal(await attempt({ origin: ting.origin, "content-type": "text/plain" }), 415);
  assert.equal(await attempt({ ...json, origin: ting.origin }), 200);
});

test("bodies are bounded and validated", async () => {
  ting = await startTing();
  const client = new Client(ting.origin);
  assert.equal((await client.send("POST", "/api/login", "{")).status, 400);
  assert.equal((await client.send("POST", "/api/login", "[]")).status, 400);
  assert.equal((await client.send("POST", "/api/login", { password: 5 })).status, 400);
  assert.equal((await client.send("POST", "/api/login", { password: "x".repeat(20_000) })).status, 413);
  const chunked = await rawRequest(ting.origin, {
    method: "POST", path: "/api/login",
    headers: { origin: ting.origin, "content-type": "application/json", "transfer-encoding": "chunked" },
  }, "x".repeat(20_000));
  assert.equal(chunked.status, 413);
});

test("repeated failures are throttled without blocking recovery", async () => {
  ting = await startTing();
  const client = new Client(ting.origin);
  let last = await client.login("wrong-password");
  for (let i = 0; i < 12 && last.status === 401; i++) last = await client.login("wrong-password");
  assert.equal(last.status, 429);
  assert.ok(Number(last.headers.get("retry-after")) > 0);
  assert.equal((await client.login()).status, 429);
  assert.equal((await new Client(`${ting.origin}/setup`).login()).status, 200);
});

test("key lifecycle over HTTP; a key grants no admin access", async () => {
  ting = await startTing();
  const client = new Client(ting.origin);
  await client.login();
  const created = await client.send("POST", "/api/keys", { name: "laptop" });
  assert.equal(created.status, 201);
  const { secret, key } = created.json;
  const listing = await client.send("GET", "/api/keys");
  assert.equal(listing.text.includes(secret), false);
  assert.equal(listing.json.keys.length, 1);
  assert.equal((await client.send("PATCH", `/api/keys/${key.id}`, { enabled: false })).json.key.status, "disabled");
  assert.equal((await client.send("PATCH", `/api/keys/${key.id}`, { enabled: "yes" })).status, 400);
  assert.equal((await client.send("DELETE", `/api/keys/${key.id}`)).json.key.status, "revoked");
  assert.equal((await client.send("DELETE", "/api/keys/nope")).status, 404);

  const active = (await client.send("POST", "/api/keys", { name: "other" })).json.secret;
  for (const headers of [{ authorization: `Bearer ${active}` }, { "x-api-key": active }, { cookie: `ting_session=${active}` }]) {
    const response = await fetch(`${ting.origin}/api/keys`, { headers: headers as Record<string, string> });
    assert.equal(response.status, 401);
  }
});

test("password change rotates the session and logout ends it", async () => {
  ting = await startTing();
  const client = new Client(ting.origin);
  const other = new Client(ting.origin);
  await client.login();
  await other.login();
  const before = client.cookie;
  const next = "synthetic-password-2";
  assert.equal((await client.send("POST", "/api/password", { currentPassword: PASSWORD, newPassword: INITIAL_PASSWORD })).status, 422);
  assert.equal((await client.send("POST", "/api/password", { currentPassword: PASSWORD, newPassword: next })).status, 200);
  assert.notEqual(client.cookie, before);
  assert.equal((await client.send("GET", "/api/keys")).status, 200);
  assert.equal((await other.send("GET", "/api/keys")).status, 401);
  assert.equal((await other.login(PASSWORD)).status, 401);
  const out = await client.send("POST", "/api/logout", {});
  assert.match(out.setCookies.join("\n"), /Max-Age=0/);
  assert.equal((await client.send("GET", "/api/keys")).status, 401);
});

test("a bad public URL is recoverable through authenticated /setup without loops", async () => {
  ting = await startTing();
  const admin = new Client(ting.origin);
  await admin.login();
  const oldCookie = admin.cookie;
  const invalid = await admin.send("PUT", "/api/public-url", { url: "https://example.com/a/../b" });
  assert.equal(invalid.json.error.code, "invalid_public_url");
  const saved = await admin.send("PUT", "/api/public-url", { url: "https://typo.invalid/wrong" });
  assert.deepEqual(saved.json, { configured: "https://typo.invalid/wrong", effective: "https://typo.invalid/wrong", changed: true });
  assert.match(saved.setCookies.join("\n"), /Max-Age=0/);
  assert.equal((await admin.send("GET", "/keys")).status, 404);

  const page = await admin.send("GET", "/setup");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'nonce-/);
  assert.equal((await admin.send("GET", "/setup/")).headers.get("location"), "/setup");

  const recovery = new Client(`${ting.origin}/setup`);
  assert.equal((await recovery.send("GET", "/api/public-url")).status, 401);
  assert.equal((await recovery.send("PUT", "/api/public-url", { url: null })).status, 401);
  recovery.cookie = oldCookie;
  assert.equal((await recovery.send("GET", "/api/public-url")).status, 401, "the pre-change session must be dead");
  recovery.cookie = "";
  assert.match((await recovery.login()).setCookies[0]!, /; Path=\/setup;/);
  assert.equal((await recovery.send("GET", "/api/keys")).status, 404, "recovery exposes only recovery operations");
  assert.equal((await recovery.send("PUT", "/api/public-url", { url: null })).json.configured, null);
  assert.equal((await new Client(ting.origin).login()).status, 200);
});

test("internal Next routes and test fixtures are not exposed", async () => {
  ting = await startTing();
  const client = new Client(ting.origin);
  assert.equal((await client.send("GET", "/_next/static/chunks/a.js")).text, "asset");
  await client.login();
  for (const path of ["/_next/image?url=x", "/_next/data/x.json", "/_next/static", "/_not-found", "/fixture/echo", "/v1", "/v1/embeddings"]) {
    assert.equal((await client.send("GET", path)).status, 404, path);
  }
  assert.equal((await rawRequest(ting.origin, { path: "/_next/static/../../server/x" })).status, 400);
  assert.equal((await client.send("GET", "/v1/models")).status, 401, "an admin session is not an inference credential");
});

test("credentials never reach process output", async (t) => {
  const lines: string[] = [];
  for (const method of ["log", "warn", "error", "info"] as const) t.mock.method(console, method, (...args: unknown[]) => void lines.push(args.join(" ")));
  ting = await startTing({ bootstrapped: false });
  const token = ting.auth.issueBootstrapToken();
  const client = new Client(ting.origin);
  await client.send("POST", "/api/bootstrap", { token, initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD });
  await client.login();
  const { secret } = (await client.send("POST", "/api/keys", { name: "x" })).json;
  const output = lines.join("\n");
  for (const value of [token, PASSWORD, secret, client.cookie.split("=")[1]!]) assert.equal(output.includes(value), false);
});
