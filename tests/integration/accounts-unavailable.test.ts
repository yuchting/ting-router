// The server as it is released, without any adapter, but with everything that an
// adapter of a development version could have left in the database.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { startSocksProxy, type TunnelProxy } from "../support/egress-fixtures.ts";
import { json, startUpstream, TOOL_ANSWER, type FakeUpstream } from "../support/fake-upstream.ts";
import { minimal, PROTOCOLS, ROUTES } from "../support/inference.ts";
import { addStaleAccounts, STALE, STALE_TOKENS } from "../support/stale-accounts.ts";
import { Client, startTing, type TestInstance } from "../support/ting.ts";
import type { Protocol } from "../../shared/provider-types.ts";

let proxy: TunnelProxy;
let upstream: FakeUpstream;
let ting: TestInstance;
let admin: Client;
let secret: string;
let keyModel: string;

beforeEach(async () => {
  proxy = await startSocksProxy();
  upstream = await startUpstream();
  upstream.reply = json(TOOL_ANSWER["openai-chat"].body);
  ting = await startTing({ privateUpstreams: new Set([upstream.origin]), vendors: [] });
  addStaleAccounts(ting.db, ting.dataDir);
  ting.publicUrl.set("https://example.com/ting");
  // Through the TLS listener, as a remote browser and remote clients arrive.
  admin = new Client(`${ting.tlsOrigin}/ting`, "https://example.com", { "x-forwarded-proto": "https" });
  assert.equal((await admin.login()).status, 200);
  ({ secret } = (await admin.send("POST", "/api/keys", { name: "client" })).json);
  // Everything that leaves the server passes this proxy and is recorded there.
  assert.equal((await admin.send("PUT", "/api/egress", { enabled: true, proxyUrl: proxy.url, testUrl: upstream.origin })).status, 200);
  const { id } = (await admin.send("POST", "/api/providers", { name: "Key", format: "openai-chat", baseUrl: `${upstream.origin}/v1`, apiKey: "sk-synthetic" })).json.provider;
  await admin.send("PUT", `/api/providers/${id}/models`, { models: [{ upstreamModel: "other", alias: "key-model" }] });
  keyModel = (await admin.send("GET", "/api/combos")).json.models.find(({ alias }: any) => alias === "key-model").id;
});
afterEach(async () => {
  await ting.stop();
  await proxy.close();
  await upstream.close();
});

const ask = (protocol: Protocol, model: string) =>
  admin.send("POST", ROUTES[protocol], minimal(protocol, protocol, { model }), { authorization: `Bearer ${secret}`, ...(protocol === "anthropic-messages" ? { "anthropic-version": "2023-06-01" } : {}) });
const listed = async (headers = {}) => (await admin.send("GET", "/v1/models", undefined, { authorization: `Bearer ${secret}`, ...headers })).json.data.map(({ id }: any) => id);
const row = (id: string) => ({ ...ting.db.prepare("SELECT * FROM accounts WHERE id = ?").get(id) });

test("a signed-in admin is offered no sign-in, and cannot begin, finish or register one", async () => {
  const { json: state } = await admin.send("GET", "/api/accounts");
  assert.deepEqual(state.vendors.map(({ id, signIn }: any) => [id, signIn]), [["chatgpt", null], ["github-copilot", null], ["claude", null], ["google-ai", null], ["xai", null]]);
  const plan = state.vendors[0];
  assert.match(plan.summary, /^Not available\./);
  assert.ok(plan.capabilities.every(({ state }: any) => state === "unavailable"));
  for (const vendor of ["chatgpt", "synthetic", "claude"]) {
    for (const flow of ["callback", "paste", "device"]) {
      for (const target of [{ label: "x" }, { accountId: STALE.fresh }]) {
        const { status, json } = await admin.send("POST", "/api/accounts/authorizations", { vendor, flow, confirmed: true, ...target });
        assert.deepEqual([status, json.error.code], [422, "unsupported_vendor"]);
      }
    }
    assert.equal((await admin.send("PUT", `/api/accounts/apps/${vendor}`, { clientId: "a" })).json.error.code, "unsupported_vendor");
  }
  assert.equal((await admin.send("POST", "/api/accounts/authorizations/callback", { response: "code=a&state=b" })).status, 409);
  assert.equal((await admin.send("GET", "/oauth-callback?code=a&state=b")).status, 404);
  assert.equal(existsSync(join(ting.dataDir, "host-id")), false);
  assert.equal(proxy.connections, 0);
});

test("accounts that are still stored are neither checked, renewed, asked for a quota, nor used for a provider", async () => {
  const before = [row(STALE.fresh), row(STALE.ended)];
  for (const id of Object.values(STALE)) {
    for (const [action, body] of [["check", {}], ["provider", { name: "New" }]] as const) {
      const { status, json } = await admin.send("POST", `/api/accounts/${id}/${action}`, body);
      assert.deepEqual([status, json.error.code], [503, "account_unsupported"], action);
    }
    const { report } = (await admin.send("POST", `/api/quota/${id}/refresh`, {})).json;
    assert.deepEqual([report.state, report.items, report.readAt], ["unsupported", [], null]);
    assert.match(report.message, /nothing is known about its quota/);
  }
  assert.equal((await admin.send("GET", "/api/quota")).json.supported, false);
  for (const provider of ["p-plan", "p-other"]) {
    for (const [action, body] of [["discover", {}], ["test", { upstreamModel: "real-model", acceptCost: true }]] as const) {
      const { status, json } = await admin.send("POST", `/api/providers/${provider}/${action}`, body);
      assert.deepEqual([status, json.error.code], [503, "account_unsupported"], action);
    }
    // Neither a new model nor a new name.
    for (const models of [[{ upstreamModel: "real-model" }, { upstreamModel: "new" }], [{ upstreamModel: "real-model", alias: "renamed" }]]) {
      assert.equal((await admin.send("PUT", `/api/providers/${provider}/models`, { models })).json.error.code, "account_unavailable");
    }
  }
  assert.deepEqual([row(STALE.fresh), row(STALE.ended)], before, "nothing was marked, renewed or lost");
  const { accounts } = (await admin.send("GET", "/api/accounts")).json;
  assert.deepEqual(accounts.map(({ status, signedIn }: any) => [status, signedIn]), [["unsupported", true], ["unsupported", true]]);
  assert.equal(proxy.connections, 0);
});

test("with a valid key over TLS, their models are not listed or served, directly or through a Combo; API keys still work", async () => {
  assert.equal((await admin.send("GET", "/v1/models")).status, 401);
  for (const headers of [{}, { "anthropic-version": "2023-06-01" }]) assert.deepEqual(await listed(headers), ["key-model"]);
  for (const protocol of PROTOCOLS) {
    for (const model of ["stale-plan", "stale-other"]) assert.equal((await ask(protocol, model)).status, 404, `${protocol} ${model}`);
    assert.equal((await ask(protocol, "stale-combo")).status, 503, protocol);
  }
  assert.equal(proxy.connections, 0, "no request without a credential either");

  const { combos, models } = (await admin.send("GET", "/api/combos")).json;
  assert.deepEqual(combos[0].candidates.map(({ state }: any) => state), ["account_unavailable", "account_unavailable"]);
  assert.deepEqual(models.map(({ alias }: any) => alias), ["key-model"]);
  const stale = combos[0].candidates[0].modelId;
  assert.equal((await admin.send("POST", "/api/combos", { alias: "new", candidates: [stale, keyModel] })).json.error.code, "account_unavailable");
  assert.equal((await admin.send("PATCH", `/api/combos/${combos[0].id}`, { candidates: [keyModel, stale] })).json.error.code, "account_unavailable");

  // A Combo that also has another model is served by that one alone.
  ting.db.prepare("INSERT INTO combo_candidates (combo_id, position, model_id) VALUES (?, 2, ?)").run(combos[0].id, keyModel);
  assert.deepEqual(await listed(), ["key-model", "stale-combo"]);
  for (const model of ["key-model", "stale-combo"]) assert.equal((await ask("openai-chat", model)).status, 200, model);
  assert.equal(upstream.requests.length, 2);
  assert.deepEqual([...new Set(proxy.targets)], [new URL(upstream.origin).host], "only the provider with an API key was contacted");
  ting.db.exec("UPDATE providers SET enabled = 0 WHERE name = 'Key'");
  assert.deepEqual(await listed(), []);
});

test("an admin can clean everything up, and is told that nothing was revoked", async () => {
  const shown = [(await admin.send("GET", "/api/accounts")).text, (await admin.send("GET", "/api/providers")).text];
  for (const token of [...STALE_TOKENS, "synthetic-stale-secret"]) for (const text of shown) assert.equal(text.includes(token), false);
  const { json: disconnected } = await admin.send("POST", `/api/accounts/${STALE.fresh}/disconnect`, {});
  assert.deepEqual([disconnected.revocation, disconnected.account.signedIn, disconnected.account.problem.code], ["unconfirmed", false, "revocation_unconfirmed"]);
  assert.equal(row(STALE.fresh).credential, null);
  assert.equal((await admin.send("PATCH", "/api/providers/p-plan", { enabled: false })).status, 200);
  assert.equal((await admin.send("PUT", "/api/providers/p-plan/models", { models: [] })).status, 200);
  assert.equal((await admin.send("PATCH", `/api/accounts/${STALE.fresh}`, { label: "Old" })).status, 200);
  assert.equal((await admin.send("DELETE", `/api/accounts/${STALE.fresh}`)).json.error.code, "account_in_use");
  for (const provider of ["p-plan", "p-other"]) assert.equal((await admin.send("DELETE", `/api/providers/${provider}`)).status, 200);
  assert.equal((await admin.send("DELETE", `/api/accounts/${STALE.fresh}`)).json.revocation, "nothing");
  assert.equal((await admin.send("DELETE", `/api/accounts/${STALE.ended}`)).json.revocation, "unconfirmed");
  assert.deepEqual((await admin.send("GET", "/api/accounts")).json.unusedApps, [{ vendor: "synthetic", clientId: "stale-client" }]);
  assert.deepEqual((await admin.send("DELETE", "/api/accounts/apps/synthetic")).json, { vendor: null });
  const { accounts, unusedApps } = (await admin.send("GET", "/api/accounts")).json;
  assert.deepEqual([accounts, unusedApps, proxy.connections], [[], [], 0]);
});

test("default createTingServer wires all 8 production OAuth vendors prioritizing device and paste over BasePath", async () => {
  const defaultTing = await startTing();
  try {
    const remote = new Client(`${defaultTing.tlsOrigin}/ting`, "https://example.com", { "x-forwarded-proto": "https" });
    defaultTing.publicUrl.set("https://example.com/ting");
    assert.equal((await remote.login()).status, 200);
    const { vendors } = (await remote.send("GET", "/api/accounts")).json;
    assert.deepEqual(
      vendors.map(({ id }: any) => id),
      ["chatgpt", "codex", "github-copilot", "claude", "google-ai-ultra", "google-antigravity", "google-gemini-cli", "xai"],
    );
    for (const vendor of vendors) {
      assert.ok(vendor.signIn !== null, vendor.id);
      assert.ok(["device", "paste"].includes(vendor.signIn.flows[0]), `${vendor.id} first flow should be device or paste`);
      if (vendor.signIn.flows.includes("paste") || vendor.signIn.flows.includes("callback")) {
        assert.ok(!vendor.signIn.callback.includes("https://example.com"), `${vendor.id} should not use BasePath callback`);
        assert.ok(vendor.signIn.callback.startsWith("http://localhost:") || vendor.signIn.callback.startsWith("http://127.0.0.1:"), `${vendor.id} should use localhost redirect`);
      }
    }
    const ultra = vendors.find(({ id }: any) => id === "google-ai-ultra");
    assert.equal(ultra.signIn.appOptional, true);
    const copilot = vendors.find(({ id }: any) => id === "github-copilot");
    assert.deepEqual(copilot.signIn.flows, ["device"]);
  } finally {
    await defaultTing.stop();
  }
});
