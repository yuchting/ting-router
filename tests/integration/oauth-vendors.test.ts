import assert from "node:assert/strict";
import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  chatgptSiwc,
  claudeCode,
  githubCopilot,
  googleAiUltra,
  googleAntigravity,
  openaiCodex,
  xaiGrok,
} from "../../server/accounts/providers.ts";
import { startSocksProxy } from "../support/egress-fixtures.ts";
import { listenLoopback, type Listening } from "../support/proxy.ts";
import { Client, freePort, startTing, type StartOptions, type TestInstance } from "../support/ting.ts";

const futureReset = () => new Date(Date.now() + 86_400_000).toISOString();

interface RecordedReq {
  method: string;
  path: string;
  search: string;
  headers: http.IncomingHttpHeaders;
  rawBody: string;
  form: Record<string, string>;
  json: any;
}

interface MockServer extends Listening {
  requests: RecordedReq[];
  to(path: string): RecordedReq[];
  setHandler(fn: (req: RecordedReq, res: http.ServerResponse) => unknown | Promise<unknown>): void;
}

async function startMock(): Promise<MockServer> {
  const requests: RecordedReq[] = [];
  let handler: (req: RecordedReq, res: http.ServerResponse) => unknown | Promise<unknown> = (_req, res) => {
    res.writeHead(404).end();
  };
  const server = http.createServer(async (req, res) => {
    let rawBody = "";
    for await (const chunk of req.setEncoding("utf8")) rawBody += chunk;
    const url = new URL(req.url ?? "/", mock.origin);
    const ct = String(req.headers["content-type"] ?? "");
    const form = ct.startsWith("application/x-www-form-urlencoded") ? Object.fromEntries(new URLSearchParams(rawBody)) : {};
    let json: any = null;
    if (ct.includes("application/json") && rawBody) {
      try {
        json = JSON.parse(rawBody);
      } catch {
        json = null;
      }
    }
    const recorded: RecordedReq = { method: req.method ?? "GET", path: url.pathname, search: url.search, headers: req.headers, rawBody, form, json };
    requests.push(recorded);
    try {
      await handler(recorded, res);
    } catch {
      res.destroy();
    }
  });
  const listening = await listenLoopback(server);
  const mock: MockServer = {
    ...listening,
    requests,
    to: (path: string) => requests.filter((r) => r.path === path),
    setHandler: (fn) => {
      handler = fn;
    },
  };
  return mock;
}

const sendJson = (res: http.ServerResponse, body: unknown, status = 200, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
};
const sendSse = (res: http.ServerResponse, events: Array<{ type?: string } & Record<string, unknown>>) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events) {
    if (typeof event.type === "string") res.write(`event: ${event.type}\n`);
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  res.end();
};

const b64 = (value: unknown) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
const makeUnsignedJwt = (claims: Record<string, unknown>) => `${b64({ alg: "none" })}.${b64(claims)}.sig`;

const rsaKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const makeSignedIdToken = (issuer: string, aud: string, sub: string, nonce: string) => {
  const now = Math.floor(Date.now() / 1000);
  const input = `${b64({ alg: "RS256", kid: "k1" })}.${b64({ iss: issuer, aud, sub, email: `${sub}@example.com`, iat: now, exp: now + 600, nonce })}`;
  return `${input}.${sign("sha256", Buffer.from(input), rsaKeys.privateKey).toString("base64url")}`;
};

const responsesDoneEvents = (text: string) => [
  { type: "response.created", response: { id: "resp_1", object: "response", created_at: 1, status: "in_progress", output: [] } },
  { type: "response.output_item.added", output_index: 0, item: { id: "msg_1", type: "message", role: "assistant", status: "in_progress", content: [] } },
  { type: "response.output_item.done", output_index: 0, item: { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [], logprobs: [] }] } },
  { type: "response.completed", response: { id: "resp_1", object: "response", created_at: 1, status: "completed", error: null, incomplete_details: null, output: [{ id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [], logprobs: [] }] }], usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } } },
];

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function setup(vendors: NonNullable<StartOptions["vendors"]>, origins: string[], options: Partial<StartOptions> = {}) {
  const ting: TestInstance = await startTing({ ...options, privateUpstreams: new Set(origins), vendors, authorization: { secondMs: 5 } });
  cleanups.push(() => ting.stop());
  const admin = new Client(ting.origin);
  assert.equal((await admin.login()).status, 200);
  const { secret } = (await admin.send("POST", "/api/keys", { name: "client" })).json;
  return { ting, admin, secret };
}

async function waitDone(admin: Client, id: string) {
  for (let i = 0; i < 400; i++) {
    const auth = (await admin.send("GET", `/api/accounts/authorizations/${id}`)).json.authorization;
    if (auth.state !== "waiting" && auth.state !== "exchanging") return auth;
    await delay(10);
  }
  throw new Error("authorization timed out");
}

test("ChatGPT SIWC paste flow uses 127.0.0.1:1456/auth/callback, honors earliest_refresh_at, tolerates omitted scope on refresh, and revokes", async () => {
  const mock = await startMock();
  cleanups.push(() => mock.close());
  let refreshCalls = 0;
  let issuedClient = "";
  let savedNonce = "";
  let deferRefresh = true;
  const revoked: string[] = [];
  mock.setHandler((req, res) => {
    if (req.path === "/.well-known/jwks.json") return sendJson(res, { keys: [{ ...rsaKeys.publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }] });
    if (req.path === "/api/accounts/oauth/token") {
      if (req.form.grant_type === "authorization_code") {
        issuedClient = req.form.client_id!;
        return sendJson(res, {
          access_token: "siwc-access-1",
          refresh_token: "siwc-refresh-1",
          token_type: "Bearer",
          expires_in: 3600,
          ...(deferRefresh ? { earliest_refresh_at: Math.floor(Date.now() / 1000) + 120 } : {}),
          scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
          id_token: makeSignedIdToken(mock.origin, issuedClient, deferRefresh ? "siwc-user" : "siwc-user-2", savedNonce),
        });
      }
      refreshCalls += 1;
      // Intentionally omit `scope` on refresh to verify tolerateOmittedRefreshScope.
      return sendJson(res, { access_token: "siwc-access-2", refresh_token: "siwc-refresh-2", token_type: "Bearer", expires_in: 3600 });
    }
    if (req.path === "/api/accounts/oauth/revoke") {
      revoked.push(req.form.token!);
      return void res.writeHead(200).end();
    }
    res.writeHead(404).end();
  });

  const { admin } = await setup([chatgptSiwc({ issuer: mock.origin, api: `${mock.origin}/v1` })], [mock.origin]);
  const started = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "chatgpt", flow: "paste", label: "SIWC", confirmed: true })).json.authorization;
  const authUrl = new URL(started.url);
  assert.equal(authUrl.searchParams.get("redirect_uri"), "http://127.0.0.1:1456/auth/callback");
  assert.equal(authUrl.searchParams.has("ext_agent_host_id"), false);
  savedNonce = authUrl.searchParams.get("nonce")!;

  const pasted = `http://127.0.0.1:1456/auth/callback?code=siwc-code-1&state=${authUrl.searchParams.get("state")}&client_id=oaiapp_test123`;
  const completed = (await admin.send("POST", `/api/accounts/authorizations/${started.id}/complete`, { pasted })).json.authorization;
  assert.equal(completed.state, "completed");

  // Trigger early check while earliest_refresh_at is in the future: must defer without hitting /token.
  const accountId = completed.accountId as string;
  await admin.send("POST", `/api/accounts/${accountId}/check`, {});
  assert.equal(refreshCalls, 0);

  assert.equal((await admin.send("POST", `/api/accounts/${accountId}/disconnect`, {})).json.revocation, "confirmed");
  assert.deepEqual(revoked, ["siwc-refresh-1"]);

  // Second SIWC account without future earliest_refresh_at: refresh omitting scope succeeds.
  deferRefresh = false;
  const second = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "chatgpt", flow: "paste", label: "SIWC-2", confirmed: true })).json.authorization;
  const secondUrl = new URL(second.url);
  savedNonce = secondUrl.searchParams.get("nonce")!;
  const secondDone = (await admin.send("POST", `/api/accounts/authorizations/${second.id}/complete`, {
    pasted: `http://127.0.0.1:1456/auth/callback?code=siwc-code-2&state=${secondUrl.searchParams.get("state")}&client_id=oaiapp_test456`,
  })).json.authorization;
  assert.equal(secondDone.state, "completed");
  const checked = (await admin.send("POST", `/api/accounts/${secondDone.accountId}/check`, {})).json.account;
  assert.equal(refreshCalls, 1);
  assert.equal(checked.status, "active");
});

test("OpenAI Codex device and paste flows, refresh scope, inference, discovery, and wham quota", async () => {
  const mock = await startMock();
  cleanups.push(() => mock.close());
  let polls = 0;
  let pasteVerifierLen = 0;
  let refreshSeen = false;
  mock.setHandler((req, res) => {
    if (req.path === "/api/accounts/deviceauth/usercode") {
      assert.equal(req.json.client_id, "app_EMoamEEZ73f0CkXaXp7hrann");
      return sendJson(res, { device_auth_id: "dev_1", user_code: "CODX-1234", interval: 1 });
    }
    if (req.path === "/api/accounts/deviceauth/token") {
      polls += 1;
      if (polls === 1) return void res.writeHead(403).end();
      if (polls === 2) return void res.writeHead(404).end();
      return sendJson(res, { authorization_code: "codex-auth-code", code_verifier: "codex-verifier" });
    }
    if (req.path === "/oauth/token") {
      const idToken = makeUnsignedJwt({
        sub: "codex-u1",
        email: "codex@example.com",
        exp: Math.floor(Date.now() / 1000) + 3600,
        "https://api.openai.com/auth": { chatgpt_account_id: "acct_codex_1", chatgpt_plan_type: "plus" },
      });
      if (req.form.grant_type === "authorization_code") {
        if (req.form.code === "c2") pasteVerifierLen = (req.form.code_verifier ?? "").length;
        return sendJson(res, { access_token: "codex-at-1", refresh_token: "codex-rt-1", expires_in: 3600, id_token: idToken });
      }
      refreshSeen = true;
      assert.equal(req.headers["content-type"], "application/json");
      assert.deepEqual(req.json, {
        client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
        grant_type: "refresh_token",
        refresh_token: "codex-rt-1",
      });
      // Omit refresh_token and id_token to verify unrotated refresh retention and access_token claim fallback.
      const accessToken = makeUnsignedJwt({
        sub: "codex-u1",
        email: "codex@example.com",
        exp: Math.floor(Date.now() / 1000) + 3600,
        "https://api.openai.com/auth": { chatgpt_account_id: "acct_codex_1", chatgpt_plan_type: "plus" },
      });
      return sendJson(res, { access_token: accessToken, expires_in: 3600 });
    }
    if (req.path === "/backend-api/codex/models") {
      assert.equal(req.search, "?client_version=0.177.1");
      return sendJson(res, { models: [{ slug: "gpt-5-codex", visibility: "list" }] });
    }
    if (req.path === "/backend-api/codex/responses") {
      assert.equal(req.headers["chatgpt-account-id"], "acct_codex_1");
      assert.equal(req.headers.originator, "codex_cli_rs");
      assert.equal(req.json.store, false);
      assert.equal(req.json.stream, true);
      return sendSse(res, responsesDoneEvents("Codex says hi."));
    }
    if (req.path === "/backend-api/wham/usage") {
      return sendJson(res, { rate_limit: { primary_window: { used_percent: 25, reset_at: Math.floor(Date.now() / 1000) + 3600 } } });
    }
    res.writeHead(404).end();
  });

  const { admin, secret, ting } = await setup(
    [openaiCodex({ issuer: mock.origin, api: `${mock.origin}/backend-api/codex`, quotaUrl: `${mock.origin}/backend-api/wham/usage` })],
    [mock.origin],
  );
  // Device flow
  const dev = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "codex", flow: "device", label: "Codex", confirmed: true })).json.authorization;
  assert.equal(dev.userCode, "CODX-1234");
  const done = await waitDone(admin, dev.id);
  assert.equal(done.state, "completed");
  assert.equal(polls, 3);

  // Paste flow uses localhost:1455/auth/callback and %20 spaces
  const paste = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "codex", flow: "paste", label: "Codex2", confirmed: true })).json.authorization;
  assert.ok(paste.url.includes("%20"));
  const pUrl = new URL(paste.url);
  assert.equal(pUrl.searchParams.get("redirect_uri"), "http://localhost:1455/auth/callback");
  assert.equal(pUrl.searchParams.get("id_token_add_organizations"), "true");
  assert.equal(pUrl.searchParams.get("codex_cli_simplified_flow"), "true");
  assert.equal(pUrl.searchParams.get("originator"), "codex_cli_rs");
  assert.equal(pUrl.searchParams.has("prompt"), false);
  assert.equal((await admin.send("POST", `/api/accounts/authorizations/${paste.id}/complete`, { pasted: `http://localhost:1455/auth/callback?code=c2&state=${pUrl.searchParams.get("state")}` })).json.authorization.state, "completed");
  assert.equal(pasteVerifierLen, 43);

  // Refresh, discovery, inference, quota
  const accountId = done.accountId as string;
  assert.equal((await admin.send("POST", `/api/accounts/${accountId}/check`, {})).json.account.status, "active");
  assert.equal(refreshSeen, true);
  const provider = (await admin.send("POST", `/api/accounts/${accountId}/provider`, { name: "CodexP" })).json.provider;
  assert.deepEqual((await admin.send("POST", `/api/providers/${provider.id}/discover`, {})).json.models, ["gpt-5-codex"]);
  await admin.send("PUT", `/api/providers/${provider.id}/models`, { models: [{ upstreamModel: "gpt-5-codex", alias: "codex-m" }] });

  const reply = await fetch(`${ting.origin}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
    body: JSON.stringify({ model: "codex-m", input: "hi" }),
  });
  assert.equal(reply.status, 200);
  assert.match(await reply.text(), /Codex says hi\./);

  const quota = (await admin.send("POST", `/api/quota/${accountId}/refresh`, {})).json.report;
  assert.equal(quota.state, "current");
  assert.equal(quota.items[0].remaining, "75");
});

test("GitHub Copilot device flow handles HTTP 200 errors, exchanges v2 token, refreshes, infers, and reads quota", async () => {
  const mock = await startMock();
  cleanups.push(() => mock.close());
  let poll = 0;
  mock.setHandler((req, res) => {
    if (req.path === "/login/device/code") {
      return sendJson(res, { device_code: "gh-dev-1", user_code: "GHUB-9999", verification_uri: `${mock.origin}/login/device`, expires_in: 900, interval: 1 });
    }
    if (req.path === "/login/oauth/access_token") {
      poll += 1;
      // GitHub returns HTTP 200 for pending/slow_down errors!
      if (poll === 1) return sendJson(res, { error: "authorization_pending" }, 200);
      if (poll === 2) return sendJson(res, { error: "slow_down" }, 200);
      return sendJson(res, { access_token: "gho_secret_token", token_type: "bearer", scope: "read:user" }, 200);
    }
    if (req.path === "/user") {
      assert.equal(req.headers["editor-version"], undefined);
      assert.equal(req.headers["copilot-integration-id"], undefined);
      assert.equal(req.headers["x-github-api-version"], undefined);
      return sendJson(res, { id: 42, login: "octocat" });
    }
    if (req.path === "/copilot_internal/v2/token") {
      assert.equal(req.headers.authorization, "Bearer gho_secret_token");
      assert.equal(req.headers["editor-version"], undefined);
      assert.equal(req.headers["copilot-integration-id"], undefined);
      assert.equal(req.headers["x-github-api-version"], undefined);
      return sendJson(res, { token: "tid=copilot_ephemeral", expires_at: Math.floor(Date.now() / 1000) + 1800, endpoints: { api: "https://evil.example.invalid" } });
    }
    if (req.path === "/chat/completions") {
      assert.equal(req.headers.authorization, "Bearer tid=copilot_ephemeral");
      return sendJson(res, { id: "c1", object: "chat.completion", created: 1, model: "gpt-4o", choices: [{ index: 0, message: { role: "assistant", content: "Copilot ok." }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } });
    }
    if (req.path === "/copilot_internal/user") {
      assert.equal(req.headers.authorization, "token gho_secret_token");
      return sendJson(res, { quota_reset_date: futureReset(), quota_snapshots: { chat: { entitlement: 100, remaining: 80 } } });
    }
    res.writeHead(404).end();
  });

  const { admin, secret, ting } = await setup([githubCopilot({ issuer: mock.origin, apiBase: mock.origin, inferenceBase: mock.origin })], [mock.origin]);
  const dev = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "github-copilot", flow: "device", label: "Copilot", confirmed: true })).json.authorization;
  const done = await waitDone(admin, dev.id);
  assert.equal(done.state, "completed");
  assert.equal(poll, 3);

  const accountId = done.accountId as string;
  // Untrusted endpoints.api must have been ignored and kept at mock.origin.
  const provider = (await admin.send("POST", `/api/accounts/${accountId}/provider`, { name: "CopilotP" })).json.provider;
  await admin.send("PUT", `/api/providers/${provider.id}/models`, { models: [{ upstreamModel: "gpt-4o", alias: "gh-gpt4o" }] });
  const chat = await fetch(`${ting.origin}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
    body: JSON.stringify({ model: "gh-gpt4o", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(chat.status, 200);
  assert.match(await chat.text(), /Copilot ok\./);
  assert.equal((await admin.send("POST", `/api/accounts/${accountId}/check`, {})).json.account.status, "active");

  const quota = (await admin.send("POST", `/api/quota/${accountId}/refresh`, {})).json.report;
  assert.deepEqual([quota.state, quota.items[0].used, quota.items[0].remaining], ["current", "20", "80"]);
});

test("Claude paste URL & code#state, exact JSON key order, Axios UA, profile/roles, 429 Retry-After, inference billing header, and quota", async () => {
  const mock = await startMock();
  cleanups.push(() => mock.close());
  let refreshCount = 0;
  mock.setHandler((req, res) => {
    if (req.path === "/v1/oauth/token") {
      assert.equal(req.headers["user-agent"], "axios/1.15.2");
      assert.equal(req.headers["content-type"], "application/json");
      if (req.json.grant_type === "authorization_code") {
        assert.deepEqual(Object.keys(req.json), ["grant_type", "code", "redirect_uri", "client_id", "code_verifier", "state"]);
        return sendJson(res, { access_token: "sk-ant-oat-1", refresh_token: "sk-ant-ort-1", expires_in: 8 * 3600, scope: "org:create_api_key user:profile user:inference" });
      }
      refreshCount += 1;
      assert.ok(!req.json.scope.includes("org:create_api_key"));
      if (refreshCount === 1) return void res.writeHead(429, { "retry-after-ms": "60000" }).end();
      return sendJson(res, { access_token: "sk-ant-oat-2", refresh_token: "sk-ant-ort-2", expires_in: 3600 });
    }
    if (req.path === "/api/oauth/profile") return sendJson(res, { account: { uuid: "claude-uuid-1", email: "claude-profile@example.com" }, organization: { uuid: "org-1" } });
    if (req.path === "/api/oauth/claude_cli/roles") return sendJson(res, { roles: ["user"] });
    if (req.path === "/v1/messages") {
      assert.equal(req.search, "?beta=true");
      assert.equal(req.headers.authorization, "Bearer sk-ant-oat-1");
      assert.equal(req.headers["x-api-key"], undefined);
      assert.match(req.json.system[0].text, /^x-anthropic-billing-header: cc_version=.*; cch=[0-9a-f]{5};$/);
      assert.ok(req.json.metadata.user_id.includes("claude-uuid-1"));
      assert.ok(typeof req.headers["x-claude-code-session-id"] === "string");
      return sendJson(res, { id: "msg_1", type: "message", role: "assistant", model: req.json.model, content: [{ type: "text", text: "Claude ok." }], stop_reason: "end_turn", usage: { input_tokens: 4, output_tokens: 2 } });
    }
    if (req.path === "/api/oauth/usage") return sendJson(res, { five_hour: { utilization: 12.5, resets_at: futureReset() } });
    res.writeHead(404).end();
  });

  const { admin, secret, ting } = await setup([claudeCode({ authOrigin: mock.origin, tokenOrigin: mock.origin, apiOrigin: mock.origin })], [mock.origin]);
  const secondSecret = (await admin.send("POST", "/api/keys", { name: "second-key" })).json.secret as string;
  // code#state paste
  const s1 = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "claude", flow: "paste", label: "Claude1", confirmed: true })).json.authorization;
  const st1 = new URL(s1.url).searchParams.get("state")!;
  assert.equal((await admin.send("POST", `/api/accounts/authorizations/${s1.id}/complete`, { pasted: `claude-raw-code#${st1}` })).json.authorization.state, "completed");

  const accountId = (await admin.send("GET", "/api/accounts")).json.accounts[0].id as string;
  assert.equal((await admin.send("GET", "/api/accounts")).json.accounts[0].identity, "claude-profile@example.com");
  const provider = (await admin.send("POST", `/api/accounts/${accountId}/provider`, { name: "ClaudeP" })).json.provider;
  await admin.send("PUT", `/api/providers/${provider.id}/models`, { models: [{ upstreamModel: "claude-sonnet-4-6", alias: "claude-m" }] });
  const msg = await fetch(`${ting.origin}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, "anthropic-version": "2023-06-01", "x-ting-session-id": "shared-session" },
    body: JSON.stringify({ model: "claude-m", max_tokens: 32, messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(msg.status, 200);
  assert.match(await msg.text(), /Claude ok\./);

  // Two API keys sharing one OAuth account with the same client session ID get distinct, turn-stable upstream session IDs.
  const msg1b = await fetch(`${ting.origin}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, "anthropic-version": "2023-06-01", "x-ting-session-id": "shared-session" },
    body: JSON.stringify({ model: "claude-m", max_tokens: 32, messages: [{ role: "user", content: "hi again" }] }),
  });
  assert.equal(msg1b.status, 200);
  const msg2 = await fetch(`${ting.origin}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${secondSecret}`, "anthropic-version": "2023-06-01", "x-ting-session-id": "shared-session" },
    body: JSON.stringify({ model: "claude-m", max_tokens: 32, messages: [{ role: "user", content: "hi from key 2" }] }),
  });
  assert.equal(msg2.status, 200);
  const claudeReqs = mock.to("/v1/messages");
  assert.equal(claudeReqs.length, 3);
  assert.equal(claudeReqs[0]!.headers["x-claude-code-session-id"], claudeReqs[1]!.headers["x-claude-code-session-id"]);
  assert.notEqual(claudeReqs[0]!.headers["x-claude-code-session-id"], claudeReqs[2]!.headers["x-claude-code-session-id"]);

  // 429 Retry-After backoff
  const checked = (await admin.send("POST", `/api/accounts/${accountId}/check`, {})).json.account;
  assert.equal(checked.problem.code, "renewal_failed");
  const quota = (await admin.send("POST", `/api/quota/${accountId}/refresh`, {})).json.report;
  assert.equal(quota.items[0].used, "12.5");
  assert.ok(mock.to("/api/oauth/claude_cli/roles").length === 1);
});

test("a Claude account follows the documented rules for cache markers because of its route, not of an address or a model name", async () => {
  const mock = await startMock();
  cleanups.push(() => mock.close());
  mock.setHandler((req, res) => {
    if (req.path === "/v1/oauth/token") return sendJson(res, { access_token: "synthetic-at", refresh_token: "synthetic-rt", expires_in: 8 * 3600, scope: "user:profile user:inference" });
    if (req.path === "/api/oauth/profile") return sendJson(res, { account: { uuid: "synthetic-uuid", email: "synthetic@example.com" }, organization: { uuid: "org-1" } });
    if (req.path === "/api/oauth/claude_cli/roles") return sendJson(res, { roles: ["user"] });
    if (req.path === "/v1/messages") return sendJson(res, { id: "msg_1", type: "message", role: "assistant", model: req.json.model, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 4, output_tokens: 2 } });
    res.writeHead(404).end();
  });
  const { admin, secret, ting } = await setup([claudeCode({ authOrigin: mock.origin, tokenOrigin: mock.origin, apiOrigin: mock.origin })], [mock.origin]);
  const started = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "claude", flow: "paste", label: "Claude", confirmed: true })).json.authorization;
  const done = (await admin.send("POST", `/api/accounts/authorizations/${started.id}/complete`, { pasted: `synthetic-code#${new URL(started.url).searchParams.get("state")}` })).json.authorization;
  assert.equal(done.state, "completed");
  const { provider } = (await admin.send("POST", `/api/accounts/${done.accountId}/provider`, { name: "Claude account" })).json;
  await admin.send("PUT", `/api/providers/${provider.id}/models`, { models: [{ upstreamModel: "my-model", alias: "account-model" }] });

  const system = (count: number) => Array.from({ length: count }, (_, index) => ({ type: "text", text: `t${index}`, cache_control: { type: "ephemeral" } }));
  const ask = (count: number) =>
    fetch(`${ting.origin}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "account-model", max_tokens: 16, system: system(count), messages: [{ role: "user", content: "hi" }] }),
    });
  const refused = await ask(5);
  assert.equal(refused.status, 400);
  assert.match(((await refused.json()) as any).error.message, /^"system\[4\]\.cache_control" /);
  assert.equal(mock.to("/v1/messages").length, 0);
  assert.equal((await ask(4)).status, 200);
  const [sent] = mock.to("/v1/messages");
  assert.match(sent!.json.system[0].text, /^x-anthropic-billing-header:/);
  assert.equal("cache_control" in sent!.json.system[0], false);
  assert.deepEqual(sent!.json.system.slice(1), system(4));
});

test("Google AI Ultra enforces DPoP proof, nonce/clock-skew retry, non-DPoP revoke, and Interactions billing fence", async () => {
  const mock = await startMock();
  cleanups.push(() => mock.close());
  let savedNonce = "";
  let refreshStep = 0;
  let revokeHadDpop = false;
  let omitRefreshOnce = true;
  mock.setHandler((req, res) => {
    if (req.path === "/token") {
      const proof = String(req.headers.dpop ?? "");
      assert.ok(proof.split(".").length === 3);
      const [h, p, s] = proof.split(".") as [string, string, string];
      const header = JSON.parse(Buffer.from(h, "base64url").toString("utf8"));
      const claims = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
      const pub = createPublicKey({ key: header.jwk, format: "jwk" });
      assert.equal(verify("sha256", Buffer.from(`${h}.${p}`), { key: pub, dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url")), true);

      if (req.form.grant_type === "authorization_code") {
        assert.equal(claims.jti, createHash("sha256").update(req.form.code!).digest("base64url"));
        assert.equal(claims.nonce, undefined);
        const now = Math.floor(Date.now() / 1000);
        const idToken = makeUnsignedJwt({ iss: mock.origin, aud: req.form.client_id, exp: now + 600, nonce: savedNonce, sub: "g-ultra-1", email: "ultra@example.com" });
        if (omitRefreshOnce) {
          omitRefreshOnce = false;
          return sendJson(res, { access_token: "ultra-at-0", expires_in: 3600, scope: "openid email profile https://www.googleapis.com/auth/generative-language.peruserquota", id_token: idToken });
        }
        return sendJson(res, { access_token: "ultra-at-1", refresh_token: "ultra-rt-1", expires_in: 3600, scope: "openid email profile https://www.googleapis.com/auth/generative-language.peruserquota", id_token: idToken }, 200, { "dpop-nonce": "ignored-exchange-nonce" });
      }
      refreshStep += 1;
      if (refreshStep === 1) return sendJson(res, { error: "use_dpop_nonce" }, 400, { "dpop-nonce": "refresh-nonce-1" });
      if (refreshStep === 2) {
        assert.equal(claims.nonce, "refresh-nonce-1");
        return sendJson(res, { error: "invalid_dpop_proof" }, 400, { date: new Date(Date.now() + 300_000).toUTCString() });
      }
      if (refreshStep === 3) {
        return sendJson(res, { access_token: "ultra-at-2", refresh_token: "ultra-rt-2", expires_in: 3600 }, 200, { "dpop-nonce": "refresh-nonce-2" });
      }
      assert.equal(claims.nonce, "refresh-nonce-2");
      return sendJson(res, { access_token: "ultra-at-3", refresh_token: "ultra-rt-3", expires_in: 3600 }, 200, { "dpop-nonce": "refresh-nonce-3" });
    }
    if (req.path === "/revoke") {
      revokeHadDpop = req.headers.dpop !== undefined;
      return void res.writeHead(200).end();
    }
    if (req.path === "/v1beta/interactions:createPerUserQuota") {
      // Billing fence: no DPoP, x-goog-api-key, or x-goog-user-project.
      assert.equal(req.headers.dpop, undefined);
      assert.equal(req.headers["x-goog-api-key"], undefined);
      assert.equal(req.headers["x-goog-user-project"], undefined);
      assert.equal(req.headers["user-agent"], "opencode/2.5.1");
      return sendSse(res, [
        { event_type: "step.start", index: 0, step: { type: "model_output" } },
        { event_type: "step.delta", index: 0, delta: { type: "text", text: "Ultra ok." } },
        { event_type: "step.stop", index: 0 },
        { event_type: "interaction.completed", interaction: { status: "completed", usage: { total_input_tokens: 6, total_output_tokens: 2 } } },
      ]);
    }
    if (req.path === "/v1alpha:getUsagePerUserQuota") {
      return sendJson(res, { remainingPercentage: 62.5, resetTime: futureReset() });
    }
    res.writeHead(404).end();
  });

  const { admin, secret, ting } = await setup([googleAiUltra({ authOrigin: mock.origin, tokenOrigin: mock.origin, apiOrigin: mock.origin })], [mock.origin]);
  // First sign-in omits refresh_token -> revokes token and triggers automatic prompt=consent on retry.
  const first = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "google-ai-ultra", flow: "paste", label: "Ultra0", confirmed: true })).json.authorization;
  const firstUrl = new URL(first.url);
  assert.equal(firstUrl.searchParams.get("prompt"), null);
  savedNonce = firstUrl.searchParams.get("nonce")!;
  const firstDone = (await admin.send("POST", `/api/accounts/authorizations/${first.id}/complete`, { pasted: `http://127.0.0.1:8787/oauth2callback?code=ultra-code-0&state=${firstUrl.searchParams.get("state")}` })).json.authorization;
  assert.equal(firstDone.state, "failed");
  assert.equal(firstDone.revocation, "confirmed");
  assert.equal(revokeHadDpop, false);

  const s = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "google-ai-ultra", flow: "paste", label: "Ultra", confirmed: true })).json.authorization;
  const authUrl = new URL(s.url);
  assert.equal(authUrl.searchParams.get("prompt"), "consent");
  savedNonce = authUrl.searchParams.get("nonce")!;
  const done = (await admin.send("POST", `/api/accounts/authorizations/${s.id}/complete`, { pasted: `http://127.0.0.1:8787/oauth2callback?code=ultra-code&state=${authUrl.searchParams.get("state")}` })).json.authorization;
  assert.equal(done.state, "completed");
  // Immediate post-exchange DPoP refresh already exercised nonce and clock-skew retries.
  assert.equal(refreshStep, 3);

  // Success clears reconsent so the next new sign-in omits prompt=consent.
  const fresh = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "google-ai-ultra", flow: "paste", label: "UltraFresh", confirmed: true })).json.authorization;
  assert.equal(new URL(fresh.url).searchParams.get("prompt"), null);
  await admin.send("DELETE", `/api/accounts/authorizations/${fresh.id}`);

  const accountId = done.accountId as string;
  assert.equal((await admin.send("POST", `/api/accounts/${accountId}/check`, {})).json.account.status, "active");
  assert.equal(refreshStep, 4);

  const provider = (await admin.send("POST", `/api/accounts/${accountId}/provider`, { name: "UltraP" })).json.provider;
  await admin.send("PUT", `/api/providers/${provider.id}/models`, { models: [{ upstreamModel: "gemini-4-hydrogen", alias: "ultra-m" }] });
  const chat = await fetch(`${ting.origin}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
    body: JSON.stringify({ model: "ultra-m", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(chat.status, 200);
  assert.match(await chat.text(), /Ultra ok\./);

  const quota = (await admin.send("POST", `/api/quota/${accountId}/refresh`, {})).json.report;
  assert.equal(quota.items[0].remaining, "62.5");

  assert.equal((await admin.send("POST", `/api/accounts/${accountId}/disconnect`, {})).json.revocation, "confirmed");
  assert.equal(revokeHadDpop, false);
});

test("Google Antigravity (Unified broad refresh + onboarding + eligibility) and xAI OIDC discovery + proxy", async () => {
  const mock = await startMock();
  const proxy = await startSocksProxy();
  cleanups.push(() => mock.close(), () => proxy.close());
  let onboardPolls = 0;
  let loadSawTrack = false;
  let rejectAntigravity = false;
  let loadCount = 0;
  mock.setHandler((req, res) => {
    if (req.path === "/token") {
      if (req.form.grant_type === "authorization_code") {
        return sendJson(res, { access_token: "ag-flex-at", refresh_token: "ag-rt", expires_in: 3600, scope: "https://www.googleapis.com/auth/flexible-api" });
      }
      return sendJson(res, { access_token: "ag-broad-at", refresh_token: "ag-rt-2", expires_in: 3600, scope: "https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email" });
    }
    if (req.path === "/oauth2/v2/userinfo") return sendJson(res, { id: "ag-u1", email: "ag@example.com", verified_email: true });
    if (req.path === "/v1internal:loadCodeAssist") {
      loadSawTrack = req.headers["x-aicode-account-track"] === "consumer";
      loadCount += 1;
      if (rejectAntigravity) {
        return sendJson(res, { projectValidationError: { reason: "PROJECT_INVALID" } });
      }
      if (loadCount === 1) return sendJson(res, { allowedTiers: [{ id: "free-tier", isDefault: true }] });
      if (loadCount === 2) return sendJson(res, { cloudaicompanionProject: "proj-ag-2" });
      return sendJson(res, { cloudaicompanionProject: "proj-ag-2", paidTier: { id: "pro-tier" } });
    }
    if (req.path === "/v1internal:onboardUser") return sendJson(res, { name: "operations/op1", done: false });
    if (req.path === "/v1internal/operations/op1") {
      onboardPolls += 1;
      return sendJson(res, { name: "operations/op1", done: true, response: { cloudaicompanionProject: "proj-ag-1" } });
    }
    if (req.path === "/v1internal:fetchAvailableModels") return sendJson(res, { models: { "gemini-3-flash-preview": {} } });
    if (req.path === "/v1internal:generateContent") {
      if (req.json.userAgent === "antigravity") {
        assert.equal(req.headers["x-aicode-account-track"], "consumer");
        assert.equal(req.json.project, "proj-ag-1");
      }
      return sendJson(res, { response: { candidates: [{ content: { parts: [{ text: "CloudCode ok." }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 2 } } });
    }
    if (req.path === "/v1internal:retrieveUserQuotaSummary") return sendJson(res, { groups: [{ displayName: "Gemini", buckets: [{ window: "session", remainingFraction: 0.5 }] }] });
    if (req.path === "/.well-known/openid-configuration") {
      // Return one untrusted endpoint alongside a valid one to verify suffix validation.
      return sendJson(res, {
        authorization_endpoint: "https://evil.example.invalid/auth",
        device_authorization_endpoint: `${mock.origin}/oauth2/device/code`,
        token_endpoint: `${mock.origin}/oauth2/token`,
      });
    }
    if (req.path === "/oauth2/device/code") return sendJson(res, { device_code: "xai-dev-1", user_code: "XAI-42", verification_uri_complete: `${mock.origin}/verify?user_code=XAI-42`, expires_in: 600, interval: 1 });
    if (req.path === "/oauth2/token") {
      return sendJson(res, { access_token: "xai-at", refresh_token: "xai-rt", expires_in: 3600, scope: "openid profile email offline_access grok-cli:access api:access", id_token: makeUnsignedJwt({ sub: "xai-u1", email: "xai@example.com", exp: Math.floor(Date.now() / 1000) + 3600 }) });
    }
    if (req.path === "/v1/responses") {
      assert.equal(req.headers["x-xai-token-auth"], "xai-grok-cli");
      return sendSse(res, responsesDoneEvents("Grok ok."));
    }
    if (req.path === "/v1/billing") return sendJson(res, { config: { onDemandCap: { val: 50 }, onDemandUsed: { val: 10 }, prepaidBalance: { val: 25 } } });
    res.writeHead(404).end();
  });

  const { admin, secret, ting } = await setup(
    [
      googleAntigravity({ authOrigin: mock.origin, tokenOrigin: mock.origin, userinfoUrl: `${mock.origin}/oauth2/v2/userinfo`, cloudcodeOrigin: mock.origin, inferenceOrigin: mock.origin, pollDelayMs: 5 }),
      xaiGrok({ issuer: mock.origin, apiOrigin: mock.origin }),
    ],
    [mock.origin],
  );
  assert.equal((await admin.send("PUT", "/api/egress", { enabled: true, proxyUrl: proxy.url, testUrl: mock.origin })).status, 200);

  // Antigravity onboarding + consumer track header
  const agStart = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "google-antigravity", flow: "paste", label: "AG", confirmed: true })).json.authorization;
  const agDone = (await admin.send("POST", `/api/accounts/authorizations/${agStart.id}/complete`, { pasted: `http://localhost:51121/oauth-callback?code=ag-c&state=${new URL(agStart.url).searchParams.get("state")}` })).json.authorization;
  assert.equal(agDone.state, "completed");
  assert.equal(loadSawTrack, true);
  assert.equal(onboardPolls, 1);
  const agProv = (await admin.send("POST", `/api/accounts/${agDone.accountId}/provider`, { name: "AGP" })).json.provider;
  assert.deepEqual((await admin.send("POST", `/api/providers/${agProv.id}/discover`, {})).json.models, ["gemini-3-flash-preview"]);
  await admin.send("PUT", `/api/providers/${agProv.id}/models`, { models: [{ upstreamModel: "gemini-3-flash-preview", alias: "ag-m" }] });
  assert.match(await (await fetch(`${ting.origin}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}` }, body: JSON.stringify({ model: "ag-m", messages: [{ role: "user", content: "hi" }] }) })).text(), /CloudCode ok\./);
  assert.equal((await admin.send("POST", `/api/quota/${agDone.accountId}/refresh`, {})).json.report.items[0].remaining, "50");

  // Antigravity 2-pass paidTier lookup succeeds; projectValidationError refuses login.
  const agTwoPass = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "google-antigravity", flow: "paste", label: "AG2", confirmed: true })).json.authorization;
  assert.equal((await admin.send("POST", `/api/accounts/authorizations/${agTwoPass.id}/complete`, { pasted: `http://localhost:51121/oauth-callback?code=ag-c2&state=${new URL(agTwoPass.url).searchParams.get("state")}` })).json.authorization.state, "completed");
  assert.equal(loadCount, 3);
  rejectAntigravity = true;
  const agRefused = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "google-antigravity", flow: "paste", label: "AG3", confirmed: true })).json.authorization;
  assert.equal((await admin.send("POST", `/api/accounts/authorizations/${agRefused.id}/complete`, { pasted: `http://localhost:51121/oauth-callback?code=ag-c3&state=${new URL(agRefused.url).searchParams.get("state")}` })).json.authorization.state, "failed");

  // xAI discovery rejects evil.example.invalid and falls back to issuer endpoint; device flow uses verification_uri_complete and skips /v1/user
  const xaiPaste = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "xai", flow: "paste", label: "XaiP", confirmed: true })).json.authorization;
  assert.equal(new URL(xaiPaste.url).origin, mock.origin);
  await admin.send("DELETE", `/api/accounts/authorizations/${xaiPaste.id}`);
  const xaiDev = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "xai", flow: "device", label: "Xai", confirmed: true })).json.authorization;
  assert.equal(xaiDev.url, `${mock.origin}/verify?user_code=XAI-42`);
  const xaiDone = await waitDone(admin, xaiDev.id);
  assert.equal(xaiDone.state, "completed");
  assert.equal(mock.to("/v1/user").length, 0);
  const xaiProv = (await admin.send("POST", `/api/accounts/${xaiDone.accountId}/provider`, { name: "XaiProv" })).json.provider;
  await admin.send("PUT", `/api/providers/${xaiProv.id}/models`, { models: [{ upstreamModel: "grok-4.5", alias: "grok-m" }] });
  assert.match(await (await fetch(`${ting.origin}/v1/responses`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}` }, body: JSON.stringify({ model: "grok-m", input: "hi" }) })).text(), /Grok ok\./);
  assert.equal((await admin.send("POST", `/api/quota/${xaiDone.accountId}/refresh`, {})).json.report.items[0].remaining, "40");

  // Everything went through the SOCKS5 proxy.
  assert.ok(proxy.connections > 0);
  assert.deepEqual([...new Set(proxy.targets)], [new URL(mock.origin).host]);
});

test("temporary loopback callback listener completes automatically and releases its port", async () => {
  const mock = await startMock();
  cleanups.push(() => mock.close());
  mock.setHandler((req, res) => {
    if (req.path === "/v1/oauth/token") return sendJson(res, { access_token: "at-loop", refresh_token: "rt-loop", expires_in: 3600 });
    if (req.path === "/api/oauth/profile") return sendJson(res, { account: { uuid: "loop-u1", email_address: "loop@example.com" } });
    if (req.path === "/api/oauth/claude_cli/roles") return sendJson(res, {});
    res.writeHead(404).end();
  });

  const loopbackPort = await freePort();
  const baseClaude = claudeCode({ authOrigin: mock.origin, tokenOrigin: mock.origin, apiOrigin: mock.origin });
  const customClaude = { ...baseClaude, fixedRedirect: { host: "localhost" as const, port: loopbackPort, path: "/callback" } };
  const { admin } = await setup([customClaude], [mock.origin]);
  const started = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "claude", flow: "callback", label: "Loop", confirmed: true })).json.authorization;
  const authUrl = new URL(started.url);
  assert.equal(authUrl.searchParams.get("redirect_uri"), `http://localhost:${loopbackPort}/callback`);

  const callbackRes = await fetch(`http://127.0.0.1:${loopbackPort}/callback?code=loop-code&state=${authUrl.searchParams.get("state")}`);
  assert.equal(callbackRes.status, 200);
  const done = await waitDone(admin, started.id);
  assert.equal(done.state, "completed");

  // Wait briefly for the listener to close after writing the 200 HTML response.
  for (let i = 0; i < 40; i++) {
    const stillOpen = await fetch(`http://127.0.0.1:${loopbackPort}/callback`).then(() => true, () => false);
    if (!stillOpen) break;
    await delay(25);
  }
  await assert.rejects(() => fetch(`http://127.0.0.1:${loopbackPort}/callback`));
});

test("remote HTTPS with custom BasePath completes paste (full URL + custom Ultra app override) and device flows without BasePath callback, and leaks no secrets", async () => {
  const mock = await startMock();
  cleanups.push(() => mock.close());
  let savedUltraNonce = "";
  let capturedUltraClient: { id: string; secret: string } | null = null;
  let capturedDpopPrivateD = "";
  mock.setHandler((req, res) => {
    if (req.path === "/v1/oauth/token") {
      return sendJson(res, { access_token: "claude-remote-at-secret", refresh_token: "claude-remote-rt-secret", expires_in: 8 * 3600, scope: "org:create_api_key user:profile user:inference" });
    }
    if (req.path === "/api/oauth/profile") return sendJson(res, { account: { uuid: "cl-remote-u1", email_address: "cl-remote@example.com" } });
    if (req.path === "/api/oauth/claude_cli/roles") return sendJson(res, {});
    if (req.path === "/token") {
      capturedUltraClient = { id: req.form.client_id!, secret: req.form.client_secret! };
      const proof = String(req.headers.dpop ?? "");
      const header = JSON.parse(Buffer.from(proof.split(".")[0]!, "base64url").toString("utf8"));
      capturedDpopPrivateD = String(header.jwk?.x ?? "");
      const now = Math.floor(Date.now() / 1000);
      const idToken = makeUnsignedJwt({ iss: mock.origin, aud: req.form.client_id, exp: now + 600, nonce: savedUltraNonce, sub: "ultra-remote-u1", email: "ultra-remote@example.com" });
      return sendJson(res, { access_token: "ultra-remote-at-secret", refresh_token: "ultra-remote-rt-secret", expires_in: 3600, scope: "openid email profile https://www.googleapis.com/auth/generative-language.peruserquota", id_token: idToken });
    }
    if (req.path === "/revoke") return void res.writeHead(200).end();
    if (req.path === "/.well-known/openid-configuration") {
      return sendJson(res, { authorization_endpoint: `${mock.origin}/oauth2/authorize`, device_authorization_endpoint: `${mock.origin}/oauth2/device/code`, token_endpoint: `${mock.origin}/oauth2/token` });
    }
    if (req.path === "/oauth2/device/code") return sendJson(res, { device_code: "xai-remote-dev", user_code: "XREM-1", verification_uri: `${mock.origin}/verify`, expires_in: 600, interval: 1 });
    if (req.path === "/oauth2/token") {
      return sendJson(res, { access_token: "xai-remote-at-secret", refresh_token: "xai-remote-rt-secret", expires_in: 3600, scope: "openid profile email offline_access grok-cli:access api:access", id_token: makeUnsignedJwt({ sub: "xai-remote-u1", email: "xai-remote@example.com", exp: Math.floor(Date.now() / 1000) + 3600 }) });
    }
    if (req.path === "/v1/user") return sendJson(res, { userId: "xai-remote-u1", email: "xai-remote@example.com" });
    res.writeHead(404).end();
  });

  const { ting } = await setup(
    [
      claudeCode({ authOrigin: mock.origin, tokenOrigin: mock.origin, apiOrigin: mock.origin }),
      googleAiUltra({ authOrigin: mock.origin, tokenOrigin: mock.origin, apiOrigin: mock.origin }),
      xaiGrok({ issuer: mock.origin, apiOrigin: mock.origin }),
    ],
    [mock.origin],
  );
  ting.publicUrl.set("https://example.com/custom/prefix");
  const remote = new Client(`${ting.tlsOrigin}/custom/prefix`, "https://example.com", { "x-forwarded-proto": "https" });
  assert.equal((await remote.login()).status, 200);

  // 1. Claude paste with full localhost URL (not code#state).
  const clStart = (await remote.send("POST", "/api/accounts/authorizations", { vendor: "claude", flow: "paste", label: "ClaudeRemote", confirmed: true })).json.authorization;
  assert.ok(!clStart.url.includes("example.com"));
  const clState = new URL(clStart.url).searchParams.get("state")!;
  const clDone = (await remote.send("POST", `/api/accounts/authorizations/${clStart.id}/complete`, { pasted: `http://localhost:54545/callback?code=cl-full-url-code&state=${clState}` })).json.authorization;
  assert.equal(clDone.state, "completed");

  // 2. Google AI Ultra custom OAuth client override via remote BasePath.
  const saveCustom = await remote.send("PUT", "/api/accounts/apps/google-ai-ultra", { clientId: "custom-ultra-client", clientSecret: "custom-ultra-secret" });
  assert.equal(saveCustom.status, 200);
  const ultraStart = (await remote.send("POST", "/api/accounts/authorizations", { vendor: "google-ai-ultra", flow: "paste", label: "UltraRemote", confirmed: true })).json.authorization;
  const ultraUrl = new URL(ultraStart.url);
  assert.equal(ultraUrl.searchParams.get("client_id"), "custom-ultra-client");
  savedUltraNonce = ultraUrl.searchParams.get("nonce")!;
  const ultraDone = (await remote.send("POST", `/api/accounts/authorizations/${ultraStart.id}/complete`, { pasted: `http://127.0.0.1:8787/oauth2callback?code=ultra-remote-code&state=${ultraUrl.searchParams.get("state")}` })).json.authorization;
  assert.equal(ultraDone.state, "completed");
  assert.deepEqual(capturedUltraClient, { id: "custom-ultra-client", secret: "custom-ultra-secret" });
  assert.equal((await remote.send("DELETE", "/api/accounts/apps/google-ai-ultra")).json.error.code, "app_in_use");

  // 3. xAI device flow under remote BasePath.
  const xaiStart = (await remote.send("POST", "/api/accounts/authorizations", { vendor: "xai", flow: "device", label: "XaiRemote", confirmed: true })).json.authorization;
  const xaiDone = await waitDone(remote, xaiStart.id);
  assert.equal(xaiDone.state, "completed");

  // Verify no tokens, client secret, or DPoP JWK leak into API JSON or plaintext SQLite DB.
  ting.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const apiText = (await remote.send("GET", "/api/accounts")).text;
  const dbText = readFileSync(join(ting.dataDir, "ting.db"), "latin1");
  const secrets = [
    "claude-remote-at-secret",
    "claude-remote-rt-secret",
    "ultra-remote-at-secret",
    "ultra-remote-rt-secret",
    "xai-remote-at-secret",
    "xai-remote-rt-secret",
    "custom-ultra-secret",
    capturedDpopPrivateD,
  ].filter(Boolean);
  for (const secretValue of secrets) {
    assert.equal(apiText.includes(secretValue), false, `API leaked ${secretValue}`);
    assert.equal(dbText.includes(secretValue), false, `DB leaked ${secretValue}`);
  }

  // Disconnect Ultra and verify custom app can now be reset.
  assert.equal((await remote.send("POST", `/api/accounts/${ultraDone.accountId}/disconnect`, {})).json.revocation, "confirmed");
  assert.equal((await remote.send("DELETE", "/api/accounts/apps/google-ai-ultra")).status, 200);
});
