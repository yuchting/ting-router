// Refresh Models: what the vendor lists for one account becomes selectable, and nothing that exists is changed.
import assert from "node:assert/strict";
import type http from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { googleAiUltra, openaiCodex } from "../../server/accounts/providers.ts";
import type { VendorAdapter } from "../../server/accounts/vendor.ts";
import { refreshModels } from "../../server/accounts/refresh-models.ts";
import { assertAccountContent, assertRoutingContent } from "../../server/content.ts";
import { openDatabase } from "../../server/database.ts";
import { AppError } from "../../server/errors.ts";
import { GOOGLE_ULTRA_MODELS } from "../../server/inference/google-interactions.ts";
import { Providers } from "../../server/providers.ts";
import { SecretStore } from "../../server/secret-store.ts";
import type { Account } from "../../shared/account-types.ts";
import { PROVIDER_LIMITS } from "../../shared/provider-types.ts";
import { openAccounts, signedIn } from "../support/accounts.ts";
import { json, sse, TOOL_ANSWER } from "../support/fake-upstream.ts";
import { startVendor, syntheticAt, type FakeVendor, type VendorRequest } from "../support/fake-vendor.ts";
import { Client, startTing, type TestInstance } from "../support/ting.ts";

const LIST = "/backend-api/codex/models";
const ANSWER = "/backend-api/codex/responses";
/** Punctuation as a vendor could choose it. None of it may be changed on the way back to the vendor. */
const IDS = ["gpt5-6", "gpt-5.6", "gpt5_6-Codex"];

let vendor: FakeVendor;
let ting: TestInstance;
let admin: Client;
let codex: VendorAdapter;
let first: Account;
let second: Account;
let store: ReturnType<typeof openAccounts>;
let models: string[];

beforeEach(async () => {
  vendor = await startVendor();
  models = [...IDS];
  codex = openaiCodex({ issuer: vendor.origin, api: `${vendor.origin}/backend-api/codex` });
  const ultra = googleAiUltra({ authOrigin: vendor.origin, tokenOrigin: vendor.origin, apiOrigin: vendor.origin });
  const adapters = [codex, ultra, syntheticAt(vendor, { inference: null })];
  ting = await startTing({ privateUpstreams: new Set([vendor.origin]), vendors: adapters });
  admin = new Client(ting.origin);
  await admin.login();
  store = openAccounts(ting.db, ting.dataDir, vendor, adapters);
  first = signedIn(store.accounts, vendor, { adapter: codex, label: "Work", subject: "user-1" });
  second = signedIn(store.accounts, vendor, { adapter: codex, label: "Private", subject: "user-2" });
  vendor.api = (res, request) => (request.path === LIST ? list(...models)(res) : sse(TOOL_ANSWER["openai-responses"].events)(res, request as never));
});
afterEach(async () => {
  await store.egress.close();
  await ting.stop();
  await vendor.close();
});

const list = (...ids: unknown[]) => (res: http.ServerResponse) => void json({ models: ids.map((slug) => ({ slug, visibility: "list" })) })(res, null as never);
const refresh = (account: Account, client = admin) => client.send("POST", `/api/accounts/${account.id}/models`, {});
const selectable = async (): Promise<any[]> => (await admin.send("GET", "/api/combos")).json.models;
const aliases = async () => (await selectable()).map(({ alias }) => alias as string).sort();
const tag = ({ id }: Account) => id.slice(0, 8);
/** Everything that a refresh could damage. */
const stored = () => JSON.stringify(["providers", "provider_models", "provider_accounts", "combos", "combo_candidates"].map((table) => ting.db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all().map((row) => Object.values(row).map(String))));
const tokenOf = ({ headers }: VendorRequest) => headers.authorization;
const TOKENS = { first: "Bearer synthetic-access-first-user-1", second: "Bearer synthetic-access-first-user-2" };

test("two accounts of one vendor: refresh, pick both for a Combo, and keep every name, ID, binding and the order", async () => {
  for (const path of ["accounts", "providers", "combos", "quota"]) await admin.send("GET", `/api/${path}`);
  assert.equal(vendor.requests.length, 0, "looking at the console asks no vendor");

  const answer = await refresh(first);
  assert.equal(answer.status, 200);
  assert.deepEqual([answer.json.outcome, answer.json.builtIn, answer.json.found, answer.json.added], ["complete", false, 3, 3]);
  assert.doesNotMatch(answer.text, /synthetic-access|synthetic-refresh/);
  assert.deepEqual(await aliases(), IDS.map((id) => `codex/${id}`).sort());
  assert.deepEqual(answer.json.provider.models.map(({ upstreamModel }: any) => upstreamModel).sort(), [...IDS].sort(), "the vendor's own spelling is stored");

  assert.equal((await refresh(second)).json.added, 3);
  const all = await selectable();
  const find = (alias: string) => all.find((model) => model.alias === alias);
  const mine = find("codex/gpt5-6");
  const other = find(`codex/gpt5-6@${tag(second)}`);
  assert.deepEqual([mine.account, other.account], ["Work", "Private"], "the editor can tell the accounts apart");
  assert.notEqual(mine.provider, other.provider);

  const combo = (await admin.send("POST", "/api/combos", { alias: "best", candidates: [other.id, mine.id] })).json.combo;
  const before = stored();
  models.reverse();
  for (const account of [second, first, second]) assert.deepEqual((await refresh(account)).json.added, 0);
  assert.equal(stored(), before, "a repeated refresh changes nothing at all");
  assert.equal(all.length, 6);

  // Direct names stay with their account. The Combo tries them in its own order.
  const { secret } = (await admin.send("POST", "/api/keys", { name: "client" })).json;
  const ask = async (model: string) => {
    vendor.requests.length = 0;
    const response = await fetch(`${ting.origin}/v1/responses`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}` }, body: JSON.stringify({ model, input: "hi" }) });
    assert.equal(response.status, 200, await response.text());
    return vendor.to(ANSWER).map((request) => [tokenOf(request), request.body.model]);
  };
  for (let i = 0; i < 3; i++) assert.deepEqual(await ask("codex/gpt5-6"), [[TOKENS.first, "gpt5-6"]], "nothing is balanced");
  assert.deepEqual(await ask(other.alias), [[TOKENS.second, "gpt5-6"]]);
  assert.deepEqual(await ask("best"), [[TOKENS.second, "gpt5-6"]]);
  vendor.api = (res, request) => (tokenOf(request) === TOKENS.second ? void res.writeHead(503).end() : sse(TOOL_ANSWER["openai-responses"].events)(res, request as never));
  assert.deepEqual(await ask("best"), [[TOKENS.second, "gpt5-6"], [TOKENS.first, "gpt5-6"]], "fallback in the stored order");
  assert.deepEqual((await admin.send("GET", "/api/combos")).json.combos[0].candidates.map(({ modelId }: any) => modelId), combo.candidates.map(({ modelId }: any) => modelId));
  assertRoutingContent(ting.db);
  assertAccountContent(ting.db);
});

test("a failed, empty, partial or unsupported answer removes nothing and creates no provider", async () => {
  await refresh(first);
  const [model] = await selectable();
  await admin.send("POST", "/api/combos", { alias: "best", candidates: [model.id] });
  const before = stored();
  const answers: [string, string, FakeVendor["api"]][] = [
    ["failed", "status 500", (res) => res.writeHead(500).end()],
    ["failed", "refused", (res) => res.writeHead(401).end()],
    ["failed", "connection", (res) => res.destroy()],
    ["failed", "redirect", (res) => res.writeHead(302, { location: `${vendor.origin}/elsewhere` }).end()],
    ["complete", "empty list", list()],
    ["unsupported", "no list", (res) => res.writeHead(404).end()],
    ["unsupported", "another body", (res, request) => json({ status: "ok" })(res, request as never)],
  ];
  for (const [outcome, name, api] of answers) {
    vendor.api = api;
    for (const account of [first, second]) {
      const { status, json: result } = await refresh(account);
      assert.deepEqual([status, result.outcome, result.added], [200, outcome, 0], name);
      assert.notEqual(result.message, null, name);
    }
    assert.equal(stored(), before, name);
  }
  assert.equal(vendor.to("/elsewhere").length, 0);
  // Only what was understood is added, and models that are missing now stay.
  vendor.api = list("gpt-new", "bad\u202eid", null);
  const partial = (await refresh(first)).json;
  assert.deepEqual([partial.outcome, partial.found, partial.added], ["partial", 1, 1]);
  assert.deepEqual(await aliases(), [...IDS, "gpt-new"].map((id) => `codex/${id}`).sort());
  assert.deepEqual((await admin.send("GET", "/api/combos")).json.combos[0].candidates[0], { modelId: model.id, alias: model.alias, provider: model.provider, format: model.format, state: "available" });
});

test("names that are taken keep their owner, and chosen names are kept", async () => {
  const providers = new Providers(ting.db, new SecretStore(ting.db, join(ting.dataDir, "provider.key")), new Set([vendor.origin]));
  const custom = providers.create({ name: "codex", format: "openai-chat", baseUrl: `${vendor.origin}/v1` });
  providers.setModels(custom.id, [{ upstreamModel: "x", alias: "codex/gpt5-6" }]);
  const x = (await selectable())[0];
  await admin.send("POST", "/api/combos", { alias: "codex/gpt-5.6", candidates: [x.id] });
  // Made by hand before: a provider for the account, with a name that somebody chose.
  const { provider } = (await admin.send("POST", `/api/accounts/${first.id}/provider`, { name: "By hand" })).json;
  await admin.send("PUT", `/api/providers/${provider.id}/models`, { models: [{ upstreamModel: "gpt5_6-Codex", alias: "favorite" }] });
  const favorite = (await selectable()).find(({ alias }) => alias === "favorite");

  models = [...IDS, "two words", "two-words"];
  const result = (await refresh(first)).json;
  assert.deepEqual([result.added, result.provider.id], [4, provider.id], "the provider of the account is used");
  assert.deepEqual(result.provider.models.map(({ alias, upstreamModel }: any) => ({ alias, upstreamModel })), [
    { alias: `codex/gpt-5.6@${tag(first)}`, upstreamModel: "gpt-5.6" }, { alias: `codex/gpt5-6@${tag(first)}`, upstreamModel: "gpt5-6" }, { alias: "codex/two-words", upstreamModel: "two-words" },
    { alias: `codex/two-words@${tag(first)}`, upstreamModel: "two words" }, { alias: "favorite", upstreamModel: "gpt5_6-Codex" },
  ]);
  assert.equal((await selectable()).find(({ alias }) => alias === "favorite").id, favorite.id);
  assert.equal(providers.get(custom.id).models[0]!.alias, "codex/gpt5-6");
  assertRoutingContent(ting.db);
});

test("what changes while the vendor answers decides: a disconnected account, a deleted provider, an ended session", async () => {
  let release = () => {};
  /** Lets the vendor answer only after something else has happened. */
  const during = async (account: Account, action: () => unknown, client = admin) => {
    const asked = Promise.withResolvers<void>();
    const gate = new Promise<void>((resolve) => (release = resolve));
    vendor.api = async (res) => {
      asked.resolve();
      await gate;
      list(...models)(res);
    };
    const answer = refresh(account, client);
    await asked.promise;
    await action();
    release();
    return answer;
  };
  let empty = stored();
  const disconnected = await during(first, () => admin.send("POST", `/api/accounts/${first.id}/disconnect`, {}));
  assert.deepEqual([disconnected.status, disconnected.json.error.code], [503, "account_authentication_required"]);
  assert.equal(stored(), empty);
  const renewed = await during(second, () => ting.db.prepare("UPDATE accounts SET version = version + 1 WHERE id = ?").run(second.id));
  assert.deepEqual([renewed.status, renewed.json.error.code], [409, "account_changed"], "the list was read with another sign-in");
  assert.deepEqual(JSON.parse(stored())[0], []);
  const removed = await during(second, async () => {
    const { provider } = (await admin.send("POST", `/api/accounts/${second.id}/provider`, { name: "Meanwhile" })).json;
    assert.ok(provider.id);
  });
  assert.deepEqual([removed.json.added, removed.json.provider.name], [3, "Meanwhile"], "a provider that appeared is used, not doubled");
  assert.equal(ting.db.prepare("SELECT count(*) AS n FROM providers").get()!.n, 1);
  models = ["late"];
  const deleted = await during(second, () => admin.send("DELETE", `/api/providers/${removed.json.provider.id}`));
  assert.deepEqual([deleted.status, deleted.json.error.code], [409, "provider_changed"], "a deleted provider does not come back");
  assert.equal(ting.db.prepare("SELECT count(*) AS n FROM providers").get()!.n, 0);

  empty = stored();
  const other = new Client(ting.origin);
  await other.login();
  const ended = await during(second, () => other.send("POST", "/api/logout", {}), other);
  assert.equal(ended.status, 401);
  assert.equal(stored(), empty);

  // Two at once: one provider, each model once.
  models = [...IDS];
  vendor.api = list(...models);
  const both = await Promise.all([refresh(second), refresh(second)]);
  assert.deepEqual(both.map(({ status }) => status), [200, 200]);
  assert.equal(both.reduce((sum, { json: result }) => sum + result.added, 0), 3);
  assert.equal(ting.db.prepare("SELECT count(*) AS n FROM providers").get()!.n, 1);
});

test("limits, protection and accounts that cannot be used", async () => {
  const anonymous = new Client(ting.origin);
  const recovery = new Client(`${ting.origin}/setup`);
  await recovery.login();
  assert.equal((await refresh(first, anonymous)).status, 401);
  assert.equal((await refresh(first, recovery)).status, 404);
  assert.equal((await admin.send("POST", `/api/accounts/${first.id}/models`, {}, { origin: "https://evil.example" })).status, 403);
  assert.equal((await admin.send("POST", "/api/accounts/00000000-0000-4000-8000-000000000000/models", {})).status, 404);
  const synthetic = signedIn(store.accounts, vendor, { adapter: syntheticAt(vendor, { inference: null }), label: "No models", subject: "s" });
  assert.equal((await refresh(synthetic)).json.error.code, "account_unsupported");
  await admin.send("POST", `/api/accounts/${second.id}/disconnect`, {});
  assert.equal((await refresh(second)).json.error.code, "account_authentication_required");
  assert.equal(vendor.requests.filter(({ path }) => path === LIST).length, 0);

  const insert = ting.db.prepare("INSERT INTO providers (id, name, enabled, format, base_url, secret, headers, created_at, updated_at) VALUES (?, ?, 1, 'openai-chat', 'https://api.example.com/v1', NULL, NULL, 1, 1)");
  ting.db.exec("BEGIN");
  for (let i = 0; i < PROVIDER_LIMITS.providers; i++) insert.run(`p${i}`, i === 0 ? "Work" : `Provider ${i}`);
  ting.db.exec("COMMIT");
  const before = stored();
  assert.equal((await refresh(first)).json.error.code, "too_many_providers");
  assert.equal(stored(), before);
  ting.db.exec("DELETE FROM providers WHERE id = 'p1'");
  const made = (await refresh(first)).json.provider;
  assert.equal(made.name, `Work (${tag(first)})`, "the name of the account was taken");

  // One place is left for a provider that is almost full.
  const fill = ting.db.prepare("INSERT INTO provider_models (id, alias, provider_id, upstream_model, created_at) VALUES (?, ?, ?, ?, 1)");
  ting.db.exec("BEGIN");
  for (let i = made.models.length; i < PROVIDER_LIMITS.models - 1; i++) fill.run(crypto.randomUUID(), `filler-${i}`, made.id, `filler-${i}`);
  ting.db.exec("COMMIT");
  models = [...IDS, "new-a", "new-b"];
  const full = (await refresh(first)).json;
  assert.deepEqual([full.outcome, full.added, full.provider.models.length], ["partial", 1, PROVIDER_LIMITS.models]);
  assert.match(full.message, /limit/);
});

test("a built-in list is named as such, because the vendor was not asked", async () => {
  const adapter = googleAiUltra({ authOrigin: vendor.origin, tokenOrigin: vendor.origin, apiOrigin: vendor.origin });
  const ultra = signedIn(store.accounts, vendor, { adapter, label: "Ultra", subject: "g" });
  const result = (await refresh(ultra)).json;
  assert.deepEqual([result.outcome, result.builtIn, result.added], ["complete", true, GOOGLE_ULTRA_MODELS.length]);
  assert.match(result.message, /built-in/);
  assert.equal(vendor.requests.length, 0);
  assert.equal((await aliases()).includes("google-ai-ultra/gemini-4-neon"), true);
});

test("the session, the account and its provider are judged again under the write lock, and a canceled refresh stores nothing", async () => {
  const provider = (await refresh(first)).json.provider;
  const empty = stored();
  const version = Number(ting.db.prepare("SELECT version FROM accounts WHERE id = ?").get(first.id)!.version);
  const other = openDatabase(join(ting.dataDir, "ting.db"));
  other.exec("PRAGMA busy_timeout = 0");
  try {
    // The check runs inside the transaction: nobody else can write between it and the new models.
    let checks = 0;
    const ended = () => {
      checks += 1;
      assert.throws(() => other.exec("BEGIN IMMEDIATE"), /locked/);
      throw new AppError(401, "unauthenticated", "Sign in to continue.");
    };
    for (const [account, id] of [[first, provider.id], [second, null]] as const) assert.throws(() => store.accounts.addModels(account.id, version, id, ["late"], ended), { code: "unauthenticated" });
    assert.deepEqual([checks, stored()], [2, empty], "neither models nor a provider are left");
  } finally {
    other.close();
  }

  // The whole refresh, with a session that ends after the vendor has answered, and with an admin who has left by then.
  const services = { accounts: store.accounts, egress: store.egress };
  models = [...IDS, "late"];
  const inTransaction: boolean[] = [];
  const recheck = () => {
    inTransaction.push(ting.db.isTransaction);
    throw new AppError(401, "unauthenticated", "Sign in to continue.");
  };
  await assert.rejects(refreshModels(services, first.id, new AbortController().signal, recheck), { code: "unauthenticated" });
  assert.deepEqual(inTransaction, [true]);
  // The vendor's answer has arrived completely, and only the last check notices that the admin has left.
  const canceled = new AbortController();
  await assert.rejects(refreshModels(services, first.id, canceled.signal, () => canceled.abort()), { code: "refresh_canceled" });
  const early = await refreshModels(services, second.id, canceled.signal, () => undefined);
  assert.deepEqual([early.outcome, early.added, early.provider], ["failed", 0, null]);
  assert.equal(stored(), empty);
  assert.equal((await refreshModels(services, first.id, new AbortController().signal, () => undefined)).added, 1);
});

test("an account with several providers: the oldest enabled one gets new models, and a disabled one is never enabled, bypassed or replaced", async () => {
  const make = async (name: string) => (await admin.send("POST", `/api/accounts/${first.id}/provider`, { name })).json.provider;
  const [oldest, middle, newest] = [await make("Oldest"), await make("Middle"), await make("Newest")];
  // The three can have been created in the same millisecond.
  for (const [at, { id }] of [oldest, middle, newest].entries()) ting.db.prepare("UPDATE providers SET created_at = ? WHERE id = ?").run(at + 1, id);
  const enable = (id: string, enabled: boolean) => admin.send("PATCH", `/api/providers/${id}`, { enabled });
  const where = () => Object.fromEntries(ting.db.prepare("SELECT m.upstream_model, p.name FROM provider_models m JOIN providers p ON p.id = m.provider_id").all().map((row) => [String(row.upstream_model), String(row.name)]));
  const enabled = () => ting.db.prepare("SELECT name FROM providers WHERE enabled = 1 ORDER BY name").all().map(({ name }) => String(name));
  const { secret } = (await admin.send("POST", "/api/keys", { name: "client" })).json;
  const served = async () => (await admin.send("GET", "/v1/models", undefined, { authorization: `Bearer ${secret}` })).json.data.map(({ id }: any) => id).sort();

  models = ["one"];
  assert.deepEqual([(await refresh(first)).json.provider.id, where()], [oldest.id, { one: "Oldest" }]);
  await enable(oldest.id, false);
  models = ["one", "two"];
  const second_ = (await refresh(first)).json;
  assert.deepEqual([second_.provider.id, second_.added, second_.unserved], [middle.id, 1, 1]);
  assert.match(second_.message, /1 .*disabled/);
  assert.deepEqual(where(), { one: "Oldest", two: "Middle" }, "a model of the disabled provider gets no way around it");
  assert.deepEqual([enabled(), await served()], [["Middle", "Newest"], ["codex/two"]]);

  // All disabled: the oldest is used, stays disabled, and nothing of it is served.
  await enable(middle.id, false);
  await enable(newest.id, false);
  models = ["one", "two", "three"];
  const none = (await refresh(first)).json;
  assert.deepEqual([none.provider.id, none.provider.enabled, none.added, none.unserved], [oldest.id, false, 1, 3]);
  assert.deepEqual([where().three, enabled(), await served()], ["Oldest", [], []]);
  assert.equal((await selectable()).filter((model) => model.enabled).length, 0, "stored mappings, but no eligible candidates");

  // The provider is chosen when the refresh begins. Disabling it meanwhile leads to no other one.
  await enable(middle.id, true);
  await enable(newest.id, true);
  models = ["four"];
  vendor.api = (res) => {
    ting.db.prepare("UPDATE providers SET enabled = 0 WHERE id = ?").run(middle.id);
    list(...models)(res);
  };
  const meanwhile = (await refresh(first)).json;
  assert.deepEqual([meanwhile.provider.id, meanwhile.provider.enabled, meanwhile.unserved, where().four], [middle.id, false, 1, "Middle"]);
  assert.deepEqual(enabled(), ["Newest"]);
  // Nor does a provider that was moved away while the vendor answered.
  await enable(middle.id, true);
  models = ["five"];
  vendor.api = (res) => {
    ting.db.prepare("UPDATE provider_accounts SET account_id = ? WHERE provider_id = ?").run(second.id, middle.id);
    list(...models)(res);
  };
  assert.equal((await refresh(first)).json.error.code, "provider_changed");
  assert.equal(where().five, undefined);
  assertRoutingContent(ting.db);
  assertAccountContent(ting.db);
});
