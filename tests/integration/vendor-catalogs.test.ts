// What Refresh Models makes of the catalog of each vendor. All answers are synthetic, in the documented or observed
// shape of the vendor. They show how an answer is understood, not that the real service gives it.
import assert from "node:assert/strict";
import type http from "node:http";
import { afterEach, beforeEach, test } from "node:test";
import { chatgptSiwc, claudeCode, githubCopilot, openaiCodex, xaiGrok } from "../../server/accounts/providers.ts";
import type { VendorAdapter } from "../../server/accounts/vendor.ts";
import { CLAUDE_OAUTH_MODELS } from "../../server/inference/claude-oauth.ts";
import type { Account } from "../../shared/account-types.ts";
import { PROVIDER_LIMITS } from "../../shared/provider-types.ts";
import { openAccounts, signedIn } from "../support/accounts.ts";
import { json } from "../support/fake-upstream.ts";
import { startVendor, type FakeVendor, type VendorRequest } from "../support/fake-vendor.ts";
import { Client, startTing, type TestInstance } from "../support/ting.ts";

let vendor: FakeVendor;
let ting: TestInstance;
let admin: Client;
let store: ReturnType<typeof openAccounts>;
let adapters: Record<"claude" | "copilot" | "grok" | "siwc" | "codex", VendorAdapter>;

beforeEach(async () => {
  vendor = await startVendor();
  const { origin } = vendor;
  adapters = {
    claude: claudeCode({ authOrigin: origin, tokenOrigin: origin, apiOrigin: origin }),
    copilot: githubCopilot({ issuer: origin, apiBase: origin, inferenceBase: origin }),
    grok: xaiGrok({ issuer: origin, apiOrigin: origin }),
    siwc: chatgptSiwc({ issuer: origin, api: `${origin}/v1` }),
    codex: openaiCodex({ issuer: origin, api: `${origin}/backend-api/codex` }),
  };
  ting = await startTing({ privateUpstreams: new Set([origin]), vendors: Object.values(adapters) });
  admin = new Client(ting.origin);
  await admin.login();
  store = openAccounts(ting.db, ting.dataDir, vendor, Object.values(adapters));
});
afterEach(async () => {
  await store.egress.close();
  await ting.stop();
  await vendor.close();
});

const account = (name: keyof typeof adapters) => signedIn(store.accounts, vendor, { adapter: adapters[name], label: name, subject: name });
const refresh = async ({ id }: Account) => (await admin.send("POST", `/api/accounts/${id}/models`, {})).json;
const answer = (body: unknown, status = 200) => (res: http.ServerResponse) => void json(body, status)(res, null as never);
const upstreamNames = () => ting.db.prepare("SELECT upstream_model FROM provider_models ORDER BY upstream_model").all().map((row) => String(row.upstream_model));
const mappings = () => ting.db.prepare("SELECT * FROM provider_models ORDER BY id").all().map((row) => ({ ...row }));

test("Grok: the ID that requests name is taken exactly, from every shape of the CLI's catalog", async () => {
  const grok = account("grok");
  vendor.api = answer({
    object: "list",
    data: [
      { id: "grok-build", model: "grok-build-0.1", name: "Grok Build", context_window: 256000, api_backend: "responses" },
      { modelId: "Grok_4.20:Fast", name: "shown name" },
      { id: "grok-4.5", object: "model" },
      { name: "nested", _meta: { model: "grok-nested" } },
      { id: "grok-internal", hidden: true },
    ],
  });
  const result = await refresh(grok);
  assert.deepEqual([result.outcome, result.added], ["complete", 4]);
  assert.match(result.message, /1 .*left out/);
  assert.deepEqual(vendor.requests.map(({ method, path }) => [method, path]), [["GET", "/v1/models"]], "the existing endpoint only");
  assert.deepEqual(upstreamNames(), ["Grok_4.20:Fast", "grok-4.5", "grok-build-0.1", "grok-nested"]);
  vendor.api = answer({ models: [{ model_id: "grok-wrapped", supported_in_api: false }, "grok-plain"] });
  assert.equal((await refresh(grok)).added, 2);
  assert.deepEqual(upstreamNames().filter((name) => /wrapped|plain/.test(name)), ["grok-plain", "grok-wrapped"]);
  // An entry without an ID is not replaced by its title.
  vendor.api = answer({ data: [{ name: "Only a title" }, { id: "grok-new" }] });
  const partial = await refresh(grok);
  assert.deepEqual([partial.outcome, partial.found, partial.added], ["partial", 1, 1]);
});

test("Grok: a model that the catalog assigns to another API than the one of this route is left out, in both spellings", async () => {
  const grok = account("grok");
  // The three values that the guide of the CLI documents, and one that it does not.
  for (const field of ["api_backend", "apiBackend"]) {
    vendor.api = answer({
      data: [
        { model: `${field}/Responses-OK`, [field]: "responses" }, { id: `${field}/nested-ok`, _meta: { [field]: "responses" } }, { id: `${field}/null`, [field]: null },
        { model: `${field}/no-chat`, [field]: "chat_completions" }, { model: `${field}/no-messages`, [field]: "messages" }, { model: `${field}/no-other`, [field]: "synthetic-other" },
        { id: `${field}/no-nested`, _meta: { [field]: "messages" } },
      ],
    });
    const result = await refresh(grok);
    assert.deepEqual([result.outcome, result.found, result.added], ["complete", 3, 3], field);
    assert.match(result.message, /4 .*left out/, field);
    assert.deepEqual(upstreamNames().filter((name) => name.startsWith(field)), [`${field}/Responses-OK`, `${field}/nested-ok`, `${field}/null`]);
  }
  // Two fields that disagree are no support, and a value that is no name cannot be judged.
  vendor.api = answer({ data: [{ id: "no-both", api_backend: "responses", apiBackend: "messages" }, { id: "both", api_backend: "responses", apiBackend: "responses" }, { id: "no-odd", api_backend: ["responses"] }, { id: "legacy" }, "plain"] });
  const mixed = await refresh(grok);
  assert.deepEqual([mixed.outcome, mixed.found, mixed.added], ["partial", 3, 3]);
  assert.deepEqual(upstreamNames().filter((name) => !name.includes("/")), ["both", "legacy", "plain"]);
  assert.deepEqual([...new Set(vendor.requests.map(({ method, path }) => `${method} ${path}`))], ["GET /v1/models"], "no other endpoint is asked");
});

test("Copilot: only models that the account may use, for chat, on the endpoint of this release, are published", async () => {
  const copilot = account("copilot");
  const chat = { capabilities: { type: "chat" }, model_picker_enabled: true };
  vendor.api = answer({
    data: [
      { id: "gpt-old", ...chat },
      { id: "gpt-enabled", ...chat, policy: { state: "enabled", terms: "t" }, supported_endpoints: ["/chat/completions", "/responses"] },
      { id: "no-disabled", ...chat, policy: { state: "disabled" }, supported_endpoints: ["/chat/completions"] },
      { id: "no-unconfigured", ...chat, policy: { state: "unconfigured" } },
      { id: "no-responses-only", ...chat, policy: { state: "enabled" }, supported_endpoints: ["/responses", "ws:/responses"] },
      { id: "no-endpoints", ...chat, supported_endpoints: [] },
      { id: "no-embedding", capabilities: { type: "embeddings" } },
      { id: "no-hidden", ...chat, model_picker_enabled: false },
    ],
  });
  const result = await refresh(copilot);
  assert.deepEqual([result.outcome, result.found, result.added], ["complete", 2, 2]);
  assert.match(result.message, /6 .*left out/);
  assert.deepEqual(upstreamNames(), ["gpt-enabled", "gpt-old"]);
  const before = mappings();

  vendor.api = answer({ data: [{ id: "gpt-old", ...chat, policy: { state: "disabled" } }] });
  const none = await refresh(copilot);
  assert.deepEqual([none.outcome, none.found, none.added], ["complete", 0, 0]);
  assert.match(none.message, /left out/);
  // What cannot be read is not taken for a permission.
  vendor.api = answer({ data: [{ id: "odd-policy", ...chat, policy: "yes" }, { id: "odd-endpoints", ...chat, supported_endpoints: "/chat/completions" }, { id: "gpt-old", ...chat }] });
  const odd = await refresh(copilot);
  assert.deepEqual([odd.outcome, odd.found, odd.added], ["partial", 1, 0]);
  for (const body of [{ models: [{ id: "x" }] }, { data: { id: "x" } }, { status: "ok" }]) {
    vendor.api = answer(body);
    assert.deepEqual([(await refresh(copilot)).outcome, mappings()], ["unsupported", before], JSON.stringify(body));
  }
});

test("Claude: the built-in names stand in only for a list that does not exist, never for one that is broken", async () => {
  const claude = account("claude");
  const broken: [string, FakeVendor["api"], string][] = [
    ["another body", answer({ status: "ok" }), "unsupported"], ["data is no list", answer({ data: {} }), "unsupported"], ["no JSON", answer("<html></html>"), "unsupported"], ["null", answer("null"), "unsupported"],
    ["refused", answer({}, 401), "failed"], ["down", answer({}, 503), "failed"], ["lost", (res) => res.destroy(), "failed"],
  ];
  for (const [name, api, outcome] of broken) {
    vendor.api = api;
    const result = await refresh(claude);
    assert.deepEqual([result.outcome, result.builtIn, result.found, result.provider], [outcome, false, 0, null], name);
    assert.notEqual(result.message, null);
  }
  vendor.api = answer({ status: "ok" });
  const malformed = (await refresh(claude)).message;
  assert.deepEqual(mappings(), []);
  for (const status of [404, 405, 501]) {
    vendor.api = answer({}, status);
    const result = await refresh(claude);
    assert.deepEqual([result.outcome, result.builtIn, result.found], ["complete", true, CLAUDE_OAUTH_MODELS.length], String(status));
    assert.notEqual(result.message, malformed);
  }
  assert.deepEqual(upstreamNames(), [...CLAUDE_OAUTH_MODELS].sort());
});

test("Claude: a list that says there is more, but not where, is incomplete; duplicates count once, also at the limit", async () => {
  const claude = account("claude");
  let number = 0;
  for (const last of [undefined, null, 7, "", "x".repeat(513)]) {
    vendor.requests.length = 0;
    number += 1;
    vendor.api = answer({ data: [{ id: `claude-${number}` }], has_more: true, last_id: last });
    const result = await refresh(claude);
    assert.deepEqual([result.outcome, result.found, result.added], ["partial", 1, 1], String(last));
    assert.match(result.message, /incomplete/);
    assert.equal(vendor.to("/v1/models").length, 1, "no page is guessed");
  }
  for (const more of ["yes", undefined]) {
    vendor.api = answer({ data: [{ id: "claude-1" }], has_more: more });
    assert.equal((await refresh(claude)).outcome, "partial", String(more));
  }
  vendor.api = answer({ data: [], has_more: true });
  assert.equal((await refresh(claude)).outcome, "failed", "an empty beginning is no empty list");
  // The second page points back to the first one.
  const page = (pages: Record<string, unknown>) => (res: http.ServerResponse, { search }: VendorRequest) => answer(pages[new URLSearchParams(search).get("after_id") ?? "first"])(res);
  vendor.api = page({ first: { data: [{ id: "a" }], has_more: true, last_id: "a" }, a: { data: [{ id: "b" }], has_more: true, last_id: "a" } });
  const repeated = await refresh(claude);
  assert.deepEqual([repeated.outcome, repeated.found], ["partial", 2]);
  vendor.api = page({ first: { data: [{ id: "a" }], has_more: true, last_id: "a" }, a: { status: "ok" } });
  assert.deepEqual([(await refresh(claude)).outcome, (await refresh(claude)).builtIn], ["partial", false], "a later page that is broken");

  const other = signedIn(store.accounts, vendor, { adapter: adapters.claude, label: "full", subject: "full" });
  const names = Array.from({ length: PROVIDER_LIMITS.models }, (_, index) => ({ id: `m-${index}` }));
  vendor.api = page({ first: { data: names, has_more: true, last_id: "m" }, m: { data: [names[0], names.at(-1)], has_more: false } });
  const full = await refresh(other);
  assert.deepEqual([full.outcome, full.found, full.added, full.message], ["complete", PROVIDER_LIMITS.models, PROVIDER_LIMITS.models, null], "duplicates at the limit are not missing models");
  vendor.api = page({ first: { data: names, has_more: true, last_id: "m" }, m: { data: [{ id: "one-more" }], has_more: false } });
  assert.deepEqual([(await refresh(other)).outcome, upstreamNames().includes("one-more")], ["partial", false]);
});

test("ChatGPT: only the documented list for a plan is read, and only what OpenAI marks to be shown", async () => {
  const siwc = account("siwc");
  // developers.openai.com/siwc/token-sharing-open-source/models-and-inference: .models[] | select(.visibility == "list")
  vendor.api = answer({ models: [{ slug: "gpt-Shown", display_name: "Shown", visibility: "list" }, { slug: "gpt-hidden", visibility: "hide" }, { slug: "gpt-unmarked" }] });
  const result = await refresh(siwc);
  assert.deepEqual([result.outcome, result.found, result.added], ["complete", 1, 1]);
  assert.deepEqual(upstreamNames(), ["gpt-Shown"]);
  const before = mappings();
  // The list of the Platform API has models that a plan does not include, so its shape is not accepted here.
  for (const body of [{ object: "list", data: [{ id: "gpt-platform" }] }, [{ id: "gpt-platform" }], { models: { slug: "x" } }]) {
    vendor.api = answer(body);
    assert.deepEqual([(await refresh(siwc)).outcome, mappings()], ["unsupported", before]);
  }
});

test("a broken catalog changes no mapping of any vendor", async () => {
  const good: Record<string, unknown> = { claude: { data: [{ id: "m" }], has_more: false }, copilot: { data: [{ id: "m" }] }, grok: { data: [{ id: "m" }] }, siwc: { models: [{ slug: "m", visibility: "list" }] }, codex: { models: [{ slug: "m" }] } };
  for (const name of ["claude", "copilot", "grok", "siwc", "codex"] as const) {
    const signed = account(name);
    vendor.api = answer(good[name]);
    assert.equal((await refresh(signed)).added, 1, name);
    const before = mappings();
    for (const api of [answer({ status: "ok" }), answer({}, 500), answer({ data: null, models: null }), ((res) => res.destroy()) as FakeVendor["api"]]) {
      vendor.api = api;
      const result = await refresh(signed);
      assert.deepEqual([result.added, result.provider, mappings()], [0, null, before], name);
      assert.notEqual(result.outcome, "complete", name);
    }
  }
});
