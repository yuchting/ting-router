import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import http from "node:http";
import { afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  chatgptSiwc,
  claudeCode,
  googleAiUltra,
  googleAntigravity,
  openaiCodex,
  xaiGrok,
} from "../../server/accounts/providers.ts";
import { listenLoopback, type Listening } from "../support/proxy.ts";
import { Client, startTing, type StartOptions, type TestInstance } from "../support/ting.ts";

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
const b64 = (value: unknown) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
const makeUnsignedJwt = (claims: Record<string, unknown>) => `${b64({ alg: "none" })}.${b64(claims)}.sig`;
const rsaKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const makeSignedIdToken = (issuer: string, aud: string, sub: string, nonce: string) => {
  const now = Math.floor(Date.now() / 1000);
  const input = `${b64({ alg: "RS256", kid: "k1" })}.${b64({ iss: issuer, aud, sub, email: `${sub}@example.com`, iat: now, exp: now + 600, nonce })}`;
  return `${input}.${sign("sha256", Buffer.from(input), rsaKeys.privateKey).toString("base64url")}`;
};

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function setup(vendors: NonNullable<StartOptions["vendors"]>, origins: string[]) {
  const lines: string[] = [];
  const ting: TestInstance = await startTing({
    privateUpstreams: new Set(origins),
    vendors,
    authorization: { secondMs: 5 },
    oauthLogSink: (_level, line) => void lines.push(line),
  });
  cleanups.push(() => ting.stop());
  const admin = new Client(ting.origin);
  assert.equal((await admin.login()).status, 200);
  return { ting, admin, lines };
}

async function waitDone(admin: Client, id: string) {
  for (let i = 0; i < 400; i++) {
    const auth = (await admin.send("GET", `/api/accounts/authorizations/${id}`)).json.authorization;
    if (auth.state !== "waiting" && auth.state !== "exchanging") return auth;
    await delay(10);
  }
  throw new Error("authorization timed out");
}

test("ChatGPT SIWC invalid_grant logs full sanitized diagnostics and history events without leaking secrets", async () => {
  const mock = await startMock();
  cleanups.push(() => mock.close());

  const secretCode = "siwc-secret-code-12345";
  const secretClientId = "oaiapp_siwc_secret_client_999";
  let seenVerifier = "";
  let seenContentType = "";
  mock.setHandler((req, res) => {
    if (req.path === "/api/accounts/oauth/token") {
      seenVerifier = req.form.code_verifier ?? "";
      seenContentType = String(req.headers["content-type"] ?? "");
      return sendJson(
        res,
        {
          error: "invalid_grant",
          error_description: `Code ${secretCode} rejected for verifier ${seenVerifier}`,
        },
        400,
        { "x-request-id": "req_siwc_diag" },
      );
    }
    res.writeHead(404).end();
  });

  const { admin, lines } = await setup([chatgptSiwc({ issuer: mock.origin, api: `${mock.origin}/v1` })], [mock.origin]);
  const started = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "chatgpt", flow: "paste", label: "SIWC", confirmed: true })).json.authorization;
  const authUrl = new URL(started.url);
  const state = authUrl.searchParams.get("state")!;
  const nonce = authUrl.searchParams.get("nonce")!;
  const pasted = `http://127.0.0.1:1456/auth/callback?code=${secretCode}&state=${state}&client_id=${secretClientId}&scope=openid%20profile%20email`;

  const done = (await admin.send("POST", `/api/accounts/authorizations/${started.id}/complete`, { pasted })).json.authorization;
  assert.equal(done.state, "failed");
  assert.equal(seenContentType, "application/x-www-form-urlencoded");

  const oauthLines = lines.filter((line) => line.includes("[oauth]"));
  const joined = oauthLines.join("\n");
  for (const event of [
    "auth.started",
    "auth.paste_received",
    "auth.paste_accepted",
    "auth.exchange_start",
    "http.request",
    "http.error",
    "token.validation_failed",
    "auth.failed",
  ]) {
    assert.ok(joined.includes(`[oauth] ${event}`), `missing ${event} in:\n${joined}`);
  }
  assert.match(joined, /redirectUri=http:\/\/127\.0\.0\.1:1456\/auth\/callback/);
  assert.match(joined, /callbackScope="openid profile email"/);
  assert.match(joined, /contentType=application\/x-www-form-urlencoded(?:\s|$)/);
  assert.match(joined, new RegExp(`codeLen=${secretCode.length}(?:\\s|$)`));
  assert.match(joined, new RegExp(`verifierLen=${seenVerifier.length}(?:\\s|$)`));
  assert.match(joined, /clientId="oaiapp_s\.\.\.\(len=29\)"/);
  assert.match(joined, /status=400/);
  assert.match(joined, /requestId=req_siwc_diag/);
  assert.match(joined, /upstreamError=invalid_grant/);
  assert.match(joined, /upstreamDescription="Code \[redacted\] rejected for verifier \[redacted\]"/);

  const consoleResp = (await admin.send("GET", "/api/console")).json;
  const events: Array<{ source: string; event: string; summary: string }> = consoleResp.events;
  assert.ok(events.some((e) => e.source === "oauth" && e.event === "oauth.started" && e.summary.includes("chatgpt")));
  assert.ok(events.some((e) => e.source === "oauth" && e.event === "oauth.failed" && e.summary.includes("invalid_grant")));

  const everything = joined + JSON.stringify(consoleResp);
  for (const secret of [secretCode, secretClientId, seenVerifier, state, nonce]) {
    assert.ok(secret.length > 0);
    assert.equal(everything.includes(secret), false, `leaked secret in logs`);
  }
});

test("ChatGPT SIWC retains issued oaiapp_* client ID after invalid_grant and clears on success or invalid_client", async () => {
  const mock = await startMock();
  cleanups.push(() => mock.close());

  const retryClientId = "oaiapp_siwc_retry_client_123";
  const staleClientId = "oaiapp_siwc_stale_client_456";
  const jwk = { ...rsaKeys.publicKey.export({ format: "jwk" }), kid: "k1", use: "sig", alg: "RS256" };
  let tokenMode: "invalid_grant" | "ok" | "invalid_client" = "invalid_grant";
  let currentNonce = "";
  const seenContentTypes: string[] = [];

  mock.setHandler((req, res) => {
    if (req.path === "/.well-known/jwks.json") {
      return sendJson(res, { keys: [jwk] });
    }
    if (req.path === "/api/accounts/oauth/token") {
      seenContentTypes.push(String(req.headers["content-type"] ?? ""));
      if (tokenMode === "invalid_grant") {
        return sendJson(res, { error: "invalid_grant" }, 400);
      }
      if (tokenMode === "invalid_client") {
        return sendJson(res, { error: "invalid_client" }, 400);
      }
      const idToken = makeSignedIdToken(mock.origin, req.form.client_id ?? "", "siwc-u1", currentNonce);
      return sendJson(res, {
        access_token: "siwc-at-secret-1",
        refresh_token: "siwc-rt-secret-1",
        token_type: "Bearer",
        expires_in: 3600,
        scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
        id_token: idToken,
      });
    }
    res.writeHead(404).end();
  });

  const { admin, lines } = await setup([chatgptSiwc({ issuer: mock.origin, api: `${mock.origin}/v1` })], [mock.origin]);

  // 1. First attempt starts with dynamic_agent_client + agent_name_hint, receives oaiapp_*, fails with invalid_grant.
  const first = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "chatgpt", flow: "paste", label: "SIWC-1", confirmed: true })).json.authorization;
  const firstUrl = new URL(first.url);
  assert.equal(firstUrl.searchParams.get("client_id"), "dynamic_agent_client");
  assert.equal(firstUrl.searchParams.get("agent_name_hint"), "ChatGPT");
  assert.equal(firstUrl.searchParams.has("ext_agent_host_id"), false);
  const firstState = firstUrl.searchParams.get("state")!;
  const firstDone = (await admin.send("POST", `/api/accounts/authorizations/${first.id}/complete`, {
    pasted: `http://127.0.0.1:1456/auth/callback?code=code-attempt-1&state=${firstState}&client_id=${retryClientId}`,
  })).json.authorization;
  assert.equal(firstDone.state, "failed");

  // 2. Retry in the same session reuses retained oaiapp_* without agent_name_hint, omits client_id on callback, succeeds.
  tokenMode = "ok";
  const second = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "chatgpt", flow: "paste", label: "SIWC-2", confirmed: true })).json.authorization;
  const secondUrl = new URL(second.url);
  assert.equal(secondUrl.searchParams.get("client_id"), retryClientId);
  assert.equal(secondUrl.searchParams.has("agent_name_hint"), false);
  currentNonce = secondUrl.searchParams.get("nonce")!;
  const secondState = secondUrl.searchParams.get("state")!;
  const secondDone = (await admin.send("POST", `/api/accounts/authorizations/${second.id}/complete`, {
    pasted: `http://127.0.0.1:1456/auth/callback?code=code-attempt-2&state=${secondState}`,
  })).json.authorization;
  assert.equal(secondDone.state, "completed");

  // 3. New sign-in after success starts fresh with dynamic_agent_client + agent_name_hint.
  const third = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "chatgpt", flow: "paste", label: "SIWC-3", confirmed: true })).json.authorization;
  const thirdUrl = new URL(third.url);
  assert.equal(thirdUrl.searchParams.get("client_id"), "dynamic_agent_client");
  assert.equal(thirdUrl.searchParams.get("agent_name_hint"), "ChatGPT");
  await admin.send("DELETE", `/api/accounts/authorizations/${third.id}`);

  // 4. invalid_client on a retained client clears it so the following attempt starts fresh.
  tokenMode = "invalid_grant";
  const fourth = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "chatgpt", flow: "paste", label: "SIWC-4", confirmed: true })).json.authorization;
  const fourthUrl = new URL(fourth.url);
  const fourthDone = (await admin.send("POST", `/api/accounts/authorizations/${fourth.id}/complete`, {
    pasted: `http://127.0.0.1:1456/auth/callback?code=code-attempt-4&state=${fourthUrl.searchParams.get("state")!}&client_id=${staleClientId}`,
  })).json.authorization;
  assert.equal(fourthDone.state, "failed");

  tokenMode = "invalid_client";
  const fifth = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "chatgpt", flow: "paste", label: "SIWC-5", confirmed: true })).json.authorization;
  const fifthUrl = new URL(fifth.url);
  assert.equal(fifthUrl.searchParams.get("client_id"), staleClientId);
  assert.equal(fifthUrl.searchParams.has("agent_name_hint"), false);
  const fifthDone = (await admin.send("POST", `/api/accounts/authorizations/${fifth.id}/complete`, {
    pasted: `http://127.0.0.1:1456/auth/callback?code=code-attempt-5&state=${fifthUrl.searchParams.get("state")!}`,
  })).json.authorization;
  assert.equal(fifthDone.state, "failed");

  const sixth = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "chatgpt", flow: "paste", label: "SIWC-6", confirmed: true })).json.authorization;
  const sixthUrl = new URL(sixth.url);
  assert.equal(sixthUrl.searchParams.get("client_id"), "dynamic_agent_client");
  assert.equal(sixthUrl.searchParams.get("agent_name_hint"), "ChatGPT");

  assert.ok(seenContentTypes.length >= 4);
  for (const ct of seenContentTypes) assert.equal(ct, "application/x-www-form-urlencoded");

  const joined = lines.join("\n");
  assert.ok(joined.includes("[oauth] auth.retained_issued_client"));
  assert.ok(joined.includes("reusedIssuedClient=true"));
  assert.ok(joined.includes("[oauth] auth.cleared_retained_client"));
  for (const secret of [retryClientId, staleClientId, "code-attempt-1", "code-attempt-2", "code-attempt-4", "code-attempt-5", "siwc-at-secret-1", "siwc-rt-secret-1"]) {
    assert.equal(joined.includes(secret), false, `leaked secret ${secret}`);
  }
});

test("Codex device poll suppresses pending http.error and logs exchange, refresh failure, and quota failure", async () => {
  const mock = await startMock();
  cleanups.push(() => mock.close());

  let polls = 0;
  let refreshAttempt = 0;
  const secretRefresh = "codex-rt-secret-0001";
  const secretAccess = "codex-at-secret-0001";
  mock.setHandler((req, res) => {
    if (req.path === "/api/accounts/deviceauth/usercode") {
      return sendJson(res, { device_auth_id: "dev_12345678", user_code: "CODX-9999", interval: 1 });
    }
    if (req.path === "/api/accounts/deviceauth/token") {
      polls += 1;
      if (polls === 1) return void res.writeHead(403).end();
      if (polls === 2) return void res.writeHead(404).end();
      return sendJson(res, { authorization_code: "codex-code-secret-1", code_verifier: "codex-verifier-secret-1" });
    }
    if (req.path === "/oauth/token") {
      if (req.form.grant_type === "authorization_code") {
        const idToken = makeUnsignedJwt({ sub: "codex-u1", email: "codex@example.com", exp: Math.floor(Date.now() / 1000) + 3600 });
        return sendJson(res, { access_token: secretAccess, refresh_token: secretRefresh, expires_in: 3600, id_token: idToken });
      }
      refreshAttempt += 1;
      return sendJson(res, { error: "invalid_grant", error_description: `bad ${secretRefresh}` }, 400, { "x-request-id": "req_codex_ref" });
    }
    if (req.path === "/backend-api/wham/usage") {
      return sendJson(res, { error: "quota_denied", message: `private upstream detail ${secretAccess}` }, 500, { "x-request-id": "req_codex_quota" });
    }
    res.writeHead(404).end();
  });

  const { admin, lines } = await setup(
    [openaiCodex({ issuer: mock.origin, api: `${mock.origin}/backend-api/codex`, quotaUrl: `${mock.origin}/backend-api/wham/usage` })],
    [mock.origin],
  );
  const started = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "codex", flow: "device", label: "Codex", confirmed: true })).json.authorization;
  const done = await waitDone(admin, started.id);
  assert.equal(done.state, "completed");

  const quotaReport = (await admin.send("POST", `/api/quota/${done.accountId}/refresh`, {})).json.report;
  assert.equal(quotaReport.state, "failed");
  assert.doesNotMatch(quotaReport.message, /private upstream detail/);

  await admin.send("POST", `/api/accounts/${done.accountId}/check`, {});
  assert.equal(refreshAttempt, 1);

  const joined = lines.filter((line) => line.includes("[oauth]")).join("\n");
  assert.ok(joined.includes("[oauth] auth.device_poll_pending"));
  assert.ok(joined.includes("[oauth] device.code_received"));
  assert.ok(joined.includes("[oauth] quota.failed"));
  assert.match(joined, /requestId=req_codex_quota/);
  assert.match(joined, /upstreamError=quota_denied/);
  assert.ok(joined.includes("[oauth] refresh.failed"));
  assert.match(joined, /requestId=req_codex_ref/);
  assert.doesNotMatch(joined, /http\.error[^\n]*op=device_poll[^\n]*status=40[34]/);
  for (const secret of [secretAccess, secretRefresh, "codex-code-secret-1", "codex-verifier-secret-1", "dev_12345678", "CODX-9999"]) {
    assert.equal(joined.includes(secret), false);
  }
});

test("Claude JSON exchange logs 429 rate-limit backoff and account_on_hold", async () => {
  const mock = await startMock();
  cleanups.push(() => mock.close());

  let mode: "ok" | "429" | "hold" = "ok";
  mock.setHandler((req, res) => {
    if (req.path === "/v1/oauth/token") {
      if (mode === "ok") {
        return sendJson(res, {
          access_token: "claude-at-secret-1",
          refresh_token: "claude-rt-secret-1",
          expires_in: 3600,
          scope: "user:profile user:inference",
          account: { uuid: "u-claude", email_address: "claude@example.com" },
        });
      }
      if (mode === "429") {
        return sendJson(res, { error: "rate_limit_error", message: "slow down" }, 429, { "retry-after": "60" });
      }
      return sendJson(res, { error: "invalid_grant", error_description: "account_on_hold" }, 400, { "x-request-id": "req_claude_hold" });
    }
    if (req.path === "/api/oauth/profile") {
      return sendJson(res, { account: { uuid: "u-claude", email_address: "claude@example.com" } });
    }
    if (req.path === "/api/oauth/claude_cli/roles") {
      return sendJson(res, { roles: [] });
    }
    res.writeHead(404).end();
  });

  const { admin, lines } = await setup(
    [claudeCode({ authOrigin: mock.origin, tokenOrigin: mock.origin, apiOrigin: mock.origin })],
    [mock.origin],
  );
  const started = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "claude", flow: "paste", label: "Claude", confirmed: true })).json.authorization;
  const state = new URL(started.url).searchParams.get("state")!;
  const done = (await admin.send("POST", `/api/accounts/authorizations/${started.id}/complete`, { pasted: `claude-code-secret-1#${state}` })).json.authorization;
  assert.equal(done.state, "completed");

  mode = "429";
  await admin.send("POST", `/api/accounts/${done.accountId}/check`, {});
  mode = "hold";
  const holdStart = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "claude", flow: "paste", label: "Claude-2", confirmed: true })).json.authorization;
  const holdState = new URL(holdStart.url).searchParams.get("state")!;
  const holdDone = (await admin.send("POST", `/api/accounts/authorizations/${holdStart.id}/complete`, { pasted: `claude-code-secret-2#${holdState}` })).json.authorization;
  assert.equal(holdDone.state, "failed");

  const joined = lines.filter((line) => line.includes("[oauth]")).join("\n");
  assert.ok(joined.includes("[oauth] claude.rate_limited"));
  assert.ok(joined.includes("[oauth] claude.account_on_hold"));
  assert.match(joined, /requestId=req_claude_hold/);
  assert.ok(joined.includes("op=post_control"));
  assert.doesNotMatch(joined, /claude-at-secret-1|claude-rt-secret-1|claude-code-secret-/);
});

test("Google AI Ultra DPoP logs nonce/clock-skew retries and revoke without DPoP", async () => {
  const mock = await startMock();
  cleanups.push(() => mock.close());

  let savedNonce = "";
  let refreshCount = 0;
  mock.setHandler((req, res) => {
    if (req.path === "/token") {
      if (req.form.grant_type === "authorization_code") {
        const idToken = makeSignedIdToken(mock.origin, "680186431664-n77kagmc2shlutibutg718vdv027dpl1.apps.googleusercontent.com", "ultra-u1", savedNonce);
        return sendJson(res, {
          access_token: "ultra-at-1-secret",
          refresh_token: "ultra-rt-1-secret",
          expires_in: 3600,
          scope: "openid email profile https://www.googleapis.com/auth/generative-language.peruserquota",
          id_token: idToken,
        }, 200, { "dpop-nonce": "nonce-ignored" });
      }
      refreshCount += 1;
      if (refreshCount === 1) {
        return sendJson(res, { error: "use_dpop_nonce" }, 400, { "dpop-nonce": "secret-dpop-nonce-99" });
      }
      if (refreshCount === 2) {
        return sendJson(res, { error: "invalid_dpop_proof" }, 400, { date: new Date(Date.now() + 60_000).toUTCString() });
      }
      return sendJson(res, {
        access_token: "ultra-at-2-secret",
        refresh_token: "ultra-rt-2-secret",
        expires_in: 3600,
        scope: "openid email profile https://www.googleapis.com/auth/generative-language.peruserquota",
      });
    }
    if (req.path === "/revoke") {
      return void res.writeHead(200).end();
    }
    res.writeHead(404).end();
  });

  const { admin, lines } = await setup(
    [googleAiUltra({ authOrigin: mock.origin, tokenOrigin: mock.origin, apiOrigin: mock.origin })],
    [mock.origin],
  );
  const started = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "google-ai-ultra", flow: "paste", label: "Ultra", confirmed: true })).json.authorization;
  const authUrl = new URL(started.url);
  savedNonce = authUrl.searchParams.get("nonce")!;
  const done = (await admin.send("POST", `/api/accounts/authorizations/${started.id}/complete`, {
    pasted: `http://127.0.0.1:8787/oauth2callback?code=ultra-code-secret&state=${authUrl.searchParams.get("state")}`,
  })).json.authorization;
  assert.equal(done.state, "completed");

  await admin.send("POST", `/api/accounts/${done.accountId}/check`, {});
  assert.equal(refreshCount, 4);
  await admin.send("POST", `/api/accounts/${done.accountId}/disconnect`, {});

  const joined = lines.filter((line) => line.includes("[oauth]")).join("\n");
  assert.ok(joined.includes("[oauth] dpop.nonce_retry"));
  assert.ok(joined.includes("[oauth] dpop.clock_skew_retry"));
  assert.ok(joined.includes("[oauth] revoke.finished"));
  assert.match(joined, /hasDpop=true/);
  assert.doesNotMatch(joined, /secret-dpop-nonce-99|ultra-at-|ultra-rt-|ultra-code-secret/);
});

test("Google Antigravity postExchange and xAI OIDC discovery emit structured OAuth logs", async () => {
  const mock = await startMock();
  cleanups.push(() => mock.close());

  mock.setHandler((req, res) => {
    if (req.path === "/token") {
      if (req.form.grant_type === "authorization_code") {
        return sendJson(res, {
          access_token: "ag-at-initial-secret",
          refresh_token: "ag-rt-initial-secret",
          expires_in: 3600,
          scope: "https://www.googleapis.com/auth/flexible-api",
        });
      }
      return sendJson(res, {
        access_token: "ag-at-broad-secret",
        refresh_token: "ag-rt-broad-secret",
        expires_in: 3600,
        scope: "https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email",
      });
    }
    if (req.path === "/oauth2/v2/userinfo") {
      return sendJson(res, { id: "ag-u1", email: "ag@example.com", verified_email: true });
    }
    if (req.path === "/v1internal:loadCodeAssist") {
      assert.equal(req.headers["x-aicode-account-track"], "consumer");
      return sendJson(res, { cloudaicompanionProject: "proj-1", paidTier: { id: "pro-tier" } });
    }
    if (req.path === "/.well-known/openid-configuration") {
      return sendJson(res, {
        authorization_endpoint: `${mock.origin}/oauth2/authorize`,
        device_authorization_endpoint: `${mock.origin}/oauth2/device/code`,
        token_endpoint: `${mock.origin}/oauth2/token`,
      });
    }
    if (req.path === "/oauth2/token") {
      const idToken = makeUnsignedJwt({ sub: "xai-u1", email: "xai@example.com", exp: Math.floor(Date.now() / 1000) + 3600 });
      return sendJson(res, {
        access_token: "xai-at-secret",
        refresh_token: "xai-rt-secret",
        expires_in: 3600,
        scope: "openid profile email offline_access grok-cli:access api:access",
        id_token: idToken,
      });
    }
    res.writeHead(404).end();
  });

  const { admin, lines } = await setup(
    [
      googleAntigravity({
        authOrigin: mock.origin,
        tokenOrigin: mock.origin,
        userinfoUrl: `${mock.origin}/oauth2/v2/userinfo`,
        cloudcodeOrigin: mock.origin,
        inferenceOrigin: mock.origin,
        pollDelayMs: 5,
      }),
      xaiGrok({ issuer: mock.origin, apiOrigin: mock.origin, discoverySuffixes: ["127.0.0.1"] }),
    ],
    [mock.origin],
  );

  const agStart = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "google-antigravity", flow: "paste", label: "AG", confirmed: true })).json.authorization;
  const agState = new URL(agStart.url).searchParams.get("state")!;
  const agDone = (await admin.send("POST", `/api/accounts/authorizations/${agStart.id}/complete`, {
    pasted: `http://localhost:51121/oauth-callback?code=ag-code-secret&state=${agState}`,
  })).json.authorization;
  assert.equal(agDone.state, "completed");

  const xaiStart = (await admin.send("POST", "/api/accounts/authorizations", { vendor: "xai", flow: "paste", label: "xAI", confirmed: true })).json.authorization;
  const xaiState = new URL(xaiStart.url).searchParams.get("state")!;
  const xaiDone = (await admin.send("POST", `/api/accounts/authorizations/${xaiStart.id}/complete`, {
    pasted: `http://127.0.0.1:56121/callback?code=xai-code-secret&state=${xaiState}`,
  })).json.authorization;
  assert.equal(xaiDone.state, "completed");

  const joined = lines.filter((line) => line.includes("[oauth]")).join("\n");
  assert.ok(joined.includes("op=post_refresh_form"));
  assert.ok(joined.includes("op=post_control"));
  assert.ok(joined.includes("[oauth] discovery.resolved"));
  assert.doesNotMatch(joined, /ag-at-|ag-rt-|ag-code-secret|xai-at-secret|xai-rt-secret|xai-code-secret/);
});
