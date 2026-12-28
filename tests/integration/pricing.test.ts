import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { openDatabase } from "../../server/database.ts";
import { Pricing } from "../../server/pricing.ts";
import { PRICE_LIMITS } from "../../shared/pricing-types.ts";
import { tempDir } from "../support/temp.ts";

let dir: ReturnType<typeof tempDir>;
let db: DatabaseSync;
let pricing: Pricing;
let now = 100;
beforeEach(() => {
  dir = tempDir();
  db = openDatabase(join(dir.path, "ting.db"));
  for (const name of ["one", "two"]) db.prepare("INSERT INTO providers (id, name, enabled, format, base_url, secret, headers, created_at, updated_at) VALUES (?, ?, 1, 'openai-chat', 'https://api.example.com/v1', NULL, NULL, 1, 1)").run(name, name);
  pricing = new Pricing(db, () => now++);
});
afterEach(() => {
  db.close();
  dir.remove();
});
const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;
const NONE = { input: null, cacheRead: null, cacheWrite: null, cacheWrite5m: null, cacheWrite1h: null, output: null };

test("a change adds a version, equal rates do not, and stored versions cannot be changed", () => {
  const price = pricing.create({ providerId: "one", model: "m", rates: { input: "1.50", output: "0" } });
  assert.deepEqual([price.current.version, price.current.rates, price.current.assumeUncached], [1, { ...NONE, input: "1.5", output: "0" }, false]);
  assert.equal(pricing.update(price.id, { rates: { input: "1.5", output: "0.0" }, basedOn: 1 }).current.version, 1);
  assert.equal(pricing.update(price.id, { rates: { input: "1.5" }, basedOn: 1 }).current.version, 2, "removing a rate makes it unknown");
  assert.throws(() => pricing.update(price.id, { rates: { input: "9" }, basedOn: 1 }), code("price_changed"));
  assert.equal(pricing.update(price.id, { rates: { input: "1.5" }, assumeUncached: true, basedOn: 2 }).current.version, 3);
  assert.deepEqual(pricing.versions(price.id).map(({ version, rates }) => [version, rates.input, rates.output]), [[3, "1.5", null], [2, "1.5", null], [1, "1.5", "0"]]);
  assert.throws(() => db.exec("UPDATE price_versions SET input = 1"), /cannot be changed/);
});

test("matching is exact, per provider, with the reported name first", () => {
  const add = (providerId: string, model: string, input: string) => pricing.create({ providerId, model, rates: { input } }).current.id;
  const [plain, dated, other] = [add("one", "m", "1"), add("one", "m-2026", "2"), add("two", "m", "3")];
  const match = (...input: Parameters<Pricing["match"]>) => pricing.match(...input)?.version.id;
  assert.deepEqual([match("one", null, "m"), match("one", "m-2026", "m"), match("one", "m-2027", "m"), match("two", "m-2026", "m"), match("one", "M", "x"), match("none", "m", "m")], [plain, dated, plain, other, undefined, undefined]);
  assert.deepEqual(pricing.list({ model: "2026" }).map(({ current }) => current.id), [dated]);
  assert.deepEqual(pricing.list({ providerId: "two" }).map(({ current }) => current.id), [other]);
  assert.deepEqual(pricing.list({ model: "%" }), []);
});

test("invalid prices are refused, and limits hold", () => {
  const valid = { providerId: "one", model: "m", rates: { input: "1" } };
  for (const [change, expected] of [
    [{ rates: { input: 1 } }, "invalid_price"], [{ rates: { input: "-1" } }, "invalid_price"], [{ rates: { other: "1" } }, "invalid_price"], [{ rates: null }, "invalid_price"], [{ rates: { input: "0.0000001" } }, "invalid_price"],
    [{ model: "" }, "invalid_model"], [{ model: 5 }, "invalid_model"], [{ providerId: "none" }, "unknown_provider"], [{ assumeUncached: "yes" }, "invalid_field"],
  ] as const) assert.throws(() => pricing.create({ ...valid, ...change }), code(expected), JSON.stringify(change));
  const { id } = pricing.create(valid);
  assert.throws(() => pricing.create(valid), code("price_exists"));
  assert.throws(() => pricing.update(randomUUID(), { rates: {}, basedOn: 1 }), code("not_found"));
  const insert = db.prepare("INSERT INTO price_versions VALUES (?, ?, ?, 1, NULL, NULL, NULL, NULL, NULL, 0, 1)");
  for (let version = 2; version <= PRICE_LIMITS.versions; version++) insert.run(randomUUID(), id, version);
  assert.throws(() => pricing.update(id, { rates: { input: "2" }, basedOn: PRICE_LIMITS.versions }), code("too_many_versions"));
});
