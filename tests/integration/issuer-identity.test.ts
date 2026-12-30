import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import type { Accounts } from "../../server/accounts/accounts.ts";
import { PRODUCTION_VENDORS } from "../../server/accounts/providers.ts";
import type { VendorAdapter } from "../../server/accounts/vendor.ts";
import { backupDatabase, restoreDatabase } from "../../server/backup.ts";
import { openDatabase } from "../../server/database.ts";
import { Egress } from "../../server/egress.ts";
import { defaultVendorHeaders } from "../../server/inference/vendor-routes.ts";
import { issuerIdentity } from "../../server/issuer-identity.ts";
import { callProvider, prepareCall, sendCall, type ProviderCall } from "../../server/provider-client.ts";
import type { ProviderTarget } from "../../server/providers.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { parseUpstreamUrl } from "../../server/upstream-url.ts";
import { openAccounts, signedIn } from "../support/accounts.ts";
import { json, startUpstream, type FakeUpstream } from "../support/fake-upstream.ts";
import { startVendor, syntheticAt, type FakeVendor } from "../support/fake-vendor.ts";
import { tempDir } from "../support/temp.ts";

const HOUR = 3_600_000;
const KEY = "sk-synthetic-provider-key";
type Call = Pick<ProviderCall, "endpoint" | "search">;
const CHAT: Call = { endpoint: "/chat/completions" };

let dir: ReturnType<typeof tempDir>;
let file: string;
let keyFile: string;
let db: DatabaseSync;
let vendor: FakeVendor;
let upstream: FakeUpstream;
let here: ReturnType<typeof openAccounts>;

beforeEach(async () => {
  dir = tempDir();
  file = join(dir.path, "ting.db");
  keyFile = join(dir.path, "provider.key");
  db = openDatabase(file);
  vendor = await startVendor();
  upstream = await startUpstream();
  upstream.reply = json({});
  here = openAccounts(db, dir.path, vendor, [syntheticAt(vendor)]);
});
afterEach(async () => {
  await here.egress.close();
  await vendor.close();
  await upstream.close();
  db.close();
  dir.remove();
});

const identify = (target: ProviderTarget, call: Call = CHAT) => issuerIdentity(here.secrets, prepareCall(target, { ...call, signal: new AbortController().signal }));
/** Fails if there is no identity, so that two missing ones are never taken for equal ones. */
const known = (target: ProviderTarget, call?: Call) => {
  const identity = identify(target, call);
  assert.ok(identity, "there is an identity");
  assert.match(identity.credentialFingerprint, /^[0-9a-f]{64}$/);
  return identity;
};
const mark = (target: ProviderTarget, call?: Call) => known(target, call).credentialFingerprint;
const assertDistinct = (marks: string[]) => assert.equal(new Set(marks).size, marks.length);
let names = 0;
const add = (input: object = {}) => here.providers.create({ name: `provider-${++names}`, format: "openai-chat", baseUrl: "https://api.example.com/v1", apiKey: KEY, ...input });
/** The key file exists, although no provider has a credential. */
const makeKey = () => here.secrets.seal("x", "c");

test("the address in the identity is the one that a request goes to, with its path and query", async () => {
  const allowed = openAccounts(db, dir.path, { ...vendor, origin: upstream.origin });
  try {
    for (const path of ["", "/", "/v1", "/v1/", "/tenant-a/v1.0~x"]) {
      const { id } = allowed.providers.create({ name: `at ${path}`, format: "openai-chat", baseUrl: upstream.origin + path, apiKey: KEY });
      for (const call of [CHAT, { endpoint: "/messages", search: "?beta=true" }, { endpoint: "/v1internal:streamGenerateContent", search: "?alt=sse" }]) {
        const target = allowed.providers.target(id);
        const response = await callProvider(allowed.egress, target, { ...call, body: "{}", signal: AbortSignal.timeout(5_000) });
        await response.body.dump();
        const sent = upstream.requests.at(-1)!;
        assert.equal(sent.url, `${path.replace(/\/$/, "")}${call.endpoint}${call.search ?? ""}`, "the route is as before");
        assert.equal(known(target, call).endpointUrl, upstream.origin + sent.url);
      }
    }
  } finally {
    await allowed.egress.close();
  }
});

test("another path, query, endpoint, origin or provider is another issuer; the same one stays the same", () => {
  const { id } = add();
  const first = known(here.providers.target(id));
  assert.deepEqual(known(here.providers.target(id)), first);
  const marks = [first.credentialFingerprint, mark(here.providers.target(id), { ...CHAT, search: "?beta=true" }), mark(here.providers.target(id), { endpoint: "/responses" }), mark(here.providers.target(add().id))];
  here.providers.update(id, { baseUrl: "https://api.example.com/tenant-b/v1" });
  assert.equal(here.providers.target(id).apiKey, KEY, "a path change keeps the credential");
  marks.push(mark(here.providers.target(id)));
  here.providers.update(id, { baseUrl: "https://other.example.com/v1", apiKey: KEY });
  marks.push(mark(here.providers.target(id)));
  assertDistinct(marks);
  here.providers.update(id, { baseUrl: "https://api.example.com/v1", apiKey: KEY });
  assert.deepEqual(known(here.providers.target(id)), first);
  here.providers.update(id, { name: "renamed" });
  assert.deepEqual(known(here.providers.target(id)), first, "a name says nothing about the issuer");
});

test("a key that is replaced in place, or removed, is another credential", () => {
  const provider = add();
  const connection = provider.connections[0]!.id;
  const marks = [mark(here.providers.target(provider.id))];
  for (const apiKey of ["sk-synthetic-rotated", "null", null]) {
    here.providers.updateConnection(provider.id, connection, { apiKey });
    marks.push(mark(here.providers.target(provider.id)));
  }
  assertDistinct(marks);
});

test("round robin never joins two connections, even with the same key or without any", () => {
  makeKey();
  for (const apiKey of [KEY, null]) {
    const { id } = add({ apiKey });
    here.providers.addConnection(id, { name: "second", apiKey });
    const alone = [mark(here.providers.target(id)), mark(here.providers.target(id))];
    assert.equal(alone[0], alone[1], "without round robin it is always the first one");
    here.providers.update(id, { roundRobin: true });
    const marks = Array.from({ length: 4 }, () => mark(here.providers.target(id)));
    assert.deepEqual([marks[0], marks[1]], [marks[2], marks[3]]);
    assert.notEqual(marks[0], marks[1]);
    assert.equal(marks[0], alone[0]);
    const { connections } = here.providers.get(id);
    assert.deepEqual(connections.map((connection) => mark(here.providers.connectionTarget(id, connection.id))), marks.slice(0, 2), "a chosen connection is the same one");
  }
});

test("the identity covers the credential headers as they are sent", () => {
  const { id } = add({ format: "anthropic-messages" });
  const target = here.providers.target(id);
  const marks = [mark(target), mark({ ...target, bearerAuth: true })];
  // An account selector is no secret, but it decides whose account answers.
  for (const headers of [[{ name: "x-goog-api-key", mode: "override", value: "one" }], [{ name: "x-goog-api-key", mode: "override", value: "two" }], [{ name: "openai-organization", mode: "default", value: "two" }], [{ name: "a", mode: "override", value: "b,c" }], [{ name: "a", mode: "override", value: "b" }, { name: "c", mode: "override", value: "d" }]]) {
    here.providers.update(id, { headers });
    marks.push(mark(here.providers.target(id)));
  }
  assertDistinct(marks);
  here.providers.update(id, { headers: [{ name: "c", mode: "override", value: "d" }, { name: "a", mode: "override", value: "b" }] });
  assert.equal(mark(here.providers.target(id)), marks.at(-1), "their order means nothing");
});

test("a renewal keeps the identity of an account, and each new sign-in changes it, also of the same user", async () => {
  const adapter = syntheticAt(vendor);
  const app = { clientId: "synthetic-client", clientSecret: "synthetic-client-secret" };
  here.accounts.saveApp(adapter, app, "http://127.0.0.1:9175/oauth-callback");
  const { id } = signedIn(here.accounts, vendor, { adapter });
  const provider = here.accounts.createProvider(id, "Plan").id;
  const prepare = () => here.accounts.prepare(here.providers.target(provider));
  vendor.lifetime = 100 * 3600;
  const first = await prepare();
  here.clock.ahead = 2 * HOUR;
  const renewed = await prepare();
  assert.notEqual(renewed.apiKey, first.apiKey);
  assert.equal(renewed.account?.version, 2, "the version changes with every token, so it is of no use here");
  assert.deepEqual(known(renewed), known(first));
  await here.accounts.check(id);
  assert.deepEqual(known(await prepare()), known(first), "a renewal that was asked for is one as well");

  here.clock.ahead = 0;
  assert.equal(signedIn(here.accounts, vendor, { adapter }).id, id);
  const again = await prepare();
  assert.equal(again.apiKey, first.apiKey, "even the token can be the same");
  assert.notEqual(mark(again), mark(first));
  await here.accounts.disconnect(id);
  signedIn(here.accounts, vendor, { adapter });
  const back = await prepare();
  const other = signedIn(here.accounts, vendor, { adapter, subject: "user-2" });
  const second = here.accounts.createProvider(other.id, "Second").id;
  assertDistinct([mark(first), mark(again), mark(back), mark(await here.accounts.prepare(here.providers.target(second)))]);
});

test("after a restore, a new sign-in never gets the identity of an earlier one", async () => {
  const adapter = syntheticAt(vendor);
  const { id } = signedIn(here.accounts, vendor, { adapter });
  const provider = here.accounts.createProvider(id, "Plan").id;
  const prepare = async () => mark(await here.accounts.prepare(here.providers.target(provider)));
  const marks = [await prepare()];
  const backup = join(dir.path, "backup.db");
  await backupDatabase(file, backup);
  for (let i = 0; i < 2; i++) {
    signedIn(here.accounts, vendor, { adapter });
    marks.push(await prepare());
  }
  // A number that only counts, also "version", would now repeat one of these two.
  await restoreDatabase(backup, file, { acceptCredentialRollback: true });
  signedIn(here.accounts, vendor, { adapter });
  marks.push(await prepare());
  assertDistinct(marks);
});

test("an account whose sign-in is not known, or not ready, has no identity", async () => {
  const { id } = signedIn(here.accounts, vendor, { adapter: syntheticAt(vendor) });
  const provider = here.accounts.createProvider(id, "Plan").id;
  makeKey();
  assert.throws(() => identify(here.providers.target(provider)), { code: "account_not_ready" }, "the token is not there yet, so there is no call to identify");
  known(await here.accounts.prepare(here.providers.target(provider)));
  db.exec("UPDATE accounts SET generation = NULL");
  const target = await here.accounts.prepare(here.providers.target(provider));
  assert.equal(target.apiKey, "synthetic-access-first-user-1", "requests go on");
  assert.equal(identify(target), null);
});

/** The real adapters with accounts that need no renewal. Their addresses are real, so any request at all is an error. */
const signedInAt = (t: TestContext, vendors: readonly VendorAdapter[]) => {
  t.mock.method(Egress.prototype, "request", () => assert.fail("nothing may be sent"));
  const { accounts, providers } = openAccounts(db, dir.path, vendor, vendors);
  const prepare = vendors.map((adapter) => {
    const tokens = { accessToken: "token-1", refreshToken: null, expiresAt: Date.now() + 1_000 * HOUR, scopes: [...adapter.scope.split(" "), ...adapter.requiredScopes], subject: "user-1", identity: null };
    const { account } = accounts.store(adapter, { accountId: null, label: adapter.info.id, clientId: "synthetic-client", redirect: null }, tokens, () => undefined);
    const provider = accounts.createProvider(account.id, adapter.info.id).id;
    return () => accounts.prepare(providers.target(provider));
  });
  return { accounts, prepare };
};

test("a new token and what the server makes for each request are not part of a vendor's identity, whatever else is", async (t) => {
  const vendors = PRODUCTION_VENDORS.filter(({ inference }) => inference !== null);
  const { prepare: all } = signedInAt(t, vendors);
  for (const [index, prepare] of all.entries()) {
    const { id } = vendors[index]!.info;
    const [one, two] = [await prepare(), await prepare()];
    const names = Object.keys({ ...one.vendorHeaders, ...two.vendorHeaders });
    assert.deepEqual(names.filter((name) => one.vendorHeaders?.[name] !== two.vendorHeaders?.[name]), Object.keys(two.generatedHeaders ?? {}), `${id}: exactly what is made anew is marked as such`);
    const first = mark(one);
    const renewed = { ...two, apiKey: "token-2", account: { ...two.account!, version: 2 } };
    assert.equal(mark(renewed), first, id);
    const having = (extra: Record<string, string>) => mark({ ...renewed, vendorHeaders: { ...renewed.vendorHeaders, ...extra } });
    // Whoever sets one of these later, it is not the value any more that the server has made.
    const chosen = ["chatgpt-account-id", "x-request-id", "session_id", "x-claude-code-session-id"].flatMap((name) => [having({ [name]: "tenant-a" }), having({ [name]: "tenant-b" })]);
    assertDistinct([first, ...chosen]);
    assert.equal(having({ session_id: "tenant-a" }), having({ session_id: "tenant-a" }));
  }
});

test("a value that an operator has set counts, also under the name of a request ID", async (t) => {
  const copilot = PRODUCTION_VENDORS.find(({ info }) => info.id === "github-copilot")!;
  const { accounts, prepare: [prepare] } = signedInAt(t, [copilot]) as { accounts: Accounts; prepare: [() => Promise<ProviderTarget>] };
  const marks = [mark(await prepare())];
  for (const value of ["tenant-a", "tenant-b"]) {
    accounts.saveVendorHeaders(copilot, { headers: [...defaultVendorHeaders(copilot.info.id), { name: "X-Request-Id", value }] });
    const target = await prepare();
    assert.deepEqual([target.vendorHeaders?.["x-request-id"], target.generatedHeaders], [value, undefined]);
    marks.push(mark(target));
    assert.equal(mark(await prepare()), marks.at(-1));
  }
  accounts.saveVendorHeaders(copilot, { reset: true });
  assertDistinct(marks);
  assert.equal(mark(await prepare()), marks[0]);
});

/** What a request brings to the provider, in its order, without the framing of the connection. */
const wire = () => Object.entries(upstream.requests.at(-1)!.headers).filter(([name]) => !["host", "connection", "content-length"].includes(name));
/** Sends a prepared call, and says what has arrived and who was to answer. */
const send = async (egress: Egress, target: ProviderTarget, call: Partial<ProviderCall>) => {
  const prepared = prepareCall(target, { ...CHAT, signal: AbortSignal.timeout(5_000), ...call });
  const identity = issuerIdentity(here.secrets, prepared)!;
  await (await sendCall(egress, prepared)).body.dump();
  const sent = wire();
  assert.deepEqual(sent, Object.entries(prepared.request.headers), "what is identified is what is sent");
  await (await callProvider(egress, target, { ...CHAT, signal: AbortSignal.timeout(5_000), ...call })).body.dump();
  assert.deepEqual(wire(), sent, "callProvider() sends the same");
  return { mark: identity.credentialFingerprint, headers: Object.fromEntries(sent) };
};
const withLoopback = async (run: (allowed: ReturnType<typeof openAccounts>) => Promise<void>) => {
  const allowed = openAccounts(db, dir.path, { ...vendor, origin: upstream.origin });
  try {
    await run(allowed);
  } finally {
    await allowed.egress.close();
  }
};

test("a client's header counts as far as it is sent: it replaces a managed default, but no override", () => withLoopback(async ({ providers, egress }) => {
  const beta = async (mode: "default" | "override", client?: Record<string, string>) => {
    const target = { ...providers.target(id), headers: [{ name: "openai-beta", mode, value: "tenant=managed" }] };
    const { mark: made, headers } = await send(egress, target, { body: "{}", client });
    return [headers["openai-beta"], made] as const;
  };
  const { id } = providers.create({ name: "p", format: "openai-chat", baseUrl: `${upstream.origin}/v1`, apiKey: KEY });
  const [own, one, two] = [await beta("default"), await beta("default", { "openai-beta": "tenant=one" }), await beta("default", { "openai-beta": "tenant=two" })];
  assert.deepEqual([own[0], one[0], two[0]], ["tenant=managed", "tenant=one", "tenant=two"]);
  assertDistinct([own[1], one[1], two[1]]);
  // The value that is sent decides, not who has claimed what.
  assert.deepEqual(await beta("default", { "openai-beta": "tenant=managed" }), own);
  assert.deepEqual(await beta("override", { "openai-beta": "tenant=one" }), own);
  assert.deepEqual(await beta("default", { "openai-organization": "org-client", authorization: "Bearer tr_client", "x-request-id": "r" }), own, "what does not travel on does not count");
}));

test("betas of a client that are joined with those of the vendor count in the form that is sent", () => withLoopback(async ({ egress }) => {
  makeKey();
  const target: ProviderTarget = {
    id: "p", format: "anthropic-messages", baseUrl: parseUpstreamUrl(`${upstream.origin}/v1`), apiKey: "token-1", bearerAuth: true, headers: [],
    vendorHeaders: { "anthropic-beta": "synthetic-1,synthetic-2" }, account: { id: "a", version: 1, vendor: "v", generation: "g" },
  };
  const beta = async (value?: string, apiKey = "token-1") => {
    const { mark: made, headers } = await send(egress, { ...target, apiKey }, { body: "{}", stream: true, client: value === undefined ? undefined : { "anthropic-beta": value } });
    assert.equal(headers.authorization, `Bearer ${apiKey}`);
    return [headers["anthropic-beta"], made] as const;
  };
  const [own, joined, other] = [await beta(), await beta("synthetic-2, tenant-a"), await beta("tenant-b")];
  assert.deepEqual([own[0], joined[0], other[0]], ["synthetic-1,synthetic-2", "synthetic-1,synthetic-2,tenant-a", "synthetic-1,synthetic-2,tenant-b"]);
  assertDistinct([own[1], joined[1], other[1]]);
  assert.deepEqual(await beta("tenant-a"), joined, "another claim with the same result");
  assert.deepEqual(await beta("synthetic-1"), own);
  assert.deepEqual(await beta("tenant-a", "token-2"), joined, "a renewal changes nothing");
}));

test("the kind of the request counts too, as it is sent", () => withLoopback(async ({ providers, egress }) => {
  const { id } = providers.create({ name: "p", format: "openai-chat", baseUrl: `${upstream.origin}/v1`, apiKey: KEY });
  const kinds = [await send(egress, providers.target(id), {}), await send(egress, providers.target(id), { body: "{}" }), await send(egress, providers.target(id), { body: "{}", stream: true })];
  assert.deepEqual(kinds.map(({ headers }) => [headers.accept, headers["content-type"]]), [["application/json", undefined], ["application/json", "application/json"], ["text/event-stream", "application/json"]]);
  assertDistinct(kinds.map((kind) => kind.mark));
}));

test("nothing can change a call between its identity and the moment it is sent", () => withLoopback(async ({ providers, egress }) => {
  const { id } = providers.create({ name: "p", format: "openai-chat", baseUrl: `${upstream.origin}/v1`, apiKey: KEY });
  const client = { "openai-beta": "tenant=one" };
  const target = { ...providers.target(id), headers: [{ name: "x-team", mode: "override" as const, value: "one" }] };
  const prepared = prepareCall(target, { ...CHAT, body: "{}", client, signal: AbortSignal.timeout(5_000) });
  const before = issuerIdentity(here.secrets, prepared);
  client["openai-beta"] = "tenant=two";
  target.headers[0]!.value = "two";
  target.apiKey = "sk-synthetic-other";
  target.id = "other";
  target.baseUrl.href = `${upstream.origin}/v2`;
  assert.throws(() => ((prepared.request.headers as Record<string, string>)["x-team"] = "two"), TypeError);
  assert.throws(() => ((prepared.headers[0] as { value: string }).value = "two"), TypeError);
  assert.deepEqual(issuerIdentity(here.secrets, prepared), before);
  await (await sendCall(egress, prepared)).body.dump();
  const { url, headers } = upstream.requests.at(-1)!;
  assert.deepEqual([url, headers["openai-beta"], headers["x-team"], headers.authorization], ["/v1/chat/completions", "tenant=one", "one", `Bearer ${KEY}`]);
}));

test("without a usable key file there is no identity, and none is made for it", () => {
  const { id } = add({ apiKey: null });
  const target = here.providers.target(id);
  assert.equal(identify(target), null);
  assert.deepEqual(readdirSync(dir.path).filter((name) => name.startsWith("provider")), []);

  makeKey();
  const first = mark(target);
  const away = join(dir.path, "away.key");
  copyFileSync(keyFile, away);
  chmodSync(keyFile, 0o640);
  assert.equal(identify(target), null, "others can read it");
  rmSync(keyFile);
  writeFileSync(keyFile, "short\n", { mode: 0o600 });
  assert.equal(identify(target), null, "damaged");
  rmSync(keyFile);
  assert.equal(identify(target), null, "lost");
  assert.equal(existsSync(keyFile), false);
  makeKey();
  assert.notEqual(mark(target), first, "nothing matches under another key");
  renameSync(away, keyFile);
  assert.equal(mark(target), first);
});

test("the identity and its key do not reveal the credential or the key file", () => {
  const provider = add({ headers: [{ name: "x-team-token", mode: "override", value: "synthetic-header-secret" }] });
  const text = JSON.stringify(known(here.providers.target(provider.id)));
  for (const secret of [KEY, "synthetic-header-secret"]) assert.equal(text.includes(secret), false);
  const secrets = new SecretStore(db, keyFile);
  const stored = Buffer.from(readFileSync(keyFile, "utf8").trim().split(":")[1]!, "base64url");
  const [one, two] = [secrets.deriveKey("one")!, secrets.deriveKey("two")!];
  assert.deepEqual([one.length, two.length], [32, 32]);
  assert.deepEqual(secrets.deriveKey("one"), one);
  assertDistinct([one, two, stored].map((key) => key.toString("hex")));
  assert.equal(JSON.stringify([provider, here.accounts.list()]).includes("generation"), false);
});
