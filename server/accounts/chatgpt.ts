import type { FlowKind, VendorInfo } from "../../shared/account-types.ts";
import type { FixedRedirect, VendorAdapter } from "./vendor.ts";

export interface ChatgptAdapterOptions {
  issuer: string;
  api: string;
  info?: VendorInfo;
  confirmation?: string;
  flows?: readonly FlowKind[];
  paste?: "url" | "code" | null;
  loopback?: boolean;
  fixedRedirect?: FixedRedirect | null;
  tolerateOmittedRefreshScope?: boolean;
  refreshLeadMs?: number;
  agentNameHint?: string;
  hostParameter?: string | null;
}

/**
 * OpenAI "Sign in with ChatGPT" (SIWC) plan-usage adapter.
 * Defaults preserve the synthetic test configuration (local /oauth-callback);
 * chatgptSiwc() in providers.ts configures the fixed localhost redirect + paste flow.
 */
export function chatgpt({
  issuer,
  api,
  info,
  confirmation,
  flows = ["callback"],
  paste = null,
  loopback = true,
  fixedRedirect = null,
  tolerateOmittedRefreshScope = false,
  refreshLeadMs,
  agentNameHint = "ting-router",
  hostParameter = "ext_agent_host_id",
}: ChatgptAdapterOptions): VendorAdapter {
  return {
    info: info ?? {
      id: "chatgpt",
      name: "ChatGPT",
      summary: "Sign in with ChatGPT plan usage (SIWC).",
      capabilities: [{ area: "Quota", state: "unavailable", detail: "OpenAI documents no way for an application to read the limits of a plan." }],
      alternative: "An API key from the OpenAI Platform.",
      sources: [],
    },
    action: "Continue with ChatGPT",
    confirmation: confirmation ?? "This is my own ChatGPT account, and I run this server for my own use. Requests with its models use my plan or credits.",
    riskNotice: null,
    manageUrl: "https://chatgpt.com/settings/usage",
    server: {
      issuer,
      authorization_endpoint: `${issuer}/api/accounts/authorize`,
      token_endpoint: `${issuer}/api/accounts/oauth/token`,
      revocation_endpoint: `${issuer}/api/accounts/oauth/revoke`,
      jwks_uri: `${issuer}/.well-known/jwks.json`,
      id_token_signing_alg_values_supported: ["RS256"],
    },
    flows,
    paste,
    client: { kind: "issued", entry: "dynamic_agent_client", parameters: { agent_name_hint: agentNameHint } },
    loopback,
    fixedRedirect,
    scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
    requiredScopes: ["offline_access", "resource.invoke", "chatgpt.tokens.use.direct"],
    strictRenewal: true,
    tolerateOmittedRefreshScope,
    parameters: { resource: "https://api.openai.com/v1" },
    hostParameter,
    openid: true,
    sendNonce: true,
    ...(refreshLeadMs === undefined ? {} : { refreshLeadMs }),
    verificationOrigins: [],
    endedCodes: ["invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"],
    inference: { format: "openai-responses", baseUrl: api, route: "chatgpt-plan" },
    quota: null,
  };
}
