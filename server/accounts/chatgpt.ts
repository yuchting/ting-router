import type { VendorAdapter } from "./vendor.ts";

/**
 * NOT PART OF THE RELEASE. No file of the server imports this; tests pass it to
 * the server factory with the addresses of a synthetic vendor.
 *
 * It follows OpenAI's documentation of "Sign in with ChatGPT" with plan usage
 * for open-source apps, and was never used with a real account. Its presence is
 * no approval: docs/accounts.md lists what is missing before it could be used.
 * No identity of another application is used, and no endpoint of ChatGPT itself.
 */
export function chatgpt({ issuer, api }: { issuer: string; api: string }): VendorAdapter {
  return {
    info: {
      id: "chatgpt",
      name: "ChatGPT",
      summary: "Dormant adapter for tests. No release offers it.",
      capabilities: [{ area: "Quota", state: "unavailable", detail: "OpenAI documents no way for an application to read the limits of a plan." }],
      alternative: "An API key from the OpenAI Platform.",
      sources: [],
    },
    action: "Continue with ChatGPT",
    confirmation: "This is my own ChatGPT account, and I run this server for my own use. Requests with its models use my plan or credits.",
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
    flows: ["callback"],
    paste: null,
    client: { kind: "issued", entry: "dynamic_agent_client", parameters: { agent_name_hint: "ting-router" } },
    loopback: true,
    scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
    requiredScopes: ["offline_access", "resource.invoke", "chatgpt.tokens.use.direct"],
    strictRenewal: true,
    parameters: { resource: "https://api.openai.com/v1" },
    hostParameter: "ext_agent_host_id",
    openid: true,
    verificationOrigins: [],
    endedCodes: ["invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"],
    inference: { format: "openai-responses", baseUrl: api, route: "chatgpt-plan" },
    quota: null,
  };
}
