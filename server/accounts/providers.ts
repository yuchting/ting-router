import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { UNLICENSED_NOTICE, type QuotaItem } from "../../shared/account-types.ts";
import { CLAUDE_CLI_VERSION } from "../inference/claude-oauth.ts";
import { isObject } from "../inference/json.ts";
import { ANTIGRAVITY_UA, GOOGLE_ULTRA_UA, GROK_CLI_VERSION } from "../inference/vendor-routes.ts";
import { chatgpt } from "./chatgpt.ts";
import { pickTrustedCopilotBase, VendorError } from "./oauth-client.ts";
import type { VendorAdapter } from "./vendor.ts";

const COPILOT_AUTH_UA = "copilot/1.0.117 (linux v24.22.3) term/unknown";
const CLAUDE_AUTH_UA = "axios/1.15.2";

function plainNumber(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string" && /^-?\d{1,30}(?:\.\d{1,30})?$/.test(value)) return value;
  return null;
}

function resetTimestamp(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.floor(value < 1e12 ? value * 1000 : value);
  }
  if (typeof value === "string" && value !== "") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function extractProjectId(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  if (isObject(value) && typeof value.id === "string" && value.id.trim() !== "") return value.id.trim();
  return undefined;
}

function unwrapVal(value: unknown): string | null {
  if (isObject(value) && "val" in value) return plainNumber(value.val);
  return plainNumber(value);
}

// --- 1. ChatGPT SIWC Plan ---

export function chatgptSiwc(overrides: { issuer?: string; api?: string } = {}): VendorAdapter {
  const issuer = overrides.issuer ?? "https://auth.openai.com";
  const api = overrides.api ?? "https://api.openai.com/v1";
  return chatgpt({
    issuer,
    api,
    flows: ["paste", "callback"],
    paste: "url",
    loopback: false,
    fixedRedirect: { host: "127.0.0.1", port: 1455, path: "/auth/callback" },
    tolerateOmittedRefreshScope: true,
    refreshLeadMs: 5 * 60_000,
    info: {
      id: "chatgpt",
      name: "ChatGPT (SIWC Plan)",
      summary: "Sign in with ChatGPT using dynamic client registration (oaiapp_*) and the official Responses API.",
      capabilities: [
        { area: "Authorization", state: "supported", detail: "Authorization Code + PKCE + OIDC nonce via 127.0.0.1:1455/auth/callback (paste URL or automatic local callback)." },
        { area: "Inference", state: "supported", detail: "OpenAI Responses API with preview limitations (store: false, stream: true, no max_output_tokens)." },
        { area: "Renewal and revocation", state: "supported", detail: "Honors earliest_refresh_at, rotates refresh tokens, and supports OAuth revocation." },
        { area: "Quota", state: "unavailable", detail: "OpenAI does not expose a documented plan-usage API for SIWC." },
      ],
      alternative: "An OpenAI Platform API key on the Providers page.",
      sources: [{ label: "Sign in with ChatGPT", url: "https://developers.openai.com/siwc/token-sharing-open-source" }],
    },
  });
}

// --- 2. OpenAI Codex CLI ---

export function openaiCodex(overrides: { issuer?: string; api?: string; quotaUrl?: string } = {}): VendorAdapter {
  const issuer = overrides.issuer ?? "https://auth.openai.com";
  const api = overrides.api ?? "https://chatgpt.com/backend-api/codex";
  const quotaUrl = overrides.quotaUrl ?? "https://chatgpt.com/backend-api/wham/usage";
  return {
    info: {
      id: "codex",
      name: "ChatGPT (Codex CLI)",
      summary: "Sign in with the Codex CLI public OAuth client (device code preferred, or localhost:1455/auth/callback URL paste).",
      capabilities: [
        { area: "Authorization", state: "supported", detail: "Codex device code flow (preferred) or PKCE via http://localhost:1455/auth/callback." },
        { area: "Inference", state: "supported", detail: "OpenAI Responses API via chatgpt.com/backend-api/codex/responses." },
        { area: "Renewal and revocation", state: "supported", detail: "Form-encoded refresh with proactive 8-day rotation; no revocation endpoint." },
        { area: "Quota", state: "supported", detail: "Reads primary and secondary rate-limit windows from /backend-api/wham/usage." },
      ],
      alternative: "An OpenAI Platform API key on the Providers page.",
      sources: [{ label: "Codex auth", url: "https://developers.openai.com/codex/auth.md" }],
    },
    action: "Sign in with Codex CLI",
    confirmation: "I understand this connects my ChatGPT account via the Codex CLI OAuth client.",
    riskNotice: UNLICENSED_NOTICE,
    manageUrl: "https://chatgpt.com/codex/settings/usage",
    server: {
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      device_authorization_endpoint: `${issuer}/api/accounts/deviceauth/usercode`,
    },
    flows: ["device", "paste", "callback"],
    paste: "url",
    client: { kind: "public", clientId: "app_EMoamEEZ73f0CkXaXp7hrann" },
    loopback: false,
    fixedRedirect: { host: "localhost", port: 1455, path: "/auth/callback" },
    pkce: true,
    pkceBytes: 96,
    scope: "openid profile email offline_access",
    refreshScope: "openid profile email",
    requiredScopes: ["openid", "profile", "email"],
    strictRenewal: false,
    parameters: {},
    authorizeParameters: {
      id_token_add_organizations: "true",
      codex_cli_simplified_flow: "true",
      originator: "codex_cli_rs",
      prompt: "login",
    },
    hostParameter: null,
    openid: "decode",
    sendNonce: false,
    tokenProtocol: "codex-form",
    deviceProtocol: "openai-codex-device",
    refreshLeadMs: 10 * 60_000,
    maxRefreshAgeMs: 8 * 24 * 3_600_000,
    verificationOrigins: [issuer],
    endedCodes: ["invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"],
    inference: { format: "openai-responses", baseUrl: api, route: "codex" },
    quota: {
      url: quotaUrl,
      freshMs: 60_000,
      parse(body): QuotaItem[] {
        const items: QuotaItem[] = [];
        const rateLimit = isObject(body.rate_limit) ? body.rate_limit : null;
        for (const [name, window, source] of [
          ["Primary rate limit", "session", rateLimit?.primary_window],
          ["Secondary rate limit", "weekly", rateLimit?.secondary_window],
        ] as const) {
          if (!isObject(source)) continue;
          const used = plainNumber(source.used_percent);
          const remaining = used !== null ? plainNumber(Math.max(0, 100 - Number(used))) : null;
          items.push({ name, window, unit: "%", limit: "100", used, remaining, resetsAt: resetTimestamp(source.reset_at) });
        }
        return items;
      },
    },
  };
}

// --- 3. GitHub Copilot ---

export function githubCopilot(overrides: { issuer?: string; apiBase?: string; inferenceBase?: string } = {}): VendorAdapter {
  const issuer = overrides.issuer ?? "https://github.com";
  const apiBase = overrides.apiBase ?? "https://api.github.com";
  const inferenceBase = overrides.inferenceBase ?? "https://api.individual.githubcopilot.com";
  return {
    info: {
      id: "github-copilot",
      name: "GitHub Copilot",
      summary: "Sign in with GitHub's device code flow and two-stage Copilot session token exchange.",
      capabilities: [
        { area: "Authorization", state: "supported", detail: "RFC 8628 device code flow via github.com/login/device." },
        { area: "Inference", state: "supported", detail: "Exchanges GitHub token for a short-lived Copilot API token restricted to trusted Copilot origins." },
        { area: "Renewal and revocation", state: "supported", detail: "Re-mints short-lived Copilot tokens from the stored GitHub token; no revocation endpoint." },
        { area: "Quota", state: "supported", detail: "Reads quota snapshots from /copilot_internal/user using the GitHub token." },
      ],
      alternative: "Direct API keys on the Providers page.",
      sources: [{ label: "GitHub Copilot OAuth", url: "https://docs.github.com/en/copilot/how-tos/copilot-sdk/setup/github-oauth" }],
    },
    action: "Sign in with GitHub Copilot",
    confirmation: "I understand this connects my GitHub Copilot account via the Copilot OAuth device flow.",
    riskNotice: UNLICENSED_NOTICE,
    manageUrl: "https://github.com/settings/copilot",
    server: {
      issuer,
      device_authorization_endpoint: `${issuer}/login/device/code`,
      token_endpoint: `${issuer}/login/oauth/access_token`,
    },
    flows: ["device"],
    paste: null,
    client: { kind: "public", clientId: "Iv1.b507a08c87ecfe98" },
    loopback: false,
    scope: "read:user",
    requiredScopes: ["read:user"],
    strictRenewal: false,
    parameters: {},
    hostParameter: null,
    openid: false,
    tokenProtocol: "github-copilot",
    refreshLeadMs: 5 * 60_000,
    extraEndpoints: [`${apiBase}/user`, `${apiBase}/copilot_internal/v2/token`, `${apiBase}/copilot_internal/user`],
    verificationOrigins: [issuer],
    endedCodes: ["bad_verification_code", "token_revoked"],
    postExchange: async (ctx, tokens) => {
      const ghToken = tokens.accessToken;
      const headers = {
        authorization: `Bearer ${ghToken}`,
        accept: "application/json",
        "user-agent": COPILOT_AUTH_UA,
        "editor-version": "copilot-cli/1.0.117",
        "copilot-integration-id": "copilot-sdk",
        "x-github-api-version": "2026-09-21",
      };
      const userRes = await ctx.request({ url: `${apiBase}/user`, headers });
      const user = isObject(userRes.json) ? userRes.json : null;
      const subject = user && (typeof user.id === "number" || typeof user.id === "string") ? String(user.id) : null;
      const identity = user && typeof user.login === "string" && user.login ? user.login : user && typeof user.email === "string" && user.email ? user.email : null;

      const copilotRes = await ctx.request({ url: `${apiBase}/copilot_internal/v2/token`, headers });
      if (copilotRes.status === 401 || copilotRes.status === 403) {
        throw new VendorError("access_denied", "refused", "This GitHub account does not have an active Copilot subscription.");
      }
      if (copilotRes.status !== 200 || !isObject(copilotRes.json)) {
        throw new VendorError("vendor_answer_invalid", "refused", "Failed to obtain a GitHub Copilot session token.");
      }
      const copilotToken = typeof copilotRes.json.token === "string" ? copilotRes.json.token : "";
      const rawExp = copilotRes.json.expires_at;
      const expiresAt = typeof rawExp === "number" && rawExp > 0 ? Math.floor(rawExp * (rawExp < 1e12 ? 1000 : 1)) : 0;
      if (!copilotToken || expiresAt <= 0) {
        throw new VendorError("vendor_answer_invalid", "refused", "The GitHub Copilot token response was invalid.");
      }
      const endpoints = isObject(copilotRes.json.endpoints) ? copilotRes.json.endpoints : null;
      const endpointApi = typeof endpoints?.api === "string" ? endpoints.api : undefined;
      const copilotApiBase = pickTrustedCopilotBase(endpointApi, copilotToken, inferenceBase);
      return {
        accessToken: copilotToken,
        refreshToken: ghToken,
        expiresAt,
        scopes: tokens.scopes,
        subject,
        identity,
        meta: { copilotApiBase },
      };
    },
    inference: { format: "openai-chat", baseUrl: inferenceBase, route: "github-copilot" },
    quota: {
      url: `${apiBase}/copilot_internal/user`,
      freshMs: 60_000,
      buildRequest: ({ refreshToken, token }) => ({
        headers: {
          authorization: `token ${refreshToken ?? token}`,
          "user-agent": "GitHubCopilotChat/0.26.7",
          "editor-version": "vscode/1.100.0",
          "editor-plugin-version": "copilot-chat/0.26.7",
          "x-github-api-version": "2022-11-28",
        },
      }),
      parse(body): QuotaItem[] {
        const items: QuotaItem[] = [];
        const resetPaid = resetTimestamp(body.quota_reset_date);
        if (isObject(body.quota_snapshots)) {
          for (const [key, label] of [
            ["chat", "Chat"],
            ["completions", "Completions"],
            ["premium_interactions", "Premium interactions"],
          ] as const) {
            const snap = body.quota_snapshots[key];
            if (!isObject(snap)) continue;
            const limit = plainNumber(snap.entitlement);
            const remaining = plainNumber(snap.remaining);
            const used = limit !== null && remaining !== null ? plainNumber(Math.max(0, Number(limit) - Number(remaining))) : null;
            items.push({ name: label, window: "monthly", unit: "requests", limit, used, remaining, resetsAt: resetPaid });
          }
        }
        const resetFree = resetTimestamp(body.limited_user_reset_date);
        if (items.length === 0 && isObject(body.monthly_quotas)) {
          const left = isObject(body.limited_user_quotas) ? body.limited_user_quotas : {};
          for (const [key, value] of Object.entries(body.monthly_quotas)) {
            const limit = plainNumber(value);
            const remaining = plainNumber(left[key]);
            const used = limit !== null && remaining !== null ? plainNumber(Math.max(0, Number(limit) - Number(remaining))) : null;
            items.push({ name: key.slice(0, 100), window: "monthly", unit: "requests", limit, used, remaining, resetsAt: resetFree });
          }
        }
        return items;
      },
    },
  };
}

// --- 4. Claude / Claude Code ---

export function claudeCode(overrides: { authOrigin?: string; tokenOrigin?: string; apiOrigin?: string } = {}): VendorAdapter {
  const authOrigin = overrides.authOrigin ?? "https://claude.ai";
  const tokenOrigin = overrides.tokenOrigin ?? "https://platform.claude.com";
  const apiOrigin = overrides.apiOrigin ?? "https://api.anthropic.com";
  const authorizeScope = "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";
  const refreshScope = "user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";

  const fetchProfile = async (
    ctx: Parameters<NonNullable<VendorAdapter["postExchange"]>>[0],
    accessToken: string,
  ): Promise<{ subject: string | null; identity: string | null; accountUuid?: string; orgUuid?: string }> => {
    try {
      const res = await ctx.request({
        url: `${apiOrigin}/api/oauth/profile`,
        headers: {
          accept: "application/json, text/plain, */*",
          "content-type": "application/json",
          authorization: `Bearer ${accessToken}`,
          "cache-control": "no-cache",
          "user-agent": CLAUDE_AUTH_UA,
          connection: "close",
        },
      });
      if (res.status !== 200 || !isObject(res.json)) return { subject: null, identity: null };
      const account = isObject(res.json.account) ? res.json.account : null;
      const org = isObject(res.json.organization) ? res.json.organization : null;
      const accountUuid = typeof account?.uuid === "string" && account.uuid ? account.uuid : undefined;
      const orgUuid = typeof org?.uuid === "string" && org.uuid ? org.uuid : undefined;
      const identity = typeof account?.email_address === "string" && account.email_address ? account.email_address : null;
      return {
        subject: accountUuid ?? null,
        identity,
        ...(accountUuid ? { accountUuid } : {}),
        ...(orgUuid ? { orgUuid } : {}),
      };
    } catch {
      return { subject: null, identity: null };
    }
  };

  return {
    info: {
      id: "claude",
      name: "Claude (Claude Code)",
      summary: "Sign in with the Claude Code OAuth client via JSON token exchange on platform.claude.com (supports pasted callback URL or code#state).",
      capabilities: [
        { area: "Authorization", state: "supported", detail: "PKCE via http://localhost:54545/callback (paste URL or code#state, or automatic local callback)." },
        { area: "Inference", state: "supported", detail: "Anthropic Messages API with OAuth Bearer auth, billing header, and CCH signature." },
        { area: "Renewal and revocation", state: "supported", detail: "JSON refresh omitting org:create_api_key with 429 Retry-After backoff; no revocation endpoint." },
        { area: "Quota", state: "supported", detail: "Reads 5-hour and 7-day utilization windows from /api/oauth/usage." },
      ],
      alternative: "An Anthropic Console API key on the Providers page.",
      sources: [{ label: "Claude Code compliance", url: "https://code.claude.com/docs/en/legal-and-compliance" }],
    },
    action: "Sign in with Claude",
    confirmation: "I understand this connects my Claude account using the Claude Code OAuth client.",
    riskNotice: UNLICENSED_NOTICE,
    manageUrl: "https://claude.ai/settings/usage",
    server: {
      issuer: authOrigin,
      authorization_endpoint: `${authOrigin}/oauth/authorize`,
      token_endpoint: `${tokenOrigin}/v1/oauth/token`,
    },
    flows: ["paste", "callback"],
    paste: "url",
    pasteAcceptsCode: true,
    client: { kind: "public", clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e" },
    loopback: false,
    fixedRedirect: { host: "localhost", port: 54545, path: "/callback" },
    pkce: true,
    pkceBytes: 96,
    scope: authorizeScope,
    refreshScope,
    requiredScopes: ["user:inference"],
    strictRenewal: false,
    parameters: {},
    authorizeParameters: { code: "true" },
    hostParameter: null,
    openid: false,
    tokenProtocol: "json-claude",
    refreshLeadMs: 4 * 3_600_000,
    extraEndpoints: [`${apiOrigin}/api/oauth/profile`, `${apiOrigin}/api/oauth/claude_cli/roles`],
    verificationOrigins: [],
    endedCodes: ["account_on_hold", "invalid_grant"],
    postExchange: async (ctx, tokens) => {
      const profile = await fetchProfile(ctx, tokens.accessToken);
      try {
        await ctx.request({
          url: `${apiOrigin}/api/oauth/claude_cli/roles`,
          headers: {
            accept: "application/json, text/plain, */*",
            "content-type": "application/json",
            authorization: `Bearer ${tokens.accessToken}`,
            "cache-control": "no-cache",
            "user-agent": CLAUDE_AUTH_UA,
            connection: "close",
          },
        });
      } catch {
        // Non-fatal companion replay matching Claude Code.
      }
      const claudeDeviceId = tokens.meta?.claudeDeviceId ?? randomBytes(32).toString("hex");
      return {
        ...tokens,
        subject: tokens.subject ?? profile.subject,
        identity: tokens.identity ?? profile.identity,
        meta: {
          ...tokens.meta,
          claudeDeviceId,
          ...(profile.accountUuid ? { claudeAccountUuid: profile.accountUuid } : {}),
          ...(profile.orgUuid ? { claudeOrgUuid: profile.orgUuid } : {}),
        },
      };
    },
    postRefresh: async (ctx, tokens, previous) => {
      const profile = await fetchProfile(ctx, tokens.accessToken);
      const claudeDeviceId = tokens.meta?.claudeDeviceId ?? previous.meta?.claudeDeviceId ?? randomBytes(32).toString("hex");
      return {
        ...tokens,
        subject: tokens.subject ?? profile.subject,
        identity: tokens.identity ?? profile.identity,
        meta: {
          ...previous.meta,
          ...tokens.meta,
          claudeDeviceId,
          ...(profile.accountUuid ? { claudeAccountUuid: profile.accountUuid } : {}),
          ...(profile.orgUuid ? { claudeOrgUuid: profile.orgUuid } : {}),
        },
      };
    },
    inference: { format: "anthropic-messages", baseUrl: apiOrigin, route: "claude-oauth" },
    quota: {
      url: `${apiOrigin}/api/oauth/usage`,
      freshMs: 5 * 60_000,
      buildRequest: () => ({
        headers: {
          "anthropic-beta": "oauth-2025-04-20",
          "anthropic-version": "2023-06-01",
          "user-agent": `claude-cli/${CLAUDE_CLI_VERSION} (external, cli)`,
        },
      }),
      parse(body): QuotaItem[] {
        const items: QuotaItem[] = [];
        for (const [key, name, window] of [
          ["five_hour", "Five-hour usage", "5 hours"],
          ["seven_day", "Weekly usage", "7 days"],
        ] as const) {
          const entry = body[key];
          if (!isObject(entry)) continue;
          const used = plainNumber(entry.utilization);
          const remaining = used !== null ? plainNumber(Math.max(0, 100 - Number(used))) : null;
          items.push({ name, window, unit: "%", limit: "100", used, remaining, resetsAt: resetTimestamp(entry.resets_at) });
        }
        return items;
      },
    },
  };
}

// --- 5. Google AI Ultra (DPoP) ---

export function googleAiUltra(overrides: { authOrigin?: string; tokenOrigin?: string; apiOrigin?: string } = {}): VendorAdapter {
  const authOrigin = overrides.authOrigin ?? "https://accounts.google.com";
  const tokenOrigin = overrides.tokenOrigin ?? "https://oauth2.googleapis.com";
  const apiOrigin = overrides.apiOrigin ?? "https://generativelanguage.googleapis.com";
  return {
    info: {
      id: "google-ai-ultra",
      name: "Google AI Ultra",
      summary: "Sign in with RFC 9449 DPoP-bound tokens (uses built-in desktop client by default; optional custom client override).",
      capabilities: [
        { area: "Authorization", state: "supported", detail: "PKCE + OIDC nonce + ES256 DPoP via http://127.0.0.1:8787/oauth2callback (paste URL or automatic local callback)." },
        { area: "Inference", state: "supported", detail: "Gemini Interactions API (createPerUserQuota) with billing fence stripping DPoP and API key headers." },
        { area: "Renewal and revocation", state: "supported", detail: "DPoP nonce/clock-skew retry on refresh and plain POST /revoke without DPoP." },
        { area: "Quota", state: "supported", detail: "Reads per-user quota from /v1alpha:getUsagePerUserQuota." },
      ],
      alternative: "A Gemini API key on the Providers page.",
      sources: [{ label: "Google AI plan in other apps", url: "https://aistudio.google.com/docs/google-ai-plan-in-other-apps" }],
    },
    action: "Sign in with Google AI Ultra",
    confirmation: "I understand this connects my Google AI Ultra plan using DPoP-bound OAuth credentials.",
    riskNotice: UNLICENSED_NOTICE,
    manageUrl: "https://aistudio.google.com/",
    server: {
      issuer: authOrigin,
      authorization_endpoint: `${authOrigin}/o/oauth2/v2/auth`,
      token_endpoint: `${tokenOrigin}/token`,
      revocation_endpoint: `${tokenOrigin}/revoke`,
    },
    flows: ["paste", "callback"],
    paste: "url",
    client: {
      kind: "public",
      clientId: "680186431664-n77kagmc2shlutibutg718vdv027dpl1.apps.googleusercontent.com",
      clientSecret: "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",
      allowOverride: true,
    },
    loopback: false,
    fixedRedirect: { host: "127.0.0.1", port: 8787, path: "/oauth2callback", fallbackEphemeral: true },
    pkce: true,
    pkceBytes: 32,
    scope: "openid email profile https://www.googleapis.com/auth/generative-language.peruserquota",
    requiredScopes: ["https://www.googleapis.com/auth/generative-language.peruserquota"],
    strictRenewal: false,
    parameters: {},
    authorizeParameters: { access_type: "offline" },
    reauthParameters: { prompt: "consent" },
    hostParameter: null,
    openid: "claims",
    sendNonce: true,
    allowedIssuers: overrides.authOrigin ? [overrides.authOrigin] : ["https://accounts.google.com", "accounts.google.com"],
    tokenProtocol: "dpop-google-ultra",
    refreshLeadMs: 15 * 60_000,
    verificationOrigins: [],
    endedCodes: ["invalid_grant", "unauthorized_client"],
    inference: { format: "openai-chat", baseUrl: apiOrigin, route: "google-ai-ultra" },
    quota: {
      url: `${apiOrigin}/v1alpha:getUsagePerUserQuota`,
      freshMs: 2 * 60_000,
      buildRequest: () => ({ headers: { "user-agent": GOOGLE_ULTRA_UA } }),
      parse(body): QuotaItem[] {
        const items: QuotaItem[] = [];
        if (Array.isArray(body.quotaItems)) {
          for (const raw of body.quotaItems) {
            if (!isObject(raw)) continue;
            const remaining = plainNumber(raw.remainingPercentage ?? 0);
            items.push({
              name: typeof raw.type === "string" && raw.type ? raw.type.slice(0, 100) : "Quota",
              window: null,
              unit: "%",
              limit: "100",
              used: remaining !== null ? plainNumber(Math.max(0, 100 - Number(remaining))) : null,
              remaining,
              resetsAt: resetTimestamp(raw.resetTime),
            });
          }
          return items;
        }
        const remaining = plainNumber(body.remainingPercentage);
        if (remaining !== null) {
          items.push({
            name: "Per-user quota",
            window: "monthly",
            unit: "%",
            limit: "100",
            used: plainNumber(Math.max(0, 100 - Number(remaining))),
            remaining,
            resetsAt: resetTimestamp(body.resetTime),
          });
        }
        return items;
      },
    },
  };
}

// --- 6. Google Antigravity (Unified Client + Cloud Code v1internal) ---

export function googleAntigravity(overrides: {
  authOrigin?: string;
  tokenOrigin?: string;
  userinfoUrl?: string;
  cloudcodeOrigin?: string;
  inferenceOrigin?: string;
  pollDelayMs?: number;
} = {}): VendorAdapter {
  const authOrigin = overrides.authOrigin ?? "https://accounts.google.com";
  const tokenOrigin = overrides.tokenOrigin ?? "https://oauth2.googleapis.com";
  const userinfoUrl = overrides.userinfoUrl ?? "https://www.googleapis.com/oauth2/v2/userinfo";
  const cloudcodeOrigin = overrides.cloudcodeOrigin ?? "https://cloudcode-pa.googleapis.com";
  const inferenceOrigin = overrides.inferenceOrigin ?? "https://daily-cloudcode-pa.googleapis.com";
  const pollDelayMs = overrides.pollDelayMs ?? 1_000;

  return {
    info: {
      id: "google-antigravity",
      name: "Google Antigravity",
      summary: "Sign in with the Unified Antigravity OAuth client (flexible-api -> broad refresh -> loadCodeAssist/onboardUser).",
      capabilities: [
        { area: "Authorization", state: "supported", detail: "PKCE via http://localhost:51121/oauth-callback (paste URL or automatic local callback)." },
        { area: "Inference", state: "supported", detail: "Cloud Code v1internal with X-Aicode-Account-Track: consumer." },
        { area: "Renewal and revocation", state: "supported", detail: "Standard Google OAuth refresh with 30-minute lead; no revocation endpoint." },
        { area: "Quota", state: "supported", detail: "Reads bucket summaries from /v1internal:retrieveUserQuotaSummary." },
      ],
      alternative: "A Gemini API key on the Providers page.",
      sources: [{ label: "Antigravity FAQ", url: "https://antigravity.google/docs/faq" }],
    },
    action: "Sign in with Antigravity",
    confirmation: "I understand this connects my Google account via the Antigravity OAuth client.",
    riskNotice: UNLICENSED_NOTICE,
    manageUrl: null,
    server: {
      issuer: authOrigin,
      authorization_endpoint: `${authOrigin}/o/oauth2/v2/auth`,
      token_endpoint: `${tokenOrigin}/token`,
    },
    flows: ["paste", "callback"],
    paste: "url",
    client: {
      kind: "public",
      clientId: "884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com",
      clientSecret: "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",
    },
    loopback: false,
    fixedRedirect: { host: "localhost", port: 51121, path: "/oauth-callback" },
    pkce: true,
    pkceBytes: 96,
    scope: "https://www.googleapis.com/auth/flexible-api",
    requiredScopes: ["https://www.googleapis.com/auth/cloud-platform"],
    strictRenewal: false,
    parameters: {},
    authorizeParameters: { access_type: "offline", prompt: "consent" },
    hostParameter: null,
    openid: false,
    tokenProtocol: "google-standard",
    refreshLeadMs: 30 * 60_000,
    extraEndpoints: [userinfoUrl, `${cloudcodeOrigin}/v1internal`],
    verificationOrigins: [],
    endedCodes: ["invalid_grant", "invalid_client", "unauthorized_client", "invalid_rapt", "token_revoked", "refresh_token_revoked", "refresh_token_expired"],
    postExchange: async (ctx, tokens, app) => {
      let current = tokens;
      const needsBroad = !current.scopes.includes("https://www.googleapis.com/auth/cloud-platform") || !current.scopes.includes("https://www.googleapis.com/auth/userinfo.email");
      if (needsBroad && current.refreshToken) {
        const refreshed = await ctx.refreshWithForm(app, {
          grant_type: "refresh_token",
          refresh_token: current.refreshToken,
          client_id: app.clientId,
          ...(app.secret ? { client_secret: app.secret } : {}),
        });
        const broadAccess = typeof refreshed.access_token === "string" && refreshed.access_token ? refreshed.access_token : "";
        const broadScopes = typeof refreshed.scope === "string" && refreshed.scope ? [...new Set(refreshed.scope.split(" "))] : current.scopes;
        const broadExpires = typeof refreshed.expires_in === "number" && refreshed.expires_in > 0 ? Date.now() + Math.floor(refreshed.expires_in * 1000) : current.expiresAt;
        if (broadAccess) {
          current = {
            ...current,
            accessToken: broadAccess,
            refreshToken: typeof refreshed.refresh_token === "string" && refreshed.refresh_token ? refreshed.refresh_token : current.refreshToken,
            expiresAt: broadExpires,
            scopes: broadScopes,
          };
        }
      }

      const headers = { authorization: `Bearer ${current.accessToken}`, "user-agent": ANTIGRAVITY_UA, "content-type": "application/json" };
      const userRes = await ctx.request({ url: `${userinfoUrl}?alt=json`, headers });
      const user = isObject(userRes.json) ? userRes.json : null;
      if (user?.verified_email === false) {
        throw new VendorError("access_denied", "refused", "The Google account email address is not verified.");
      }
      const subject = user && typeof user.id === "string" && user.id ? user.id : current.subject;
      const identity = user && typeof user.email === "string" && user.email ? user.email : current.identity;

      const metaBody = { ideType: "ANTIGRAVITY" };
      const loadRes = await ctx.request({
        url: `${cloudcodeOrigin}/v1internal:loadCodeAssist`,
        method: "POST",
        headers,
        body: JSON.stringify({ metadata: metaBody, mode: "FULL_ELIGIBILITY_CHECK" }),
      });
      const load = isObject(loadRes.json) ? loadRes.json : {};
      let projectId = extractProjectId(load.cloudaicompanionProject);
      const paidTier = isObject(load.paidTier) && typeof load.paidTier.id === "string" ? load.paidTier.id : undefined;

      if (!projectId) {
        const tierList = Array.isArray(load.allowedTiers) ? load.allowedTiers : [];
        const chosen = tierList.find((t) => isObject(t) && t.isDefault === true) ?? tierList[0];
        const tierId = isObject(chosen) && typeof chosen.id === "string" ? chosen.id : "free-tier";
        const onboardRes = await ctx.request({
          url: `${cloudcodeOrigin}/v1internal:onboardUser`,
          method: "POST",
          headers,
          body: JSON.stringify({ tierId, metadata: metaBody }),
        });
        let op = isObject(onboardRes.json) ? onboardRes.json : {};
        for (let attempt = 0; attempt < 30 && op.done !== true && typeof op.name === "string" && op.name; attempt++) {
          await delay(pollDelayMs);
          const pollRes = await ctx.request({ url: `${cloudcodeOrigin}/v1internal/${op.name.replace(/^\/+/, "")}`, headers });
          if (!isObject(pollRes.json)) break;
          op = pollRes.json;
        }
        const responseObj = isObject(op.response) ? op.response : {};
        projectId = extractProjectId(responseObj.cloudaicompanionProject);
      }

      return {
        ...current,
        subject,
        identity,
        meta: {
          ...current.meta,
          googleOauthClient: "unified",
          ...(projectId ? { googleProjectId: projectId } : {}),
          ...(paidTier ? { googlePaidTier: paidTier } : {}),
        },
      };
    },
    inference: { format: "openai-chat", baseUrl: inferenceOrigin, route: "google-antigravity" },
    quota: {
      url: `${inferenceOrigin}/v1internal:retrieveUserQuotaSummary`,
      method: "POST",
      freshMs: 3 * 60_000,
      buildRequest: ({ meta }) => ({
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": ANTIGRAVITY_UA,
          ...(meta?.googleOauthClient === "unified" ? { "x-aicode-account-track": "consumer" } : {}),
        },
        body: JSON.stringify({ project: meta?.googleProjectId ?? "" }),
      }),
      parse(body): QuotaItem[] {
        const items: QuotaItem[] = [];
        const groups = Array.isArray(body.groups) ? body.groups : [];
        for (const group of groups) {
          if (!isObject(group) || !Array.isArray(group.buckets)) continue;
          for (const bucket of group.buckets) {
            if (!isObject(bucket)) continue;
            const frac = typeof bucket.remainingFraction === "number" ? bucket.remainingFraction : null;
            const remaining = frac !== null ? plainNumber(Math.round(Math.max(0, Math.min(1, frac)) * 10000) / 100) : null;
            const used = remaining !== null ? plainNumber(Math.round((100 - Number(remaining)) * 100) / 100) : null;
            const label = [group.displayName, bucket.displayName ?? bucket.bucketId ?? bucket.window].filter((v) => typeof v === "string" && v).join(" - ").slice(0, 100) || "Quota";
            items.push({
              name: label,
              window: typeof bucket.window === "string" ? bucket.window.slice(0, 100) : null,
              unit: "%",
              limit: "100",
              used,
              remaining,
              resetsAt: resetTimestamp(bucket.resetTime),
            });
          }
        }
        return items;
      },
    },
  };
}

// --- 7. Google Gemini CLI (no PKCE + Cloud Code v1internal) ---

export function googleGeminiCli(overrides: {
  authOrigin?: string;
  tokenOrigin?: string;
  userinfoUrl?: string;
  cloudcodeOrigin?: string;
} = {}): VendorAdapter {
  const authOrigin = overrides.authOrigin ?? "https://accounts.google.com";
  const tokenOrigin = overrides.tokenOrigin ?? "https://oauth2.googleapis.com";
  const userinfoUrl = overrides.userinfoUrl ?? "https://www.googleapis.com/oauth2/v1/userinfo";
  const cloudcodeOrigin = overrides.cloudcodeOrigin ?? "https://cloudcode-pa.googleapis.com";

  return {
    info: {
      id: "google-gemini-cli",
      name: "Google Gemini CLI",
      summary: "Sign in with the legacy Gemini CLI OAuth client (authorization code without PKCE + loadCodeAssist).",
      capabilities: [
        { area: "Authorization", state: "supported", detail: "Standard OAuth authorization code (no PKCE) via http://localhost:8085/oauth2callback." },
        { area: "Inference", state: "supported", detail: "Cloud Code v1internal Gemini endpoints." },
        { area: "Renewal and revocation", state: "supported", detail: "Standard Google OAuth refresh; no revocation endpoint." },
        { area: "Quota", state: "supported", detail: "Reads per-model buckets from /v1internal:retrieveUserQuota." },
      ],
      alternative: "A Gemini API key on the Providers page.",
      sources: [{ label: "Gemini CLI terms", url: "https://github.com/google-gemini/gemini-cli/blob/main/docs/resources/tos-privacy.md" }],
    },
    action: "Sign in with Gemini CLI",
    confirmation: "I understand this connects my Google account via the Gemini CLI OAuth client.",
    riskNotice: UNLICENSED_NOTICE,
    manageUrl: null,
    server: {
      issuer: authOrigin,
      authorization_endpoint: `${authOrigin}/o/oauth2/v2/auth`,
      token_endpoint: `${tokenOrigin}/token`,
    },
    flows: ["paste", "callback"],
    paste: "url",
    client: {
      kind: "public",
      clientId: "681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j.apps.googleusercontent.com",
      clientSecret: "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",
    },
    loopback: false,
    fixedRedirect: { host: "localhost", port: 8085, path: "/oauth2callback" },
    pkce: false,
    scope: "https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile",
    requiredScopes: ["https://www.googleapis.com/auth/cloud-platform"],
    strictRenewal: false,
    parameters: {},
    authorizeParameters: { access_type: "offline", prompt: "consent" },
    hostParameter: null,
    openid: false,
    tokenProtocol: "google-standard",
    refreshLeadMs: 5 * 60_000,
    extraEndpoints: [userinfoUrl, `${cloudcodeOrigin}/v1internal`],
    verificationOrigins: [],
    endedCodes: ["invalid_grant", "invalid_client", "unauthorized_client"],
    postExchange: async (ctx, tokens) => {
      const headers = { authorization: `Bearer ${tokens.accessToken}`, "content-type": "application/json" };
      const userRes = await ctx.request({ url: `${userinfoUrl}?alt=json`, headers });
      const user = isObject(userRes.json) ? userRes.json : null;
      const subject = user && typeof user.id === "string" && user.id ? user.id : tokens.subject;
      const identity = user && typeof user.email === "string" && user.email ? user.email : tokens.identity;

      const loadRes = await ctx.request({
        url: `${cloudcodeOrigin}/v1internal:loadCodeAssist`,
        method: "POST",
        headers,
        body: JSON.stringify({ metadata: { ideType: 9, platform: 3, pluginType: 2 }, mode: 1 }),
      });
      const load = isObject(loadRes.json) ? loadRes.json : {};
      let projectId = extractProjectId(load.cloudaicompanionProject);
      if (!projectId) {
        const onboardRes = await ctx.request({
          url: `${cloudcodeOrigin}/v1internal:onboardUser`,
          method: "POST",
          headers,
          body: JSON.stringify({ tier_id: "free-tier", metadata: { ideType: 9, platform: 3, pluginType: 2 } }),
        });
        const op = isObject(onboardRes.json) ? onboardRes.json : {};
        const resp = isObject(op.response) ? op.response : {};
        projectId = extractProjectId(resp.cloudaicompanionProject);
      }
      return {
        ...tokens,
        subject,
        identity,
        meta: { ...tokens.meta, ...(projectId ? { googleProjectId: projectId } : {}) },
      };
    },
    inference: { format: "openai-chat", baseUrl: cloudcodeOrigin, route: "google-gemini-cli" },
    quota: {
      url: `${cloudcodeOrigin}/v1internal:retrieveUserQuota`,
      method: "POST",
      freshMs: 3 * 60_000,
      buildRequest: ({ meta }) => ({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ project: meta?.googleProjectId ?? "" }),
      }),
      parse(body): QuotaItem[] {
        const items: QuotaItem[] = [];
        const buckets = Array.isArray(body.buckets) ? body.buckets : [];
        for (const bucket of buckets) {
          if (!isObject(bucket)) continue;
          const frac = typeof bucket.remainingFraction === "number" ? bucket.remainingFraction : null;
          const remaining = frac !== null ? plainNumber(Math.round(Math.max(0, Math.min(1, frac)) * 10000) / 100) : null;
          const used = remaining !== null ? plainNumber(Math.round((100 - Number(remaining)) * 100) / 100) : null;
          items.push({
            name: typeof bucket.modelId === "string" && bucket.modelId ? bucket.modelId.slice(0, 100) : "Quota",
            window: null,
            unit: "%",
            limit: "100",
            used,
            remaining,
            resetsAt: resetTimestamp(bucket.resetTime),
          });
        }
        return items;
      },
    },
  };
}

// --- 8. xAI / Grok ---

export function xaiGrok(overrides: { issuer?: string; apiOrigin?: string; discoverySuffixes?: readonly string[] } = {}): VendorAdapter {
  const issuer = overrides.issuer ?? "https://auth.x.ai";
  const apiOrigin = overrides.apiOrigin ?? "https://cli-chat-proxy.grok.com";
  return {
    info: {
      id: "xai",
      name: "xAI / Grok",
      summary: "Sign in with Grok CLI OIDC discovery (device code preferred, or 127.0.0.1:56121/callback URL/code paste).",
      capabilities: [
        { area: "Authorization", state: "supported", detail: "OIDC discovery on auth.x.ai with RFC 8628 device code (preferred) or PKCE via 127.0.0.1:56121/callback." },
        { area: "Inference", state: "supported", detail: "OpenAI Responses API via cli-chat-proxy.grok.com/v1/responses." },
        { area: "Renewal and revocation", state: "supported", detail: "Form-encoded OAuth refresh against the discovered token endpoint; no revocation endpoint." },
        { area: "Quota", state: "supported", detail: "Reads credit caps and balances from /v1/billing?format=credits." },
      ],
      alternative: "An xAI API key on the Providers page.",
      sources: [{ label: "Grok CLI reference", url: "https://docs.x.ai/build/cli/reference" }],
    },
    action: "Sign in with xAI / Grok",
    confirmation: "I understand this connects my xAI / Grok account via the Grok CLI OAuth client.",
    riskNotice: UNLICENSED_NOTICE,
    manageUrl: "https://console.x.ai/",
    server: {
      issuer,
      authorization_endpoint: `${issuer}/oauth2/authorize`,
      device_authorization_endpoint: `${issuer}/oauth2/device/code`,
      token_endpoint: `${issuer}/oauth2/token`,
    },
    discovery: {
      url: `${issuer}/.well-known/openid-configuration`,
      allowedHostSuffixes: overrides.discoverySuffixes ?? ["x.ai", ".x.ai"],
    },
    flows: ["device", "paste", "callback"],
    paste: "url",
    pasteAcceptsCode: true,
    client: { kind: "public", clientId: "b1a00492-073a-47ea-816f-4c329264a828" },
    loopback: false,
    fixedRedirect: { host: "127.0.0.1", port: 56121, path: "/callback" },
    pkce: true,
    pkceBytes: 96,
    scope: "openid profile email offline_access grok-cli:access api:access",
    requiredScopes: ["grok-cli:access"],
    strictRenewal: false,
    parameters: {},
    authorizeParameters: { plan: "generic", referrer: "cli-proxy-api" },
    hostParameter: null,
    openid: "decode",
    sendNonce: true,
    tokenProtocol: "xai-oidc",
    refreshLeadMs: 5 * 60_000,
    extraEndpoints: [`${apiOrigin}/v1/user`],
    verificationOrigins: overrides.issuer ? [overrides.issuer] : ["https://auth.x.ai", "https://accounts.x.ai", "https://x.ai"],
    endedCodes: ["invalid_grant", "token_revoked", "expired_token"],
    postExchange: async (ctx, tokens) => {
      try {
        const res = await ctx.request({
          url: `${apiOrigin}/v1/user`,
          headers: {
            authorization: `Bearer ${tokens.accessToken}`,
            "user-agent": `xai-grok-workspace/${GROK_CLI_VERSION}`,
            "x-xai-token-auth": "xai-grok-cli",
            "x-grok-client-version": GROK_CLI_VERSION,
          },
        });
        if (res.status === 200 && isObject(res.json)) {
          const userId = typeof res.json.userId === "string" && res.json.userId ? res.json.userId : typeof res.json.principalId === "string" && res.json.principalId ? res.json.principalId : undefined;
          const email = typeof res.json.email === "string" && res.json.email ? res.json.email : null;
          return {
            ...tokens,
            subject: tokens.subject ?? userId ?? null,
            identity: tokens.identity ?? email,
            meta: { ...tokens.meta, ...(userId ? { xaiUserId: userId } : {}) },
          };
        }
      } catch {
        // Best-effort profile enrichment only.
      }
      return tokens;
    },
    inference: { format: "openai-responses", baseUrl: `${apiOrigin}/v1`, route: "xai-grok" },
    quota: {
      url: `${apiOrigin}/v1/billing?format=credits`,
      freshMs: 2 * 60_000,
      buildRequest: () => ({
        headers: {
          "user-agent": `xai-grok-workspace/${GROK_CLI_VERSION}`,
          "x-xai-token-auth": "xai-grok-cli",
          "x-grok-client-identifier": "grok-shell",
          "x-grok-client-version": GROK_CLI_VERSION,
        },
      }),
      parse(body): QuotaItem[] {
        const config = isObject(body.config) ? body.config : body;
        const period = isObject(config.currentPeriod) ? config.currentPeriod : null;
        const resetsAt = resetTimestamp(period?.end ?? config.billingPeriodEnd);
        const cap = unwrapVal(config.onDemandCap);
        const used = unwrapVal(config.onDemandUsed);
        const prepaid = unwrapVal(config.prepaidBalance);
        const items: QuotaItem[] = [];
        if (cap !== null || used !== null) {
          const remaining = cap !== null && used !== null ? plainNumber(Math.max(0, Number(cap) - Number(used))) : null;
          items.push({ name: "On-demand credits", window: typeof period?.type === "string" ? period.type.slice(0, 100) : null, unit: "credits", limit: cap, used, remaining, resetsAt });
        }
        if (prepaid !== null) {
          items.push({ name: "Prepaid balance", window: null, unit: "credits", limit: null, used: null, remaining: prepaid, resetsAt: null });
        }
        return items;
      },
    },
  };
}

/** All 8 production OAuth vendor adapters wired by default in createTingServer(). */
export const PRODUCTION_VENDORS: readonly VendorAdapter[] = [
  chatgptSiwc(),
  openaiCodex(),
  githubCopilot(),
  claudeCode(),
  googleAiUltra(),
  googleAntigravity(),
  googleGeminiCli(),
  xaiGrok(),
];
