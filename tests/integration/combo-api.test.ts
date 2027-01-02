import assert from "node:assert/strict";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { Combos } from "../../server/combos.ts";
import { openDatabase } from "../../server/database.ts";
import { Modifiers } from "../../server/modifiers.ts";
import { Providers } from "../../server/providers.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { COMBO_LIMITS, MODIFIER_LIMITS } from "../../shared/combo-types.ts";
import { markRule } from "../support/combo.ts";
import { Client, startTing, type TestInstance } from "../support/ting.ts";

let ting: TestInstance;
let admin: Client;
let providers: Providers;
let combos: Combos;
let providerId: string;

beforeEach(async () => {
  ting = await startTing({ rules: [markRule] });
  admin = new Client(ting.origin);
  await admin.login();
  providers = new Providers(ting.db, new SecretStore(ting.db, join(ting.dataDir, "provider.key")), new Set());
  combos = new Combos(ting.db, providers);
  providerId = providers.create({ name: "one", format: "openai-chat", baseUrl: "https://api.example.com/v1" }).id;
  providers.setModels(providerId, ["m1", "m2", "m3"].map((upstreamModel) => ({ upstreamModel })));
});
afterEach(() => ting.stop());

const models = (...aliases: string[]) => aliases.map((alias) => combos.selectable().find((model) => model.alias === alias)!.id);
const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;
const order = (combo: { candidates: { alias: string | null }[] }) => combo.candidates.map(({ alias }) => alias);
const create = async (input: object) => admin.send("POST", "/api/combos", input);

test("Combo and profile routes need an admin session, the right origin, and are not part of /setup", async () => {
  const { id } = (await create({ alias: "best", candidates: models("m1") })).json.combo;
  const profile = (await admin.send("POST", "/api/modifiers", { name: "P" })).json.profile.id;
  const anonymous = new Client(ting.origin);
  const recovery = new Client(`${ting.origin}/setup`);
  await recovery.login();
  const routes: [string, string, object?][] = [
    ["GET", "/api/combos"], ["POST", "/api/combos", {}], ["PATCH", `/api/combos/${id}`, {}], ["DELETE", `/api/combos/${id}`],
    ["GET", "/api/modifiers"], ["POST", "/api/modifiers", {}], ["GET", `/api/modifiers/${profile}`], ["PATCH", `/api/modifiers/${profile}`, {}], ["DELETE", `/api/modifiers/${profile}`],
  ];
  const { secret } = (await admin.send("POST", "/api/keys", { name: "k" })).json;
  for (const [method, path, body] of routes) {
    assert.equal((await anonymous.send(method, path, body)).status, 401, `${method} ${path}`);
    assert.equal((await anonymous.send(method, path, body, { authorization: `Bearer ${secret}` })).status, 401, "an inference key is no admin session");
    assert.equal((await recovery.send(method, path, body)).status, 404, `${method} /setup${path}`);
    if (method !== "GET") assert.equal((await admin.send(method, path, body, { origin: "https://evil.example" })).status, 403);
  }
  assert.deepEqual([combos.list().length, (await admin.send("GET", "/api/modifiers")).json.profiles[0].status], [1, "active"]);
});

test("a Combo can be created, reordered, renamed, disabled and deleted", async () => {
  const created = await create({ alias: "best", candidates: models("m2", "m1") });
  assert.equal(created.status, 201);
  const { id } = created.json.combo;
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.deepEqual([order(created.json.combo), created.json.combo.enabled, created.json.combo.preferMatchingProtocol, created.json.combo.profileId], [["m2", "m1"], true, false, null]);
  const patch = async (input: object) => (await admin.send("PATCH", `/api/combos/${id}`, input)).json;
  assert.deepEqual(order((await patch({ candidates: models("m1", "m3", "m2") })).combo), ["m1", "m3", "m2"]);
  const renamed = (await patch({ alias: "better", enabled: false, preferMatchingProtocol: true })).combo;
  assert.deepEqual([renamed.id, renamed.alias, renamed.enabled, renamed.preferMatchingProtocol, order(renamed)], [id, "better", false, false, ["m1", "m3", "m2"]], "the field of earlier releases is accepted without any effect");
  // A Combo from such a release: it reports no preference, and saving it once ends the stored one.
  const preference = () => ting.db.prepare("SELECT prefer_matching_protocol AS value FROM combos WHERE id = ?").get(id)!.value;
  ting.db.prepare("UPDATE combos SET prefer_matching_protocol = 1 WHERE id = ?").run(id);
  assert.equal((await admin.send("GET", "/api/combos")).json.combos[0].preferMatchingProtocol, false);
  assert.equal(preference(), 1, "reading writes nothing");
  assert.equal((await patch({ alias: "better" })).combo.preferMatchingProtocol, false);
  assert.equal(preference(), 0);
  const old = (await create({ alias: "old", candidates: models("m2"), preferMatchingProtocol: true })).json.combo;
  assert.equal(old.preferMatchingProtocol, false);
  assert.equal(ting.db.prepare("SELECT sum(prefer_matching_protocol) AS total FROM combos").get()!.total, 0);
  assert.equal((await admin.send("DELETE", `/api/combos/${old.id}`)).status, 200);
  // The model behind a candidate is meant, not its name.
  providers.setModels(providerId, [{ upstreamModel: "m1", alias: "m3" }, { upstreamModel: "m3", alias: "m1" }, { upstreamModel: "m2", alias: "renamed" }]);
  assert.deepEqual(order((await admin.send("GET", "/api/combos")).json.combos[0]), ["m3", "m1", "renamed"]);
  assert.equal((await admin.send("DELETE", `/api/combos/${id}`)).status, 200);
  assert.equal((await admin.send("DELETE", `/api/combos/${id}`)).status, 404);
  assert.equal((await admin.send("PATCH", `/api/combos/${id}`, {})).status, 404);
  assert.notEqual((await create({ alias: "better", candidates: models("m1") })).json.combo.id, id);
});

test("invalid Combo input is refused and changes nothing", async () => {
  const first = (await create({ alias: "best", candidates: models("m1") })).json.combo;
  const cases: [object, string][] = [
    [{ alias: "" }, "invalid_alias"], [{ alias: "a b" }, "invalid_alias"], [{ alias: "x".repeat(129) }, "invalid_alias"], [{ alias: 5 }, "invalid_alias"], [{ enabled: 1 }, "invalid_field"], [{ preferMatchingProtocol: 1 }, "invalid_field"],
    [{ candidates: [] }, "invalid_candidates"], [{ candidates: "m1" }, "invalid_candidates"], [{ candidates: [5] }, "invalid_candidates"], [{ candidates: models("m1", "m1") }, "invalid_candidates"],
    [{ candidates: Array.from({ length: COMBO_LIMITS.candidates + 1 }, (_, index) => `m${index}`) }, "invalid_candidates"],
    [{ candidates: ["m1"] }, "unknown_candidate"], [{ candidates: [first.id] }, "unknown_candidate"], [{ profileId: "none" }, "unknown_profile"], [{ profileId: 5 }, "unknown_profile"],
  ];
  for (const [change, expected] of cases) {
    assert.equal((await create({ alias: "other", candidates: models("m2"), ...change })).json.error.code, expected, JSON.stringify(change));
    assert.equal((await admin.send("PATCH", `/api/combos/${first.id}`, change)).json.error.code, expected, JSON.stringify(change));
  }
  assert.deepEqual(combos.list(), [first]);
  const insert = ting.db.prepare("INSERT INTO combos (id, alias, enabled, profile_id, created_at, updated_at) VALUES (?, ?, 1, NULL, 1, 1)");
  for (let index = 1; index < COMBO_LIMITS.combos; index++) insert.run(`c${index}`, `combo-${index}`);
  assert.equal((await create({ alias: "one-more", candidates: models("m1") })).json.error.code, "too_many_combos");
});

test("models and Combos share one set of public names, whichever comes first", async () => {
  assert.equal((await create({ alias: "m1", candidates: models("m2") })).json.error.code, "alias_taken");
  const { id } = (await create({ alias: "best", candidates: models("m1") })).json.combo;
  assert.equal((await create({ alias: "best", candidates: models("m1") })).json.error.code, "alias_taken");
  assert.equal((await admin.send("PATCH", `/api/combos/${id}`, { alias: "m2" })).json.error.code, "alias_taken");
  assert.throws(() => providers.setModels(providerId, [{ upstreamModel: "m1", alias: "best" }]), code("alias_taken"));
  // A derived name avoids the Combo's.
  const other = providers.create({ name: "Two", format: "openai-chat", baseUrl: "https://api.example.com/v1" });
  assert.deepEqual(providers.setModels(other.id, [{ upstreamModel: "best" }]).models.map(({ alias }) => alias), ["two/best"]);
  assert.deepEqual(providers.publicModels().map(({ alias }) => alias), ["best", "m1", "m2", "m3", "two/best"]);
  combos.update(id, { enabled: false });
  assert.equal(providers.publicModels().some(({ alias }) => alias === "best"), false, "a disabled Combo is not listed");
  assert.throws(() => providers.setModels(providerId, [{ upstreamModel: "m1", alias: "best" }]), code("alias_taken"), "but keeps its name");
  combos.remove(id);
  providers.setModels(providerId, [{ upstreamModel: "m1", alias: "best" }]);
});

test("the database itself refuses a shared name, for processes that write at the same time", () => {
  // A second connection, like the CLI or another server process, that skips every check of the application.
  const other: DatabaseSync = openDatabase(join(ting.dataDir, "ting.db"));
  try {
    const refused = /public name is in use/;
    combos.create({ alias: "best", candidates: models("m1") });
    assert.throws(() => other.exec(`INSERT INTO provider_models VALUES ('x', 'best', '${providerId}', 'x', 1)`), refused);
    assert.throws(() => other.exec("UPDATE provider_models SET alias = 'best' WHERE alias = 'm1'"), refused);
    assert.throws(() => other.exec("INSERT INTO combos (id, alias, enabled, profile_id, created_at, updated_at) VALUES ('x', 'm1', 1, NULL, 1, 1)"), refused);
    assert.throws(() => other.exec("UPDATE combos SET alias = 'm1'"), refused);
    assert.throws(() => other.exec("UPDATE modifier_revisions SET rules = '[]'; INSERT INTO modifier_revisions VALUES ('none', 1, '[]', 1)"), /FOREIGN KEY/);
  } finally {
    other.close();
  }
});

test("profiles have an ID, an editable name and revisions that never change", async () => {
  const created = (await admin.send("POST", "/api/modifiers", { name: "Short" })).json.profile;
  const path = `/api/modifiers/${created.id}`;
  assert.deepEqual([created.status, created.current.revision, created.current.rules], ["active", 1, []]);
  const rules = (text: string) => [{ type: "test-mark", version: 1, options: { text } }];
  const patch = async (input: object) => (await admin.send("PATCH", path, input)).json.profile;
  assert.deepEqual([(await patch({ name: "Longer" })).current.revision, (await patch({ rules: [] })).current.revision], [1, 1], "neither a name nor equal rules make a revision");
  assert.deepEqual((await patch({ rules: rules("one") })).current, { revision: 2, rules: rules("one"), createdAt: (await admin.send("GET", path)).json.profile.current.createdAt });
  assert.equal((await patch({ rules: rules("two") })).current.revision, 3);
  assert.equal((await patch({ rules: rules("one") })).current.revision, 4, "going back is a new revision too");
  const { revisions } = (await admin.send("GET", path)).json;
  assert.deepEqual(revisions.map((entry: any) => [entry.revision, entry.rules]), [[4, rules("one")], [3, rules("two")], [2, rules("one")], [1, []]]);
  assert.throws(() => ting.db.exec("UPDATE modifier_revisions SET rules = '[]' WHERE revision = 2"), /cannot be changed/);
  assert.equal((await patch({ enabled: false })).status, "disabled");
  assert.equal((await patch({ enabled: true })).status, "active");
});

test("rules are validated by type, version, form and size", async () => {
  const { id } = (await admin.send("POST", "/api/modifiers", { name: "P" })).json.profile;
  const rule = { type: "test-mark", version: 1, options: { text: "x" } };
  const invalid: unknown[] = [
    "x", {}, [5], [{}], [{ type: "test-mark" }], [{ ...rule, version: 2 }], [{ ...rule, version: "1" }], [{ ...rule, type: "other" }], [{ ...rule, type: "../x" }], [{ ...rule, options: [] }], [{ ...rule, options: {} }],
    [{ ...rule, command: "x" }], Array.from({ length: MODIFIER_LIMITS.rules + 1 }, () => rule), [{ ...rule, options: { text: "x".repeat(MODIFIER_LIMITS.rulesBytes) } }],
  ];
  for (const rules of invalid) {
    for (const [method, path] of [["PATCH", `/api/modifiers/${id}`], ["POST", "/api/modifiers"]] as const) {
      const response = await admin.send(method, path, { name: "Q", rules });
      assert.deepEqual([response.status, response.json.error?.code], [422, "invalid_rules"], JSON.stringify(rules).slice(0, 100));
    }
  }
  for (const name of ["", "x".repeat(81), "a\nb", 5]) assert.equal((await admin.send("POST", "/api/modifiers", { name })).json.error.code, "invalid_name");
  assert.equal((await admin.send("POST", "/api/modifiers", { name: "p" })).json.error.code, "name_taken");
  assert.equal((await admin.send("GET", "/api/modifiers")).json.profiles.length, 1);
  // This is what the released server offers.
  assert.throws(() => new Modifiers(ting.db).create({ name: "R", rules: [rule] }), code("invalid_rules"));
  assert.deepEqual(new Modifiers(ting.db).available().map(({ type, version }) => [type, version]), [["prompt-pack", 1], ["headroom-compress", 1]]);
});

test("an archived profile stays for whoever uses it, frees its name, and goes with the last use", async () => {
  const { id } = (await admin.send("POST", "/api/modifiers", { name: "P" })).json.profile;
  const combo = (await create({ alias: "best", candidates: models("m1"), profileId: id })).json.combo;
  assert.equal(combo.profileId, id);
  assert.equal((await admin.send("DELETE", `/api/modifiers/${id}`)).status, 200);
  const list = async () => (await admin.send("GET", "/api/modifiers")).json.profiles.map((profile: any) => [profile.name, profile.status]);
  assert.deepEqual(await list(), [["P", "archived"]]);
  assert.equal((await admin.send("PATCH", `/api/modifiers/${id}`, { enabled: true })).json.error.code, "profile_archived");
  assert.equal((await admin.send("POST", "/api/modifiers", { name: "P" })).status, 201);
  assert.equal((await admin.send("PATCH", `/api/combos/${combo.id}`, { alias: "renamed", profileId: id })).status, 200, "a Combo can be edited while it has one");
  assert.equal((await create({ alias: "new", candidates: models("m1"), profileId: id })).json.error.code, "unknown_profile");
  assert.equal((await admin.send("PATCH", `/api/combos/${combo.id}`, { profileId: null })).json.combo.profileId, null);
  assert.deepEqual(await list(), [["P", "active"]]);
});

test("strictMcpCheck defaults to true, validates booleans, takes effect without a revision, and rejects archived edits", async () => {
  const created = (await admin.send("POST", "/api/modifiers", { name: "DefaultStrict" })).json.profile;
  assert.equal(created.strictMcpCheck, true);
  assert.equal((await admin.send("GET", `/api/modifiers/${created.id}`)).json.profile.strictMcpCheck, true);
  assert.equal((await admin.send("GET", "/api/modifiers")).json.profiles[0].strictMcpCheck, true);
  assert.equal((await admin.send("GET", "/api/combos")).json.profiles[0].strictMcpCheck, true);

  const explicitFalse = (await admin.send("POST", "/api/modifiers", { name: "Permissive", strictMcpCheck: false })).json.profile;
  assert.equal(explicitFalse.strictMcpCheck, false);

  for (const invalid of [1, 0, "true", "false", null, {}]) {
    const createRes = await admin.send("POST", "/api/modifiers", { name: "Bad", strictMcpCheck: invalid });
    assert.deepEqual([createRes.status, createRes.json.error?.code], [400, "invalid_field"], `create ${JSON.stringify(invalid)}`);
    const patchRes = await admin.send("PATCH", `/api/modifiers/${created.id}`, { strictMcpCheck: invalid });
    assert.deepEqual([patchRes.status, patchRes.json.error?.code], [400, "invalid_field"], `patch ${JSON.stringify(invalid)}`);
  }

  const toggledOff = (await admin.send("PATCH", `/api/modifiers/${created.id}`, { strictMcpCheck: false })).json.profile;
  assert.deepEqual([toggledOff.strictMcpCheck, toggledOff.current.revision], [false, 1]);
  const renamedOnly = (await admin.send("PATCH", `/api/modifiers/${created.id}`, { name: "StillPermissive" })).json.profile;
  assert.deepEqual([renamedOnly.strictMcpCheck, renamedOnly.current.revision], [false, 1]);
  const toggledOn = (await admin.send("PATCH", `/api/modifiers/${created.id}`, { strictMcpCheck: true })).json.profile;
  assert.deepEqual([toggledOn.strictMcpCheck, toggledOn.current.revision], [true, 1]);

  assert.equal((await admin.send("DELETE", `/api/modifiers/${explicitFalse.id}`)).status, 200);
  const archivedTarget = (await admin.send("POST", "/api/modifiers", { name: "ArchivedStrict" })).json.profile;
  const combo = (await create({ alias: "strict-combo", candidates: models("m1"), profileId: archivedTarget.id })).json.combo;
  assert.equal((await admin.send("DELETE", `/api/modifiers/${archivedTarget.id}`)).status, 200);
  assert.equal((await admin.send("PATCH", `/api/modifiers/${archivedTarget.id}`, { strictMcpCheck: false })).json.error.code, "profile_archived");
  assert.equal((await admin.send("DELETE", `/api/combos/${combo.id}`)).status, 200);
});
