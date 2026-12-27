import { setTimeout as delay } from "node:timers/promises";
import * as oauth from "oauth4webapi";
import { EgressError, type Egress } from "../egress.ts";
import { isObject, type JsonObject } from "../inference/json.ts";
import { USER_AGENT } from "../outbound-headers.ts";
import { readBounded } from "../provider-client.ts";
import { parseUpstreamUrl, type UpstreamUrl } from "../upstream-url.ts";
import type { Revocation } from "../../shared/account-types.ts";
import { generateDpopKey, isDpopPrivateJwk, randomJti, sha256Base64Url, signDpopProof } from "./dpop.ts";
import {
  createOAuthLogger,
  headerValue,
  maskClientId,
  requestIdOf,
  safeUrl,
  sanitizeFormMeta,
  sanitizeJsonRequestMeta,
  summarizeError,
  summarizeResponseError,
  summarizeTokenSuccess,
  type OAuthLogger,
} from "./oauth-log.ts";
import type { GrantMeta, VendorAdapter, VendorAppCredentials, VendorControlContext, VendorControlResponse, VendorGrant, VendorIssuedTokens } from "./vendor.ts";

export type { GrantMeta };

const REQUEST_TIMEOUT_MS = 30_000;
/** For the token request together with the keys for the ID token. */
const GRANT_TIMEOUT_MS = 45_000;
/** For all attempts to revoke a token together. */
const REVOKE_TIMEOUT_MS = 20_000;
const MAX_ANSWER_BYTES = 256 * 1024;
const REVOKE_ATTEMPTS = 3;
const DISCOVERY_TTL_MS = 60 * 60_000;
const CLAUDE_MIN_BACKOFF_MS = 5_000;
const CLAUDE_MAX_BACKOFF_MS = 5 * 60_000;
const COPILOT_AUTH_UA = "copilot/1.0.117 (linux v24.22.3) term/unknown";
const CLAUDE_AUTH_UA = "axios/1.15.2";

export type AppCredentials = VendorAppCredentials;
export type Grant = VendorGrant;
export type IssuedTokens = VendorIssuedTokens;

export interface DeviceCode {
  deviceCode: string;
  userCode: string;
  url: string;
  expiresInMs: number;
  intervalSeconds: number;
}

/**
 * A failed exchange with a vendor. The message contains nothing that the vendor
 * wrote. The code can be the vendor's own, so it is compared but not shown.
 *
 * - refused: the vendor has decided. Repeating the request cannot help.
 * - temporary: the vendor could not be reached or had a problem.
 */
export class VendorError extends Error {
  override name = "VendorError";
  readonly code: string;
  readonly kind: "refused" | "temporary";
  /** Set if the refused answer contained tokens: whether they could be revoked. */
  readonly revocation: Revocation | null;

  constructor(code: string, kind: "refused" | "temporary", message: string, revocation: Revocation | null = null) {
    super(message);
    this.code = code;
    this.kind = kind;
    this.revocation = revocation;
  }
}

const REFUSALS: Record<string, string> = {
  access_denied: "The sign-in was declined on the vendor's page.",
  invalid_grant: "The vendor does not accept this sign-in any more. Sign in again.",
  expired_token: "The code was not entered in time. Start again.",
  invalid_client: "The vendor does not accept the client ID or secret of the registered application.",
  unauthorized_client: "The registered application may not use this kind of sign-in.",
  invalid_scope: "The registered application may not ask for the required permissions.",
  redirect_uri_mismatch: "The callback address is not the one registered at the vendor.",
  invalid_request: "The vendor refused the request as invalid.",
  unsupported_grant_type: "The vendor does not offer this kind of sign-in for the application.",
  authorization_pending: "The code was not entered yet.",
  slow_down: "The vendor asks for fewer requests.",
  account_on_hold: "The vendor placed this account on hold.",
};
const TEMPORARY = new Set(["temporarily_unavailable", "server_error"]);

const SCOPE_PATTERN = /^[\x21\x23-\x5b\x5d-\x7e]+(?: [\x21\x23-\x5b\x5d-\x7e]+)*$/;

export const TRUSTED_COPILOT_ORIGINS: ReadonlySet<string> = new Set([
  "https://api.githubcopilot.com",
  "https://api.individual.githubcopilot.com",
  "https://api.business.githubcopilot.com",
  "https://api.enterprise.githubcopilot.com",
]);

type Fetch = (url: string, options: { method: string; headers: Record<string, string>; body?: unknown; signal?: AbortSignal | undefined }) => Promise<Response>;

interface DiscoveredEndpoints {
  authorization?: string;
  device?: string;
  token?: string;
}

interface RequestLogContext {
  vendor: string;
  protocol: string;
  op: string;
  secrets?: readonly string[];
  quiet?: boolean;
  quietStatuses?: readonly number[];
}

/**
 * The OAuth messages of a sign-in and token lifecycle. Every outbound request
 * goes through Egress, so a configured proxy applies here as well and nothing
 * falls back to a direct connection.
 */
export class OAuthClient {
  private readonly egress: Egress;
  private readonly logger: OAuthLogger;
  private readonly discoveryCache = new Map<string, { expiresAt: number; endpoints: DiscoveredEndpoints }>();
  private readonly dpopClockOffset = new Map<string, number>();
  private readonly claudeBlockedUntil = new Map<string, number>();

  constructor(egress: Egress, logger: OAuthLogger = createOAuthLogger()) {
    this.egress = egress;
    this.logger = logger;
  }

  /** Resolves the authorization endpoint, running OIDC discovery when configured. */
  async authorizationEndpoint(vendor: VendorAdapter): Promise<string> {
    if (!vendor.discovery) return vendor.server.authorization_endpoint!;
    const discovered = await this.resolveEndpoints(vendor);
    return discovered.authorization ?? vendor.server.authorization_endpoint!;
  }

  /** Checks the state and issuer, and throws for a refusal. Consumes nothing. */
  checkResponse(vendor: VendorAdapter, clientId: string, parameters: URLSearchParams, state: string): URLSearchParams {
    try {
      return oauth.validateAuthResponse(vendor.server, { client_id: clientId }, parameters, state);
    } catch (error) {
      const secrets = [parameters.get("code") ?? "", state].filter(Boolean);
      this.logger.warn(
        "callback.validate_failed",
        {
          vendor: vendor.info.id,
          hasError: parameters.has("error"),
          callbackError: parameters.get("error") ?? undefined,
          callbackErrorDescription: parameters.get("error_description") ?? undefined,
          ...summarizeError(error, secrets),
        },
        secrets,
      );
      throw toVendorError(error);
    }
  }

  async exchange(vendor: VendorAdapter, app: AppCredentials, parameters: URLSearchParams, redirect: string, verifier: string, nonce: string, state = ""): Promise<IssuedTokens> {
    const protocol = vendor.tokenProtocol ?? "oauth4webapi";
    let issued: IssuedTokens;
    if (protocol === "oauth4webapi") {
      issued = await this.exchangeStandard(vendor, app, parameters, redirect, verifier, nonce);
    } else if (protocol === "json-claude") {
      issued = await this.exchangeClaudeJson(vendor, app, parameters, redirect, verifier, state);
    } else if (protocol === "codex-form") {
      const code = parameters.get("code");
      if (!code) throw unexpected();
      issued = await this.exchangeCodexForm(vendor, app, code, redirect, verifier);
    } else if (protocol === "dpop-google-ultra") {
      issued = await this.exchangeGoogleUltraDpop(vendor, app, parameters, redirect, verifier, nonce);
    } else if (protocol === "google-standard") {
      issued = await this.exchangeGoogleStandard(vendor, app, parameters, redirect, verifier);
    } else if (protocol === "xai-oidc") {
      issued = await this.exchangeXaiOidc(vendor, app, parameters, redirect, verifier);
    } else {
      throw unexpected();
    }
    return this.runPostExchange(vendor, app, issued);
  }

  /** The result replaces the previous grant completely. */
  async refresh(vendor: VendorAdapter, app: AppCredentials, previous: Grant): Promise<IssuedTokens> {
    const protocol = vendor.tokenProtocol ?? "oauth4webapi";
    let next: IssuedTokens;
    if (protocol === "oauth4webapi") {
      next = await this.refreshStandard(vendor, app, previous);
    } else if (protocol === "json-claude") {
      next = await this.refreshClaudeJson(vendor, app, previous);
    } else if (protocol === "codex-form") {
      next = await this.refreshCodexForm(vendor, app, previous);
    } else if (protocol === "github-copilot") {
      next = await this.refreshCopilot(vendor, app, previous);
    } else if (protocol === "dpop-google-ultra") {
      next = await this.refreshGoogleUltraDpop(vendor, app, previous);
    } else if (protocol === "google-standard") {
      next = await this.refreshGoogleStandard(vendor, app, previous);
    } else if (protocol === "xai-oidc") {
      next = await this.refreshXaiOidc(vendor, app, previous);
    } else {
      throw unexpected();
    }
    const merged: IssuedTokens = previous.meta || next.meta ? { ...next, meta: { ...previous.meta, ...next.meta } } : next;
    return vendor.postRefresh ? vendor.postRefresh(this.controlContext(vendor), merged, previous, app) : merged;
  }

  async deviceCode(vendor: VendorAdapter, app: AppCredentials): Promise<DeviceCode> {
    if (vendor.deviceProtocol === "openai-codex-device") return this.codexDeviceCode(vendor, app);
    if (vendor.tokenProtocol === "github-copilot") return this.copilotDeviceCode(vendor, app);
    if (vendor.tokenProtocol === "xai-oidc") return this.xaiDeviceCode(vendor, app);

    const { server } = vendor;
    const client = { client_id: app.clientId };
    const secrets = compactSecrets([app.secret]);
    try {
      const response = await oauth.deviceAuthorizationRequest(server, client, authentication(app), { ...vendor.parameters, ...vendor.deviceParameters, scope: vendor.scope }, this.options(vendor, undefined, undefined, secrets));
      const { device_code: deviceCode, user_code: userCode, verification_uri: url, expires_in: expiresIn, interval = 5 } = await oauth.processDeviceAuthorizationResponse(server, client, response);
      // The admin is sent there, so it has to be the page that the vendor documents.
      if (!URL.canParse(url) || !vendor.verificationOrigins.includes(new URL(url).origin) || !/^[\x21-\x7e]{1,64}$/.test(userCode)) throw unexpected();
      return { deviceCode, userCode, url, expiresInMs: expiresIn * 1000, intervalSeconds: interval };
    } catch (error) {
      this.logger.warn("device.request_failed", { vendor: vendor.info.id, protocol: vendor.tokenProtocol ?? "oauth4webapi", ...summarizeError(error, secrets) }, secrets);
      throw toVendorError(error);
    }
  }

  async deviceTokens(vendor: VendorAdapter, app: AppCredentials, deviceCode: string): Promise<IssuedTokens> {
    let issued: IssuedTokens;
    if (vendor.deviceProtocol === "openai-codex-device") {
      issued = await this.codexDeviceTokens(vendor, app, deviceCode);
    } else if (vendor.tokenProtocol === "github-copilot") {
      issued = await this.copilotDeviceTokens(vendor, app, deviceCode);
    } else if (vendor.tokenProtocol === "xai-oidc") {
      issued = await this.xaiDeviceTokens(vendor, app, deviceCode);
    } else {
      const { server } = vendor;
      const client = { client_id: app.clientId };
      issued = await this.tokens(vendor, app, null, async (options) => {
        const response = await oauth.deviceCodeGrantRequest(server, client, authentication(app), deviceCode, options);
        return { response, result: await oauth.processDeviceCodeResponse(server, client, response) };
      }, [deviceCode]);
    }
    return this.runPostExchange(vendor, app, issued);
  }

  /** Never throws: whoever calls it has stopped using the tokens already. Takes a limited time, whatever the vendor does. */
  async revoke(vendor: VendorAdapter, app: AppCredentials, tokens: Pick<Grant, "accessToken" | "refreshToken">): Promise<Revocation> {
    if (!vendor.server.revocation_endpoint) {
      this.logger.info("revoke.finished", { vendor: vendor.info.id, result: "unsupported" });
      return "unsupported";
    }
    if (vendor.tokenProtocol === "dpop-google-ultra") return this.revokeWithoutDpop(vendor, tokens);

    const token = tokens.refreshToken ?? tokens.accessToken;
    const hint = tokens.refreshToken === null ? "access_token" : "refresh_token";
    const secrets = compactSecrets([app.secret, token]);
    const limit = AbortSignal.timeout(REVOKE_TIMEOUT_MS);
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await oauth.revocationRequest(vendor.server, { client_id: app.clientId }, authentication(app), token, { ...this.options(vendor, limit, undefined, secrets), additionalParameters: { token_type_hint: hint } });
        await oauth.processRevocationResponse(response);
        this.logger.info("revoke.finished", { vendor: vendor.info.id, result: "confirmed", hint, attempt });
        return "confirmed";
      } catch (error) {
        const failure = toVendorError(error);
        this.logger.warn("revoke.attempt_failed", { vendor: vendor.info.id, attempt, hint, code: failure.code, kind: failure.kind }, secrets);
        if (attempt === REVOKE_ATTEMPTS || limit.aborted || failure.kind === "refused") {
          this.logger.warn("revoke.finished", { vendor: vendor.info.id, result: "unconfirmed", hint, attempts: attempt });
          return "unconfirmed";
        }
        await delay(250 * 2 ** attempt);
      }
    }
  }

  /** Google AI Ultra revokes with a plain form POST carrying no DPoP header. */
  private async revokeWithoutDpop(vendor: VendorAdapter, tokens: Pick<Grant, "accessToken" | "refreshToken">): Promise<Revocation> {
    const endpoint = vendor.server.revocation_endpoint!;
    const token = tokens.refreshToken ?? tokens.accessToken;
    const hint = tokens.refreshToken === null ? "access_token" : "refresh_token";
    const secrets = compactSecrets([token]);
    const limit = AbortSignal.timeout(REVOKE_TIMEOUT_MS);
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await this.rawRequest(
          endpoint,
          {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", "user-agent": USER_AGENT, "accept-encoding": "identity" },
            body: new URLSearchParams({ token }).toString(),
            signal: limit,
          },
          { vendor: vendor.info.id, protocol: "dpop-google-ultra", op: "revoke", secrets },
        );
        if (response.status === 200 || (response.status === 400 && errorCodeOf(response.json) === "invalid_token")) {
          this.logger.info("revoke.finished", { vendor: vendor.info.id, result: "confirmed", hint, attempt });
          return "confirmed";
        }
        if (response.status >= 400 && response.status < 500 && response.status !== 429) {
          this.logger.warn("revoke.finished", { vendor: vendor.info.id, result: "unconfirmed", hint, status: response.status, attempts: attempt });
          return "unconfirmed";
        }
        if (attempt === REVOKE_ATTEMPTS || limit.aborted) {
          this.logger.warn("revoke.finished", { vendor: vendor.info.id, result: "unconfirmed", hint, status: response.status, attempts: attempt });
          return "unconfirmed";
        }
        await delay(250 * 2 ** attempt);
      } catch (error) {
        const failure = toVendorError(error);
        this.logger.warn("revoke.attempt_failed", { vendor: vendor.info.id, attempt, hint, code: failure.code, kind: failure.kind }, secrets);
        if (attempt === REVOKE_ATTEMPTS || limit.aborted || failure.kind === "refused") {
          this.logger.warn("revoke.finished", { vendor: vendor.info.id, result: "unconfirmed", hint, attempts: attempt });
          return "unconfirmed";
        }
        await delay(250 * 2 ** attempt);
      }
    }
  }

  // --- Standard oauth4webapi flow ---

  private exchangeStandard(vendor: VendorAdapter, app: AppCredentials, parameters: URLSearchParams, redirect: string, verifier: string, nonce: string): Promise<IssuedTokens> {
    const { server } = vendor;
    const client = { client_id: app.clientId };
    return this.tokens(vendor, app, null, async (options) => {
      const response = await oauth.authorizationCodeGrantRequest(server, client, authentication(app), parameters, redirect, verifier, options);
      const result = await oauth.processAuthorizationCodeResponse(server, client, response, vendor.openid === true ? { expectedNonce: nonce, requireIdToken: true } : {});
      return { response, result };
    }, [parameters.get("code"), verifier, nonce]);
  }

  private refreshStandard(vendor: VendorAdapter, app: AppCredentials, previous: Grant): Promise<IssuedTokens> {
    const { server } = vendor;
    const client = { client_id: app.clientId };
    return this.tokens(vendor, app, previous, async (options) => {
      const response = await oauth.refreshTokenGrantRequest(server, client, authentication(app), previous.refreshToken!, options);
      return { response, result: await oauth.processRefreshTokenResponse(server, client, response) };
    });
  }

  /**
   * One request for tokens. oauth4webapi checks the form of the answer and the
   * ID token. What it lets pass, because the standard makes it optional, is
   * decided here: a missing field never turns into a permission or a lifetime.
   */
  private async tokens(
    vendor: VendorAdapter,
    app: AppCredentials,
    previous: Grant | null,
    run: (options: oauth.TokenEndpointRequestOptions) => Promise<{ response: Response; result: oauth.TokenEndpointResponse }>,
    extraSecrets: readonly (string | null | undefined)[] = [],
  ): Promise<IssuedTokens> {
    const seen: { body: unknown } = { body: null };
    const limit = AbortSignal.timeout(GRANT_TIMEOUT_MS);
    const began = Date.now();
    const baseSecrets = compactSecrets([app.secret, previous?.refreshToken, ...extraSecrets]);
    try {
      const { response, result } = await run({ ...this.options(vendor, limit, seen, baseSecrets), additionalParameters: { ...vendor.parameters } });
      const claims = oauth.getValidatedIdTokenClaims(result);
      if (claims) await oauth.validateApplicationLevelSignature(vendor.server, response, this.options(vendor, limit, undefined, baseSecrets));
      if (result.token_type !== "bearer") throw unexpected();
      const refreshToken = result.refresh_token === undefined ? null : printable(result.refresh_token);
      if (vendor.strictRenewal && (refreshToken === null || refreshToken === previous?.refreshToken)) throw unexpected();
      const rawBody = seen.body as JsonObject;
      const earliestRefreshAt = parseTimestampMs(rawBody.earliest_refresh_at);
      const preserveScope = !vendor.strictRenewal || (previous !== null && vendor.tolerateOmittedRefreshScope === true);
      const label = claims && [claims.email, claims.preferred_username, claims.name].find((value) => typeof value === "string" && value !== "");
      const meta: GrantMeta | undefined = earliestRefreshAt === null ? undefined : { earliestRefreshAt };
      return {
        accessToken: printable(result.access_token),
        refreshToken: refreshToken ?? previous?.refreshToken ?? null,
        expiresAt: endOf(began, rawBody.expires_in),
        scopes: grantedScopes(result.scope, preserveScope ? previous : null),
        subject: claims?.sub ?? null,
        identity: label ? sanitizeIdentity(String(label)) : null,
        ...(meta ? { meta } : {}),
      };
    } catch (error) {
      const { code, kind, message } = toVendorError(error);
      const seenObj = isObject(seen.body) ? seen.body : {};
      const { access_token: access, refresh_token: refresh, id_token: idToken } = seenObj;
      const issued = [refresh, access].find((token): token is string => typeof token === "string" && token !== "");
      const allSecrets = compactSecrets([
        ...baseSecrets,
        typeof access === "string" ? access : undefined,
        typeof refresh === "string" ? refresh : undefined,
        typeof idToken === "string" ? idToken : undefined,
      ]);
      this.logger.warn(
        "token.validation_failed",
        {
          vendor: vendor.info.id,
          protocol: vendor.tokenProtocol ?? "oauth4webapi",
          op: previous ? "refresh" : "exchange",
          clientId: maskClientId(app.clientId),
          mappedCode: code,
          mappedKind: kind,
          hadIssuedTokens: issued !== undefined,
          ...summarizeError(error, allSecrets),
        },
        allSecrets,
      );
      if (issued === undefined) throw new VendorError(code, kind, message);
      const revoked = [this.revoke(vendor, app, issued === refresh ? { accessToken: issued, refreshToken: issued } : { accessToken: issued, refreshToken: null })];
      if (previous?.refreshToken && previous.refreshToken !== issued) revoked.push(this.revoke(vendor, app, previous));
      throw new VendorError(code, kind, message, combine(await Promise.all(revoked)));
    }
  }

  // --- Claude (JSON body, code#state, axios UA, 429 Retry-After backoff) ---

  private async exchangeClaudeJson(vendor: VendorAdapter, app: AppCredentials, parameters: URLSearchParams, redirect: string, verifier: string, state: string): Promise<IssuedTokens> {
    const rawCode = parameters.get("code");
    if (!rawCode) throw unexpected();
    const hashAt = rawCode.indexOf("#");
    const authCode = hashAt === -1 ? rawCode : rawCode.slice(0, hashAt);
    const codeState = hashAt === -1 ? "" : rawCode.slice(hashAt + 1);
    if (!authCode) throw unexpected();
    const began = Date.now();
    // Exact JSON key order mirrors the native Claude Code exchange request.
    const body = JSON.stringify({
      grant_type: "authorization_code",
      code: authCode,
      redirect_uri: redirect,
      client_id: app.clientId,
      code_verifier: verifier,
      state: codeState || state,
    });
    const response = await this.rawRequest(
      vendor.server.token_endpoint!,
      {
        method: "POST",
        headers: {
          accept: "application/json, text/plain, */*",
          "content-type": "application/json",
          "user-agent": CLAUDE_AUTH_UA,
          connection: "close",
          "accept-encoding": "identity",
        },
        body,
      },
      { vendor: vendor.info.id, protocol: "json-claude", op: "token_exchange", secrets: compactSecrets([authCode, verifier, codeState || state]) },
    );
    return this.parseClaudeTokens(vendor, response, began, null);
  }

  private async refreshClaudeJson(vendor: VendorAdapter, app: AppCredentials, previous: Grant): Promise<IssuedTokens> {
    const refreshToken = previous.refreshToken;
    if (!refreshToken) throw new VendorError("invalid_grant", "refused", REFUSALS.invalid_grant!);
    const blocked = this.claudeBlockedUntil.get(refreshToken) ?? 0;
    if (blocked > Date.now()) {
      const waitMs = blocked - Date.now();
      this.logger.warn("claude.backoff_active", { vendor: vendor.info.id, waitMs });
      throw new VendorError("vendor_rate_limited", "temporary", "The vendor asks for fewer requests. Try again later.");
    }
    const began = Date.now();
    const body = JSON.stringify({
      client_id: app.clientId,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      scope: vendor.refreshScope ?? vendor.scope,
    });
    const secrets = compactSecrets([refreshToken]);
    let response: VendorControlResponse;
    try {
      response = await this.rawRequest(
        vendor.server.token_endpoint!,
        {
          method: "POST",
          headers: {
            accept: "application/json, text/plain, */*",
            "content-type": "application/json",
            "user-agent": CLAUDE_AUTH_UA,
            connection: "close",
            "accept-encoding": "identity",
          },
          body,
        },
        { vendor: vendor.info.id, protocol: "json-claude", op: "token_refresh", secrets },
      );
    } catch (error) {
      // Transport errors on single-use refresh tokens are not blindly retried.
      this.logger.warn("claude.transport_not_retried", { vendor: vendor.info.id, ...summarizeError(error, secrets) }, secrets);
      throw new VendorError("vendor_answer_invalid", "refused", "The vendor's answer could not be confirmed, so the refresh was not retried.");
    }
    if (response.status === 429) {
      const waitMs = parseRetryAfterMs(response.headers, CLAUDE_MIN_BACKOFF_MS, CLAUDE_MAX_BACKOFF_MS);
      this.claudeBlockedUntil.set(refreshToken, Date.now() + waitMs);
      this.logger.warn("claude.rate_limited", { vendor: vendor.info.id, waitMs, requestId: requestIdOf(response.headers) });
      throw new VendorError("vendor_rate_limited", "temporary", "The vendor asks for fewer requests. Try again later.");
    }
    const tokens = this.parseClaudeTokens(vendor, response, began, previous);
    this.claudeBlockedUntil.delete(refreshToken);
    return tokens;
  }

  private parseClaudeTokens(vendor: VendorAdapter, response: VendorControlResponse, began: number, previous: Grant | null): IssuedTokens {
    if (response.status >= 500) throw new VendorError("vendor_unavailable", "temporary", "The vendor has a temporary problem. Try again later.");
    if (response.status === 429) throw new VendorError("vendor_rate_limited", "temporary", "The vendor asks for fewer requests. Try again later.");
    if (response.status >= 400) {
      if (response.status === 400 && /account_on_hold|on hold/i.test(response.text)) {
        this.logger.warn("claude.account_on_hold", { vendor: vendor.info.id, requestId: requestIdOf(response.headers) });
        throw new VendorError("account_on_hold", "refused", REFUSALS.account_on_hold!);
      }
      throw refusalFromBody(response.json, response.status);
    }
    if (!isObject(response.json)) {
      this.logger.warn("token.parse_failed", { vendor: vendor.info.id, protocol: "json-claude", reason: "not_object" });
      throw unexpected();
    }
    const json = response.json;
    let accessToken: string;
    let expiresAt: number;
    try {
      accessToken = requirePrintable(json.access_token);
      expiresAt = endOf(began, json.expires_in);
    } catch (error) {
      this.logger.warn("token.parse_failed", { vendor: vendor.info.id, protocol: "json-claude", reason: "invalid_access_or_expires" });
      throw error;
    }
    const rawRefresh = typeof json.refresh_token === "string" ? json.refresh_token.trim() : "";
    const refreshToken = rawRefresh !== "" ? printable(rawRefresh) : previous?.refreshToken ?? null;
    const scopes = parseOptionalScopes(json.scope) ?? previous?.scopes ?? vendor.scope.split(" ");
    const account = isObject(json.account) ? json.account : null;
    const organization = isObject(json.organization) ? json.organization : null;
    const email = typeof account?.email_address === "string" && account.email_address ? sanitizeIdentity(account.email_address) : null;
    const accountUuid = typeof account?.uuid === "string" && account.uuid ? account.uuid : undefined;
    const orgUuid = typeof organization?.uuid === "string" && organization.uuid ? organization.uuid : undefined;
    const meta: GrantMeta | undefined = accountUuid || orgUuid ? { ...(accountUuid ? { claudeAccountUuid: accountUuid } : {}), ...(orgUuid ? { claudeOrgUuid: orgUuid } : {}) } : undefined;
    return { accessToken, refreshToken, expiresAt, scopes, subject: accountUuid ?? null, identity: email, ...(meta ? { meta } : {}) };
  }

  // --- OpenAI Codex CLI (form exchange/refresh + non-standard device flow) ---

  private async codexDeviceCode(vendor: VendorAdapter, app: AppCredentials): Promise<DeviceCode> {
    const response = await this.rawRequest(
      vendor.server.device_authorization_endpoint!,
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", "user-agent": USER_AGENT, "accept-encoding": "identity" },
        body: JSON.stringify({ client_id: app.clientId }),
      },
      { vendor: vendor.info.id, protocol: "codex-form", op: "device_code" },
    );
    if (response.status >= 500) throw new VendorError("vendor_unavailable", "temporary", "The vendor has a temporary problem. Try again later.");
    if (response.status >= 400) throw refusalFromBody(response.json, response.status);
    if (!isObject(response.json)) throw unexpected();
    const deviceAuthId = typeof response.json.device_auth_id === "string" ? response.json.device_auth_id : "";
    const rawUserCode = response.json.user_code ?? response.json.usercode;
    const userCode = typeof rawUserCode === "string" ? rawUserCode : "";
    const rawInterval = response.json.interval;
    const intervalSeconds = typeof rawInterval === "number" && rawInterval > 0 ? rawInterval : typeof rawInterval === "string" && /^\d+$/.test(rawInterval) && Number(rawInterval) > 0 ? Number(rawInterval) : 5;
    const url = `${vendor.server.issuer}/codex/device`;
    if (!deviceAuthId || !/^[\x21-\x7e]{1,64}$/.test(userCode) || !URL.canParse(url) || !vendor.verificationOrigins.includes(new URL(url).origin)) throw unexpected();
    return { deviceCode: JSON.stringify({ deviceAuthId, userCode }), userCode, url, expiresInMs: 15 * 60_000, intervalSeconds };
  }

  private async codexDeviceTokens(vendor: VendorAdapter, app: AppCredentials, rawDeviceCode: string): Promise<IssuedTokens> {
    let parsed: { deviceAuthId: string; userCode: string };
    try {
      parsed = JSON.parse(rawDeviceCode) as { deviceAuthId: string; userCode: string };
    } catch {
      throw unexpected();
    }
    const pollUrl = `${vendor.server.issuer}/api/accounts/deviceauth/token`;
    const response = await this.rawRequest(
      pollUrl,
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", "user-agent": USER_AGENT, "accept-encoding": "identity" },
        body: JSON.stringify({ device_auth_id: parsed.deviceAuthId, user_code: parsed.userCode }),
      },
      { vendor: vendor.info.id, protocol: "codex-form", op: "device_poll", secrets: compactSecrets([parsed.deviceAuthId, parsed.userCode]), quiet: true, quietStatuses: [403, 404] },
    );
    if (response.status === 403 || response.status === 404) {
      throw new VendorError("authorization_pending", "refused", REFUSALS.authorization_pending!);
    }
    if (response.status >= 500) throw new VendorError("vendor_unavailable", "temporary", "The vendor has a temporary problem. Try again later.");
    if (response.status >= 400) throw refusalFromBody(response.json, response.status);
    if (!isObject(response.json)) throw unexpected();
    const authCode = typeof response.json.authorization_code === "string" ? response.json.authorization_code : "";
    const codeVerifier = typeof response.json.code_verifier === "string" ? response.json.code_verifier : "";
    if (!authCode || !codeVerifier) {
      this.logger.warn("token.parse_failed", { vendor: vendor.info.id, protocol: "codex-form", op: "device_poll", reason: "missing_code_or_verifier" });
      throw unexpected();
    }
    this.logger.info("device.code_received", { vendor: vendor.info.id, protocol: "codex-form", requestId: requestIdOf(response.headers) });
    return this.exchangeCodexForm(vendor, app, authCode, `${vendor.server.issuer}/deviceauth/callback`, codeVerifier);
  }

  private async exchangeCodexForm(vendor: VendorAdapter, app: AppCredentials, code: string, redirect: string, verifier: string): Promise<IssuedTokens> {
    const began = Date.now();
    const response = await this.postForm(
      vendor.server.token_endpoint!,
      {
        grant_type: "authorization_code",
        client_id: app.clientId,
        code,
        redirect_uri: redirect,
        code_verifier: verifier,
      },
      {},
      { vendor: vendor.info.id, protocol: "codex-form", op: "token_exchange", secrets: compactSecrets([code, verifier]) },
    );
    return this.parseCodexTokens(vendor, response, began, null);
  }

  private async refreshCodexForm(vendor: VendorAdapter, app: AppCredentials, previous: Grant): Promise<IssuedTokens> {
    const began = Date.now();
    const response = await this.rawRequest(
      vendor.server.token_endpoint!,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "user-agent": USER_AGENT,
          "accept-encoding": "identity",
        },
        body: JSON.stringify({
          client_id: app.clientId,
          grant_type: "refresh_token",
          refresh_token: previous.refreshToken!,
        }),
      },
      { vendor: vendor.info.id, protocol: "codex-form", op: "token_refresh", secrets: compactSecrets([previous.refreshToken]) },
    );
    return this.parseCodexTokens(vendor, response, began, previous);
  }

  private parseCodexTokens(vendor: VendorAdapter, response: VendorControlResponse, began: number, previous: Grant | null): IssuedTokens {
    if (response.status >= 500) throw new VendorError("vendor_unavailable", "temporary", "The vendor has a temporary problem. Try again later.");
    if (response.status === 429) throw new VendorError("vendor_rate_limited", "temporary", "The vendor asks for fewer requests. Try again later.");
    if (response.status >= 400) throw refusalFromBody(response.json, response.status);
    if (!isObject(response.json)) {
      this.logger.warn("token.parse_failed", { vendor: vendor.info.id, protocol: "codex-form", reason: "not_object" });
      throw unexpected();
    }
    const json = response.json;
    const accessToken = requirePrintable(json.access_token);
    const refreshToken = json.refresh_token === undefined || json.refresh_token === null ? null : printable(String(json.refresh_token));
    const idClaims = decodeJwtPayload(json.id_token);
    const accessClaims = decodeJwtPayload(accessToken);
    const expiresAt = typeof json.expires_in === "number" && json.expires_in > 0
      ? endOf(began, json.expires_in)
      : typeof idClaims?.exp === "number" && idClaims.exp > 0
        ? Math.floor(idClaims.exp * 1000)
        : typeof accessClaims?.exp === "number" && accessClaims.exp > 0
          ? Math.floor(accessClaims.exp * 1000)
          : (() => {
              this.logger.warn("token.parse_failed", { vendor: vendor.info.id, protocol: "codex-form", reason: "missing_expiry" });
              throw unexpected();
            })();
    const scopes = parseOptionalScopes(json.scope) ?? previous?.scopes ?? vendor.scope.split(" ");
    const idAuth = idClaims && isObject(idClaims["https://api.openai.com/auth"]) ? idClaims["https://api.openai.com/auth"] : null;
    const accessAuth = accessClaims && isObject(accessClaims["https://api.openai.com/auth"]) ? accessClaims["https://api.openai.com/auth"] : null;
    const accountId =
      stringOrUndefined(idAuth?.chatgpt_account_id) ??
      stringOrUndefined(idClaims?.account_id) ??
      stringOrUndefined(accessAuth?.chatgpt_account_id) ??
      stringOrUndefined(accessClaims?.account_id) ??
      previous?.meta?.chatgptAccountId;
    const planType =
      stringOrUndefined(idAuth?.chatgpt_plan_type) ??
      stringOrUndefined(idClaims?.plan_type) ??
      stringOrUndefined(accessAuth?.chatgpt_plan_type) ??
      stringOrUndefined(accessClaims?.plan_type) ??
      previous?.meta?.chatgptPlanType ??
      "free";
    const subject = stringOrUndefined(idClaims?.sub) ?? stringOrUndefined(accessClaims?.sub) ?? null;
    const pickIdentity = (claims: typeof idClaims) =>
      claims ? [claims.email, claims.preferred_username, claims.name].find((value) => typeof value === "string" && value !== "") : undefined;
    const identity = pickIdentity(idClaims) ?? pickIdentity(accessClaims);
    return {
      accessToken,
      refreshToken: refreshToken ?? previous?.refreshToken ?? null,
      expiresAt,
      scopes,
      subject,
      identity: identity ? sanitizeIdentity(String(identity)) : null,
      meta: {
        lastRefreshAt: began,
        ...(accountId ? { chatgptAccountId: accountId } : {}),
        ...(planType ? { chatgptPlanType: planType } : {}),
      },
    };
  }

  // --- GitHub Copilot (RFC 8628 device flow + HTTP 200 error polling + v2 token exchange) ---

  private async copilotDeviceCode(vendor: VendorAdapter, app: AppCredentials): Promise<DeviceCode> {
    const response = await this.postForm(
      vendor.server.device_authorization_endpoint!,
      { client_id: app.clientId, scope: vendor.scope },
      { "user-agent": COPILOT_AUTH_UA },
      { vendor: vendor.info.id, protocol: "github-copilot", op: "device_code" },
    );
    if (response.status >= 500) throw new VendorError("vendor_unavailable", "temporary", "The vendor has a temporary problem. Try again later.");
    if (response.status >= 400) throw refusalFromBody(response.json, response.status);
    if (!isObject(response.json)) throw unexpected();
    const { device_code: deviceCode, user_code: userCode, verification_uri: url, expires_in: expiresIn, interval = 5 } = response.json;
    if (
      typeof deviceCode !== "string" || !deviceCode ||
      typeof userCode !== "string" || !/^[\x21-\x7e]{1,64}$/.test(userCode) ||
      typeof url !== "string" || !URL.canParse(url) || !vendor.verificationOrigins.includes(new URL(url).origin) ||
      typeof expiresIn !== "number" || expiresIn <= 0 || expiresIn > 3600 ||
      typeof interval !== "number" || interval < 0 || interval > 3600
    ) {
      throw unexpected();
    }
    return { deviceCode, userCode, url, expiresInMs: expiresIn * 1000, intervalSeconds: interval || 5 };
  }

  private async copilotDeviceTokens(vendor: VendorAdapter, app: AppCredentials, deviceCode: string): Promise<IssuedTokens> {
    const secrets = compactSecrets([deviceCode]);
    const response = await this.postForm(
      vendor.server.token_endpoint!,
      { client_id: app.clientId, device_code: deviceCode, grant_type: "urn:ietf:params:oauth:grant-type:device_code" },
      { "user-agent": COPILOT_AUTH_UA },
      { vendor: vendor.info.id, protocol: "github-copilot", op: "device_poll", secrets, quiet: true },
    );
    if (response.status >= 500) throw new VendorError("vendor_unavailable", "temporary", "The vendor has a temporary problem. Try again later.");
    if (response.status === 429) throw new VendorError("vendor_rate_limited", "temporary", "The vendor asks for fewer requests. Try again later.");
    if (!isObject(response.json)) throw unexpected();
    // GitHub returns HTTP 200 with { error: "authorization_pending" | "slow_down" | ... }.
    if (typeof response.json.error === "string" && response.json.error !== "") {
      if (response.json.error !== "authorization_pending") {
        this.logger.warn(
          "device.poll_error",
          { vendor: vendor.info.id, protocol: "github-copilot", ...summarizeResponseError(response.status, response.headers, response.json, response.text, secrets) },
          secrets,
        );
      }
      throw refusalFromBody(response.json, response.status);
    }
    if (response.status >= 400) throw refusalFromBody(response.json, response.status);
    const ghToken = requirePrintable(response.json.access_token);
    const scopes = parseOptionalScopes(response.json.scope) ?? vendor.scope.split(" ");
    this.logger.info("device.token_received", { vendor: vendor.info.id, protocol: "github-copilot", requestId: requestIdOf(response.headers), scopeCount: scopes.length });
    // Temporary placeholder expiry; postExchange immediately exchanges ghToken for the short-lived Copilot token.
    return { accessToken: ghToken, refreshToken: null, expiresAt: Date.now() + 3_600_000, scopes, subject: null, identity: null };
  }

  private async refreshCopilot(vendor: VendorAdapter, _app: AppCredentials, previous: Grant): Promise<IssuedTokens> {
    const ghToken = previous.refreshToken;
    if (!ghToken) throw new VendorError("invalid_grant", "refused", REFUSALS.invalid_grant!);
    const tokenUrl = (vendor.extraEndpoints ?? []).find((entry) => entry.endsWith("/copilot_internal/v2/token")) ?? "https://api.github.com/copilot_internal/v2/token";
    const response = await this.rawRequest(
      tokenUrl,
      {
        method: "GET",
        headers: {
          authorization: `Bearer ${ghToken}`,
          accept: "application/json",
          "user-agent": COPILOT_AUTH_UA,
          "accept-encoding": "identity",
        },
      },
      { vendor: vendor.info.id, protocol: "github-copilot", op: "copilot_token_refresh", secrets: compactSecrets([ghToken]) },
    );
    if (response.status === 401 || response.status === 403) {
      throw new VendorError("invalid_grant", "refused", REFUSALS.invalid_grant!);
    }
    if (response.status >= 500) throw new VendorError("vendor_unavailable", "temporary", "The vendor has a temporary problem. Try again later.");
    if (response.status === 429) throw new VendorError("vendor_rate_limited", "temporary", "The vendor asks for fewer requests. Try again later.");
    if (response.status !== 200 || !isObject(response.json)) throw unexpected();
    const token = requirePrintable(response.json.token);
    const expiresAtRaw = response.json.expires_at;
    const expiresAt = typeof expiresAtRaw === "number" && expiresAtRaw > 0
      ? Math.floor(expiresAtRaw * (expiresAtRaw < 1e12 ? 1000 : 1))
      : (() => {
          throw unexpected();
        })();
    if (expiresAt <= Date.now()) throw unexpected();
    const endpoints = isObject(response.json.endpoints) ? response.json.endpoints : null;
    const fallbackBase = vendor.inference?.baseUrl ?? "https://api.individual.githubcopilot.com";
    const copilotApiBase = pickTrustedCopilotBase(stringOrUndefined(endpoints?.api), token, fallbackBase);
    this.logger.info("copilot.base_selected", { vendor: vendor.info.id, apiBase: safeUrl(copilotApiBase) });
    return {
      accessToken: token,
      refreshToken: ghToken,
      expiresAt,
      scopes: previous.scopes,
      subject: null,
      identity: null,
      meta: { ...previous.meta, copilotApiBase },
    };
  }

  // --- Google AI Ultra (RFC 9449 ES256 DPoP) ---

  private async exchangeGoogleUltraDpop(vendor: VendorAdapter, app: AppCredentials, parameters: URLSearchParams, redirect: string, verifier: string, nonce: string): Promise<IssuedTokens> {
    const code = parameters.get("code");
    if (!code) throw unexpected();
    const dpopJwk = generateDpopKey();
    const tokenUrl = vendor.server.token_endpoint!;
    const iat = Math.floor(Date.now() / 1000) + (this.dpopClockOffset.get(vendor.server.issuer) ?? 0);
    // Code exchange DPoP proof MUST use jti = SHA-256(code) and omit nonce.
    const proof = signDpopProof({ key: dpopJwk, url: tokenUrl, jti: sha256Base64Url(code), iat });
    const began = Date.now();
    const secrets = compactSecrets([code, verifier, app.secret, nonce]);
    const response = await this.postForm(
      tokenUrl,
      {
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: redirect,
        client_id: app.clientId,
        ...(app.secret ? { client_secret: app.secret } : {}),
      },
      { dpop: proof },
      { vendor: vendor.info.id, protocol: "dpop-google-ultra", op: "token_exchange", secrets },
    );
    if (response.status >= 500) throw new VendorError("vendor_unavailable", "temporary", "The vendor has a temporary problem. Try again later.");
    if (response.status === 429) throw new VendorError("vendor_rate_limited", "temporary", "The vendor asks for fewer requests. Try again later.");
    if (response.status >= 400) throw refusalFromBody(response.json, response.status);
    if (!isObject(response.json)) {
      this.logger.warn("token.parse_failed", { vendor: vendor.info.id, protocol: "dpop-google-ultra", reason: "not_object" });
      throw unexpected();
    }
    const json = response.json;
    const accessToken = requirePrintable(json.access_token);
    const expiresAt = endOf(began, json.expires_in);
    const claims = verifyIdTokenClaims(json.id_token, app.clientId, nonce, vendor.allowedIssuers ?? [vendor.server.issuer], vendor.info.id, this.logger);
    const email = typeof claims.email === "string" && claims.email ? sanitizeIdentity(claims.email) : null;
    const rawRefresh = typeof json.refresh_token === "string" ? json.refresh_token.trim() : "";
    if (rawRefresh === "") {
      this.logger.warn("token.parse_failed", { vendor: vendor.info.id, protocol: "dpop-google-ultra", reason: "missing_refresh_token" });
      const revocation = await this.revoke(vendor, app, { accessToken, refreshToken: null });
      throw new VendorError("reconsent_required", "refused", "Google did not return a refresh token. Sign in again and approve access.", revocation);
    }
    const refreshToken = printable(rawRefresh);
    const scopes = parseOptionalScopes(json.scope);
    if (!scopes || !vendor.requiredScopes.every((required) => scopes.includes(required))) {
      this.logger.warn("token.parse_failed", { vendor: vendor.info.id, protocol: "dpop-google-ultra", reason: "missing_required_scope" });
      const revocation = await this.revoke(vendor, app, { accessToken, refreshToken });
      throw new VendorError("reconsent_required", "refused", "Google did not grant access to your Google AI plan. Sign in again and approve access.", revocation);
    }
    // Exchange DPoP-Nonce is intentionally discarded because Google uses a separate nonce on refresh.
    // Match 9router: verify the bound DPoP key with an immediate refresh right after exchange.
    const initialGrant: Grant = { accessToken, refreshToken, expiresAt, scopes, meta: { dpopJwk } };
    let refreshed: IssuedTokens;
    try {
      refreshed = await this.refreshGoogleUltraDpop(vendor, app, initialGrant);
    } catch (error) {
      const failure = toVendorError(error);
      const revocation = await this.revoke(vendor, app, { accessToken, refreshToken });
      throw new VendorError(failure.code, failure.kind, failure.message, revocation);
    }
    return {
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken ?? refreshToken,
      expiresAt: refreshed.expiresAt,
      scopes,
      subject: String(claims.sub),
      identity: email,
      meta: { ...refreshed.meta, dpopJwk },
    };
  }

  private async refreshGoogleUltraDpop(vendor: VendorAdapter, app: AppCredentials, previous: Grant): Promise<IssuedTokens> {
    const refreshToken = previous.refreshToken;
    const dpopJwk = previous.meta?.dpopJwk;
    if (!refreshToken || !isDpopPrivateJwk(dpopJwk)) {
      throw new VendorError("invalid_grant", "refused", REFUSALS.invalid_grant!);
    }
    const tokenUrl = vendor.server.token_endpoint!;
    const secrets = compactSecrets([refreshToken, app.secret]);
    let nonce = previous.meta?.dpopNonce;
    let nonceRetried = false;
    let clockRetried = false;
    for (;;) {
      const began = Date.now();
      const iat = Math.floor(began / 1000) + (this.dpopClockOffset.get(vendor.server.issuer) ?? 0);
      const proof = signDpopProof({ key: dpopJwk, url: tokenUrl, jti: randomJti(), iat, nonce });
      const response = await this.postForm(
        tokenUrl,
        {
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: app.clientId,
          ...(app.secret ? { client_secret: app.secret } : {}),
        },
        { dpop: proof },
        { vendor: vendor.info.id, protocol: "dpop-google-ultra", op: "token_refresh", secrets },
      );
      const responseNonce = headerString(response.headers, "dpop-nonce");
      if (response.status >= 200 && response.status < 300 && isObject(response.json)) {
        const nextNonce = responseNonce ?? nonce;
        return {
          accessToken: requirePrintable(response.json.access_token),
          refreshToken: typeof response.json.refresh_token === "string" && response.json.refresh_token ? printable(response.json.refresh_token) : refreshToken,
          expiresAt: endOf(began, response.json.expires_in),
          scopes: parseOptionalScopes(response.json.scope) ?? previous.scopes,
          subject: null,
          identity: null,
          meta: { dpopJwk, ...(nextNonce ? { dpopNonce: nextNonce } : {}) },
        };
      }
      const errCode = errorCodeOf(response.json);
      if (response.status === 400 && errCode === "use_dpop_nonce" && responseNonce && responseNonce !== nonce && !nonceRetried) {
        nonceRetried = true;
        nonce = responseNonce;
        this.logger.info("dpop.nonce_retry", { vendor: vendor.info.id });
        continue;
      }
      const dateHeader = headerString(response.headers, "date");
      const serverMs = dateHeader ? Date.parse(dateHeader) : NaN;
      if (response.status === 400 && errCode === "invalid_dpop_proof" && Number.isFinite(serverMs) && !clockRetried) {
        clockRetried = true;
        const offsetSec = Math.floor(serverMs / 1000) - Math.floor(Date.now() / 1000);
        this.dpopClockOffset.set(vendor.server.issuer, offsetSec);
        this.logger.warn("dpop.clock_skew_retry", { vendor: vendor.info.id, offsetSec });
        continue;
      }
      if (response.status >= 500) throw new VendorError("vendor_unavailable", "temporary", "The vendor has a temporary problem. Try again later.");
      if (response.status === 429) throw new VendorError("vendor_rate_limited", "temporary", "The vendor asks for fewer requests. Try again later.");
      throw refusalFromBody(response.json, response.status);
    }
  }

  // --- Google Standard (Antigravity) ---

  private async exchangeGoogleStandard(vendor: VendorAdapter, app: AppCredentials, parameters: URLSearchParams, redirect: string, verifier: string): Promise<IssuedTokens> {
    const code = parameters.get("code");
    if (!code) throw unexpected();
    const began = Date.now();
    const form: Record<string, string> = {
      grant_type: "authorization_code",
      client_id: app.clientId,
      ...(app.secret ? { client_secret: app.secret } : {}),
      code,
      redirect_uri: redirect,
      ...(vendor.pkce !== false ? { code_verifier: verifier } : {}),
    };
    const response = await this.postForm(
      vendor.server.token_endpoint!,
      form,
      {},
      { vendor: vendor.info.id, protocol: "google-standard", op: "token_exchange", secrets: compactSecrets([code, verifier, app.secret]) },
    );
    return this.parseGoogleStandardTokens(vendor, response, began, null);
  }

  private async refreshGoogleStandard(vendor: VendorAdapter, app: AppCredentials, previous: Grant): Promise<IssuedTokens> {
    const began = Date.now();
    const response = await this.postForm(
      vendor.server.token_endpoint!,
      {
        grant_type: "refresh_token",
        client_id: app.clientId,
        ...(app.secret ? { client_secret: app.secret } : {}),
        refresh_token: previous.refreshToken!,
      },
      {},
      { vendor: vendor.info.id, protocol: "google-standard", op: "token_refresh", secrets: compactSecrets([previous.refreshToken, app.secret]) },
    );
    return this.parseGoogleStandardTokens(vendor, response, began, previous);
  }

  private parseGoogleStandardTokens(vendor: VendorAdapter, response: VendorControlResponse, began: number, previous: Grant | null): IssuedTokens {
    if (response.status >= 500) throw new VendorError("vendor_unavailable", "temporary", "The vendor has a temporary problem. Try again later.");
    if (response.status === 429) throw new VendorError("vendor_rate_limited", "temporary", "The vendor asks for fewer requests. Try again later.");
    if (response.status >= 400) throw refusalFromBody(response.json, response.status);
    if (!isObject(response.json)) {
      this.logger.warn("token.parse_failed", { vendor: vendor.info.id, protocol: "google-standard", reason: "not_object" });
      throw unexpected();
    }
    const json = response.json;
    let accessToken: string;
    let expiresAt: number;
    try {
      accessToken = requirePrintable(json.access_token);
      expiresAt = endOf(began, json.expires_in);
    } catch (error) {
      this.logger.warn("token.parse_failed", { vendor: vendor.info.id, protocol: "google-standard", reason: "invalid_access_or_expires" });
      throw error;
    }
    const refreshToken = typeof json.refresh_token === "string" && json.refresh_token
      ? printable(json.refresh_token)
      : previous?.refreshToken ?? (() => {
          this.logger.warn("token.parse_failed", { vendor: vendor.info.id, protocol: "google-standard", reason: "missing_refresh_token" });
          throw unexpected();
        })();
    const scopes = parseOptionalScopes(json.scope) ?? previous?.scopes ?? vendor.scope.split(" ");
    return { accessToken, refreshToken, expiresAt, scopes, subject: null, identity: null };
  }

  // --- xAI / Grok (OIDC discovery + device code / PKCE) ---

  private async xaiDeviceCode(vendor: VendorAdapter, app: AppCredentials): Promise<DeviceCode> {
    const endpoints = await this.resolveEndpoints(vendor);
    const deviceUrl = endpoints.device ?? vendor.server.device_authorization_endpoint!;
    const response = await this.postForm(
      deviceUrl,
      {
        client_id: app.clientId,
        scope: vendor.scope,
        ...vendor.deviceParameters,
      },
      {},
      { vendor: vendor.info.id, protocol: "xai-oidc", op: "device_code" },
    );
    if (response.status >= 500) throw new VendorError("vendor_unavailable", "temporary", "The vendor has a temporary problem. Try again later.");
    if (response.status >= 400) throw refusalFromBody(response.json, response.status);
    if (!isObject(response.json)) throw unexpected();
    const {
      device_code: deviceCode,
      user_code: userCode,
      verification_uri: rawUri,
      verification_uri_complete: rawCompleteUri,
      expires_in: rawExpiresIn,
      interval: rawInterval,
    } = response.json;
    const isAllowedUri = (candidate: unknown): candidate is string =>
      typeof candidate === "string" && URL.canParse(candidate) && vendor.verificationOrigins.includes(new URL(candidate).origin);
    const url = isAllowedUri(rawCompleteUri) ? rawCompleteUri : isAllowedUri(rawUri) ? rawUri : "";
    const expiresIn = typeof rawExpiresIn === "number" && rawExpiresIn > 0 ? rawExpiresIn : 1800;
    const interval = typeof rawInterval === "number" && rawInterval > 0 ? rawInterval : 5;
    if (
      typeof deviceCode !== "string" || !deviceCode ||
      typeof userCode !== "string" || !/^[\x21-\x7e]{1,64}$/.test(userCode) ||
      !url
    ) {
      throw unexpected();
    }
    return { deviceCode, userCode, url, expiresInMs: expiresIn * 1000, intervalSeconds: interval };
  }

  private async xaiDeviceTokens(vendor: VendorAdapter, app: AppCredentials, deviceCode: string): Promise<IssuedTokens> {
    const endpoints = await this.resolveEndpoints(vendor);
    const tokenUrl = endpoints.token ?? vendor.server.token_endpoint!;
    const began = Date.now();
    const secrets = compactSecrets([deviceCode]);
    const response = await this.postForm(
      tokenUrl,
      {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: deviceCode,
        client_id: app.clientId,
      },
      {},
      { vendor: vendor.info.id, protocol: "xai-oidc", op: "device_poll", secrets, quiet: true, quietStatuses: [400] },
    );
    return this.parseXaiTokens(vendor, response, began, null, tokenUrl, true, secrets);
  }

  private async exchangeXaiOidc(vendor: VendorAdapter, app: AppCredentials, parameters: URLSearchParams, redirect: string, verifier: string): Promise<IssuedTokens> {
    const code = parameters.get("code");
    if (!code) throw unexpected();
    const endpoints = await this.resolveEndpoints(vendor);
    const tokenUrl = endpoints.token ?? vendor.server.token_endpoint!;
    const began = Date.now();
    const response = await this.postForm(
      tokenUrl,
      {
        grant_type: "authorization_code",
        client_id: app.clientId,
        code,
        redirect_uri: redirect,
        code_verifier: verifier,
      },
      {},
      { vendor: vendor.info.id, protocol: "xai-oidc", op: "token_exchange", secrets: compactSecrets([code, verifier]) },
    );
    return this.parseXaiTokens(vendor, response, began, null, tokenUrl);
  }

  private async refreshXaiOidc(vendor: VendorAdapter, app: AppCredentials, previous: Grant): Promise<IssuedTokens> {
    const cachedToken = previous.meta?.xaiTokenEndpoint;
    const tokenUrl = cachedToken && isAllowedDiscoveryEndpoint(vendor, cachedToken)
      ? cachedToken
      : (await this.resolveEndpoints(vendor)).token ?? vendor.server.token_endpoint!;
    const began = Date.now();
    const response = await this.postForm(
      tokenUrl,
      {
        grant_type: "refresh_token",
        client_id: app.clientId,
        refresh_token: previous.refreshToken!,
      },
      {},
      { vendor: vendor.info.id, protocol: "xai-oidc", op: "token_refresh", secrets: compactSecrets([previous.refreshToken]) },
    );
    return this.parseXaiTokens(vendor, response, began, previous, tokenUrl);
  }

  private parseXaiTokens(vendor: VendorAdapter, response: VendorControlResponse, began: number, previous: Grant | null, tokenUrl: string, isDevicePoll = false, secrets?: readonly string[]): IssuedTokens {
    if (isDevicePoll && response.status >= 400 && errorCodeOf(response.json) !== "authorization_pending") {
      this.logger.warn(
        "http.error",
        { vendor: vendor.info.id, protocol: "xai-oidc", op: "device_poll", url: safeUrl(tokenUrl), ...summarizeResponseError(response.status, response.headers, response.json, response.text, secrets) },
        secrets,
      );
    }
    if (response.status >= 500) throw new VendorError("vendor_unavailable", "temporary", "The vendor has a temporary problem. Try again later.");
    if (response.status === 429) throw new VendorError("vendor_rate_limited", "temporary", "The vendor asks for fewer requests. Try again later.");
    if (response.status >= 400) throw refusalFromBody(response.json, response.status);
    if (!isObject(response.json)) {
      this.logger.warn("token.parse_failed", { vendor: vendor.info.id, protocol: "xai-oidc", reason: "not_object" });
      throw unexpected();
    }
    const json = response.json;
    const accessToken = requirePrintable(json.access_token);
    const rawRefresh = typeof json.refresh_token === "string" ? json.refresh_token.trim() : "";
    const refreshToken = rawRefresh !== "" ? printable(rawRefresh) : previous?.refreshToken ?? null;
    const idClaims = decodeJwtPayload(json.id_token) ?? decodeJwtPayload(accessToken);
    const expiresAt = typeof json.expires_in === "number" && json.expires_in > 0
      ? endOf(began, json.expires_in)
      : typeof idClaims?.exp === "number" && idClaims.exp > 0
        ? Math.floor(idClaims.exp * 1000)
        : (() => {
            this.logger.warn("token.parse_failed", { vendor: vendor.info.id, protocol: "xai-oidc", reason: "missing_expiry" });
            throw unexpected();
          })();
    const scopes = parseOptionalScopes(json.scope) ?? previous?.scopes ?? vendor.scope.split(" ");
    if (isDevicePoll) {
      this.logger.info("device.token_received", { vendor: vendor.info.id, protocol: "xai-oidc", requestId: requestIdOf(response.headers), scopeCount: scopes.length });
    }
    const subject = stringOrUndefined(idClaims?.sub) ?? null;
    const label = [idClaims?.email, idClaims?.preferred_username, idClaims?.name].find((value) => typeof value === "string" && value !== "");
    return {
      accessToken,
      refreshToken,
      expiresAt,
      scopes,
      subject,
      identity: label ? sanitizeIdentity(String(label)) : null,
      meta: { xaiTokenEndpoint: tokenUrl },
    };
  }

  // --- Discovery & post-exchange hooks ---

  private async resolveEndpoints(vendor: VendorAdapter): Promise<DiscoveredEndpoints> {
    if (!vendor.discovery) return {};
    const now = Date.now();
    const cached = this.discoveryCache.get(vendor.discovery.url);
    if (cached && cached.expiresAt > now) return cached.endpoints;
    const endpoints: DiscoveredEndpoints = {};
    try {
      const response = await this.rawRequest(
        vendor.discovery.url,
        {
          method: "GET",
          headers: { accept: "application/json", "user-agent": USER_AGENT, "accept-encoding": "identity" },
          timeoutMs: 10_000,
        },
        { vendor: vendor.info.id, protocol: vendor.tokenProtocol ?? "oauth4webapi", op: "discovery" },
      );
      if (response.status === 200 && isObject(response.json)) {
        const { authorization_endpoint: auth, device_authorization_endpoint: device, token_endpoint: token } = response.json;
        if (typeof auth === "string" && isAllowedDiscoveryEndpoint(vendor, auth)) endpoints.authorization = auth;
        if (typeof device === "string" && isAllowedDiscoveryEndpoint(vendor, device)) endpoints.device = device;
        if (typeof token === "string" && isAllowedDiscoveryEndpoint(vendor, token)) endpoints.token = token;
        this.logger.info("discovery.resolved", {
          vendor: vendor.info.id,
          discoveryUrl: safeUrl(vendor.discovery.url),
          authEndpoint: endpoints.authorization ? safeUrl(endpoints.authorization) : undefined,
          deviceEndpoint: endpoints.device ? safeUrl(endpoints.device) : undefined,
          tokenEndpoint: endpoints.token ? safeUrl(endpoints.token) : undefined,
        });
      } else {
        this.logger.warn("discovery.fallback", { vendor: vendor.info.id, discoveryUrl: safeUrl(vendor.discovery.url), status: response.status });
      }
    } catch (error) {
      // Fall back silently to static endpoints when discovery is temporarily unavailable.
      this.logger.warn("discovery.fallback", { vendor: vendor.info.id, discoveryUrl: safeUrl(vendor.discovery.url), ...summarizeError(error) });
    }
    this.discoveryCache.set(vendor.discovery.url, { expiresAt: now + DISCOVERY_TTL_MS, endpoints });
    return endpoints;
  }

  private async runPostExchange(vendor: VendorAdapter, app: AppCredentials, issued: IssuedTokens): Promise<IssuedTokens> {
    if (!vendor.postExchange) return issued;
    try {
      return await vendor.postExchange(this.controlContext(vendor), issued, app);
    } catch (error) {
      const failure = toVendorError(error);
      const revocation = await this.revoke(vendor, app, issued);
      this.logger.warn("post_exchange.failed", { vendor: vendor.info.id, code: failure.code, kind: failure.kind, revocation });
      throw new VendorError(failure.code, failure.kind, failure.message, revocation);
    }
  }

  private controlContext(vendor: VendorAdapter): VendorControlContext {
    const protocol = vendor.tokenProtocol ?? "oauth4webapi";
    return {
      request: async (input) => {
        if (!isAllowedControlUrl(vendor, input.url)) throw unexpected();
        const secrets = compactSecrets(extractAuthHeaderSecrets(input.headers));
        return this.rawRequest(
          input.url,
          {
            method: input.method ?? "GET",
            headers: { accept: "application/json", "user-agent": USER_AGENT, "accept-encoding": "identity", ...input.headers },
            ...(input.body === undefined ? {} : { body: input.body }),
            ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          },
          { vendor: vendor.info.id, protocol, op: "post_control", secrets },
        );
      },
      refreshWithForm: async (app, form) => {
        const secrets = compactSecrets([app.secret, form.refresh_token, form.client_secret]);
        const response = await this.postForm(
          vendor.server.token_endpoint!,
          form,
          {},
          { vendor: vendor.info.id, protocol, op: "post_refresh_form", secrets },
        );
        if (response.status >= 500) throw new VendorError("vendor_unavailable", "temporary", "The vendor has a temporary problem. Try again later.");
        if (response.status === 429) throw new VendorError("vendor_rate_limited", "temporary", "The vendor asks for fewer requests. Try again later.");
        if (response.status >= 400) throw refusalFromBody(response.json, response.status);
        if (!isObject(response.json)) throw unexpected();
        return response.json;
      },
    };
  }

  // --- Transport helpers (strictly via Egress) ---

  private async postForm(url: string, form: Record<string, string>, headers: Record<string, string> = {}, log?: RequestLogContext): Promise<VendorControlResponse> {
    return this.rawRequest(
      url,
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
          "user-agent": USER_AGENT,
          "accept-encoding": "identity",
          ...headers,
        },
        body: new URLSearchParams(form).toString(),
      },
      log,
    );
  }

  private async rawRequest(
    url: string,
    { method, headers, body, signal, timeoutMs = REQUEST_TIMEOUT_MS }: { method: "GET" | "POST"; headers: Record<string, string>; body?: string; signal?: AbortSignal; timeoutMs?: number },
    log?: RequestLogContext,
  ): Promise<VendorControlResponse> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const parsed = parseVendorUrl(url);
    const contentType = headerValue(headers, "content-type");
    const started = performance.now();
    if (log && !log.quiet) {
      const bodyMeta =
        body === undefined
          ? {}
          : contentType?.includes("application/x-www-form-urlencoded")
            ? sanitizeFormMeta(body)
            : contentType?.includes("application/json")
              ? sanitizeJsonRequestMeta(body)
              : {};
      this.logger.info("http.request", {
        vendor: log.vendor,
        protocol: log.protocol,
        op: log.op,
        method,
        url: safeUrl(url),
        contentType,
        hasDpop: headerValue(headers, "dpop") !== undefined ? true : undefined,
        ...bodyMeta,
      });
    }
    let answer: Awaited<ReturnType<Egress["request"]>>;
    try {
      answer = await this.egress.request({
        url: parsed,
        method,
        headers,
        ...(body === undefined ? {} : { body }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      if (log) {
        this.logger.warn(
          "http.transport_error",
          {
            vendor: log.vendor,
            protocol: log.protocol,
            op: log.op,
            method,
            url: safeUrl(url),
            ms: Math.round(performance.now() - started),
            ...summarizeError(error, log.secrets),
          },
          log.secrets,
        );
      }
      throw error;
    }
    answer.body.on("error", () => undefined);
    const text = await readBounded(answer.body, MAX_ANSWER_BYTES);
    const json = parse(text);
    const ms = Math.round(performance.now() - started);
    if (log) {
      if (answer.statusCode < 200 || answer.statusCode >= 300) {
        if (!log.quietStatuses?.includes(answer.statusCode)) {
          this.logger.warn(
            "http.error",
            {
              vendor: log.vendor,
              protocol: log.protocol,
              op: log.op,
              method,
              url: safeUrl(url),
              ms,
              ...summarizeResponseError(answer.statusCode, answer.headers, json, text, log.secrets),
            },
            log.secrets,
          );
        }
      } else if (!log.quiet) {
        this.logger.info("http.ok", {
          vendor: log.vendor,
          protocol: log.protocol,
          op: log.op,
          status: answer.statusCode,
          ms,
          requestId: requestIdOf(answer.headers),
          ...(log.op === "token_exchange" || log.op === "token_refresh" ? summarizeTokenSuccess(json) : {}),
        });
      }
    }
    return { status: answer.statusCode, headers: answer.headers, text, json };
  }

  private options(vendor: VendorAdapter, limit?: AbortSignal, seen?: { body: unknown }, secrets?: readonly string[]) {
    const { server } = vendor;
    const protocol = vendor.tokenProtocol ?? "oauth4webapi";
    const allowed = new Set([server.token_endpoint, server.revocation_endpoint, server.device_authorization_endpoint, server.jwks_uri]);
    const opFor = (url: string): string => {
      if (url === server.token_endpoint) return "token";
      if (url === server.revocation_endpoint) return "revoke";
      if (url === server.device_authorization_endpoint) return "device";
      if (url === server.jwks_uri) return "jwks";
      return "other";
    };
    const send: Fetch = async (url, { method, headers, body, signal }) => {
      if (!allowed.has(url)) throw unexpected();
      const op = opFor(url);
      const httpMethod = method === "POST" ? "POST" : "GET";
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      const started = performance.now();
      const outboundHeaders: Record<string, string> = {};
      for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === "content-type" && /^application\/x-www-form-urlencoded\s*;\s*charset=utf-?8$/i.test(value)) {
          outboundHeaders[key] = "application/x-www-form-urlencoded";
        } else {
          outboundHeaders[key] = value;
        }
      }
      outboundHeaders["user-agent"] = USER_AGENT;
      outboundHeaders["accept-encoding"] = "identity";
      this.logger.info("http.request", {
        vendor: vendor.info.id,
        protocol,
        op,
        method: httpMethod,
        url: safeUrl(url),
        contentType: headerValue(outboundHeaders, "content-type"),
        ...sanitizeFormMeta(body),
      });
      let answer: Awaited<ReturnType<Egress["request"]>>;
      try {
        answer = await this.egress.request({
          url: parseUpstreamUrl(url),
          method: httpMethod,
          headers: outboundHeaders,
          ...(body === undefined || body === null ? {} : { body: String(body) }),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
      } catch (error) {
        this.logger.warn(
          "http.transport_error",
          {
            vendor: vendor.info.id,
            protocol,
            op,
            method: httpMethod,
            url: safeUrl(url),
            ms: Math.round(performance.now() - started),
            ...summarizeError(error, secrets),
          },
          secrets,
        );
        throw error;
      }
      answer.body.on("error", () => undefined);
      let text = await readBounded(answer.body, MAX_ANSWER_BYTES);
      const ms = Math.round(performance.now() - started);
      const value = parse(text);
      // Log before throwing on 5xx/429 or rewriting nested OpenAI error objects.
      if (answer.statusCode < 200 || answer.statusCode >= 300) {
        this.logger.warn(
          "http.error",
          {
            vendor: vendor.info.id,
            protocol,
            op,
            method: httpMethod,
            url: safeUrl(url),
            ms,
            ...summarizeResponseError(answer.statusCode, answer.headers, value, text, secrets),
          },
          secrets,
        );
      } else {
        this.logger.info("http.ok", {
          vendor: vendor.info.id,
          protocol,
          op,
          status: answer.statusCode,
          ms,
          requestId: requestIdOf(answer.headers),
          ...(op === "token" ? summarizeTokenSuccess(value) : {}),
        });
      }
      if (answer.statusCode >= 500) throw new VendorError("vendor_unavailable", "temporary", "The vendor has a temporary problem. Try again later.");
      if (answer.statusCode === 429) throw new VendorError("vendor_rate_limited", "temporary", "The vendor asks for fewer requests. Try again later.");
      if (seen && url === server.token_endpoint && answer.statusCode === 200) seen.body = value;
      if (answer.statusCode >= 400 && isObject(value) && isObject(value.error) && typeof value.error.code === "string") text = JSON.stringify({ error: value.error.code });
      const type = answer.headers["content-type"];
      return new Response(answer.statusCode === 204 || answer.statusCode === 304 ? null : text, { status: answer.statusCode, headers: typeof type === "string" ? { "content-type": type } : {} });
    };
    return {
      ...(limit ? { signal: limit } : {}),
      [oauth.customFetch]: send as never,
      [oauth.allowInsecureRequests]: server.issuer.startsWith("http:"),
    };
  }
}

/**
 * Parses a server-defined vendor control/quota URL that may include Google RPC
 * colons (e.g. `:loadCodeAssist`, `:getUsagePerUserQuota`) and query strings.
 */
export function parseVendorUrl(rawUrl: string): UpstreamUrl {
  if (!URL.canParse(rawUrl)) throw unexpected();
  const url = new URL(rawUrl);
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username !== "" || url.password !== "" || url.hash !== "") {
    throw unexpected();
  }
  const base = parseUpstreamUrl(url.origin);
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
  if (!/^(?:\/[A-Za-z0-9._~:-]+)*$/.test(path) || path.split("/").some((part) => part === "." || part === "..")) {
    throw unexpected();
  }
  return { ...base, href: base.origin + path, ...(url.search ? { search: url.search } : {}) };
}

export function pickTrustedCopilotBase(endpointApi: string | undefined, token: string, fallback: string): string {
  const candidates: string[] = [];
  if (endpointApi) candidates.push(endpointApi.replace(/\/$/, ""));
  const match = /(?:^|;)proxy-ep=proxy\.([A-Za-z0-9.-]+)/.exec(token);
  if (match) candidates.push(`https://api.${match[1]}`);
  const fallbackOrigin = URL.canParse(fallback) ? new URL(fallback).origin : "";
  for (const candidate of candidates) {
    if (!URL.canParse(candidate)) continue;
    const origin = new URL(candidate).origin;
    if (TRUSTED_COPILOT_ORIGINS.has(origin) || (fallbackOrigin && origin === fallbackOrigin)) {
      return origin;
    }
  }
  return fallback.replace(/\/$/, "");
}

function isAllowedDiscoveryEndpoint(vendor: VendorAdapter, candidate: string): boolean {
  if (!URL.canParse(candidate) || !vendor.discovery) return false;
  const parsed = new URL(candidate);
  const issuerOrigin = URL.canParse(vendor.server.issuer) ? new URL(vendor.server.issuer).origin : "";
  if (parsed.username !== "" || parsed.password !== "" || parsed.hash !== "" || parsed.search !== "") return false;
  if (parsed.origin === issuerOrigin) return true;
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  return vendor.discovery.allowedHostSuffixes.some((suffix) => (suffix.startsWith(".") ? host.endsWith(suffix) : host === suffix));
}

function isAllowedControlUrl(vendor: VendorAdapter, targetUrl: string): boolean {
  if (!URL.canParse(targetUrl)) return false;
  const target = new URL(targetUrl);
  const exact = [vendor.server.token_endpoint, vendor.server.revocation_endpoint, vendor.server.device_authorization_endpoint, vendor.server.jwks_uri].filter((entry): entry is string => typeof entry === "string");
  for (const allowed of [...exact, ...(vendor.extraEndpoints ?? [])]) {
    if (!URL.canParse(allowed)) continue;
    const base = new URL(allowed);
    if (target.origin !== base.origin) continue;
    if (target.pathname === base.pathname || target.pathname.startsWith(`${base.pathname}:`) || target.pathname.startsWith(`${base.pathname}/`)) {
      return true;
    }
  }
  return false;
}

function authentication({ secret }: AppCredentials): oauth.ClientAuth {
  return secret === null ? oauth.None() : oauth.ClientSecretPost(secret);
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function printable(token: string): string {
  if (!/^[\x21-\x7e]{1,16384}$/.test(token)) throw unexpected();
  return token;
}

function requirePrintable(value: unknown): string {
  if (typeof value !== "string" || value === "") throw unexpected();
  return printable(value);
}

function endOf(began: number, seconds: unknown): number {
  const end = typeof seconds === "number" && seconds > 0 ? Math.floor(began + seconds * 1000) : NaN;
  if (!Number.isSafeInteger(end)) throw unexpected();
  return end;
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.floor(value < 1e12 ? value * 1000 : value);
  }
  if (typeof value === "string" && value !== "") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function parseOptionalScopes(scope: unknown): string[] | null {
  if (typeof scope !== "string" || scope === "") return null;
  if (!SCOPE_PATTERN.test(scope)) return null;
  return [...new Set(scope.split(" "))];
}

function grantedScopes(scope: string | undefined, previous: Grant | null): string[] {
  if (scope === undefined && previous) return previous.scopes;
  if (scope === undefined || !SCOPE_PATTERN.test(scope)) throw unexpected();
  return [...new Set(scope.split(" "))];
}

function decodeJwtPayload(token: unknown): Record<string, unknown> | null {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const decoded: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return isObject(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function verifyIdTokenClaims(
  idToken: unknown,
  clientId: string,
  expectedNonce: string,
  allowedIssuers: readonly string[],
  vendorId?: string,
  logger?: OAuthLogger,
): Record<string, unknown> {
  const fail = (reason: string): never => {
    logger?.warn("dpop.id_token_invalid", { vendor: vendorId, reason });
    throw unexpected();
  };
  const claims = decodeJwtPayload(idToken);
  if (!claims) return fail("decode");
  const nowS = Math.floor(Date.now() / 1000);
  if (typeof claims.iss !== "string" || !allowedIssuers.includes(claims.iss)) return fail("iss");
  const audMatches = claims.aud === clientId || (Array.isArray(claims.aud) && claims.aud.includes(clientId));
  if (!audMatches) return fail("aud");
  if (typeof claims.exp !== "number" || claims.exp < nowS - 60) return fail("exp");
  if (typeof claims.nonce !== "string" || claims.nonce !== expectedNonce) return fail("nonce");
  if (typeof claims.sub !== "string" || !claims.sub) return fail("sub");
  return claims;
}

function compactSecrets(values: readonly (string | null | undefined)[]): string[] {
  return values.filter((value): value is string => typeof value === "string" && value.length > 0);
}

function extractAuthHeaderSecrets(headers: Record<string, string> | undefined): string[] {
  if (!headers) return [];
  const auth = headerValue(headers, "authorization");
  if (!auth) return [];
  const token = auth.replace(/^(?:bearer|token|basic)\s+/i, "").trim();
  return token ? [auth, token] : [auth];
}

function headerString(headers: Record<string, string | string[] | undefined>, name: string): string | null {
  const value = headers[name.toLowerCase()];
  return typeof value === "string" && value !== "" ? value : Array.isArray(value) && typeof value[0] === "string" && value[0] !== "" ? value[0] : null;
}

function parseRetryAfterMs(headers: Record<string, string | string[] | undefined>, minMs: number, maxMs: number): number {
  const msHeader = headerString(headers, "retry-after-ms");
  if (msHeader && /^\d{1,9}$/.test(msHeader)) {
    return Math.min(Math.max(Number(msHeader), minMs), maxMs);
  }
  const value = headerString(headers, "retry-after");
  if (value && /^\d{1,7}$/.test(value)) {
    return Math.min(Math.max(Number(value) * 1000, minMs), maxMs);
  }
  if (value) {
    const at = Date.parse(value);
    if (Number.isFinite(at)) return Math.min(Math.max(at - Date.now(), minMs), maxMs);
  }
  return minMs;
}

function errorCodeOf(json: unknown): string | null {
  if (!isObject(json)) return null;
  if (typeof json.error === "string") return json.error;
  if (isObject(json.error) && typeof json.error.code === "string") return json.error.code;
  if (isObject(json.error) && typeof json.error.type === "string") return json.error.type;
  return null;
}

function refusalFromBody(json: unknown, status: number): VendorError {
  if (status === 429) return new VendorError("vendor_rate_limited", "temporary", "The vendor asks for fewer requests. Try again later.");
  const raw = errorCodeOf(json) ?? (status === 401 ? "invalid_client" : "vendor_refused");
  if (TEMPORARY.has(raw)) return new VendorError("vendor_unavailable", "temporary", "The vendor has a temporary problem. Try again later.");
  const known = Object.hasOwn(REFUSALS, raw);
  const code = known || /^[a-z_]{1,64}$/.test(raw) ? raw : "vendor_refused";
  return new VendorError(code, "refused", known ? REFUSALS[code]! : "The vendor refused the request.");
}

function sanitizeIdentity(value: string): string {
  return value.replace(/\p{C}+/gu, " ").slice(0, 200);
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** Only what holds for every token holds for all of them. */
export function combine(results: readonly Revocation[]): Revocation {
  return (["unconfirmed", "unsupported"] as const).find((result) => results.includes(result)) ?? "confirmed";
}

function unexpected(): VendorError {
  return new VendorError("vendor_answer_invalid", "refused", "The vendor's answer is not valid, so it was not used.");
}

export function toVendorError(error: unknown): VendorError {
  if (error instanceof VendorError) return error;
  if (error instanceof EgressError) return new VendorError(error.code, "temporary", error.message);
  if (error instanceof oauth.ResponseBodyError || error instanceof oauth.AuthorizationResponseError) {
    const code = error.error;
    if (TEMPORARY.has(code)) return new VendorError("vendor_unavailable", "temporary", "The vendor has a temporary problem. Try again later.");
    const known = Object.hasOwn(REFUSALS, code);
    return new VendorError(known || /^[a-z_]{1,64}$/.test(code) ? code : "vendor_refused", "refused", known ? REFUSALS[code]! : "The vendor refused the request.");
  }
  return unexpected();
}
