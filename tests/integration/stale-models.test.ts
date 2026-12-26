// Saving the models of a provider replaces all of them. A list that was loaded before something else changed them must not.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { openaiCodex } from "../../server/accounts/providers.ts";
import type { VendorAdapter } from "../../server/accounts/vendor.ts";
import { openAccounts, signedIn } from "../support/accounts.ts";
import { json } from "../support/fake-upstream.ts";
import { startVendor, type FakeVendor } from "../support/fake-vendor.ts";
import { Client, startTing, type TestInstance } from "../support/ting.ts";

let vendor: FakeVendor;
let ting: TestInstance;
let admin: Client;
let codex: VendorAdapter;
let accountId: string;
let providerId: string;
let slugs: string[];

beforeEach(async () => {
  vendor = await startVendor();
  codex = openaiCodex({ issuer: vendor.origin, api: `${vendor.origin}/backend-api/codex` });
  ting = await startTing({ privateUpstreams: new Set([vendor.origin]), vendors: [codex] });
  admin = new Client(ting.origin);
  await admin.login();
  const { accounts, egress } = openAccounts(ting.db, ting.dataDir, vendor, [codex]);
  accountId = signedIn(accounts, vendor, { adapter: codex, label: "Work" }).id;
  await egress.close();
  slugs = ["a", "b"];
  vendor.api = (res) => json({ models: slugs.map((slug) => ({ slug })) })(res, null as never);
  providerId = (await refresh()).provider.id;
});
afterEach(async () => {
  await ting.stop();
  await vendor.close();
});

const refresh = async () => (await admin.send("POST", `/api/accounts/${accountId}/models`, {})).json;
const load = async () => (await admin.send("GET", "/api/providers")).json.providers.find(({ id }: any) => id === providerId).models;
const save = (body: object) => admin.send("PUT", `/api/providers/${providerId}/models`, body);
const ids = () => Object.fromEntries(ting.db.prepare("SELECT upstream_model, id FROM provider_models ORDER BY upstream_model").all().map((row) => [String(row.upstream_model), String(row.id)]));

test("an editor that was open before a refresh cannot delete what the refresh added", async () => {
  const base = await load();
  const { a, b } = ids();
  const { combo } = (await admin.send("POST", "/api/combos", { alias: "best", candidates: [b, a] })).json;
  slugs = ["a", "b", "new"];
  assert.equal((await refresh()).added, 1);
  const before = ids();

  const stale = await save({ models: base.filter(({ upstreamModel }: any) => upstreamModel !== "a"), base });
  assert.deepEqual([stale.status, stale.json.error.code], [409, "models_changed"]);
  assert.match(stale.json.error.message, /Nothing was saved/);
  assert.deepEqual(ids(), before, "neither the new model nor the one to be removed is touched");

  // After loading again, the same removal works, and everything else keeps its ID.
  const current = await load();
  const saved = await save({ models: current.filter(({ upstreamModel }: any) => upstreamModel !== "a"), base: current });
  assert.deepEqual([saved.status, saved.json.removed], [200, ["a"]]);
  assert.deepEqual(ids(), { b, new: before.new });
  const after = (await admin.send("GET", "/api/combos")).json.combos[0];
  assert.deepEqual(after.candidates.map(({ modelId, state }: any) => [modelId, state]), [[b, "available"], [a, "removed"]]);
  assert.equal(after.id, combo.id);
});

test("any other change since the list was loaded counts too, but not its order", async () => {
  const base = await load();
  assert.equal((await save({ models: base, base: base.toReversed() })).status, 200);
  assert.equal((await save({ models: base.map((model: any) => (model.upstreamModel === "a" ? { ...model, alias: "renamed" } : model)), base })).status, 200);
  const before = ids();
  assert.equal((await save({ models: base, base })).json.error.code, "models_changed", "a name that somebody else chose is not taken back");
  assert.equal((await save({ models: [], base: [] })).json.error.code, "models_changed");
  assert.deepEqual([ids(), (await load()).map(({ alias }: any) => alias)], [before, ["codex/b", "renamed"]]);
  for (const wrong of ["x", null, [{ upstreamModel: "a" }], [{ upstreamModel: 1, alias: "x" }], [null], {}]) assert.equal((await save({ models: [], base: wrong })).json.error.code, "invalid_models", JSON.stringify(wrong));
  assert.deepEqual(ids(), before);
});

test("a model that was removed and added again is another one, even if all its names are the same", async () => {
  const base = await load();
  const withoutA = (list: any[]) => list.filter(({ upstreamModel }) => upstreamModel !== "a");
  const names = (list: any[]) => list.map(({ alias, upstreamModel }) => [alias, upstreamModel]);
  const old = ids();
  assert.equal((await save({ models: withoutA(base), base })).status, 200);
  assert.equal((await refresh()).added, 1);
  const recreated = ids();
  assert.deepEqual([recreated.b === old.b, recreated.a === old.a], [true, false]);
  assert.deepEqual(names(await load()), names(base), "nothing that an editor shows tells them apart");
  const { combo } = (await admin.send("POST", "/api/combos", { alias: "best", candidates: [recreated.a, recreated.b] })).json;
  const candidates = () => ting.db.prepare("SELECT position, model_id FROM combo_candidates WHERE combo_id = ? ORDER BY position").all(combo.id).map((row) => ({ ...row }));
  const referenced = candidates();

  // An editor that was open all the time removes, renames, or only confirms what it shows.
  for (const models of [withoutA(base), base.map((model: any) => ({ ...model, alias: `${model.alias}-renamed` })), base]) {
    const stale = await save({ models, base });
    assert.deepEqual([stale.status, stale.json.error?.code], [409, "models_changed"]);
    assert.deepEqual([ids(), candidates()], [recreated, referenced]);
  }
  // A baseline that does not say which models it means is none.
  assert.equal((await save({ models: base, base: base.map(({ alias, upstreamModel }: any) => ({ alias, upstreamModel })) })).json.error?.code, "invalid_models");

  const current = await load();
  assert.equal((await save({ models: current, base: current })).status, 200);
  assert.deepEqual([ids(), candidates()], [recreated, referenced]);
});

test("without a base the request replaces everything, as before, and says what it removed", async () => {
  const before = ids();
  slugs = ["a", "b", "new"];
  await refresh();
  const result = await save({ models: [{ upstreamModel: "a" }] });
  assert.deepEqual([result.status, result.json.removed, result.json.provider.models], [200, ["b", "new"], [{ id: before.a, alias: "codex/a", upstreamModel: "a" }]]);
  assert.deepEqual(ids(), { a: before.a });
  assert.deepEqual((await save({ models: [{ upstreamModel: "a" }] })).json.removed, []);
});
