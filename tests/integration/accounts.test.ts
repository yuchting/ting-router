import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { VendorAdapter } from "../../server/accounts/vendor.ts";
import { chatgptAt, CLIENT, startVendor, syntheticAt, TOKEN_PATH, type FakeVendor } from "../support/fake-vendor.ts";
import { Client, startTing, type StartOptions, type TestInstance } from "../support/ting.ts";

let vendor: FakeVendor;
let ting: TestInstance;
let admin: Client;

async function start(options: StartOptions = {}, vendors: VendorAdapter[] = [chatgptAt(vendor), syntheticAt(vendor)]): Promise<void> {
  ting = await startTing({ privateUpstreams: new Set([vendor.origin]), vendors, ...options });
  admin = new Client(ting.origin);
  await admin.login();
}
beforeEach(async () => {
  vendor = await startVendor();
});
afterEach(async () => {
  await ting.stop();
  await vendor.close();
});

const begin = (input: object, client = admin) => client.send("POST", "/api/accounts/authorizations", { vendor: "chatgpt", flow: "callback", label: "Mine", confirmed: true, ...input });
const finish = (url: URL, client = admin) => client.send("POST", "/api/accounts/authorizations/callback", { response: url.search.slice(1) });
const saveApp = (client = admin) => client.send("PUT", "/api/accounts/apps/synthetic", CLIENT);
const view = async (id: string) => (await admin.send("GET", `/api/accounts/authorizations/${id}`)).json.authorization;
const accounts = async () => (await admin.send("GET", "/api/accounts")).json.accounts;

/** Polls until the sign-in is no longer in the given state. */
async function leaves(id: string, state = "waiting") {
  for (let i = 0; i < 400; i++) {
    const current = await view(id);
    if (current.state !== state) return current;
    await delay(10);
  }
  throw new Error(`still ${state}`);
}

test("a ChatGPT sign-in sends what OpenAI documents, stores only ciphertext, and shows no credential", async () => {
  await start();
  const started = await begin({});
  assert.equal(started.status, 201);
  const url = new URL(started.json.authorization.url);
  assert.equal(url.origin + url.pathname, `${vendor.origin}/api/accounts/authorize`);
  const query = Object.fromEntries(url.searchParams);
  assert.match(query.state!, /^[\w-]{43}$/);
  assert.match(query.nonce!, /^[\w-]{43}$/);
  assert.match(query.code_challenge!, /^[\w-]{43}$/);
  assert.match(query.ext_agent_host_id!, /^urn:uuid:[0-9a-f-]{36}$/);
  assert.deepEqual({ ...query, state: 0, nonce: 0, code_challenge: 0, ext_agent_host_id: 0 }, {
    response_type: "code", client_id: "dynamic_agent_client", redirect_uri: `${ting.origin}/oauth-callback`, scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct", resource: "https://api.openai.com/v1",
    agent_name_hint: "ting-router", code_challenge_method: "S256", state: 0, nonce: 0, code_challenge: 0, ext_agent_host_id: 0,
  });

  const back = await vendor.approve(url.href);
  const done = await finish(back);
  assert.deepEqual([done.status, done.json.authorization.state, done.json.authorization.url], [200, "completed", ""]);
  const [exchange] = vendor.to(TOKEN_PATH);
  const { code_verifier: verifier, ...form } = exchange!.form;
  assert.match(verifier!, /^[\w-]{43}$/);
  assert.deepEqual(form, { grant_type: "authorization_code", code: back.searchParams.get("code"), redirect_uri: `${ting.origin}/oauth-callback`, client_id: back.searchParams.get("client_id"), resource: "https://api.openai.com/v1" });
  assert.deepEqual([exchange!.headers["user-agent"], exchange!.headers.cookie, exchange!.headers.authorization], ["ting-router", undefined, undefined]);

  const [account] = await accounts();
  assert.deepEqual([account.label, account.identity, account.status, account.renewable, account.problem], ["Mine", "user-1@example.com", "active", true, null]);
  assert.ok(account.expiresAt > Date.now() + 3_500_000 && account.checkedAt <= Date.now());
  ting.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const secrets = [...vendor.live, ...vendor.access, verifier!, back.searchParams.get("code")!, query.state!, query.nonce!];
  await ting.history.status();
  const shown = [started.text.replace(started.json.authorization.url, ""), done.text, (await admin.send("GET", "/api/accounts")).text, (await admin.send("GET", "/api/console")).text, (await admin.send("GET", "/api/quota")).text, readFileSync(join(ting.dataDir, "ting.db"), "latin1"), readFileSync(join(ting.dataDir, "history.db"), "latin1")];
  for (const secret of secrets) for (const text of shown) assert.equal(text.includes(secret), false);
  assert.equal(vendor.revoked.length, 0);
});

test("a state works once, for its own session, and only while the sign-in is open", async () => {
  await start();
  const other = new Client(ting.origin);
  await other.login();
  const { id, url } = (await begin({})).json.authorization;
  const back = await vendor.approve(url);
  const unknown = async (target: URL, client = admin) => {
    const { status, json } = await finish(target, client);
    assert.deepEqual([status, json.error.code], [409, "authorization_unknown"]);
  };
  const forged = new URL(back);
  forged.searchParams.set("state", "x".repeat(43));
  await unknown(forged);
  forged.searchParams.delete("state");
  await unknown(forged);
  await unknown(back, other);
  assert.equal((await other.send("GET", `/api/accounts/authorizations/${id}`)).status, 404);
  assert.equal((await other.send("DELETE", `/api/accounts/authorizations/${id}`)).status, 404);
  assert.equal(vendor.to(TOKEN_PATH).length, 0, "no code was exchanged");
  // Two at the same time: one gets it.
  const both = await Promise.all([finish(back), finish(back)]);
  assert.deepEqual(both.map(({ status }) => status).sort(), [200, 409]);
  await unknown(back);
  assert.equal(vendor.to(TOKEN_PATH).length, 1);
  assert.equal((await accounts()).length, 1);

  // A newer sign-in replaces an older one, and a canceled one cannot be finished.
  const first = (await begin({})).json.authorization;
  const second = (await begin({})).json.authorization;
  await unknown(await vendor.approve(first.url));
  assert.equal((await admin.send("DELETE", `/api/accounts/authorizations/${second.id}`)).json.authorization.state, "canceled");
  await unknown(await vendor.approve(second.url));
  assert.equal(vendor.to(TOKEN_PATH).length, 1);
});

test("declined, expired and invalid answers create no account, and issued tokens are given back", async () => {
  await start({ authorization: { lifetimeMs: 300 } });
  const attempt = async (change: (url: URL) => void = () => undefined, deny = false) => {
    const { url } = (await begin({})).json.authorization;
    const back = await vendor.approve(url, { deny });
    change(back);
    return (await finish(back)).json.authorization;
  };
  const declined = await attempt(undefined, true);
  assert.deepEqual([declined.state, declined.message], ["failed", "The sign-in was declined on the vendor's page."]);
  for (const change of [
    (url: URL) => url.searchParams.delete("client_id"), (url: URL) => url.searchParams.set("client_id", "dynamic_agent_client"), (url: URL) => url.searchParams.append("client_id", "second"),
    (url: URL) => url.searchParams.delete("code"), (url: URL) => url.searchParams.set("iss", "https://other.example"),
  ]) assert.equal((await attempt(change)).state, "failed");
  assert.equal(vendor.to(TOKEN_PATH).length, 0);
  assert.match((await attempt((url) => url.searchParams.set("code", "wrong"))).message, /Sign in again/);

  for (const defect of ["badSignature", "badNonce"] as const) {
    vendor[defect] = true;
    const before = vendor.revoked.length;
    const { state, message } = await attempt();
    assert.deepEqual([state, message, vendor.revoked.length], ["failed", "The vendor's answer is not valid, so it was not used.", before + 1], defect);
    vendor[defect] = false;
  }
  vendor.override.set(TOKEN_PATH, (res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: "a b", token_type: "Bearer" })));
  assert.equal((await attempt()).state, "failed");
  vendor.override.set(TOKEN_PATH, (res) => res.writeHead(302, { location: "https://other.example/" }).end());
  assert.equal((await attempt()).state, "failed");
  vendor.override.set(TOKEN_PATH, (res) => res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "synthetic_private_text", error_description: "synthetic private text" })));
  assert.equal((await attempt()).message, "The vendor refused the request.");
  vendor.override.clear();

  const { id, url } = (await begin({})).json.authorization;
  assert.equal((await leaves(id)).state, "expired");
  assert.equal((await finish(await vendor.approve(url))).status, 409);
  assert.deepEqual([await accounts(), vendor.live.size], [[], 0]);
});

test("a sign-in that is canceled, or whose session ends, during the exchange stores nothing and revokes the tokens", async () => {
  await start();
  for (const interrupt of [
    async (id: string) => void (await admin.send("DELETE", `/api/accounts/authorizations/${id}`)),
    async () => void (await admin.send("POST", "/api/logout", {})),
    async () => void ting.db.exec("DELETE FROM sessions"),
  ]) {
    const { id, url } = (await begin({})).json.authorization;
    const gate = Promise.withResolvers<void>();
    vendor.gate = gate.promise;
    const before = [vendor.to(TOKEN_PATH).length, vendor.revoked.length];
    const answer = finish(await vendor.approve(url));
    while (vendor.to(TOKEN_PATH).length === before[0]) await delay(5);
    await interrupt(id);
    gate.resolve();
    assert.equal((await answer).json.authorization.state, "canceled");
    assert.equal(vendor.revoked.length, before[1]! + 1);
    vendor.gate = null;
    await admin.login();
  }
  assert.deepEqual([await accounts(), vendor.live.size], [[], 0]);
});

test("without the permission for the plan, only the registration is kept and used again", async () => {
  await start();
  vendor.scope = "openid profile email";
  const first = await vendor.approve((await begin({})).json.authorization.url);
  const refused = (await finish(first)).json.authorization;
  assert.equal(refused.state, "failed");
  assert.match(refused.message, /permission was not granted/);
  assert.equal(vendor.live.size, 0);
  const [account] = await accounts();
  assert.deepEqual([account.status, account.problem.code], ["authentication_required", "permission_missing"]);
  assert.equal((await admin.send("POST", `/api/accounts/${account.id}/provider`, { name: "x" })).status, 503);

  vendor.scope = null;
  const again = new URL((await begin({ accountId: account.id })).json.authorization.url);
  assert.deepEqual([again.searchParams.get("client_id"), again.searchParams.get("agent_name_hint")], [first.searchParams.get("client_id"), null]);
  // Another person's account does not take its place.
  vendor.subject = "user-2";
  const mismatch = (await finish(await vendor.approve(again.href))).json.authorization;
  assert.match(mismatch.message, /another account/);
  assert.equal(vendor.live.size, 0);
  vendor.subject = "user-1";
  const next = await vendor.approve((await begin({ accountId: account.id })).json.authorization.url);
  next.searchParams.set("client_id", "oaiapp_other");
  assert.equal((await finish(next)).json.authorization.state, "failed", "the client ID cannot change");
  assert.equal((await finish(await vendor.approve((await begin({ accountId: account.id })).json.authorization.url))).json.authorization.state, "completed");
  assert.deepEqual((await accounts()).map(({ id, status }: any) => [id, status]), [[account.id, "active"]]);
});

test("everything about accounts and quotas needs an admin session; an inference key or /setup is no substitute", async () => {
  await start();
  const { secret } = (await admin.send("POST", "/api/keys", { name: "client" })).json;
  const { id } = (await begin({})).json.authorization;
  const recovery = new Client(`${ting.origin}/setup`);
  await recovery.login();
  const anonymous = new Client(ting.origin);
  const routes: [string, string, object?][] = [
    ["GET", "/api/accounts"], ["POST", "/api/accounts/authorizations", {}], ["POST", "/api/accounts/authorizations/callback", {}], ["GET", `/api/accounts/authorizations/${id}`], ["DELETE", `/api/accounts/authorizations/${id}`],
    ["POST", `/api/accounts/authorizations/${id}/complete`, {}], ["PUT", "/api/accounts/apps/synthetic", {}], ["DELETE", "/api/accounts/apps/synthetic"], ["PATCH", "/api/accounts/x", {}], ["DELETE", "/api/accounts/x"],
    ["POST", "/api/accounts/x/check", {}], ["POST", "/api/accounts/x/disconnect", {}], ["POST", "/api/accounts/x/provider", {}], ["GET", "/api/quota"], ["POST", "/api/quota/x/refresh", {}],
  ];
  for (const [method, path, body] of routes) {
    for (const headers of [{}, { authorization: `Bearer ${secret}` }]) assert.equal((await anonymous.send(method, path, body, headers)).status, 401, `${method} ${path}`);
    assert.equal((await recovery.send(method, path, body)).status, 404, `${method} /setup${path}`);
    assert.equal((await admin.send(method, path, body, { "x-forwarded-for": "192.0.2.1" })).status, 403, `${method} ${path}`);
    if (method !== "GET") assert.equal((await admin.send(method, path, body, { origin: "https://other.example" })).status, 403, `${method} ${path}`);
  }
  assert.equal((await view(id)).state, "waiting");
  assert.equal((await begin({ confirmed: false })).json.error.code, "not_confirmed");
  assert.equal((await begin({ flow: "paste" })).json.error.code, "unsupported_flow");
  assert.equal((await begin({ flow: "device" })).json.error.code, "unsupported_flow");
  assert.equal((await begin({ vendor: "claude" })).json.error.code, "unsupported_vendor");
  assert.equal((await begin({ label: "" })).json.error.code, "invalid_label");
});

test("the callback page changes nothing itself, is served without a session, and leaks no address", async () => {
  await start();
  const page = await new Client(ting.origin).send("GET", "/oauth-callback?code=synthetic-code&state=synthetic-state");
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.text, /synthetic-/);
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  assert.match(page.headers.get("content-security-policy")!, /default-src 'none'.*connect-src 'self'.*form-action 'none'/);
  const untrusted = await new Client(ting.origin).send("GET", "/oauth-callback?code=x", undefined, { "x-forwarded-for": "192.0.2.1" });
  assert.doesNotMatch(untrusted.text, /<script/);
  assert.equal((await admin.send("POST", "/oauth-callback", {})).status, 405);
  assert.equal(vendor.requests.length, 0);
});

test("ChatGPT returns to 127.0.0.1 only, so another address of the console says where to go", async () => {
  await start();
  await admin.send("PUT", "/api/public-url", { url: "https://example.com/ting" });
  const remote = new Client(`${ting.tlsOrigin}/ting`, "https://example.com", { "x-forwarded-proto": "https" });
  await remote.login();
  const signIn = (await remote.send("GET", "/api/accounts")).json.vendors.find(({ id }: any) => id === "chatgpt").signIn;
  assert.match(signIn.callbackProblem, new RegExp(`Open ${ting.origin}/ting/accounts instead`));
  const refused = await begin({}, remote);
  assert.deepEqual([refused.status, refused.json.error.code], [409, "callback_unreachable"]);

  // The registration belongs to the path that it was made with.
  const local = new Client(`${ting.origin}/ting`);
  await local.login();
  const { url } = (await begin({}, local)).json.authorization;
  assert.equal(new URL(url).searchParams.get("redirect_uri"), `${ting.origin}/ting/oauth-callback`);
  assert.equal((await finish(await vendor.approve(url), local)).json.authorization.state, "completed");
  const [{ id }] = (await local.send("GET", "/api/accounts")).json.accounts;
  await local.send("PUT", "/api/public-url", { url: null });
  await admin.login();
  const moved = await begin({ accountId: id });
  assert.deepEqual([moved.status, moved.json.error.code], [409, "callback_changed"]);
  assert.match(moved.json.error.message, /\/ting\/oauth-callback/);
});

test("a registered application returns to the public address, and a change of it asks for a new registration", async () => {
  await start();
  const synthetic = { vendor: "synthetic" };
  assert.equal((await begin(synthetic)).json.error.code, "app_required");
  for (const [input, code] of [[{ clientId: "" }, "invalid_client_id"], [{ clientId: "a b" }, "invalid_client_id"], [{ clientId: "a", clientSecret: "" }, "invalid_client_secret"]] as const) {
    assert.equal((await admin.send("PUT", "/api/accounts/apps/synthetic", input)).json.error.code, code);
  }
  assert.equal((await admin.send("PUT", "/api/accounts/apps/chatgpt", CLIENT)).status, 503, "nothing to register there");
  const saved = await saveApp();
  assert.doesNotMatch(saved.text, /synthetic-client-secret/);
  assert.deepEqual(saved.json.vendor.signIn.app, { clientId: CLIENT.clientId, hasSecret: true, callback: `${ting.origin}/oauth-callback`, callbackCurrent: true });
  assert.equal((await finish(await vendor.approve((await begin(synthetic)).json.authorization.url))).json.authorization.state, "completed");
  assert.equal(vendor.to(TOKEN_PATH)[0]!.form.client_secret, CLIENT.clientSecret);
  assert.equal((await admin.send("DELETE", "/api/accounts/apps/synthetic")).json.error.code, "app_in_use");

  await admin.send("PUT", "/api/public-url", { url: `${ting.origin}/tools/ting` });
  const moved = new Client(`${ting.origin}/tools/ting`);
  await moved.login();
  const { app, callback } = (await moved.send("GET", "/api/accounts")).json.vendors.find(({ id }: any) => id === "synthetic").signIn;
  assert.deepEqual([app.callbackCurrent, app.callback, callback], [false, `${ting.origin}/oauth-callback`, `${ting.origin}/tools/ting/oauth-callback`]);
  assert.equal((await begin(synthetic, moved)).json.error.code, "callback_changed");
  // Saved again, the stored secret stays.
  await moved.send("PUT", "/api/accounts/apps/synthetic", { clientId: CLIENT.clientId });
  const { url } = (await begin(synthetic, moved)).json.authorization;
  assert.equal((await finish(await vendor.approve(url), moved)).json.authorization.state, "completed");
  assert.equal((await moved.send("GET", "/api/accounts")).json.accounts.length, 1, "the same person at the same application is one account");
});

test("a pasted address is only taken apart: it must match, and is never requested", async () => {
  await start();
  await saveApp();
  const { id, url } = (await begin({ vendor: "synthetic", flow: "paste" })).json.authorization;
  const back = await vendor.approve(url);
  const paste = (pasted: unknown) => admin.send("POST", `/api/accounts/authorizations/${id}/complete`, { pasted });
  const before = vendor.requests.length;
  const elsewhere = new URL(back.search, `${vendor.origin}/oauth-callback`).href;
  for (const text of ["", " ", "not an address", back.searchParams.get("code"), elsewhere, back.href.replace("/oauth-callback", "/other"), `${back.href}#x`, back.href.replace("http://", "http://user:pass@"), "x".repeat(5_000), 7]) {
    assert.equal((await paste(text)).status, 422, String(text).slice(0, 80));
  }
  const foreign = new URL(back);
  foreign.searchParams.set("state", "y".repeat(43));
  assert.equal((await paste(foreign.href)).status, 409);
  assert.equal(vendor.requests.length, before, "nothing was requested");
  assert.equal((await finish(back)).status, 409, "the callback page does not finish a sign-in of this kind");
  assert.equal((await paste(` ${back.href}\n`)).json.authorization.state, "completed");
  assert.equal((await paste(back.href)).status, 409, "a second time");
  assert.equal(vendor.to(TOKEN_PATH).length, 1);
});

test("a vendor can hand out a one-time code instead of an address", async () => {
  await start({}, [syntheticAt(vendor, { flows: ["paste"], paste: "code" })]);
  await saveApp();
  const { id, url, paste } = (await begin({ vendor: "synthetic", flow: "paste" })).json.authorization;
  assert.equal(paste, "code");
  const code = (await vendor.approve(url)).searchParams.get("code");
  assert.equal((await admin.send("POST", `/api/accounts/authorizations/${id}/complete`, { pasted: "two words" })).status, 422);
  assert.equal((await admin.send("POST", `/api/accounts/authorizations/${id}/complete`, { pasted: code })).json.authorization.state, "completed");
});

test("a device code is polled at the vendor's pace and ends with success, refusal, expiry or cancellation", async () => {
  await start({ authorization: { secondMs: 5 } });
  await saveApp();
  const device = async () => (await begin({ vendor: "synthetic", flow: "device" })).json.authorization;
  vendor.device = ["authorization_pending", "slow_down", "authorization_pending"];
  const started = await device();
  assert.deepEqual([started.state, started.userCode, started.url], ["waiting", "WDJB-MJHT", `${vendor.origin}/device`]);
  assert.equal(JSON.stringify(started).includes("synthetic-device-code"), false);
  assert.equal((await leaves(started.id)).state, "completed");
  assert.equal(vendor.to(TOKEN_PATH).length, 4);
  assert.equal((await accounts()).length, 1);

  for (const [code, state] of [["access_denied", "failed"], ["expired_token", "expired"]] as const) {
    vendor.device = [code];
    assert.equal((await leaves((await device()).id)).state, state);
  }
  // Temporary problems are repeated a few times only.
  const before = vendor.to(TOKEN_PATH).length;
  vendor.override.set(TOKEN_PATH, (res) => res.writeHead(503).end());
  assert.match((await leaves((await device()).id)).message, /temporary problem/);
  assert.equal(vendor.to(TOKEN_PATH).length, before + 5);
  vendor.override.clear();

  vendor.device = Array.from({ length: 500 }, () => "authorization_pending");
  const canceled = await device();
  while (vendor.to(TOKEN_PATH).length < before + 7) await delay(5);
  await admin.send("DELETE", `/api/accounts/authorizations/${canceled.id}`);
  await delay(50);
  const quiet = vendor.to(TOKEN_PATH).length;
  await delay(50);
  assert.equal(vendor.to(TOKEN_PATH).length, quiet, "polling stopped");
  const orphan = await device();
  ting.db.exec("DELETE FROM sessions");
  await delay(50);
  const ended = vendor.to(TOKEN_PATH).length;
  await delay(50);
  assert.equal(vendor.to(TOKEN_PATH).length, ended, "polling ends with the session");
  await admin.login();
  assert.equal((await admin.send("GET", `/api/accounts/authorizations/${orphan.id}`)).status, 404, "it belonged to the session that ended");

  vendor.override.set("/device/code", (res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ device_code: "d", user_code: "U", verification_uri: "https://other.example/device", expires_in: 900 })));
  const elsewhere = await begin({ vendor: "synthetic", flow: "device" });
  assert.deepEqual([elsewhere.status, elsewhere.json.error.code], [502, "authorization_failed"], "a page of another origin is not shown");
});

test("the number of open sign-ins is limited", async () => {
  await start();
  await saveApp();
  for (let i = 0; i < 3; i++) {
    const session = new Client(ting.origin);
    await session.login();
    for (const input of [{}, { vendor: "synthetic" }]) assert.equal((await begin(input, session)).status, i * 2 + (input.vendor ? 1 : 0) < 5 ? 201 : 409);
  }
});

/** A clock that is ahead of the timers, which therefore have not fired. */
const LIFETIME = 60_000;
const clock = { ahead: 0 };
const withClock = { authorization: { lifetimeMs: LIFETIME, now: () => Date.now() + clock.ahead, secondMs: 5 } };

test("an answer after the deadline is refused although the timer has not fired", async () => {
  clock.ahead = 0;
  await start(withClock);
  await saveApp();
  const late = async (flow: string, answer: (id: string, back: URL) => Promise<{ status: number; json: any }>) => {
    const { id, url } = (await begin({ vendor: "synthetic", flow })).json.authorization;
    const back = await vendor.approve(url);
    clock.ahead = LIFETIME;
    const { status, json } = await answer(id, back);
    assert.deepEqual([status, json.error.code], [409, "authorization_unknown"], flow);
    assert.equal((await view(id)).state, "expired");
    clock.ahead = 0;
    assert.equal((await answer(id, back)).status, 409, "it does not come back");
  };
  await late("callback", (_id, back) => finish(back));
  await late("paste", (id, back) => admin.send("POST", `/api/accounts/authorizations/${id}/complete`, { pasted: back.href }));
  assert.equal(vendor.to(TOKEN_PATH).length, 0, "no code was exchanged");

  vendor.device = Array.from({ length: 10_000 }, () => "authorization_pending");
  const { id, expiresAt } = (await begin({ vendor: "synthetic", flow: "device" })).json.authorization;
  while (vendor.to(TOKEN_PATH).length === 0) await delay(5);
  clock.ahead = expiresAt - Date.now();
  vendor.device = [];
  assert.equal((await leaves(id)).state, "expired");
  assert.deepEqual([await accounts(), vendor.live.size], [[], 0]);
});

test("a sign-in that expires while the vendor answers stores nothing, and says whether the tokens were revoked", async () => {
  clock.ahead = 0;
  await start(withClock);
  await saveApp();
  for (const [flow, revoke, expected] of [["callback", 200, "confirmed"], ["callback", 503, "unconfirmed"], ["device", 200, "confirmed"]] as const) {
    clock.ahead = 0;
    if (revoke !== 200) vendor.override.set("/api/accounts/oauth/revoke", (res) => res.writeHead(revoke).end("synthetic private text"));
    const gate = Promise.withResolvers<void>();
    vendor.gate = gate.promise;
    const before = vendor.to(TOKEN_PATH).length;
    const { id, url } = (await begin({ vendor: "synthetic", flow })).json.authorization;
    const answer = flow === "callback" ? finish(await vendor.approve(url)) : null;
    while (vendor.to(TOKEN_PATH).length === before) await delay(5);
    clock.ahead = 16 * 60_000;
    gate.resolve();
    await answer;
    for (let i = 0; i < 1_000 && [null, "pending"].includes((await view(id)).revocation); i++) await delay(5);
    const result = await view(id);
    assert.deepEqual([result.state, result.revocation, result.accountId], ["expired", expected, null], flow);
    assert.doesNotMatch(JSON.stringify(result), /private|synthetic-(?:access|refresh|code)/);
    vendor.override.clear();
    if (expected === "confirmed") assert.equal(vendor.live.size, 0);
    vendor.live.clear();
    assert.deepEqual(await accounts(), []);
  }
});

test("time and session are checked once more under the lock that stores the sign-in", async () => {
  let reads: number[] | null = null;
  await start({ authorization: { lifetimeMs: LIFETIME, now: () => Date.now() + (reads?.shift() ?? 0) } });
  const interrupted = async (before: () => void) => {
    const { url } = (await begin({})).json.authorization;
    const gate = Promise.withResolvers<void>();
    vendor.gate = gate.promise;
    const seen = vendor.to(TOKEN_PATH).length;
    const answer = finish(await vendor.approve(url));
    while (vendor.to(TOKEN_PATH).length === seen) await delay(5);
    before();
    gate.resolve();
    const { state, revocation } = (await answer).json.authorization;
    assert.deepEqual([revocation, vendor.live.size, ting.db.prepare("SELECT count(*) n FROM accounts").get()?.n], ["confirmed", 0, 0]);
    return state;
  };
  // In time when the vendor has answered, too late when the row is written.
  assert.equal(await interrupted(() => (reads = [0, LIFETIME])), "expired");
  assert.deepEqual(reads, [], "both checks took place");
  // The session ends in the same moment as the row is written.
  assert.equal(await interrupted(() => ting.db.exec("CREATE TEMP TRIGGER t AFTER INSERT ON accounts BEGIN DELETE FROM sessions; END")), "canceled");
  ting.db.exec("DROP TRIGGER t");
});

const DEFECTS: [name: string, fields: Record<string, unknown>][] = [
  ["no scope", { scope: undefined }], ["empty scope", { scope: "" }], ["scope of another type", { scope: ["use"] }], ["scope with odd spaces", { scope: "use  other" }],
  ["no lifetime", { expires_in: undefined }], ["lifetime null", { expires_in: null }], ["lifetime 0", { expires_in: 0 }], ["negative lifetime", { expires_in: -1 }], ["lifetime as text", { expires_in: "3600" }], ["endless lifetime", { expires_in: 1e300 }],
  ["refresh token of another type", { refresh_token: 7 }], ["other token type", { token_type: "DPoP" }], ["no token type", { token_type: undefined }],
];

test("a sign-in whose answer leaves out or garbles what was granted is refused and revoked", async () => {
  await start();
  await saveApp();
  for (const target of ["chatgpt", "synthetic"]) {
    // Only the plan has to bring a refresh token.
    for (const [name, fields] of [...DEFECTS, ...(target === "chatgpt" ? [["no refresh token", { refresh_token: undefined }] as const] : [])]) {
      vendor.fields = fields;
      const before = vendor.revoked.length;
      const { state, message, revocation } = (await finish(await vendor.approve((await begin({ vendor: target })).json.authorization.url))).json.authorization;
      assert.deepEqual([state, message, revocation, vendor.revoked.length], ["failed", "The vendor's answer is not valid, so it was not used.", "confirmed", before + 1], `${target}: ${name}`);
    }
  }
  assert.deepEqual(await accounts(), []);
  // Granted, but without one of the documented permissions for the plan.
  for (const missing of ["offline_access", "resource.invoke", "chatgpt.tokens.use.direct"]) {
    vendor.fields = { scope: ["openid", "offline_access", "resource.invoke", "chatgpt.tokens.use.direct"].filter((scope) => scope !== missing).join(" ") };
    assert.match((await finish(await vendor.approve((await begin({})).json.authorization.url))).json.authorization.message, /permission was not granted/, missing);
  }
  assert.ok((await accounts()).every(({ status, signedIn }: any) => status === "authentication_required" && !signedIn));
});
