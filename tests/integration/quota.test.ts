import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { Quotas } from "../../server/accounts/quota.ts";
import type { VendorAdapter } from "../../server/accounts/vendor.ts";
import { openDatabase } from "../../server/database.ts";
import { openAccounts, signedIn } from "../support/accounts.ts";
import { chatgptAt, CLIENT, startVendor, syntheticAt, TOKEN_PATH, type FakeVendor } from "../support/fake-vendor.ts";
import { tempDir } from "../support/temp.ts";

let dir: ReturnType<typeof tempDir>;
let db: DatabaseSync;
let vendor: FakeVendor;
let adapter: VendorAdapter;
let here: ReturnType<typeof openAccounts>;
let quotas: Quotas;
let id: string;

beforeEach(async () => {
  dir = tempDir();
  db = openDatabase(join(dir.path, "ting.db"));
  vendor = await startVendor();
  adapter = syntheticAt(vendor);
  const adapters = [adapter, chatgptAt(vendor)];
  here = openAccounts(db, dir.path, vendor, adapters);
  quotas = new Quotas(here.egress, here.accounts, new Map(adapters.map((item) => [item.info.id, item])), () => Date.now() + here.clock.ahead);
  here.accounts.saveApp(adapter, CLIENT, "http://127.0.0.1:9175/oauth-callback");
  ({ id } = signedIn(here.accounts, vendor, { adapter }));
});
afterEach(async () => {
  await here.egress.close();
  await vendor.close();
  db.close();
  dir.remove();
});

const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) => vendor.override.set("/quota", (res) => res.writeHead(status, { "content-type": "application/json", ...headers }).end(typeof body === "string" ? body : JSON.stringify(body)));
const state = () => quotas.list().find(({ account }) => account.id === id)!;
const MINUTE = 60_000;

test("quantities are shown exactly as reported; what is missing stays missing", async () => {
  const before = state();
  assert.deepEqual([before.state, before.items, before.readAt], ["never", [], null]);
  assert.equal(vendor.requests.length, 0, "a look at the page reads nothing");
  const reset = Date.now() + 50 * MINUTE;
  reply({ quotas: [{ name: "Requests", window: "5 hours", unit: "requests", limit: "100", used: "0", remaining: "99.5", reset }, { name: "Credit", unit: "USD", remaining: "12.3400" }] });
  const { state: now, items, readAt } = await quotas.refresh(id);
  assert.equal(now, "current");
  assert.ok(readAt);
  assert.deepEqual(items, [
    { name: "Requests", window: "5 hours", unit: "requests", limit: "100", used: "0", remaining: "99.5", resetsAt: reset },
    { name: "Credit", window: null, unit: "USD", limit: null, used: null, remaining: "12.3400", resetsAt: null },
  ]);
  const [request] = vendor.to("/quota");
  assert.deepEqual([request!.method, request!.body, request!.headers.authorization], ["GET", null, "Bearer synthetic-access-first-user-1"]);
});

test("readings are spaced out, shared, and marked when they get old or their period ends", async () => {
  reply({ quotas: [{ name: "Requests", limit: "5", reset: Date.now() + 10 * MINUTE }] });
  await Promise.all([quotas.refresh(id), quotas.refresh(id)]);
  const { nextAt } = await quotas.refresh(id);
  assert.equal(vendor.to("/quota").length, 1);
  assert.ok(nextAt! > Date.now() + 50_000);
  here.clock.ahead = 2 * MINUTE;
  assert.equal(state().state, "stale");
  here.clock.ahead = 11 * MINUTE;
  assert.equal(state().state, "expired");
  reply({ quotas: [] });
  const empty = await quotas.refresh(id);
  assert.deepEqual([empty.state, empty.items, empty.message], ["current", [], "The vendor reported no quantities for this account."]);
});

test("limits, refusals and failures are different states, keep the last numbers, and wait longer each time", async () => {
  reply({}, 429, { "retry-after": "600" });
  const limited = await quotas.refresh(id);
  assert.deepEqual([limited.state, limited.items], ["rate_limited", []]);
  assert.ok(limited.nextAt! > Date.now() + 9 * MINUTE);
  here.clock.ahead = 5 * MINUTE;
  await quotas.refresh(id);
  assert.equal(vendor.to("/quota").length, 1, "the vendor's pause is kept");

  here.clock.ahead = 11 * MINUTE;
  reply({ quotas: [{ name: "Requests", limit: "5" }] });
  assert.equal((await quotas.refresh(id)).state, "current");
  for (const [body, status, expected] of [["synthetic private text", 500, "stale"], ["{", 200, "stale"], [{ quotas: [{ name: "Requests", limit: "many" }] }, 200, "stale"], [{ quotas: [{ name: "a\u202eb", limit: "1" }] }, 200, "stale"], [{}, 200, "stale"], [{}, 403, "authentication_required"]] as const) {
    here.clock.ahead += 70 * MINUTE;
    vendor.lifetime = 100 * 3600;
    reply(body, status);
    const report = await quotas.refresh(id);
    assert.deepEqual([report.state, report.items.map(({ limit }) => limit)], [expected, ["5"]], JSON.stringify(body));
    assert.match(report.message!, /last successful reading/);
    assert.doesNotMatch(report.message!, /private/);
  }
});

test("an account that has to be signed in again is not asked, and a vendor without a quota never", async () => {
  reply({ quotas: [] });
  here.clock.ahead = 2 * 60 * MINUTE;
  vendor.override.set(TOKEN_PATH, (res) => res.writeHead(400, { "content-type": "application/json" }).end('{"error":"invalid_grant"}'));
  assert.equal((await quotas.refresh(id)).state, "authentication_required");
  assert.equal(vendor.to("/quota").length, 0);
  here.clock.ahead = 0;
  const plan = signedIn(here.accounts, vendor, { subject: "user-2" });
  const before = vendor.requests.length;
  const report = await quotas.refresh(plan.id);
  assert.deepEqual([report.state, report.items, report.manageUrl], ["unsupported", [], "https://chatgpt.com/settings/usage"]);
  assert.match(report.message!, /OpenAI documents no way/);
  assert.equal(vendor.requests.length, before);
});
