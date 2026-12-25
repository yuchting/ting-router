import { setTimeout as delay } from "node:timers/promises";
import * as oauth from "oauth4webapi";
import { EgressError, type Egress } from "../egress.ts";
import { isObject, type JsonObject } from "../inference/json.ts";
import { USER_AGENT } from "../outbound-headers.ts";
import { readBounded } from "../provider-client.ts";
import { parseUpstreamUrl } from "../upstream-url.ts";
import type { Revocation } from "../../shared/account-types.ts";
import type { VendorAdapter } from "./vendor.ts";

const REQUEST_TIMEOUT_MS = 30_000;
/** For the token request together with the keys for the ID token. */
const GRANT_TIMEOUT_MS = 45_000;
/** For all attempts to revoke a token together. */
const REVOKE_TIMEOUT_MS = 20_000;
const MAX_ANSWER_BYTES = 256 * 1024;
const REVOKE_ATTEMPTS = 3;

export interface AppCredentials {
  clientId: string;
  secret: string | null;
}

/** What a vendor has granted, as validated in its answer. Nothing in it is assumed. */
export interface Grant {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  scopes: string[];
}

export interface IssuedTokens extends Grant {
  /** From a validated ID token. */
  subject: string | null;
  identity: string | null;
}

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
};
const TEMPORARY = new Set(["temporarily_unavailable", "server_error"]);

type Fetch = (url: string, options: { method: string; headers: Record<string, string>; body?: unknown; signal?: AbortSignal | undefined }) => Promise<Response>;

/**
 * The OAuth messages of a sign-in. oauth4webapi builds and checks them. Every
 * one goes through Egress, so a configured proxy applies here as well and
 * nothing falls back to a direct connection.
 */
export class OAuthClient {
  private readonly egress: Egress;

  constructor(egress: Egress) {
    this.egress = egress;
  }

  /** Checks the state and issuer, and throws for a refusal. Consumes nothing. */
  checkResponse({ server }: VendorAdapter, clientId: string, parameters: URLSearchParams, state: string): URLSearchParams {
    try {
      return oauth.validateAuthResponse(server, { client_id: clientId }, parameters, state);
    } catch (error) {
      throw toVendorError(error);
    }
  }

  async exchange(vendor: VendorAdapter, app: AppCredentials, parameters: URLSearchParams, redirect: string, verifier: string, nonce: string): Promise<IssuedTokens> {
    const { server } = vendor;
    const client = { client_id: app.clientId };
    return this.tokens(vendor, app, null, async (options) => {
      const response = await oauth.authorizationCodeGrantRequest(server, client, authentication(app), parameters, redirect, verifier, options);
      const result = await oauth.processAuthorizationCodeResponse(server, client, response, vendor.openid ? { expectedNonce: nonce, requireIdToken: true } : {});
      return { response, result };
    });
  }

  /** The result replaces the previous grant completely. */
  async refresh(vendor: VendorAdapter, app: AppCredentials, previous: Grant): Promise<IssuedTokens> {
    const { server } = vendor;
    const client = { client_id: app.clientId };
    return this.tokens(vendor, app, previous, async (options) => {
      const response = await oauth.refreshTokenGrantRequest(server, client, authentication(app), previous.refreshToken!, options);
      return { response, result: await oauth.processRefreshTokenResponse(server, client, response) };
    });
  }

  async deviceCode(vendor: VendorAdapter, app: AppCredentials): Promise<DeviceCode> {
    const { server } = vendor;
    const client = { client_id: app.clientId };
    try {
      const response = await oauth.deviceAuthorizationRequest(server, client, authentication(app), { ...vendor.parameters, scope: vendor.scope }, this.options(vendor));
      const { device_code: deviceCode, user_code: userCode, verification_uri: url, expires_in: expiresIn, interval = 5 } = await oauth.processDeviceAuthorizationResponse(server, client, response);
      // The admin is sent there, so it has to be the page that the vendor documents.
      if (!URL.canParse(url) || !vendor.verificationOrigins.includes(new URL(url).origin) || !/^[\x21-\x7e]{1,64}$/.test(userCode)) throw unexpected();
      return { deviceCode, userCode, url, expiresInMs: expiresIn * 1000, intervalSeconds: interval };
    } catch (error) {
      throw toVendorError(error);
    }
  }

  async deviceTokens(vendor: VendorAdapter, app: AppCredentials, deviceCode: string): Promise<IssuedTokens> {
    const { server } = vendor;
    const client = { client_id: app.clientId };
    return this.tokens(vendor, app, null, async (options) => {
      const response = await oauth.deviceCodeGrantRequest(server, client, authentication(app), deviceCode, options);
      return { response, result: await oauth.processDeviceCodeResponse(server, client, response) };
    });
  }

  /** Never throws: whoever calls it has stopped using the tokens already. Takes a limited time, whatever the vendor does. */
  async revoke(vendor: VendorAdapter, app: AppCredentials, tokens: Pick<Grant, "accessToken" | "refreshToken">): Promise<Revocation> {
    if (!vendor.server.revocation_endpoint) return "unsupported";
    const token = tokens.refreshToken ?? tokens.accessToken;
    const hint = tokens.refreshToken === null ? "access_token" : "refresh_token";
    const limit = AbortSignal.timeout(REVOKE_TIMEOUT_MS);
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await oauth.revocationRequest(vendor.server, { client_id: app.clientId }, authentication(app), token, { ...this.options(vendor, limit), additionalParameters: { token_type_hint: hint } });
        await oauth.processRevocationResponse(response);
        return "confirmed";
      } catch (error) {
        if (attempt === REVOKE_ATTEMPTS || limit.aborted || toVendorError(error).kind === "refused") return "unconfirmed";
        await delay(250 * 2 ** attempt);
      }
    }
  }

  /**
   * One request for tokens. oauth4webapi checks the form of the answer and the
   * ID token. What it lets pass, because the standard makes it optional, is
   * decided here: a missing field never turns into a permission or a lifetime.
   */
  private async tokens(vendor: VendorAdapter, app: AppCredentials, previous: Grant | null, run: (options: oauth.TokenEndpointRequestOptions) => Promise<{ response: Response; result: oauth.TokenEndpointResponse }>): Promise<IssuedTokens> {
    const seen: { body: unknown } = { body: null };
    const limit = AbortSignal.timeout(GRANT_TIMEOUT_MS);
    // The lifetime counts from before the request, so that it never appears longer than it is.
    const began = Date.now();
    try {
      const { response, result } = await run({ ...this.options(vendor, limit, seen), additionalParameters: { ...vendor.parameters } });
      const claims = oauth.getValidatedIdTokenClaims(result);
      // The library checks the claims. The signature is checked as well, because these vendors ask for it.
      if (claims) await oauth.validateApplicationLevelSignature(vendor.server, response, this.options(vendor, limit));
      if (result.token_type !== "bearer") throw unexpected();
      const refreshToken = result.refresh_token === undefined ? null : printable(result.refresh_token);
      if (vendor.strictRenewal && (refreshToken === null || refreshToken === previous?.refreshToken)) throw unexpected();
      const label = claims && [claims.email, claims.preferred_username, claims.name].find((value) => typeof value === "string" && value !== "");
      return {
        accessToken: printable(result.access_token),
        refreshToken: refreshToken ?? previous?.refreshToken ?? null,
        // As the vendor wrote it: the library also takes texts that only begin with a number.
        expiresAt: endOf(began, (seen.body as JsonObject).expires_in),
        scopes: grantedScopes(result.scope, vendor.strictRenewal ? null : previous),
        subject: claims?.sub ?? null,
        identity: label ? String(label).replace(/\p{C}+/gu, " ").slice(0, 200) : null,
      };
    } catch (error) {
      const { code, kind, message } = toVendorError(error);
      // Tokens in an answer that is refused here would otherwise stay valid without anybody knowing them.
      const { access_token: access, refresh_token: refresh } = isObject(seen.body) ? seen.body : {};
      const issued = [refresh, access].find((token): token is string => typeof token === "string" && token !== "");
      if (issued === undefined) throw new VendorError(code, kind, message);
      const revoked = [this.revoke(vendor, app, issued === refresh ? { accessToken: issued, refreshToken: issued } : { accessToken: issued, refreshToken: null })];
      // The one that was used can still work, too, and nobody will use it again.
      if (previous?.refreshToken && previous.refreshToken !== issued) revoked.push(this.revoke(vendor, app, previous));
      throw new VendorError(code, kind, message, combine(await Promise.all(revoked)));
    }
  }

  private options({ server }: VendorAdapter, limit?: AbortSignal, seen?: { body: unknown }) {
    const allowed = new Set([server.token_endpoint, server.revocation_endpoint, server.device_authorization_endpoint, server.jwks_uri]);
    const send: Fetch = async (url, { method, headers, body, signal }) => {
      if (!allowed.has(url)) throw unexpected();
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      const answer = await this.egress.request({
        url: parseUpstreamUrl(url),
        method: method === "POST" ? "POST" : "GET",
        headers: { ...headers, "user-agent": USER_AGENT, "accept-encoding": "identity" },
        ...(body === undefined || body === null ? {} : { body: String(body) }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      answer.body.on("error", () => undefined);
      let text = await readBounded(answer.body, MAX_ANSWER_BYTES);
      if (answer.statusCode >= 500) throw new VendorError("vendor_unavailable", "temporary", "The vendor has a temporary problem. Try again later.");
      if (answer.statusCode === 429) throw new VendorError("vendor_rate_limited", "temporary", "The vendor asks for fewer requests. Try again later.");
      const value = parse(text);
      if (seen && url === server.token_endpoint && answer.statusCode === 200) seen.body = value;
      // Some token endpoints put the standard error code into an object.
      if (answer.statusCode >= 400 && isObject(value) && isObject(value.error) && typeof value.error.code === "string") text = JSON.stringify({ error: value.error.code });
      const type = answer.headers["content-type"];
      return new Response(answer.statusCode === 204 || answer.statusCode === 304 ? null : text, { status: answer.statusCode, headers: typeof type === "string" ? { "content-type": type } : {} });
    };
    return {
      ...(limit ? { signal: limit } : {}),
      [oauth.customFetch]: send as never,
      // Egress decides: plain HTTP needs an entry in TING_PRIVATE_UPSTREAMS.
      [oauth.allowInsecureRequests]: server.issuer.startsWith("http:"),
    };
  }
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

/** It goes into a header later. */
function printable(token: string): string {
  if (!/^[\x21-\x7e]{1,16384}$/.test(token)) throw unexpected();
  return token;
}

function endOf(began: number, seconds: unknown): number {
  const end = typeof seconds === "number" && seconds > 0 ? Math.floor(began + seconds * 1000) : NaN;
  if (!Number.isSafeInteger(end)) throw unexpected();
  return end;
}

/** Never the scope that was asked for: the vendor may have granted less without saying so. */
function grantedScopes(scope: string | undefined, previous: Grant | null): string[] {
  if (scope === undefined && previous) return previous.scopes;
  // The form of RFC 6749, section 3.3.
  if (scope === undefined || !/^[\x21\x23-\x5b\x5d-\x7e]+(?: [\x21\x23-\x5b\x5d-\x7e]+)*$/.test(scope)) throw unexpected();
  return [...new Set(scope.split(" "))];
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
    // An unknown code can be any text. It is kept for the comparison with known ones, in a harmless form.
    const known = Object.hasOwn(REFUSALS, code);
    return new VendorError(known || /^[a-z_]{1,64}$/.test(code) ? code : "vendor_refused", "refused", known ? REFUSALS[code]! : "The vendor refused the request.");
  }
  return unexpected();
}
