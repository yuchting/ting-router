import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import { after, before, test } from "node:test";
import { Accounts } from "../../server/accounts/accounts.ts";
import { OAuthClient } from "../../server/accounts/oauth-client.ts";
import { googleAiUltra } from "../../server/accounts/providers.ts";
import { Egress } from "../../server/egress.ts";
import { renderSystemInjection } from "../../server/modifier-injection.ts";
import { MCP_TOOLS } from "../../server/mcp/protocol.ts";
import { PromptPacks } from "../../server/prompt-packs.ts";
import { Providers } from "../../server/providers.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { createCertificate, startSocksProxy, trust, type TunnelProxy } from "../support/egress-fixtures.ts";
import { json, startUpstream, TOOL_ANSWER, type FakeUpstream } from "../support/fake-upstream.ts";
import { listenLoopback, type Listening } from "../support/proxy.ts";
import { Client, startTing, type TestInstance } from "../support/ting.ts";
import type { ModifierPreviewResponse, VerifyTokensResponse } from "../../shared/modifier-preview-types.ts";

let upstream: FakeUpstream;
let ting: TestInstance;
let admin: Client;
let proxy: TunnelProxy;
let officialServer: Listening;
let untrustOfficial: () => void;
const GOOGLE_HOST = "generativelanguage.googleapis.com";
const ANTH_HOST = "api.anthropic.com";
let googleRequests: { url: string; headers: http.IncomingHttpHeaders; body: unknown }[] = [];
let googleReply = { status: 200, body: { totalTokens: 77 } as Record<string, unknown>, location: "" };
let anthOfficialRequests: { url: string; headers: http.IncomingHttpHeaders; body: unknown }[] = [];
let anthOfficialReply: { status: number; body: Record<string, unknown> } = { status: 200, body: { input_tokens: 99 } };

const readBody = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });

before(async () => {
  const cert = createCertificate(GOOGLE_HOST, ANTH_HOST);
  untrustOfficial = trust(cert);
  officialServer = await listenLoopback(
    https.createServer(cert, (req: IncomingMessage, res: ServerResponse) => {
      void readBody(req).then((raw) => {
        const host = String(req.headers.host ?? "").split(":")[0];
        if (host === ANTH_HOST) {
          anthOfficialRequests.push({ url: req.url ?? "", headers: req.headers, body: raw ? JSON.parse(raw) : null });
          res.writeHead(anthOfficialReply.status, { "content-type": "application/json" }).end(JSON.stringify(anthOfficialReply.body));
          return;
        }
        googleRequests.push({ url: req.url ?? "", headers: req.headers, body: raw ? JSON.parse(raw) : null });
        if (googleReply.location) {
          res.writeHead(googleReply.status, { Location: googleReply.location }).end();
          return;
        }
        res.writeHead(googleReply.status, { "content-type": "application/json" }).end(JSON.stringify(googleReply.body));
      });
    }),
    { scheme: "https" },
  );

  upstream = await startUpstream();
  proxy = await startSocksProxy({ port: Number(new URL(officialServer.origin).port) });
  ting = await startTing({
    privateUpstreams: new Set([upstream.origin]),
    vendors: [googleAiUltra({ apiOrigin: upstream.origin })],
  });
  admin = new Client(ting.origin);
  await admin.login();
});

after(async () => {
  await ting?.stop();
  await upstream?.close();
  await proxy?.close();
  await officialServer?.close();
  untrustOfficial?.();
});

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

test("preview endpoints enforce admin auth and Origin checks", async () => {
  const anon = new Client(ting.origin);
  for (const path of ["/api/modifiers/preview", "/api/modifiers/preview/verify-tokens"]) {
    assert.equal((await anon.send("POST", path, { rules: [] })).status, 401);
    const badOrigin = await fetch(`${ting.origin}${path}`, {
      method: "POST",
      headers: {
        cookie: admin.cookie,
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ rules: [] }),
    });
    assert.equal(badOrigin.status, 403);
  }
});

test("POST /api/modifiers/preview renders draft and saved rules byte-identical with truthful containerOverheadBytes and zero DB writes", async () => {
  const packs = new PromptPacks(ting.db);
  const { pack: custom } = (await admin.send("POST", "/api/prompt-packs", {
    slug: "helper",
    name: "Helper",
    description: "Helpful recallable skill.",
    content: "Always check tests first.",
  })).json;
  assert.ok(custom.id);
  const { profile } = (await admin.send("POST", "/api/modifiers", {
    name: "Preview Profile",
    rules: [
      { type: "prompt-pack", version: 1, options: { pack: "caveman" } },
      { type: "prompt-pack", version: 1, options: { pack: "helper", mode: "recallable" } },
    ],
  })).json;

  const { provider } = (await admin.send("POST", "/api/providers", {
    name: "chat-gw",
    format: "openai-chat",
    baseUrl: `${upstream.origin}/v1`,
    apiKey: "sk-synthetic-gw",
  })).json;
  assert.equal((await admin.send("PUT", `/api/providers/${provider.id}/models`, { models: [{ upstreamModel: "m1", alias: "m1" }] })).status, 200);
  const modelId = (await admin.send("GET", "/api/combos")).json.models[0].id;
  assert.equal((await admin.send("POST", "/api/combos", { alias: "combo-preview", candidates: [modelId], profileId: profile.id })).status, 201);
  const { secret } = (await admin.send("POST", "/api/keys", { name: "preview-client" })).json;

  const beforeRevisions = ting.db.prepare("SELECT count(*) AS n FROM modifier_revisions").get()!.n;
  const beforeProfiles = ting.db.prepare("SELECT count(*) AS n FROM modifier_profiles").get()!.n;
  const contextPath = `${ting.dataDir}/context.db`;
  assert.equal(existsSync(contextPath), false);

  const savedRes = await admin.send("POST", "/api/modifiers/preview", { profileId: profile.id });
  assert.equal(savedRes.status, 200, savedRes.text);
  const saved = savedRes.json as ModifierPreviewResponse;

  const draftRes = await admin.send("POST", "/api/modifiers/preview", {
    rules: [
      { type: "prompt-pack", version: 1, options: { pack: "caveman" } },
      { type: "prompt-pack", version: 1, options: { pack: "helper", mode: "recallable" } },
    ],
  });
  assert.equal(draftRes.status, 200, draftRes.text);
  const draft = draftRes.json as ModifierPreviewResponse;
  assert.deepEqual(draft, saved);

  const cavemanText = packs.snapshot("caveman", 1)!.text;
  const expected = renderSystemInjection({
    skills: [
      { mode: "inline", slug: "caveman", content: cavemanText },
      { mode: "recallable", slug: "helper", version: 1, description: "Helpful recallable skill.", filesManifest: ["SKILL.md"] },
    ],
  });
  assert.equal(saved.systemContainer, expected.systemContainer);
  assert.equal(saved.mcpContainer, expected.mcpContainer);
  assert.equal(saved.combinedText, expected.containers.join("\n\n"));
  assert.equal(saved.textSha256, sha256(saved.combinedText));
  assert.equal(saved.requiresMcp, true);
  assert.deepEqual(saved.requiredMcpTools, ["ting_router_read_skill"]);
  assert.equal(saved.rows.length, 2);
  const itemBytes = saved.rows.reduce((sum, row) => sum + row.bytes, 0);
  const overhead = (saved as unknown as { containerOverheadBytes: number }).containerOverheadBytes;
  assert.equal(typeof overhead, "number");
  assert.ok(overhead > 0, "containerOverheadBytes must be > 0 when containers are rendered");
  assert.equal(itemBytes + overhead, saved.subtotal.bytes);
  assert.equal(saved.mcpSchemaRow.kind, "mcp-tools-schema");
  assert.equal(saved.mcpSchemaRow.bytes, Buffer.byteLength(JSON.stringify(MCP_TOOLS)));

  // Compare byte-for-byte with actual gateway injection.
  upstream.reply = json(TOOL_ANSWER["openai-chat"].body);
  const gwRes = await fetch(`${ting.origin}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", "x-ting-session-id": "byte-check" },
    body: JSON.stringify({
      model: "combo-preview",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "mcp__ting-router__ting_router_read_skill", parameters: { type: "object" } } }],
    }),
  });
  assert.equal(gwRes.status, 200, await gwRes.text());
  const sentMessages = (upstream.requests.at(-1)!.body as { messages: { role: string; content: string }[] }).messages;
  assert.equal(sentMessages[0]!.content, saved.systemContainer);
  assert.equal(sentMessages[1]!.content, saved.mcpContainer);

  // Empty draft
  const emptyRes = await admin.send("POST", "/api/modifiers/preview", { rules: [] });
  assert.equal(emptyRes.status, 200);
  const empty = emptyRes.json as ModifierPreviewResponse;
  assert.equal((empty as unknown as { containerOverheadBytes: number }).containerOverheadBytes, 0);
  assert.equal(empty.systemContainer, null);
  assert.equal(empty.mcpContainer, null);
  assert.equal(empty.combinedText, "");
  assert.equal(empty.requiresMcp, false);
  assert.equal(empty.rows.length, 0);
  assert.equal(empty.subtotal.bytes, 0);

  // Zero DB writes
  assert.equal(ting.db.prepare("SELECT count(*) AS n FROM modifier_revisions").get()!.n, beforeRevisions);
  assert.equal(ting.db.prepare("SELECT count(*) AS n FROM modifier_profiles").get()!.n, beforeProfiles);
  assert.equal(existsSync(contextPath), false);
});

test("verify-tokens supports provider/model selection, labels non-official hosts provider_reported, prefers official default, and does not cache pre-change results", async () => {
  // Non-official Anthropic-compatible provider (loopback) with 2 models
  const { provider: anthCompat } = (await admin.send("POST", "/api/providers", {
    name: "aaa-compat",
    format: "anthropic-messages",
    baseUrl: `${upstream.origin}/anth-compat`,
    apiKey: "sk-synthetic-compat-secret",
  })).json;
  await admin.send("PUT", `/api/providers/${anthCompat.id}/models`, {
    models: [
      { upstreamModel: "compat-a", alias: "compat-a" },
      { upstreamModel: "compat-b", alias: "compat-b" },
    ],
  });

  // Official Anthropic host via SOCKS5 egress proxy with 2 models
  assert.equal((await admin.send("PUT", "/api/egress", { enabled: true, proxyUrl: proxy.url, credential: null, testUrl: "https://www.google.com" })).status, 200);
  const { provider: anthOfficial } = (await admin.send("POST", "/api/providers", {
    name: "zzz-official",
    format: "anthropic-messages",
    baseUrl: `https://${ANTH_HOST}`,
    apiKey: "sk-synthetic-official-secret",
  })).json;
  await admin.send("PUT", `/api/providers/${anthOfficial.id}/models`, {
    models: [
      { upstreamModel: "claude-sonnet-4-5", alias: "off-sonnet" },
      { upstreamModel: "claude-opus-4-5", alias: "off-opus" },
    ],
  });

  const rules = [{ type: "prompt-pack", version: 1, options: { pack: "caveman" } }];

  // Preview lists both providers and prefers official host as default despite alphabetical order
  const previewRes = await admin.send("POST", "/api/modifiers/preview", { rules });
  assert.equal(previewRes.status, 200);
  const anthVerifier = previewRes.json.verifiers.anthropic;
  assert.equal(anthVerifier.available, true);
  assert.equal(anthVerifier.providerId, anthOfficial.id);
  assert.equal(anthVerifier.official, true);
  assert.equal(anthVerifier.host, ANTH_HOST);
  assert.equal(anthVerifier.options.length, 2);
  assert.deepEqual(anthVerifier.options[0].models, ["claude-opus-4-5", "claude-sonnet-4-5"]);

  // Default verification hits official host and returns status "exact"
  anthOfficialRequests = [];
  anthOfficialReply = { status: 200, body: { input_tokens: 150 } };
  const defRes = await admin.send("POST", "/api/modifiers/preview/verify-tokens", { rules });
  assert.equal(defRes.status, 200);
  const defAnth = defRes.json.anthropic;
  assert.equal(defAnth.status, "exact");
  assert.equal(defAnth.official, true);
  assert.equal(defAnth.host, ANTH_HOST);
  assert.equal(defAnth.tokens, 150);
  assert.equal(anthOfficialRequests.length, 1);

  // Explicit selection of non-official Anthropic-compatible provider + 2nd model -> status "provider_reported", NEVER "exact"
  // Turn off proxy temporarily for loopback direct upstream call.
  await admin.send("PUT", "/api/egress", { enabled: false, proxyUrl: null, credential: null, testUrl: "https://www.google.com" });
  upstream.requests.length = 0;
  upstream.reply = json({ input_tokens: 161 });
  const compatRes = await admin.send("POST", "/api/modifiers/preview/verify-tokens", {
    rules,
    anthropic: { providerId: anthCompat.id, model: "compat-b" },
  });
  assert.equal(compatRes.status, 200, compatRes.text);
  const compatAnth = compatRes.json.anthropic;
  assert.equal(compatAnth.status, "provider_reported");
  assert.equal(compatAnth.official, false);
  assert.equal(compatAnth.host, new URL(upstream.origin).host);
  assert.equal(compatAnth.model, "compat-b");
  assert.equal(compatAnth.tokens, 161);
  assert.equal(compatAnth.cached, false);
  assert.ok(compatAnth.includes.includes(new URL(upstream.origin).host));
  const compatCall = upstream.requests.filter((r) => r.url === "/anth-compat/v1/messages/count_tokens");
  assert.equal(compatCall.length, 1);
  assert.equal((compatCall[0]!.body as { model: string }).model, "compat-b");

  // Second call hits cache
  const compatCached = await admin.send("POST", "/api/modifiers/preview/verify-tokens", {
    rules,
    anthropic: { providerId: anthCompat.id, model: "compat-b" },
  });
  assert.equal(compatCached.json.anthropic.status, "provider_reported");
  assert.equal(compatCached.json.anthropic.cached, true);

  // Invalid model or unknown provider rejected with 422
  assert.equal(
    (await admin.send("POST", "/api/modifiers/preview/verify-tokens", {
      rules,
      anthropic: { providerId: anthCompat.id, model: "not-configured" },
    })).status,
    422,
  );
  assert.equal(
    (await admin.send("POST", "/api/modifiers/preview/verify-tokens", {
      rules,
      anthropic: { providerId: "missing", model: "x" },
    })).status,
    422,
  );

  // In-flight provider mutation must NOT cache the pre-change result!
  let releaseFirst!: () => void;
  let firstStarted!: () => void;
  const startedPromise = new Promise<void>((r) => { firstStarted = r; });
  const gatePromise = new Promise<void>((r) => { releaseFirst = r; });
  upstream.reply = (res) => {
    firstStarted();
    void gatePromise.then(() => {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ input_tokens: 111 }));
    });
  };
  const inflightPromise = admin.send("POST", "/api/modifiers/preview/verify-tokens", {
    rules,
    anthropic: { providerId: anthCompat.id, model: "compat-a" },
  });
  await startedPromise;
  // Mutate provider while count_tokens is in flight.
  const connId = (await admin.send("GET", "/api/providers")).json.providers.find((p: { id: string }) => p.id === anthCompat.id).connections[0].id;
  await admin.send("PATCH", `/api/providers/${anthCompat.id}/connections/${connId}`, { apiKey: "sk-synthetic-compat-rotated" });
  releaseFirst();
  const firstOut = await inflightPromise;
  assert.equal(firstOut.status, 200);
  assert.equal(firstOut.json.anthropic.tokens, 111);
  assert.equal(firstOut.json.anthropic.cached, false);

  // Next request MUST miss cache because the first result was obtained before the rotation!
  upstream.reply = json({ input_tokens: 222 });
  const afterRotate = await admin.send("POST", "/api/modifiers/preview/verify-tokens", {
    rules,
    anthropic: { providerId: anthCompat.id, model: "compat-a" },
  });
  assert.equal(afterRotate.status, 200);
  assert.equal(afterRotate.json.anthropic.tokens, 222);
  assert.equal(afterRotate.json.anthropic.cached, false);

  // Google official provider with 2 models via SOCKS5 proxy
  await admin.send("PUT", "/api/egress", { enabled: true, proxyUrl: proxy.url, credential: null, testUrl: "https://www.google.com" });
  const { provider: gProv } = (await admin.send("POST", "/api/providers", {
    name: "gemini-official",
    format: "openai-chat",
    baseUrl: `https://${GOOGLE_HOST}/v1beta/openai`,
    apiKey: "AIza-synthetic-key",
  })).json;
  await admin.send("PUT", `/api/providers/${gProv.id}/models`, {
    models: [
      { upstreamModel: "models/gemini-2.5-flash", alias: "gem-flash" },
      { upstreamModel: "gemini-2.5-pro", alias: "gem-pro" },
    ],
  });
  googleRequests = [];
  googleReply = { status: 200, body: { totalTokens: 88 }, location: "" };
  const gRes = await admin.send("POST", "/api/modifiers/preview/verify-tokens", {
    rules,
    google: { providerId: gProv.id, model: "gemini-2.5-pro" },
  });
  assert.equal(gRes.status, 200, gRes.text);
  const gBody = gRes.json.google;
  assert.equal(gBody.status, "exact");
  assert.equal(gBody.official, true);
  assert.equal(gBody.host, GOOGLE_HOST);
  assert.equal(gBody.model, "gemini-2.5-pro");
  assert.equal(gBody.tokens, 88);
  assert.equal(googleRequests[0]!.url, "/v1beta/models/gemini-2.5-pro:countTokens");
  assert.equal(googleRequests[0]!.headers["x-goog-api-key"], "AIza-synthetic-key");

  // Credential guard on error response
  upstream.reply = json({ error: { type: "invalid_request_error", message: "bad key sk-synthetic-compat-rotated" } }, 400);
  await admin.send("PUT", "/api/egress", { enabled: false, proxyUrl: null, credential: null, testUrl: "https://www.google.com" });
  const errRes = await admin.send("POST", "/api/modifiers/preview/verify-tokens", {
    rules,
    anthropic: { providerId: anthCompat.id, model: "compat-b" },
  });
  // Rotate first so it bypasses cached compat-b
  await admin.send("PATCH", `/api/providers/${anthCompat.id}`, { name: "aaa-compat-2" });
  const errRes2 = await admin.send("POST", "/api/modifiers/preview/verify-tokens", {
    rules,
    anthropic: { providerId: anthCompat.id, model: "compat-b" },
  });
  assert.equal(errRes2.json.anthropic.status, "error");
  assert.equal(errRes2.text.includes("sk-synthetic-compat-rotated"), false);
  assert.equal(errRes.status, 200);

  // Redirect must NOT be followed
  await admin.send("PUT", "/api/egress", { enabled: true, proxyUrl: proxy.url, credential: null, testUrl: "https://www.google.com" });
  await admin.send("PATCH", `/api/providers/${gProv.id}`, { name: "gemini-official-renamed" });
  googleReply = { status: 302, body: {}, location: "https://evil.example/steal" };
  const redirRes = await admin.send("POST", "/api/modifiers/preview/verify-tokens", { rules });
  assert.equal(redirRes.json.google.status, "error");

  // Delete both Anthropic providers -> immediately Unavailable
  await admin.send("DELETE", `/api/providers/${anthCompat.id}`);
  await admin.send("DELETE", `/api/providers/${anthOfficial.id}`);
  const goneRes = await admin.send("POST", "/api/modifiers/preview/verify-tokens", { rules });
  assert.equal(goneRes.json.anthropic.status, "unavailable");

  // Empty rules make zero upstream calls
  const prevGoogleCount = googleRequests.length;
  const emptyVerify = await admin.send("POST", "/api/modifiers/preview/verify-tokens", { rules: [] });
  assert.equal(emptyVerify.json.google.status, "unavailable");
  assert.equal(googleRequests.length, prevGoogleCount);
});

test("WorkBudget exhaustion returns 503 server_busy and releases on normal calls", async () => {
  const busyTing = await startTing({
    privateUpstreams: new Set([upstream.origin]),
    limits: { maxWorkBytes: 24_000 },
  });
  try {
    const busyAdmin = new Client(busyTing.origin);
    await busyAdmin.login();
    const rules = [{ type: "prompt-pack", version: 1, options: { pack: "caveman" } }];
    const busyRes = await busyAdmin.send("POST", "/api/modifiers/preview", { rules });
    assert.equal(busyRes.status, 503);
    assert.equal(busyRes.json.error.code, "server_busy");

    const okRes = await busyAdmin.send("POST", "/api/modifiers/preview", { rules: [] });
    assert.equal(okRes.status, 200);
    assert.equal((okRes.json as ModifierPreviewResponse).verifiers.google.available, false);
    assert.equal((okRes.json as ModifierPreviewResponse).verifiers.anthropic.available, false);
  } finally {
    await busyTing.stop();
  }
});

test("OAuth google-ai-ultra account is excluded from verify-tokens and options list", async () => {
  const oauthTing = await startTing({
    privateUpstreams: new Set([upstream.origin]),
    vendors: [googleAiUltra({ apiOrigin: `https://${GOOGLE_HOST}` })],
  });
  try {
    const oauthAdmin = new Client(oauthTing.origin);
    await oauthAdmin.login();
    const secrets = new SecretStore(oauthTing.db, `${oauthTing.dataDir}/provider.key`);
    const vendor = googleAiUltra({ apiOrigin: `https://${GOOGLE_HOST}` });
    const providers = new Providers(oauthTing.db, secrets, new Set([upstream.origin]), new Set([vendor.info.id]));
    const accounts = new Accounts(oauthTing.db, secrets, providers, new OAuthClient(new Egress(oauthTing.db, secrets, new Set([upstream.origin]))), new Map([[vendor.info.id, vendor]]));
    const { account } = accounts.store(
      vendor,
      { accountId: null, label: "Ultra", clientId: "synthetic", redirect: null },
      { accessToken: "synthetic-access", refreshToken: "synthetic-refresh", expiresAt: Date.now() + 86_400_000, scopes: vendor.scope.split(" "), subject: "u1", identity: "u@example.com" },
      () => undefined,
    );
    accounts.addModels(account.id, 1, null, ["gemini-2.5-flash"], () => undefined);

    const before = googleRequests.length;
    const rules = [{ type: "prompt-pack", version: 1, options: { pack: "caveman" } }];
    const res = await oauthAdmin.send("POST", "/api/modifiers/preview/verify-tokens", { rules });
    assert.equal(res.status, 200);
    assert.equal((res.json as VerifyTokensResponse).google.status, "unavailable");
    assert.equal((res.json as VerifyTokensResponse).anthropic.status, "unavailable");
    assert.equal(googleRequests.length, before);
  } finally {
    await oauthTing.stop();
  }
});
