import type { AuthorizationServer } from "oauth4webapi";
import type { FlowKind, QuotaItem, VendorInfo } from "../../shared/account-types.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import type { DpopPrivateJwk } from "./dpop.ts";

export type VendorRoute =
  | "chatgpt-plan"
  | "codex"
  | "github-copilot"
  | "claude-oauth"
  | "google-ai-ultra"
  | "google-antigravity"
  | "google-gemini-cli"
  | "xai-grok";

export interface FixedRedirect {
  host: "localhost" | "127.0.0.1";
  port: number;
  path: string;
  fallbackEphemeral?: boolean;
}

/** Provider-specific metadata persisted inside the encrypted account credential blob. */
export interface GrantMeta {
  earliestRefreshAt?: number;
  lastRefreshAt?: number;
  chatgptAccountId?: string;
  chatgptPlanType?: string;
  copilotApiBase?: string;
  claudeAccountUuid?: string;
  claudeOrgUuid?: string;
  claudeDeviceId?: string;
  dpopJwk?: DpopPrivateJwk;
  dpopNonce?: string;
  googleProjectId?: string;
  googleOauthClient?: "unified" | "consumer";
  googlePaidTier?: string;
  xaiTokenEndpoint?: string;
  xaiUserId?: string;
}

export interface VendorAppCredentials {
  clientId: string;
  secret: string | null;
}

export interface VendorGrant {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  scopes: string[];
  meta?: GrantMeta | undefined;
}

export interface VendorIssuedTokens extends VendorGrant {
  subject: string | null;
  identity: string | null;
}

export interface VendorControlResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  json: unknown;
}

export interface VendorControlContext {
  request(input: {
    url: string;
    method?: "GET" | "POST";
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
  }): Promise<VendorControlResponse>;
  refreshWithForm(app: VendorAppCredentials, form: Record<string, string>): Promise<Record<string, unknown>>;
}

export type TokenProtocol =
  | "oauth4webapi"
  | "json-claude"
  | "dpop-google-ultra"
  | "codex-form"
  | "github-copilot"
  | "google-standard"
  | "xai-oidc";

/**
 * A vendor whose account sign-in can be used. Every endpoint is fixed or
 * constrained to the vendor's allowed discovery suffixes; redirects are never followed.
 */
export interface VendorAdapter {
  info: VendorInfo;
  /** Label of the button that begins a sign-in. */
  action: string;
  confirmation: string;
  riskNotice: string | null;
  manageUrl: string | null;
  /** Listed endpoints for this vendor. Discovery is used only when `discovery` is set. */
  server: AuthorizationServer;
  flows: readonly FlowKind[];
  /** What the vendor asks its users to copy, for the paste flow. */
  paste: "url" | "code" | null;
  /** When paste="url", also accept a raw one-time code or code#state. */
  pasteAcceptsCode?: boolean;
  /**
   * "registered": the admin registers an application at the vendor and enters its ID.
   * "issued": the vendor issues an ID for each account while signing in.
   * "public": built-in public client ID (and optional secret); overrideable when allowOverride is true.
   */
  client:
    | { kind: "registered"; secret: boolean }
    | { kind: "issued"; entry: string; parameters: Readonly<Record<string, string>> }
    | { kind: "public"; clientId: string; clientSecret?: string; allowOverride?: boolean };
  /** The vendor accepts only http://127.0.0.1 on the server's own port as redirect URI. */
  loopback: boolean;
  /** Fixed localhost / 127.0.0.1 redirect URI (independent of BasePath / public URL). */
  fixedRedirect?: FixedRedirect | null;
  /** Whether PKCE is enabled (defaults to true). */
  pkce?: boolean;
  /** Random bytes for PKCE code_verifier (defaults to 32). */
  pkceBytes?: number;
  scope: string;
  /** Refresh request scope override (e.g. omitting offline_access or org:create_api_key). */
  refreshScope?: string | null;
  /** Tolerate a refresh response that omits `scope` even when strictRenewal is true. */
  tolerateOmittedRefreshScope?: boolean;
  /** Without all of these the account is of no use. */
  requiredScopes: readonly string[];
  /**
   * Every token answer has to state the granted scope (unless tolerateOmittedRefreshScope)
   * and bring a new refresh token.
   */
  strictRenewal: boolean;
  /** Sent with the authorization and with every standard token request. */
  parameters: Readonly<Record<string, string>>;
  /** Extra query parameters sent only on the authorization URL. */
  authorizeParameters?: Readonly<Record<string, string>>;
  /** Extra query parameters sent only when re-authorizing an existing account. */
  reauthParameters?: Readonly<Record<string, string>>;
  /** Extra form parameters sent on device authorization requests. */
  deviceParameters?: Readonly<Record<string, string>>;
  /** Name of the authorization parameter that identifies this installation. */
  hostParameter: string | null;
  /**
   * true: verify ID token signature and claims via oauth4webapi.
   * "claims": verify ID token claims (iss/aud/exp/nonce/sub) without JWKS fetch.
   * "decode": decode JWT claims for display identity without failing if absent.
   * false: no ID token handling.
   */
  openid: boolean | "claims" | "decode";
  /** Explicitly send an OIDC `nonce` parameter on the authorization URL. Defaults to `openid === true`. */
  sendNonce?: boolean;
  /** Accepted `iss` values for claim-level ID token validation. */
  allowedIssuers?: readonly string[];
  tokenProtocol?: TokenProtocol;
  deviceProtocol?: "rfc8628" | "openai-codex-device";
  /** Optional OIDC discovery endpoint restricted to allowedHostSuffixes. */
  discovery?: { url: string; allowedHostSuffixes: readonly string[] };
  /** Renew access tokens when remaining lifetime drops below this (defaults to 2 minutes). */
  refreshLeadMs?: number;
  /** Proactively refresh tokens older than this based on meta.lastRefreshAt. */
  maxRefreshAgeMs?: number;
  /** Exact URLs or prefixes allowed for control-plane calls in postExchange / postRefresh. */
  extraEndpoints?: readonly string[];
  postExchange?: (ctx: VendorControlContext, tokens: VendorIssuedTokens, app: VendorAppCredentials) => Promise<VendorIssuedTokens>;
  postRefresh?: (ctx: VendorControlContext, tokens: VendorIssuedTokens, previous: VendorGrant, app: VendorAppCredentials) => Promise<VendorIssuedTokens>;
  /** Origins of the page on which a device code is entered. */
  verificationOrigins: readonly string[];
  /** Error codes after which a refresh token is of no use, besides "invalid_grant". */
  endedCodes: readonly string[];
  inference: { format: Protocol; baseUrl: string; route: VendorRoute | null } | null;
  quota: QuotaSource | null;
}

export interface QuotaRequestSpec {
  url?: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
}

export interface QuotaSource {
  /** A documented endpoint that reports quantities and does nothing else. */
  url: string;
  method?: "GET" | "POST";
  /** How long the quantities are good for. */
  freshMs: number;
  /** Optionally customize URL (same origin), method, headers, and body using account access data. */
  buildRequest?: (access: { token: string; refreshToken: string | null; meta?: GrantMeta | undefined }) => QuotaRequestSpec;
  /** Takes over what is documented and throws for anything unexpected. */
  parse(body: Record<string, unknown>): QuotaItem[];
}
