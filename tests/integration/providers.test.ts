import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { openDatabase } from "../../server/database.ts";
import { Providers } from "../../server/providers.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { suggestsThinkingCompat } from "../../shared/provider-types.ts";
import { tempDir } from "../support/temp.ts";

const KEY = "sk-synthetic-provider-key";
const INPUT = { name: "Primary", format: "openai-chat", baseUrl: "https://api.example.com/v1", apiKey: KEY };
let dir: ReturnType<typeof tempDir>;
let db: DatabaseSync;
let keyFile: string;
let providers: Providers;

beforeEach(() => {
  dir = tempDir();
  db = openDatabase(join(dir.path, "ting.db"));
  keyFile = join(dir.path, "provider.key");
  providers = new Providers(db, new SecretStore(db, keyFile), new Set(["http://127.0.0.1:11434"]));
});
afterEach(() => {
  db.close();
  dir.remove();
});

const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;
const aliases = (id: string) => providers.get(id).models.map(({ alias, upstreamModel }) => `${alias}=${upstreamModel}`);

test("a provider is stored without exposing its key and resolves for use", () => {
  const created = providers.create(INPUT);
  assert.equal(created.enabled, true);
  assert.equal(created.hasApiKey, true);
  assert.equal(created.credentialsReadable, true);
  assert.equal(JSON.stringify([created, providers.list()]).includes(KEY), false);
  assert.equal(providers.target(created.id).apiKey, KEY);
  assert.equal(providers.create({ ...INPUT, name: "Local", baseUrl: "http://127.0.0.1:11434/v1", apiKey: null }).hasApiKey, false);
});

test("a provider without credentials needs no key file", () => {
  providers.create({ ...INPUT, apiKey: null });
  assert.equal(existsSync(keyFile), false);
});

test("invalid provider input is refused", () => {
  providers.create(INPUT);
  const cases: [object, string][] = [
    [{ name: "" }, "invalid_name"], [{ name: "a\nb" }, "invalid_name"], [{ name: "primary" }, "name_taken"], [{ name: "n", format: "other" }, "invalid_format"],
    [{ name: "n", baseUrl: "https://u:p@api.example.com" }, "invalid_upstream_url"], [{ name: "n", baseUrl: "http://api.example.com" }, "upstream_not_allowed"],
    [{ name: "n", baseUrl: "https://192.168.0.1" }, "upstream_not_allowed"], [{ name: "n", apiKey: "" }, "invalid_api_key"], [{ name: "n", apiKey: "a\r\nb" }, "invalid_api_key"],
    [{ name: "n", apiKey: 5 }, "invalid_api_key"], [{ name: "n", enabled: "yes" }, "invalid_field"],
  ];
  for (const [change, expected] of cases) assert.throws(() => providers.create({ ...INPUT, ...change }), code(expected), JSON.stringify(change));
  assert.equal(providers.list().length, 1);
});

test("a stored credential never follows the provider to another origin", () => {
  const { id } = providers.create({ ...INPUT, headers: [{ name: "x-team", mode: "override", value: "blue" }] });
  assert.equal(providers.update(id, { baseUrl: "https://api.example.com/v2" }).hasApiKey, true);
  assert.equal(providers.target(id).apiKey, KEY, "a path change keeps it");
  const moved = { baseUrl: "https://other.example/v1" };
  for (const change of [moved, { ...moved, apiKey: "new" }, { ...moved, headers: [] }, { ...moved, apiKey: "new", headers: [{ name: "x-team", mode: "override" }] }]) {
    assert.throws(() => providers.update(id, change), code("credentials_required"), JSON.stringify(change));
  }
  assert.equal(providers.get(id).baseUrl, "https://api.example.com/v2");
  providers.update(id, { ...moved, apiKey: "new", headers: [] });
  assert.deepEqual([providers.target(id).apiKey, providers.target(id).headers], ["new", []]);
  db.exec("UPDATE providers SET base_url = 'https://evil.example/v1'");
  assert.throws(() => providers.target(id), code("secret_unavailable"), "the ciphertext is bound to its origin");
});

test("a host change stores the address and all credentials together, or nothing", () => {
  const { id } = providers.create({ ...INPUT, headers: [{ name: "x-team", mode: "override", value: "blue" }, { name: "x-old", mode: "default", value: "1" }] });
  providers.setModels(id, [{ upstreamModel: "m", alias: "public" }]);
  const before = JSON.stringify(db.prepare("SELECT * FROM providers").all());
  const move = { name: "Moved", baseUrl: "https://other.example/v1", apiKey: "new-key", headers: [{ name: "x-team", mode: "override", value: "green" }] };
  for (const [change, expected] of [
    [{ apiKey: "bad key" }, "invalid_api_key"], [{ headers: [{ name: "host", mode: "override", value: "x" }] }, "reserved_header"], [{ headers: [{ name: "x-team", mode: "override", value: "" }] }, "invalid_header"],
    [{ headers: [{ name: "x-team", mode: "override" }] }, "credentials_required"], [{ apiKey: undefined }, "credentials_required"], [{ headers: undefined }, "credentials_required"], [{ baseUrl: "https://10.0.0.1" }, "upstream_not_allowed"], [{ name: "" }, "invalid_name"],
  ] as const) {
    assert.throws(() => providers.update(id, { ...move, ...change }), code(expected), JSON.stringify(change));
    assert.equal(JSON.stringify(db.prepare("SELECT * FROM providers").all()), before, "no part of a refused change is stored");
  }
  providers.update(id, move);
  const { target } = providers.resolveAlias("public")!;
  assert.deepEqual([target.baseUrl.href, target.apiKey, target.headers], ["https://other.example/v1", "new-key", [{ name: "x-team", mode: "override", value: "green" }]]);
  providers.update(id, { baseUrl: "https://third.example/v1", apiKey: null, headers: [] });
  assert.deepEqual([providers.target(id).apiKey, providers.target(id).headers], [null, []]);
});

test("editing keeps, replaces or clears credentials explicitly", () => {
  const { id } = providers.create({ ...INPUT, headers: [{ name: "X-Team", mode: "default", value: "blue" }] });
  providers.update(id, { name: "Renamed", format: "openai-responses", headers: [{ name: "x-team", mode: "override" }, { name: "x-new", mode: "default", value: "1" }] });
  assert.deepEqual(providers.target(id).headers, [{ name: "x-team", mode: "override", value: "blue" }, { name: "x-new", mode: "default", value: "1" }]);
  assert.equal(providers.target(id).apiKey, KEY);
  assert.equal(providers.update(id, { apiKey: null, headers: [] }).hasApiKey, false);
  assert.throws(() => providers.update("missing", {}), code("not_found"));
});

test("aliases are derived once, stay stable, and are unique across providers", () => {
  const first = providers.create(INPUT);
  const second = providers.create({ ...INPUT, name: "Second Shop" });
  providers.setModels(first.id, [{ upstreamModel: "gpt-x" }, { upstreamModel: "gpt-x" }, { upstreamModel: " vendor/m 1 " }]);
  assert.deepEqual(aliases(first.id), ["gpt-x=gpt-x", "vendor/m-1=vendor/m 1"]);
  providers.setModels(second.id, [{ upstreamModel: "gpt-x" }, { upstreamModel: "other", alias: "fast" }]);
  assert.deepEqual(aliases(second.id), ["fast=other", "second-shop/gpt-x=gpt-x"]);
  assert.throws(() => providers.setModels(second.id, [{ upstreamModel: "other", alias: "gpt-x" }]), code("alias_taken"));
  assert.throws(() => providers.setModels(second.id, [{ upstreamModel: "a", alias: "same" }, { upstreamModel: "b", alias: "same" }]), code("alias_taken"));
  assert.throws(() => providers.setModels(second.id, [{ upstreamModel: "a", alias: "x" }, { upstreamModel: "a", alias: "y" }]), code("invalid_models"));
  assert.deepEqual(aliases(second.id), ["fast=other", "second-shop/gpt-x=gpt-x"], "a refused change leaves the mapping alone");

  providers.setModels(first.id, []);
  providers.setModels(second.id, [{ upstreamModel: "gpt-x" }, { upstreamModel: "other" }]);
  assert.deepEqual(aliases(second.id), ["fast=other", "second-shop/gpt-x=gpt-x"], "an existing alias does not change when a shorter one becomes free");
  providers.setModels(second.id, [{ upstreamModel: "gpt-x", alias: "fast" }, { upstreamModel: "other", alias: "second-shop/gpt-x" }]);
  assert.deepEqual(aliases(second.id), ["fast=gpt-x", "second-shop/gpt-x=other"], "aliases can be swapped");
  for (const models of ["x", [{}], [{ upstreamModel: "" }], [{ upstreamModel: "a\nb" }], [{ upstreamModel: "a", alias: "bad alias" }], [{ upstreamModel: "x".repeat(300) }], Array.from({ length: 2_001 }, (_, i) => ({ upstreamModel: `m${i}` }))]) {
    assert.throws(() => providers.setModels(second.id, models), code("invalid_models"));
  }
});

test("resolution needs an enabled provider and an exact alias", () => {
  const { id } = providers.create(INPUT);
  providers.setModels(id, [{ upstreamModel: "real-model", alias: "public" }]);
  assert.equal(providers.resolveAlias("public")?.upstreamModel, "real-model");
  assert.equal(providers.resolveAlias("public")?.target.apiKey, KEY);
  for (const alias of ["Public", "real-model", ""]) assert.equal(providers.resolveAlias(alias), null, alias);
  assert.deepEqual(providers.publicModels().map((model) => model.alias), ["public"]);
  providers.update(id, { enabled: false });
  assert.equal(providers.resolveAlias("public"), null);
  assert.deepEqual(providers.publicModels(), []);
  providers.update(id, { enabled: true });
  assert.ok(providers.resolveAlias("public"));
  const plan = db.prepare("EXPLAIN QUERY PLAN SELECT * FROM provider_models WHERE alias = ?").all("x").map((row) => row.detail).join();
  assert.match(plan, /SEARCH .* USING INDEX/);
  providers.remove(id);
  assert.equal(providers.resolveAlias("public"), null);
  assert.equal(db.prepare("SELECT count(*) n FROM provider_models").get()?.n, 0);
});

test("a lost key keeps providers manageable and blocks only their use", () => {
  const { id } = providers.create({ ...INPUT, headers: [{ name: "x-team", mode: "default", value: "blue" }] });
  providers.setModels(id, [{ upstreamModel: "m" }]);
  rmSync(keyFile);
  const view = providers.get(id);
  assert.deepEqual([view.hasApiKey, view.hasHeaders, view.credentialsReadable, view.headers], [true, true, false, []]);
  assert.throws(() => providers.resolveAlias("m"), code("secret_unavailable"));
  assert.throws(() => providers.update(id, { apiKey: "new" }), code("secret_key_missing"));
  assert.equal(providers.update(id, { name: "Still editable" }).name, "Still editable");
  providers.discardSecrets();
  assert.equal(providers.get(id).hasApiKey, false);
  assert.equal(providers.resolveAlias("m"), null, "a provider that lost its credential is disabled");
  providers.update(id, { apiKey: "new", enabled: true });
  assert.equal(providers.resolveAlias("m")?.target.apiKey, "new");
});

test("multi-connection CRUD, round-robin selection, disabled connections, host change, and immediate model CRUD", () => {
  const created = providers.create(INPUT);
  assert.equal(created.connections.length, 1);
  assert.equal(created.connections[0]!.name, "default");
  assert.equal(created.roundRobin, false);
  const firstConnId = created.connections[0]!.id;

  const { connection: second } = providers.addConnection(created.id, { name: "backup", apiKey: "sk-key-2" });
  const { connection: third } = providers.addConnection(created.id, { name: "disabled-key", apiKey: "sk-key-3", enabled: false });
  assert.equal(providers.get(created.id).connections.length, 3);
  assert.deepEqual(providers.get(created.id).connections.map((c) => c.position), [0, 1, 2]);

  // Without round robin, always picks first enabled connection.
  assert.equal(providers.target(created.id).apiKey, KEY);
  assert.equal(providers.target(created.id).apiKey, KEY);

  // With round robin, cycles across enabled connections and skips disabled ones.
  providers.update(created.id, { roundRobin: true });
  assert.deepEqual(
    [providers.target(created.id).apiKey, providers.target(created.id).apiKey, providers.target(created.id).apiKey],
    [KEY, "sk-key-2", KEY],
  );

  // Reordering moves backup to position 0.
  providers.updateConnection(created.id, second.id, { position: 0 });
  assert.deepEqual(providers.get(created.id).connections.map((c) => c.name), ["backup", "default", "disabled-key"]);
  assert.equal(providers.connectionTarget(created.id, third.id).apiKey, "sk-key-3");

  // Immediate model CRUD.
  const added = providers.addModel(created.id, { upstreamModel: "m-one" });
  assert.equal(added.model.alias, "m-one");
  assert.throws(() => providers.addModel(created.id, { upstreamModel: "m-one" }), code("model_exists"));
  const bulk = providers.addModelsBulk(created.id, ["m-one", "m-two", "m-three"]);
  assert.deepEqual([bulk.added, bulk.omitted, bulk.provider.models.length], [2, 0, 3]);
  providers.removeModel(created.id, added.model.id);
  assert.equal(providers.get(created.id).models.length, 2);

  // Disabling all connections hides models from resolveAlias and publicModels.
  providers.updateConnection(created.id, second.id, { enabled: false });
  providers.updateConnection(created.id, firstConnId, { enabled: false });
  assert.equal(providers.resolveAlias("m-two"), null);
  assert.deepEqual(providers.publicModels(), []);
  assert.throws(() => providers.target(created.id), code("provider_unavailable"));

  // Re-enable and verify host change requires explicit replacement for every kept connection.
  providers.updateConnection(created.id, second.id, { enabled: true });
  assert.throws(() => providers.update(created.id, { baseUrl: "https://other.example/v1" }), code("credentials_required"));
  providers.update(created.id, {
    baseUrl: "https://other.example/v1",
    connections: [{ id: second.id, apiKey: "new-second" }],
  });
  assert.equal(providers.get(created.id).connections.length, 1);
  assert.equal(providers.target(created.id).apiKey, "new-second");

  // discardSecrets clears connection secrets too.
  providers.discardSecrets();
  assert.equal(providers.get(created.id).hasApiKey, false);
  assert.equal(providers.get(created.id).enabled, false);
});

test("thinkingCompat suggestion heuristic and provider CRUD lifecycle", () => {
  assert.equal(suggestsThinkingCompat("https://api.deepseek.com/v1"), true);
  assert.equal(suggestsThinkingCompat("https://api.moonshot.cn/v1"), true);
  assert.equal(suggestsThinkingCompat("https://api.moonshot.ai/v1"), true);
  assert.equal(suggestsThinkingCompat("https://api.kimi.com/v1"), true);
  assert.equal(suggestsThinkingCompat("https://open.bigmodel.cn/api/paas/v4"), true);
  assert.equal(suggestsThinkingCompat("https://api.z.ai/api/paas/v4"), true);
  assert.equal(suggestsThinkingCompat("https://api.minimax.io/v1"), true);
  assert.equal(suggestsThinkingCompat("https://api.minimaxi.com/v1"), true);
  assert.equal(suggestsThinkingCompat("https://custom.relay.example/v1", "My GLM proxy"), true);
  assert.equal(suggestsThinkingCompat("https://api.openai.com/v1", "OpenAI"), false);
  assert.equal(suggestsThinkingCompat("https://api.anthropic.com", "Anthropic"), false);
  assert.equal(suggestsThinkingCompat("https://api.groq.com/openai/v1", "Groq"), false);
  assert.equal(suggestsThinkingCompat("https://api.mistral.ai/v1", "Mistral"), false);

  const created = providers.create({ ...INPUT, name: "ds-compat", thinkingCompat: true });
  assert.equal(created.thinkingCompat, true);
  assert.equal(providers.target(created.id).thinkingCompat, true);

  // Switching format away from openai-chat forces thinkingCompat off.
  const switched = providers.update(created.id, { format: "anthropic-messages" });
  assert.equal(switched.thinkingCompat, false);
  assert.equal(providers.target(created.id).thinkingCompat, undefined);

  // Switching back stays off unless re-enabled explicitly; non-boolean values are rejected.
  assert.equal(providers.update(created.id, { format: "openai-chat" }).thinkingCompat, false);
  assert.throws(() => providers.update(created.id, { thinkingCompat: "yes" }), code("invalid_field"));
});
