import assert from "node:assert/strict";
import type http from "node:http";
import { afterEach, beforeEach, test } from "node:test";
import { json, sse, startUpstream, TOOL_ANSWER, type FakeUpstream } from "../support/fake-upstream.ts";
import { openaiCodex } from "../../server/accounts/providers.ts";
import { startVendor, type FakeVendor } from "../support/fake-vendor.ts";
import { Client, startTing, type TestInstance } from "../support/ting.ts";
import { Accounts } from "../../server/accounts/accounts.ts";
import { Egress } from "../../server/egress.ts";
import { OAuthClient } from "../../server/accounts/oauth-client.ts";
import { Providers } from "../../server/providers.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { join } from "node:path";

let vendor: FakeVendor;
let upstream: FakeUpstream;
let ting: TestInstance;
let admin: Client;
let accountId: string;
let secret: string;

beforeEach(async () => {
  vendor = await startVendor();
  upstream = await startUpstream();
  const codex = openaiCodex({ issuer: vendor.origin, api: `${vendor.origin}/backend-api/codex` });
  ting = await startTing({ privateUpstreams: new Set([vendor.origin, upstream.origin]), vendors: [codex] });
  const secrets = new SecretStore(ting.db, join(ting.dataDir, "provider.key"));
  const egress = new Egress(ting.db, secrets, new Set([vendor.origin, upstream.origin]));
  const providers = new Providers(ting.db, secrets, new Set([vendor.origin, upstream.origin]), new Set([codex.info.id]));
  const accounts = new Accounts(ting.db, secrets, providers, new OAuthClient(egress), new Map([[codex.info.id, codex]]));
  const stored = accounts.store(
    codex,
    { accountId: null, label: "Codex Main", clientId: "synthetic-client", redirect: null },
    { accessToken: "synthetic-access", refreshToken: "synthetic-refresh", expiresAt: Date.now() + 3_600_000, scopes: codex.scope.split(" "), subject: "u1", identity: "u1@example.com" },
    () => undefined,
  );
  accountId = stored.account.id;
  await egress.close();

  admin = new Client(ting.origin);
  await admin.login();
  ({ secret } = (await admin.send("POST", "/api/keys", { name: "client" })).json);
  vendor.api = (res: http.ServerResponse, { path }: { path: string }) => {
    if (path.includes("/models")) return json({ models: [{ slug: "real-model", visibility: "list" }] })(res, null as never);
    return sse(TOOL_ANSWER["openai-responses"].events)(res, null as never);
  };
});

afterEach(async () => {
  await ting.stop();
  await vendor.close();
  await upstream.close();
});

test("vendor custom headers API edits, deletes, adds, blocks security headers, resets, and applies live", async () => {
  const initial = (await admin.send("GET", "/api/accounts")).json.vendors.find((v: any) => v.id === "codex");
  assert.equal(initial.signIn.hasCustomHeaders, false);
  assert.ok(initial.signIn.defaultHeaders.some((h: any) => h.name === "originator"));
  assert.deepEqual(initial.signIn.customHeaders, initial.signIn.defaultHeaders);

  // Blocked header rejected with 422.
  const bad = await admin.send("PUT", "/api/accounts/vendors/codex/headers", {
    headers: [{ name: "Authorization", value: "Bearer evil" }],
  });
  assert.equal(bad.status, 422);
  assert.equal(bad.json.error.code, "reserved_header");

  // Edit User-Agent, delete originator, add X-Custom.
  const saved = await admin.send("PUT", "/api/accounts/vendors/codex/headers", {
    headers: [
      { name: "User-Agent", value: "custom-ua/2.0" },
      { name: "version", value: "9.9.9" },
      { name: "X-Custom", value: "abc" },
    ],
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.vendor.signIn.hasCustomHeaders, true);
  assert.deepEqual(
    saved.json.vendor.signIn.customHeaders.map((h: any) => [h.name, h.value]),
    [["User-Agent", "custom-ua/2.0"], ["version", "9.9.9"], ["X-Custom", "abc"]],
  );

  // Add a custom model via account API and test it directly.
  const added = await admin.send("POST", `/api/accounts/${accountId}/models/custom`, { upstreamModel: "real-model" });
  assert.equal(added.status, 201);
  assert.equal(added.json.model.alias, "codex/real-model");
  const tested = await admin.send("POST", `/api/accounts/${accountId}/models/test`, { upstreamModel: "real-model", acceptCost: true });
  assert.equal(tested.status, 200);
  assert.equal(tested.json.outcome, "passed");

  // Live inference sends edited/added headers and omits deleted originator.
  const res = await fetch(`${ting.origin}/v1/responses`, {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "codex/real-model", input: "hi" }),
  });
  assert.equal(res.status, 200);
  const sentHeaders = vendor.to("/backend-api/codex/responses").at(-1)!.headers;
  assert.equal(sentHeaders["user-agent"], "custom-ua/2.0");
  assert.equal(sentHeaders.version, "9.9.9");
  assert.equal(sentHeaders["x-custom"], "abc");
  assert.equal(sentHeaders.originator, undefined);

  // Reset restores defaults.
  const reset = await admin.send("PUT", "/api/accounts/vendors/codex/headers", { reset: true });
  assert.equal(reset.status, 200);
  assert.equal(reset.json.vendor.signIn.hasCustomHeaders, false);
  assert.deepEqual(reset.json.vendor.signIn.customHeaders, reset.json.vendor.signIn.defaultHeaders);
});
