import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { ApiKeys } from "../../server/api-keys.ts";
import { attemptOf, entryOf } from "../support/history.ts";
import { Client, PASSWORD, startTing, type TestInstance } from "../support/ting.ts";

let ting: TestInstance;
let admin: Client;
beforeEach(async () => {
  ting = await startTing();
  await ting.history.ready;
  admin = new Client(ting.origin);
  await admin.login();
});
afterEach(() => ting.stop());

/** Queries have a thread of their own. After this, they see everything recorded so far. */
const settled = () => ting.history.status();
const PRICE = { providerId: "p1", model: "m", rates: { input: "1" } };
const READS = ["/api/usage", "/api/usage/requests", "/api/usage/requests/0f8fad5b-d9cb-469f-a165-70867728950e", "/api/console", "/api/history", "/api/pricing", "/api/pricing/x"];

test("usage, prices, logs and settings need an admin session at an accepted address; an inference key is no substitute", async () => {
  const { secret } = new ApiKeys(ting.db).create("client");
  const anonymous = new Client(ting.origin);
  for (const path of READS) {
    for (const headers of [{}, { authorization: `Bearer ${secret}` }, { "x-api-key": secret }]) assert.equal((await anonymous.send("GET", path, undefined, headers)).status, 401, path);
    assert.equal((await new Client(ting.tlsOrigin).send("GET", path, undefined, { cookie: admin.cookie })).status, 403, path);
    assert.equal((await fetch(`${ting.origin}/setup${path}`)).status, 404, "not on the recovery surface");
  }
  for (const [method, path] of [["PUT", "/api/history"], ["POST", "/api/pricing"], ["PUT", "/api/pricing/x"]] as const) {
    assert.equal((await anonymous.send(method, path, {})).status, 401);
    assert.equal((await admin.send(method, path, {}, { origin: "https://other.example" })).status, 403);
  }
  // An admin session is no inference key either.
  assert.equal((await admin.send("POST", "/v1/chat/completions", { model: "x" })).status, 401);
});

test("queries accept known, valid and bounded parameters only", async () => {
  for (const search of ["sort=cost", "from=1&from=2", "from=x", "from=5&to=5", "from=0&to=99999999999999", "limit=5", "key=a%20b", "alias=%27", "outcome=odd", "to=-1", "provider="]) {
    assert.equal((await admin.send("GET", `/api/usage?${search}`)).status, 400, search);
  }
  for (const search of ["limit=0", "limit=201", "limit=1e2", "before=1", "before=1.x", "before=1.2.3", "offset=5"]) assert.equal((await admin.send("GET", `/api/usage/requests?${search}`)).status, 400, search);
  for (const search of ["before=1.1&after=1", "after=x", "level=debug", "limit=5"]) assert.equal((await admin.send("GET", `/api/console?${search}`)).status, 400, search);
  const names = (await admin.send("GET", "/api/usage?private%20name=1")).json.error.message;
  assert.doesNotMatch(names, /private/);
});

test("requests are listed in pages, and one is found with its attempts", async () => {
  const at = Date.now() - 1_000;
  for (let i = 0; i < 7; i++) ting.history.record(entryOf({ at }, [attemptOf()]));
  await settled();
  const first = (await admin.send("GET", "/api/usage/requests?limit=5")).json;
  const second = (await admin.send("GET", `/api/usage/requests?limit=5&before=${first.next}`)).json;
  assert.deepEqual([first.requests.length, second.requests.length, second.next], [5, 2, null]);
  assert.equal(new Set([...first.requests, ...second.requests].map(({ traceId }: any) => traceId)).size, 7);
  const found = (await admin.send("GET", `/api/usage/requests/${first.requests[0].traceId}`)).json;
  assert.deepEqual([found.request.traceId, found.attempts.length, found.detail], [first.requests[0].traceId, 1, null]);
  assert.equal((await admin.send("GET", "/api/usage")).json.totals.requests, 7);
  assert.equal((await admin.send("GET", READS[2]!)).status, 404);
});

test("settings are validated, take effect at once and survive in the file", async () => {
  const initial = (await admin.send("GET", "/api/history")).json;
  assert.deepEqual(initial.settings, { detailEnabled: false, detailDays: 7, consoleDays: 7 });
  assert.equal(initial.status.state, "ok");
  for (const change of [{ detailEnabled: 1 }, { detailDays: 8 }, { detailDays: "7" }, { consoleDays: undefined }, { consoleDays: 0 }]) {
    assert.ok([400, 422].includes((await admin.send("PUT", "/api/history", { ...initial.settings, ...change })).status), JSON.stringify(change));
  }
  const next = { detailEnabled: true, detailDays: null, consoleDays: 180 };
  assert.deepEqual((await admin.send("PUT", "/api/history", next)).json.settings, next);
  assert.equal(ting.history.detailEnabled, true);
  assert.deepEqual((await admin.send("GET", "/api/history")).json.settings, next);
});

test("the console log tells what admins did, without names, texts or credentials", async () => {
  assert.equal((await new Client(ting.origin).login("wrong-synthetic-password")).status, 401);
  await admin.send("POST", "/api/keys", { name: "private-name" });
  await admin.send("POST", "/api/keys", { name: "" });
  await admin.send("POST", "/api/pricing", PRICE);
  await new Client(ting.origin).send("POST", "/api/keys", { name: "x" });
  await new Client(ting.origin).send("GET", "/api/keys");
  await settled();
  const { events, before, more } = (await admin.send("GET", "/api/console")).json;
  assert.deepEqual(events.map(({ summary }: any) => summary), ["An admin signed in.", "POST login was refused: invalid_credentials.", "POST keys succeeded.", "POST keys was refused: invalid_name.", "POST pricing was refused: unknown_provider."]);
  assert.deepEqual([before, more], [null, false]);
  assert.doesNotMatch(JSON.stringify(events), new RegExp(`private-name|wrong-synthetic|${PASSWORD}`));
  assert.deepEqual((await admin.send("GET", `/api/console?after=${events.at(-2).id}`)).json.events, [events.at(-1)]);
});

test("prices are created and edited over the API", async () => {
  const provider = (await admin.send("POST", "/api/providers", { name: "one", format: "openai-chat", baseUrl: "https://api.example.com/v1" })).json.provider;
  const { status, json: { price } } = await admin.send("POST", "/api/pricing", { ...PRICE, providerId: provider.id });
  assert.deepEqual([status, price.provider, price.current.version], [201, "one", 1]);
  assert.equal((await admin.send("PUT", `/api/pricing/${price.id}`, { rates: { input: "2" }, basedOn: 1 })).json.price.current.version, 2);
  assert.equal((await admin.send("PUT", `/api/pricing/${price.id}`, { rates: { input: "3" }, basedOn: 1 })).status, 409);
  assert.equal((await admin.send("GET", `/api/pricing/${price.id}`)).json.versions.length, 2);
  assert.equal((await admin.send("GET", "/api/pricing?model=M")).json.prices.length, 1);
  assert.equal((await admin.send("GET", "/api/pricing?model=other")).json.prices.length, 0);
});
