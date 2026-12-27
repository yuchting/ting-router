import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createOAuthLogger,
  maskClientId,
  safeUrl,
  sanitizeFormMeta,
  sanitizeJsonRequestMeta,
  summarizeError,
  summarizeResponseError,
  summarizeTokenSuccess,
} from "../../server/accounts/oauth-log.ts";

test("safeUrl strips userinfo, query strings, and fragments", () => {
  assert.equal(safeUrl("https://user:pass@auth.openai.com/api/accounts/oauth/token?code=secret&state=st#frag"), "https://auth.openai.com/api/accounts/oauth/token");
  assert.equal(safeUrl("http://127.0.0.1:1455/auth/callback?code=abc&client_id=oaiapp_1"), "http://127.0.0.1:1455/auth/callback");
  assert.equal(safeUrl("not a url"), "[invalid-url]");
});

test("maskClientId preserves dynamic_agent_client and masks other client IDs", () => {
  assert.equal(maskClientId("dynamic_agent_client"), "dynamic_agent_client");
  assert.equal(maskClientId(""), "");
  assert.equal(maskClientId("short_id"), "len=8");
  assert.equal(maskClientId("oaiapp_1234567890"), "oaiapp_1...(len=17)");
});

test("sanitizeFormMeta and sanitizeJsonRequestMeta emit metadata without secrets", () => {
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: "oaiapp_abcdefgh1234",
    code: "secret-auth-code-99",
    code_verifier: "secret-pkce-verifier-99",
    refresh_token: "secret-refresh-token-99",
    device_code: "secret-device-code-99",
    client_secret: "secret-client-secret-99",
    token: "secret-revoke-token-99",
    state: "secret-state-99",
    nonce: "secret-nonce-99",
    assertion: "secret-assertion-99",
    redirect_uri: "http://127.0.0.1:1455/auth/callback?leak=yes",
    resource: "https://api.openai.com/v1?x=1",
    scope: "openid profile",
    token_type_hint: "refresh_token",
  });
  const formMeta = sanitizeFormMeta(form);
  assert.deepEqual(formMeta, {
    formKeys: "assertion,client_id,client_secret,code,code_verifier,device_code,grant_type,nonce,redirect_uri,refresh_token,resource,scope,state,token,token_type_hint",
    grantType: "authorization_code",
    scope: "openid profile",
    tokenTypeHint: "refresh_token",
    clientId: "oaiapp_a...(len=19)",
    redirectUri: "http://127.0.0.1:1455/auth/callback",
    resource: "https://api.openai.com/v1",
    hasCode: true,
    codeLen: 19,
    hasCodeVerifier: true,
    verifierLen: 23,
    hasRefreshToken: true,
    hasDeviceCode: true,
    hasClientSecret: true,
    hasToken: true,
  });
  assert.doesNotMatch(JSON.stringify(formMeta), /secret-|leak=yes/);

  const jsonMeta = sanitizeJsonRequestMeta(JSON.stringify({
    grant_type: "authorization_code",
    client_id: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
    code: "claude-code-secret",
    code_verifier: "claude-verifier-secret",
    redirect_uri: "http://localhost:54545/callback?foo=bar",
    state: "claude-state-secret",
  }));
  assert.deepEqual(jsonMeta, {
    jsonKeys: "client_id,code,code_verifier,grant_type,redirect_uri,state",
    grantType: "authorization_code",
    clientId: "9d1c250a...(len=36)",
    redirectUri: "http://localhost:54545/callback",
    hasCode: true,
    codeLen: 18,
    hasCodeVerifier: true,
    verifierLen: 22,
    hasState: true,
  });
  assert.doesNotMatch(JSON.stringify(jsonMeta), /secret|foo=bar/);
  assert.deepEqual(sanitizeFormMeta(""), {});
  assert.deepEqual(sanitizeJsonRequestMeta("not-json"), {});
});

test("summarizeResponseError extracts OAuth, OpenAI nested errors, headers, snippets, and redacts secrets", () => {
  const code = "c123456"; // length 7 — tests 6-7 char explicit redaction
  const verifier = "synthetic-verifier-value-987654";
  const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1MSJ9.sig12345";
  const secrets = [code, verifier, jwt];

  const oauthErr = summarizeResponseError(
    400,
    {
      "content-type": "application/json",
      "x-request-id": "req_abc123",
      "retry-after": "15",
      date: "Sun, 27 Dec 2026 00:00:00 GMT",
      "dpop-nonce": "secret-nonce-header-value",
    },
    {
      error: "invalid_grant",
      error_reason: "code_reused",
      error_description: `Bad code=${code}\nverifier=${verifier}\njwt=${jwt} Bearer abcdefgh1234 https://example.com/cb?code=qsecret`,
      error_uri: "https://auth.openai.com/docs/errors?debug=1",
    },
    "",
    secrets,
  );
  assert.equal(oauthErr.status, 400);
  assert.equal(oauthErr.requestId, "req_abc123");
  assert.equal(oauthErr.retryAfter, "15");
  assert.equal(oauthErr.serverDate, "Sun, 27 Dec 2026 00:00:00 GMT");
  assert.equal(oauthErr.hasDpopNonce, true);
  assert.equal(oauthErr.upstreamError, "invalid_grant");
  assert.equal(oauthErr.upstreamErrorReason, "code_reused");
  assert.equal(oauthErr.upstreamErrorUri, "https://auth.openai.com/docs/errors");
  const desc = String(oauthErr.upstreamDescription);
  assert.doesNotMatch(desc, /c123456|synthetic-verifier|eyJhbGci|abcdefgh1234|qsecret|secret-nonce-header|\n|\r/);
  assert.match(desc, /\[redacted\]/);
  assert.equal(JSON.stringify(oauthErr).includes("secret-nonce-header"), false);

  const nested = summarizeResponseError(
    400,
    { "openai-request-id": "req_nested_1" },
    { error: { code: "invalid_grant", type: "invalid_request_error", message: "Authorization code expired" } },
    "",
  );
  assert.equal(nested.requestId, "req_nested_1");
  assert.equal(nested.nestedErrorKeys, "code,message,type");
  assert.equal(nested.upstreamError, "invalid_grant");
  assert.equal(nested.upstreamErrorType, "invalid_request_error");
  assert.equal(nested.upstreamDescription, "Authorization code expired");
  assert.equal(nested.bodySnippet, undefined);

  const nestedErrDesc = summarizeResponseError(
    400,
    {},
    { error: { code: "bad_code", error_description: "Nested oauth description" } },
    "",
  );
  assert.equal(nestedErrDesc.nestedErrorKeys, "code,error_description");
  assert.equal(nestedErrDesc.upstreamDescription, "Nested oauth description");

  const nestedPlainDesc = summarizeResponseError(
    400,
    {},
    { error: { code: "bad_code", description: "Nested plain description" } },
    "",
  );
  assert.equal(nestedPlainDesc.nestedErrorKeys, "code,description");
  assert.equal(nestedPlainDesc.upstreamDescription, "Nested plain description");

  const nestedDetail = summarizeResponseError(
    400,
    {},
    { error: { code: "bad_code", detail: "Nested detail text" } },
    "",
  );
  assert.equal(nestedDetail.nestedErrorKeys, "code,detail");
  assert.equal(nestedDetail.upstreamDescription, "Nested detail text");

  const redir = summarizeResponseError(
    302,
    { location: "https://auth.example.com/login?state=secret" },
    null,
    "",
  );
  assert.equal(redir.location, "https://auth.example.com/login");

  const nonJson = summarizeResponseError(
    502,
    { "content-type": "text/plain" },
    null,
    `Upstream failure\nfor ${verifier}\r\n`,
    secrets,
  );
  const snippet = String(nonJson.bodySnippet);
  assert.doesNotMatch(snippet, /synthetic-verifier|\n|\r/);
  assert.match(snippet, /Upstream failure/);
});

test("summarizeTokenSuccess, summarizeError, and logger formatting redact secrets and newlines", () => {
  const tokenSummary = summarizeTokenSuccess({
    access_token: "secret-access-token",
    refresh_token: "secret-refresh-token",
    id_token: "secret-id-token",
    token_type: "Bearer",
    expires_in: 3600,
    scope: "openid profile email offline_access",
    earliest_refresh_at: 1798289999,
  });
  assert.deepEqual(tokenSummary, {
    bodyKeys: "access_token,earliest_refresh_at,expires_in,id_token,refresh_token,scope,token_type",
    tokenType: "Bearer",
    hasAccessToken: true,
    hasRefreshToken: true,
    hasIdToken: true,
    expiresIn: 3600,
    hasScope: true,
    scopeCount: 4,
    hasEarliestRefreshAt: true,
  });
  assert.doesNotMatch(JSON.stringify(tokenSummary), /secret-/);

  const errWithClaim = Object.assign(new Error("unexpected ID Token nonce synthetic-nonce-123"), {
    code: "OAUTH_JWT_CLAIM_COMPARISON_FAILED",
    cause: { claim: "nonce" },
  });
  const errSummary = summarizeError(errWithClaim, ["synthetic-nonce-123"]);
  assert.equal(errSummary.errorCode, "OAUTH_JWT_CLAIM_COMPARISON_FAILED");
  assert.equal(errSummary.failedClaim, "nonce");
  assert.doesNotMatch(String(errSummary.errorDetail), /synthetic-nonce-123/);

  const lines: string[] = [];
  const historyEvents: Array<{ name: string; fields: Record<string, string | number | null> | undefined }> = [];
  const logger = createOAuthLogger({
    sink: (level, line) => void lines.push(`${level}:${line}`),
    history: (name, fields) => void historyEvents.push({ name, fields }),
    now: () => new Date("2026-12-27T00:00:00.000Z"),
  });
  logger.warn("http.error", { vendor: "chatgpt", status: 400, skipped: undefined, empty: null, note: "line1\nline2 secret-tok-12345" }, ["secret-tok-12345"]);
  logger.history("oauth.failed", { vendor: "chatgpt", flow: "paste", code: "invalid_grant" });

  assert.equal(lines.length, 1);
  assert.equal(lines[0], 'warn:2026-12-27T00:00:00.000Z [oauth] http.error vendor=chatgpt status=400 note="line1 line2 [redacted]"');
  assert.deepEqual(historyEvents, [{ name: "oauth.failed", fields: { vendor: "chatgpt", flow: "paste", code: "invalid_grant" } }]);
});

test("defaultSink respects TING_OAUTH_LOG and stays quiet under NODE_TEST_CONTEXT", (t) => {
  const emitted: string[] = [];
  t.mock.method(console, "log", (...args: unknown[]) => void emitted.push(args.map(String).join(" ")));
  const prevToggle = process.env.TING_OAUTH_LOG;
  const prevTestContext = process.env.NODE_TEST_CONTEXT;
  const logger = createOAuthLogger({ now: () => new Date("2026-12-27T00:00:00.000Z") });
  try {
    delete process.env.TING_OAUTH_LOG;
    process.env.NODE_TEST_CONTEXT = "child-v8";
    logger.info("auth.started", { vendor: "chatgpt" });
    assert.equal(emitted.length, 0);

    process.env.TING_OAUTH_LOG = "on";
    logger.info("auth.started", { vendor: "chatgpt" });
    assert.equal(emitted.length, 1);

    process.env.TING_OAUTH_LOG = "off";
    logger.info("auth.started", { vendor: "chatgpt" });
    assert.equal(emitted.length, 1);

    delete process.env.TING_OAUTH_LOG;
    delete process.env.NODE_TEST_CONTEXT;
    logger.info("auth.started", { vendor: "chatgpt" });
    assert.equal(emitted.length, 2);

    process.env.TING_OAUTH_LOG = "false";
    logger.info("auth.started", { vendor: "chatgpt" });
    assert.equal(emitted.length, 2);
  } finally {
    if (prevToggle === undefined) delete process.env.TING_OAUTH_LOG;
    else process.env.TING_OAUTH_LOG = prevToggle;
    if (prevTestContext === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = prevTestContext;
  }
});
