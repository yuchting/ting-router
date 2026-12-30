// Opaque parts of earlier answers with providers that use an account. The
// adapters are those of the release, with every address on this machine, and any
// request to another one fails the test before a connection is made.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import type { Accounts } from "../../server/accounts/accounts.ts";
import { claudeCode, googleAiUltra, googleAntigravity, openaiCodex, xaiGrok } from "../../server/accounts/providers.ts";
import type { VendorAdapter } from "../../server/accounts/vendor.ts";
import { Combos } from "../../server/combos.ts";
import { Egress, type EgressRequest } from "../../server/egress.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { openAccounts } from "../support/accounts.ts";
import { json, named, sse, startUpstream, TOOL_ANSWER, type FakeUpstream } from "../support/fake-upstream.ts";
import type { FakeVendor } from "../support/fake-vendor.ts";
import { ROUTES } from "../support/inference.ts";
import { Client, startTing, type TestInstance } from "../support/ting.ts";

type Json = Record<string, any>;
const DAY = 24 * 60 * 60 * 1000;

let api: FakeUpstream;
let ting: TestInstance;
let accounts: Accounts;
let closeAccounts: () => Promise<void>;
let secret: string;
/** Addresses that something wanted to reach and that are not the local server. */
let strays: string[];

beforeEach(async () => {
  api = await startUpstream();
  strays = [];
});
afterEach(async () => {
  await closeAccounts();
  await ting.stop();
  await api.close();
  assert.deepEqual(strays, [], "nothing else was to be reached");
});

/** Valid for so long that no adapter renews it. */
const tokens = (subject: string, scopes: string[]) => ({ accessToken: `synthetic-access-${subject}-0123456789`, refreshToken: `synthetic-refresh-${subject}`, expiresAt: Date.now() + 30 * DAY, scopes, subject, identity: `${subject}@example.com` });

/** A server with one signed-in account behind the Combo "best". */
async function start(t: TestContext, adapter: VendorAdapter, upstreamModel: string) {
  const { request } = Egress.prototype;
  t.mock.method(Egress.prototype, "request", function (this: Egress, options: EgressRequest) {
    if (options.url.origin !== api.origin) {
      strays.push(options.url.origin);
      throw new Error("This test reaches no other address.");
    }
    return request.call(this, options);
  });
  ting = await startTing({ privateUpstreams: new Set([api.origin]), vendors: [adapter] });
  const here = openAccounts(ting.db, ting.dataDir, { origin: api.origin } as FakeVendor, [adapter]);
  accounts = here.accounts;
  closeAccounts = () => here.egress.close();
  const admin = new Client(ting.origin);
  assert.equal((await admin.login()).status, 200);
  ({ secret } = (await admin.send("POST", "/api/keys", { name: "client" })).json);
  const { id } = signIn(adapter, null);
  const made = (await admin.send("POST", `/api/accounts/${id}/provider`, { name: "P" })).json;
  assert.ok(made.provider, JSON.stringify(made));
  const { provider } = made;
  await admin.send("PUT", `/api/providers/${provider.id}/models`, { models: [{ upstreamModel, alias: "direct" }] });
  const combos = new Combos(ting.db, here.providers);
  combos.create({ alias: "best", candidates: [combos.selectable().find(({ alias }) => alias === "direct")!.id] });
  return id;
}
const signIn = (adapter: VendorAdapter, accountId: string | null, subject = "user-1") =>
  accounts.store(adapter, { accountId, label: "Mine", clientId: "synthetic-client", redirect: null }, { ...tokens(subject, [...new Set([...adapter.scope.split(" "), ...adapter.requiredScopes])]), ...(adapter.info.id === "google-antigravity" ? { meta: { googleOauthClient: "unified" as const, googleProjectId: "synthetic-project" } } : {}) }, () => undefined).account;

const ask = async (protocol: Protocol, body: Json) => {
  const reply = await fetch(ting.origin + ROUTES[protocol], { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, "x-ting-session-id": "s", ...(protocol === "anthropic-messages" ? { "anthropic-version": "2023-06-01" } : {}) }, body: JSON.stringify({ model: "best", ...body }), signal: AbortSignal.timeout(20_000) });
  const text = await reply.text();
  assert.equal(reply.status, 200, text);
  return api.requests.at(-1)!;
};
const rows = () => {
  const path = join(ting.dataDir, "context.db");
  if (!existsSync(path)) return 0;
  const db = new DatabaseSync(path, { readOnly: true, timeout: 5_000 });
  try {
    return Number(db.prepare("SELECT count(*) AS n FROM signature_sidecar").get()?.n);
  } finally {
    db.close();
  }
};
const user = (content: string) => ({ role: "user", content });

test("a Claude account gets no signed part back, since its prompt begins with a checksum of the whole request, and nothing is stored", async (t) => {
  const adapter = claudeCode({ authOrigin: api.origin, tokenOrigin: api.origin, apiOrigin: api.origin });
  await start(t, adapter, "claude-sonnet-4-6");
  const thinking = { type: "thinking", thinking: "about", signature: "synthetic-signature" };
  const text = { type: "text", text: "Hello" };
  api.reply = json({ id: "msg_1", type: "message", role: "assistant", model: "m", content: [thinking, text], stop_reason: "end_turn", usage: { input_tokens: 4, output_tokens: 2 } });
  const first = await ask("anthropic-messages", { max_tokens: 16, messages: [user("hi")] });
  const next = await ask("anthropic-messages", { max_tokens: 16, messages: [user("hi"), { role: "assistant", content: [thinking, text] }, user("more")] });
  assert.deepEqual(next.body.messages, [user("hi"), { role: "assistant", content: [text] }, user("more")]);
  const [one, two] = [first, next].map(({ body }) => body.system[0].text as string);
  for (const line of [one, two]) assert.match(line!, /^x-anthropic-billing-header: .*; cch=[0-9a-f]{5};$/, "the adapter did its work");
  assert.notEqual(one, two);
  assert.equal("cache_control" in next.body.system[0], false);
  assert.equal(next.headers.authorization, "Bearer synthetic-access-user-1-0123456789");
  await ask("anthropic-messages", { max_tokens: 16, messages: [user("hi"), { role: "assistant", content: [text] }, user("more")] });
  assert.doesNotMatch(api.requests.at(-1)!.text, /synthetic-signature/, "nothing is put back either");
  assert.equal(rows(), 0);
});

const reasoning = { id: "rs_1", type: "reasoning", summary: [], encrypted_content: "synthetic-encrypted" };
const message = { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello", annotations: [] }] };
const stream = (items: Json[]) => {
  const response = (status: string, output: Json[]) => ({ id: "resp_1", object: "response", created_at: 1, status, error: null, incomplete_details: null, output, usage: null });
  // The last event leaves the items out, so that they have to be taken from the ones before it.
  return sse([{ type: "response.created", response: response("in_progress", []) }, ...items.flatMap((item, output_index) => [{ type: "response.output_item.added", output_index, item }, { type: "response.output_item.done", output_index, item }]), { type: "response.completed", response: response("completed", []) }].map(named));
};

for (const [name, adapterAt] of Object.entries({
  Codex: (origin: string) => openaiCodex({ issuer: origin, api: `${origin}/codex`, quotaUrl: `${origin}/usage` }),
  Grok: (origin: string) => xaiGrok({ issuer: origin, apiOrigin: origin }),
})) {
  test(`an account of ${name} gets its encrypted item back, with and without store: false, until somebody signs in anew`, async (t) => {
    const adapter = adapterAt(api.origin);
    const account = await start(t, adapter, "real-model");
    const input = [{ role: "system", content: "Be brief." }, user("hi")];
    const history = [...input, reasoning, message, user("more")];
    let expected = 0;
    for (const extra of [{ store: false }, {}] as Json[]) {
      for (const streamed of [false, true]) {
        const body = { ...extra, stream: streamed };
        api.reply = stream([reasoning, message]);
        const first = await ask("openai-responses", { ...body, input });
        assert.deepEqual([first.body.store, first.body.stream], [false, true], "what the account demands is not what the client has said");
        api.reply = stream([message]);
        const next = await ask("openai-responses", { ...body, input: history });
        assert.deepEqual(next.body.input.slice(2), [reasoning, message, user("more")], JSON.stringify(body));
        assert.deepEqual(next.body.input[0], first.body.input[0]);
      }
      if (extra.store !== false) expected = 1;
      assert.equal(rows(), expected, JSON.stringify(extra));
    }
    signIn(adapter, account);
    for (const extra of [{ store: false }, {}]) {
      const { body } = await ask("openai-responses", { ...extra, input: history });
      assert.deepEqual(body.input.slice(2), [message, user("more")]);
    }
  });
}

test("the routes of Google count as another protocol for every client, although they are listed as Chat Completions", async (t) => {
  const own = (origin: string) => ({ authOrigin: origin, tokenOrigin: origin });
  const adapters: [string, VendorAdapter, string][] = [
    ["Ultra", googleAiUltra({ ...own(api.origin), apiOrigin: api.origin }), "gemini-4-hydrogen"],
    ["Antigravity", googleAntigravity({ ...own(api.origin), userinfoUrl: `${api.origin}/userinfo`, cloudcodeOrigin: api.origin, inferenceOrigin: api.origin }), "gemini-3-flash"],
  ];
  for (const [index, [name, adapter, model]] of adapters.entries()) {
    if (index > 0) {
      await closeAccounts();
      await ting.stop();
      t.mock.restoreAll();
    }
    await start(t, adapter, model);
    const admin = new Client(ting.origin);
    await admin.login();
    const made = (await admin.send("POST", "/api/providers", { name: "Q", format: "openai-chat", baseUrl: `${api.origin}/q/v1`, apiKey: "sk-synthetic-key-of-q" })).json;
    assert.ok(made.provider, JSON.stringify(made));
    const { provider } = made;
    await admin.send("PUT", `/api/providers/${provider.id}/models`, { models: [{ upstreamModel: "real-q", alias: "q" }] });
    const { combos, models } = (await admin.send("GET", "/api/combos")).json;
    const candidates = ["direct", "q"].map((alias) => models.find((entry: Json) => entry.alias === alias).id as string);
    assert.equal((await admin.send("PATCH", `/api/combos/${combos[0].id}`, { candidates })).status, 200);
    const error = (extra: Json = {}) => json({ error: { code: 400, message: "Invalid value.", status: "INVALID_ARGUMENT", ...extra } }, 400);
    let refusal = error();
    api.reply = (res, request) => (request.url.startsWith("/q/") ? json(TOOL_ANSWER["openai-chat"].body) : refusal)(res, request);
    for (const protocol of ["openai-chat", "anthropic-messages"] as const) {
      api.requests.length = 0;
      const { url } = await ask(protocol, { messages: [user("hi")], ...(protocol === "anthropic-messages" ? { max_tokens: 16 } : {}) });
      assert.equal(url, "/q/v1/chat/completions", `${name}, ${protocol}`);
      assert.equal(api.requests.length, 2);
    }
    refusal = error({ type: "permission_error" });
    api.requests.length = 0;
    await assert.rejects(ask("openai-chat", { messages: [user("hi")] }), name);
    assert.equal(api.requests.length, 1, "a refusal is final");
  }
});
