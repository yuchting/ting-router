import assert from "node:assert/strict";
import { readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { backupDatabase, restoreDatabase } from "../../server/backup.ts";
import { openDatabase } from "../../server/database.ts";
import { openAccounts, signedIn } from "../support/accounts.ts";
import { startSocksProxy } from "../support/egress-fixtures.ts";
import { startVendor, syntheticAt, TOKEN_PATH, type FakeVendor } from "../support/fake-vendor.ts";
import { tempDir } from "../support/temp.ts";

const HOUR = 3_600_000;
let dir: ReturnType<typeof tempDir>;
let file: string;
let db: DatabaseSync;
let vendor: FakeVendor;
let here: ReturnType<typeof openAccounts>;

beforeEach(async () => {
  dir = tempDir();
  file = join(dir.path, "ting.db");
  db = openDatabase(file);
  vendor = await startVendor();
  here = openAccounts(db, dir.path, vendor);
});
afterEach(async () => {
  await here.egress.close();
  await vendor.close();
  if (db.isOpen) db.close();
  dir.remove();
});

const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;
const exchanges = () => vendor.to(TOKEN_PATH);
const answer = (status: number, body: object) => vendor.override.set(TOKEN_PATH, (res) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body)));

test("a token is used until shortly before its end, then renewed as documented and replaced completely", async () => {
  const { id } = signedIn(here.accounts, vendor);
  assert.equal((await here.accounts.access(id)).token, "synthetic-access-first-user-1");
  here.clock.ahead = HOUR - 3 * 60_000;
  assert.equal((await here.accounts.access(id)).token, "synthetic-access-first-user-1");
  assert.equal(exchanges().length, 0);
  here.clock.ahead = HOUR - 60_000;
  const { token, version } = await here.accounts.access(id);
  assert.deepEqual(exchanges()[0]!.form, { grant_type: "refresh_token", refresh_token: "synthetic-refresh-first-user-1", client_id: "oaiapp_user-1", resource: "https://api.openai.com/v1" });
  assert.ok(vendor.access.has(token));
  assert.equal(version, 2);
  here.clock.ahead += 2 * HOUR;
  const next = await here.accounts.access(id);
  assert.notEqual(next.token, token);
  assert.equal(vendor.live.size, 1, "each refresh token was used once");
  assert.equal(here.accounts.get(id).status, "active");
});

test("many requests and two processes at the same time cause one renewal", async () => {
  const { id } = signedIn(here.accounts, vendor);
  const secondDb = openDatabase(file);
  const there = openAccounts(secondDb, dir.path, vendor);
  try {
    const gate = Promise.withResolvers<void>();
    vendor.gate = gate.promise;
    vendor.lifetime = 5 * 3600;
    // The access has ended, so nobody can go on with the old token.
    here.clock.ahead = there.clock.ahead = 2 * HOUR;
    const waiting = [here, there].flatMap(({ accounts }) => Array.from({ length: 10 }, () => accounts.access(id)));
    await delay(150);
    assert.equal(exchanges().length, 1);
    gate.resolve();
    const tokens = new Set((await Promise.all(waiting)).map(({ token }) => token));
    assert.deepEqual([tokens.size, exchanges().length, vendor.live.size], [1, 1, 1]);

    // While the old token still works, nobody waits for a renewal elsewhere.
    vendor.gate = delay(300);
    db.prepare("UPDATE accounts SET expires_at = ?").run(Date.now() + here.clock.ahead + 60_000);
    const slow = here.accounts.access(id);
    await delay(50);
    const started = performance.now();
    assert.ok(tokens.has((await there.accounts.access(id)).token));
    assert.ok(performance.now() - started < 200);
    await slow;
    assert.equal(exchanges().length, 2);
  } finally {
    await there.egress.close();
    secondDb.close();
  }
});

test("a renewal that a crash interrupted is possible again after its lease", async () => {
  const { id } = signedIn(here.accounts, vendor);
  here.clock.ahead = 2 * HOUR;
  db.prepare("UPDATE accounts SET renewing_until = ?").run(Date.now() + here.clock.ahead + 60_000);
  const waiting = here.accounts.access(id);
  await delay(150);
  assert.equal(exchanges().length, 0);
  here.clock.ahead += 61_000;
  assert.ok(vendor.access.has((await waiting).token));
});

test("what the vendor has ended needs a new sign-in; what is only broken is repeated with growing pauses", async () => {
  for (const error of ["invalid_grant", "refresh_token_reused", { code: "refresh_token_expired" }]) {
    here.clock.ahead = 0;
    const { id } = signedIn(here.accounts, vendor, { subject: `user-${JSON.stringify(error).length}` });
    here.clock.ahead = 2 * HOUR;
    answer(400, { error });
    await assert.rejects(here.accounts.access(id), code("account_authentication_required"));
    const before = exchanges().length;
    await assert.rejects(here.accounts.access(id), code("account_authentication_required"));
    assert.equal(exchanges().length, before, "it is not asked again");
    const { status, problem, renewable, expiresAt } = here.accounts.get(id);
    assert.deepEqual([status, problem?.code, renewable, expiresAt], ["authentication_required", "sign_in_ended", false, null]);
    assert.equal(db.prepare("SELECT credential FROM accounts WHERE id = ?").get(id)?.credential, null);
  }

  here.clock.ahead = 0;
  vendor.subject = "patient";
  const { id } = signedIn(here.accounts, vendor, { subject: "patient" });
  // The old token is still good for a minute, so a problem of the vendor stops nobody.
  here.clock.ahead = HOUR - 60_000;
  answer(503, {});
  assert.equal((await here.accounts.access(id)).token, "synthetic-access-first-patient");
  assert.equal(here.accounts.get(id).problem?.code, "renewal_failed");
  const attempts = exchanges().length;
  await here.accounts.access(id);
  assert.equal(exchanges().length, attempts);
  here.clock.ahead = HOUR + 1_000;
  await assert.rejects(here.accounts.access(id), code("account_renewal_failed"));
  await assert.rejects(here.accounts.access(id), code("account_retry_later"));
  here.clock.ahead += 16_000;
  await assert.rejects(here.accounts.access(id), code("account_retry_later"), "the second pause is longer");
  answer(401, { error: "invalid_client" });
  here.clock.ahead += 16_000;
  await assert.rejects(here.accounts.access(id), code("account_renewal_failed"));
  assert.deepEqual([here.accounts.get(id).status, here.accounts.get(id).problem?.code], ["active", "application_refused"]);
  vendor.override.clear();
  vendor.lifetime = 10 * 3600;
  here.clock.ahead += HOUR;
  assert.ok(vendor.access.has((await here.accounts.access(id)).token), "the sign-in was never given up");
  assert.equal(here.accounts.get(id).problem, null);
});

test("an answer for another account, or without the permission, ends the use and is revoked", async () => {
  for (const [change, problem] of [[() => (vendor.subject = "somebody-else"), "identity_changed"], [() => (vendor.scope = "openid"), "permission_missing"]] as const) {
    vendor.subject = "user-1";
    here.clock.ahead = 0;
    const { id } = signedIn(here.accounts, vendor);
    here.clock.ahead = 2 * HOUR;
    change();
    await assert.rejects(here.accounts.access(id), code("account_authentication_required"));
    assert.equal(here.accounts.get(id).problem?.code, problem);
    assert.equal(vendor.live.size, 0);
  }
});

const problemOf = (id: string) => here.accounts.get(id).problem?.code;
const credentialOf = (id: string) => db.prepare("SELECT credential FROM accounts WHERE id = ?").get(id)?.credential;
const REVOKE = "/api/accounts/oauth/revoke";
const FIRST = "synthetic-refresh-first-user-1";
/** Waits for an event, however long it takes. */
const until = async (happened: () => boolean) => {
  while (!happened()) await delay(5);
};

test("disconnecting stops the use at once, and reports what became of tokens that a running renewal brings", async () => {
  const quick = openAccounts(db, dir.path, vendor, undefined, 20);
  const { id } = signedIn(quick.accounts, vendor);
  quick.clock.ahead = 2 * HOUR;
  const gate = Promise.withResolvers<void>();
  vendor.gate = gate.promise;
  const renewal = assert.rejects(quick.accounts.access(id), code("account_authentication_required"));
  await until(() => exchanges().length === 1);
  assert.equal(await quick.accounts.disconnect(id), "pending", "the old token was revoked, but a new one can exist");
  assert.deepEqual([quick.accounts.get(id).status, quick.accounts.get(id).problem?.code, credentialOf(id)], ["authentication_required", "revocation_pending", null]);
  assert.equal(problemOf(id), "revocation_unconfirmed", "another process does not know that somebody is trying");
  assert.equal(await quick.accounts.disconnect(id), "pending", "asked again");
  await assert.rejects(quick.accounts.access(id), code("account_authentication_required"));
  gate.resolve();
  await renewal;
  await quick.accounts.close();
  assert.deepEqual([problemOf(id), credentialOf(id), vendor.live.size], ["revocation_confirmed", null, 0]);
  assert.equal(await quick.accounts.disconnect(id), "nothing");
  await quick.egress.close();
  vendor.gate = null;

  here.clock.ahead = 0;
  signedIn(here.accounts, vendor);
  vendor.override.set(REVOKE, (res) => res.writeHead(503).end());
  const before = vendor.to(REVOKE).length;
  assert.equal(await here.accounts.disconnect(id), "unconfirmed");
  assert.equal(vendor.to(REVOKE).length, before + 3);
  assert.equal(problemOf(id), "revocation_unconfirmed");
});

test("a renewal that succeeds after the disconnect is not called revoked if only the old token was", async () => {
  const { id } = signedIn(here.accounts, vendor);
  here.clock.ahead = 2 * HOUR;
  const gate = Promise.withResolvers<void>();
  vendor.gate = gate.promise;
  vendor.override.set(REVOKE, (res, { form }) => res.writeHead(form.token === FIRST ? 200 : 503).end());
  const renewal = assert.rejects(here.accounts.access(id), code("account_authentication_required"));
  await until(() => exchanges().length === 1);
  const disconnected = here.accounts.disconnect(id);
  await until(() => vendor.to(REVOKE).length === 1);
  assert.equal(vendor.to(REVOKE)[0]!.form.token, FIRST);
  gate.resolve();
  assert.equal(await disconnected, "unconfirmed");
  await renewal;
  assert.ok(vendor.to(REVOKE).slice(1).every(({ form }) => vendor.live.has(form.token!)), "the new token was tried");
  assert.deepEqual([vendor.to(REVOKE).length, problemOf(id), credentialOf(id)], [4, "revocation_unconfirmed", null]);
});

/** Holds the next token request. The result answers it. */
function held(): Promise<import("node:http").ServerResponse> {
  const { promise, resolve } = Promise.withResolvers<import("node:http").ServerResponse>();
  vendor.override.set(TOKEN_PATH, (res) => resolve(res));
  return promise;
}

test("a renewal that fails does not fall back to a token that was disconnected or replaced meanwhile", async () => {
  const { id } = signedIn(here.accounts, vendor);
  // The old token would still be good for a minute.
  here.clock.ahead = HOUR - 60_000;
  let request = held();
  const waiting = [here.accounts.access(id), here.accounts.access(id)].map((access) => assert.rejects(access, code("account_authentication_required")));
  let response = await request;
  const disconnected = here.accounts.disconnect(id);
  response.writeHead(503).end();
  await Promise.all(waiting);
  assert.equal(await disconnected, "unconfirmed", "the vendor may have issued a token without telling");
  assert.deepEqual([problemOf(id), credentialOf(id)], ["revocation_unconfirmed", null]);

  // Replaced by a new sign-in: the failure of the old one leaves no trace on it.
  here.clock.ahead = 0;
  signedIn(here.accounts, vendor);
  here.clock.ahead = HOUR - 60_000;
  request = held();
  const old = assert.rejects(here.accounts.access(id), code("account_changed"));
  response = await request;
  vendor.override.clear();
  vendor.lifetime = 5 * 3600;
  signedIn(here.accounts, vendor);
  assert.equal(problemOf(id), undefined);
  const fresh = here.accounts.access(id);
  await until(() => exchanges().length === 3);
  response.writeHead(503).end();
  await old;
  assert.ok(vendor.access.has((await fresh).token), "the new sign-in did not wait for the old one");
  assert.deepEqual([here.accounts.get(id).status, problemOf(id)], ["active", undefined]);
  await here.accounts.check(id);
  assert.equal(exchanges().length, 4, "no pause was inherited");
});

test("a revocation is not called confirmed when an earlier or foreign renewal can have replaced the token", async () => {
  const { id } = signedIn(here.accounts, vendor);
  here.clock.ahead = HOUR - 60_000;
  answer(503, {});
  await here.accounts.access(id);
  // A later refusal of the application does not settle what happened before.
  here.clock.ahead += 16_000;
  answer(401, { error: "invalid_client" });
  await here.accounts.access(id);
  assert.equal(problemOf(id), "application_refused");
  assert.equal(await here.accounts.disconnect(id), "unconfirmed");
  here.clock.ahead = 0;
  vendor.override.clear();
  signedIn(here.accounts, vendor);
  db.prepare("UPDATE accounts SET renewing_until = 1").run();
  assert.equal(await here.accounts.disconnect(id), "unconfirmed");
  signedIn(here.accounts, vendor);
  assert.equal(await here.accounts.disconnect(id), "confirmed");
});

/** What is stored next to the tokens. */
const sealedOf = (id: string, name: string) => JSON.parse(here.secrets.open(credentialOf(id) as Uint8Array, `account|${id}|${name}|${vendor.origin}`));

test("a renewal of a plan has to state scope, lifetime and a new refresh token, or the sign-in ends", async () => {
  for (const [name, fields] of [
    ["no scope", { scope: undefined }], ["empty scope", { scope: "" }], ["scope of another type", { scope: 7 }], ["no refresh token", { refresh_token: undefined }], ["the same refresh token", { refresh_token: FIRST }], ["refresh token null", { refresh_token: null }],
    ["no lifetime", { expires_in: undefined }], ["lifetime 0", { expires_in: 0 }], ["negative lifetime", { expires_in: -3600 }], ["lifetime as text", { expires_in: "3600" }], ["endless lifetime", { expires_in: 1e300 }], ["no access token", { access_token: undefined }],
  ] as const) {
    here.clock.ahead = 0;
    vendor.revoked.length = 0;
    const { id } = signedIn(here.accounts, vendor);
    here.clock.ahead = HOUR - 60_000;
    vendor.fields = fields;
    await assert.rejects(here.accounts.access(id), code("account_authentication_required"), name);
    assert.deepEqual([problemOf(id), credentialOf(id)], ["renewal_invalid", null], name);
    assert.ok(vendor.revoked.includes(FIRST), name);
    assert.equal(vendor.revoked.length, "refresh_token" in fields && fields.refresh_token === FIRST ? 1 : 2, name);
  }
  vendor.fields = {};
  here.clock.ahead = 0;
  const { id } = signedIn(here.accounts, vendor);
  here.clock.ahead = HOUR - 60_000;
  const { token } = await here.accounts.access(id);
  const { accessToken, refreshToken, scopes, expiresAt } = sealedOf(id, "chatgpt");
  assert.deepEqual([accessToken, vendor.live.has(refreshToken), expiresAt], [token, true, here.accounts.get(id).expiresAt]);
  assert.ok(scopes.includes("chatgpt.tokens.use.direct") && scopes.includes("offline_access"));
});

test("a standard vendor may leave out scope and refresh token of a renewal: then the validated ones stay, not the requested", async () => {
  const adapter = syntheticAt(vendor, { scope: "use more", client: { kind: "registered", secret: false }, info: { ...syntheticAt(vendor).info } });
  const local = openAccounts(db, dir.path, vendor, [adapter]);
  vendor.live.add("synthetic-refresh-1");
  const grant = { accessToken: "synthetic-access-1", refreshToken: "synthetic-refresh-1", expiresAt: Date.now() + HOUR, scopes: ["use"], subject: null, identity: null };
  const { account: { id } } = local.accounts.store(adapter, { accountId: null, label: "Mine", clientId: "public-client", redirect: null }, grant, () => undefined);
  vendor.fields = { scope: undefined, refresh_token: undefined, id_token: undefined };
  local.clock.ahead = HOUR;
  const { token } = await local.accounts.access(id);
  const sealed = sealedOf(id, "synthetic");
  assert.deepEqual([sealed.accessToken, sealed.refreshToken, sealed.scopes], [token, "synthetic-refresh-1", ["use"]]);
  // A lifetime is never assumed, whatever the vendor.
  vendor.live.add("synthetic-refresh-1");
  vendor.fields = { ...vendor.fields, expires_in: undefined };
  local.clock.ahead += 2 * HOUR;
  await assert.rejects(local.accounts.access(id), code("account_authentication_required"));
  assert.equal(problemOf(id), "renewal_invalid");
  await local.egress.close();
});

test("a stored sign-in without a validated scope or end is not used", async () => {
  const { id } = signedIn(here.accounts, vendor);
  const store = (value: object) => db.prepare("UPDATE accounts SET credential = ?").run(here.secrets.seal(JSON.stringify(value), `account|${id}|chatgpt|${vendor.origin}`));
  const valid = sealedOf(id, "chatgpt");
  for (const value of [{ accessToken: "a", refreshToken: "r" }, { ...valid, scopes: undefined }, { ...valid, scopes: ["openid"] }, { ...valid, expiresAt: null }, { ...valid, expiresAt: 1 }]) {
    store(value);
    await assert.rejects(here.accounts.access(id), code("account_authentication_required"));
  }
  assert.equal(exchanges().length, 0);
  // No end in the row does not mean endless.
  store(valid);
  db.prepare("UPDATE accounts SET expires_at = NULL").run();
  assert.ok(vendor.access.has((await here.accounts.access(id)).token));
  assert.equal(exchanges().length, 1);
});

test("a vendor without documented revocation is not said to have revoked anything", async () => {
  const base = syntheticAt(vendor);
  const server = { ...base.server };
  delete (server as { revocation_endpoint?: string }).revocation_endpoint;
  const adapter = { ...base, client: { kind: "registered" as const, secret: false }, server };
  const local = openAccounts(db, dir.path, vendor, [adapter]);
  const { id } = signedIn(local.accounts, vendor, { adapter });
  assert.equal(await local.accounts.disconnect(id), "unsupported");
  assert.equal(vendor.requests.length, 0);
  await local.egress.close();
});

test("with a proxy, sign-in traffic uses it, and without it nothing is sent directly", async () => {
  const { id } = signedIn(here.accounts, vendor);
  const credential = { username: "synthetic-user", password: "synthetic-pass" };
  const proxy = await startSocksProxy({ credential });
  here.egress.update({ enabled: true, proxyUrl: proxy.url, testUrl: "https://www.google.com", credential });
  here.clock.ahead = 2 * HOUR;
  await here.accounts.access(id);
  const target = new URL(vendor.origin).host;
  assert.ok(proxy.targets.length >= 1 && proxy.targets.every((used) => used === target));
  await proxy.close();
  await here.egress.close();
  const before = vendor.requests.length;
  here.clock.ahead += 2 * HOUR;
  await assert.rejects(here.accounts.access(id), code("proxy_failed"));
  assert.equal(here.accounts.get(id).status, "active", "an unreachable vendor ends no sign-in");
  assert.equal(await here.accounts.disconnect(id), "unconfirmed");
  assert.equal(vendor.requests.length, before, "nothing went out directly");
});

test("backups contain accounts without their sign-in, and a restore cannot bring an old one back", async () => {
  const { id } = signedIn(here.accounts, vendor);
  const provider = here.accounts.createProvider(id, "Plan");
  const backup = join(dir.path, "backup.db");
  await backupDatabase(file, backup);
  const copy = openDatabase(backup);
  assert.deepEqual({ ...copy.prepare("SELECT status, problem, credential, renewable FROM accounts").get() }, { status: "authentication_required", problem: "restored", credential: null, renewable: 0 });
  copy.close();
  for (const secret of ["synthetic-access", "synthetic-refresh"]) for (const path of [backup, file]) assert.equal(readFileSync(path).includes(secret), false);

  here.clock.ahead = 2 * HOUR;
  await here.accounts.access(id);
  const { previous } = await restoreDatabase(backup, file, { acceptCredentialRollback: true });
  const safety = openDatabase(previous!);
  assert.equal(safety.prepare("SELECT credential FROM accounts").get()?.credential, null);
  safety.close();
  const used = exchanges().length;
  await assert.rejects(here.accounts.access(id), code("account_authentication_required"));
  assert.equal(exchanges().length, used);
  assert.deepEqual(here.accounts.get(id).providers, [{ id: provider.id, name: "Plan" }], "its provider and models wait for the next sign-in");
  signedIn(here.accounts, vendor);
  assert.equal(here.accounts.get(id).status, "active");
});

test("a changed database cannot send a token to another address, vendor or account", async () => {
  const first = signedIn(here.accounts, vendor);
  const second = signedIn(here.accounts, vendor, { subject: "user-2" });
  const { id } = here.accounts.createProvider(first.id, "Plan");
  db.prepare("UPDATE providers SET base_url = 'https://other.example/v1', format = 'openai-chat' WHERE id = ?").run(id);
  const target = await here.accounts.prepare(here.providers.target(id));
  assert.deepEqual([target.baseUrl.href, target.format, target.apiKey], [`${vendor.origin}/v1`, "openai-responses", "synthetic-access-first-user-1"]);
  db.prepare("UPDATE accounts SET credential = (SELECT credential FROM accounts WHERE id = ?) WHERE id = ?").run(second.id, first.id);
  await assert.rejects(here.accounts.access(first.id), code("secret_unavailable"));
  assert.equal(here.accounts.get(first.id).problem?.code, "secret_unavailable");
  for (const input of [{ baseUrl: "https://other.example" }, { apiKey: "x" }, { headers: [] }, { format: "openai-chat" }]) assert.throws(() => here.providers.update(id, input), code("provider_uses_account"));
  assert.equal(here.providers.update(id, { name: "Other", enabled: false }).name, "Other");
  await assert.rejects(here.accounts.remove(first.id), code("account_in_use"));
  here.providers.remove(id);
  await here.accounts.remove(first.id);
  assert.deepEqual(here.accounts.list().map((account) => account.id), [second.id]);
});

test("a missing key file blocks accounts, and discarding asks for new sign-ins", async () => {
  const { id } = signedIn(here.accounts, vendor);
  const key = join(dir.path, "provider.key");
  renameSync(key, `${key}.away`);
  assert.equal(here.secrets.state(), "missing", "an account counts as a stored credential");
  await assert.rejects(here.accounts.access(id), code("secret_unavailable"));
  assert.equal(here.accounts.get(id).problem?.code, "secret_unavailable");
  assert.throws(() => signedIn(here.accounts, vendor, { subject: "user-2" }), code("secret_key_missing"));
  renameSync(`${key}.away`, key);
  assert.equal((await here.accounts.access(id)).token, "synthetic-access-first-user-1");
  renameSync(key, `${key}.lost`);
  assert.equal(here.accounts.discardSecrets(), 1);
  assert.deepEqual([here.secrets.state(), here.accounts.get(id).problem?.code], ["unused", "discarded"]);
});
