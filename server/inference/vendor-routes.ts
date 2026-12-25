import { randomUUID } from "node:crypto";
import { pickTrustedCopilotBase, type Grant } from "../accounts/oauth-client.ts";
import type { VendorAdapter } from "../accounts/vendor.ts";
import { CLAUDE_CLI_VERSION } from "./claude-oauth.ts";
import { isObject, type JsonObject } from "./json.ts";

export interface VendorRequestProfile {
  baseUrl: string;
  vendorHeaders?: Record<string, string>;
  bearerAuth?: boolean;
}

export const CODEX_CLIENT_VERSION = "0.177.1";
export const GROK_CLI_VERSION = "1.0.46";
export const ANTIGRAVITY_UA = "antigravity/hub/2.40.0 (aidev_client; os_type=darwin; arch=arm64; cl=1042482837)";
export const GOOGLE_ULTRA_UA = "opencode/2.5.1";

const CLAUDE_BASE_BETAS = [
  "claude-code-20250219",
  "oauth-2025-04-20",
  "interleaved-thinking-2025-05-14",
  "context-management-2025-06-27",
  "extended-cache-ttl-2025-04-11",
].join(",");

/** Builds the fixed/validated upstream base URL and vendor-required headers for an account target. */
export function vendorRequestProfile(vendor: VendorAdapter, grant: Grant): VendorRequestProfile {
  const defaultBase = vendor.inference!.baseUrl;
  const route = vendor.inference!.route;
  const meta = grant.meta;

  switch (route) {
    case "codex":
      return {
        baseUrl: defaultBase,
        bearerAuth: true,
        vendorHeaders: {
          "user-agent": `codex_cli_rs/${CODEX_CLIENT_VERSION}`,
          originator: "codex_cli_rs",
          version: CODEX_CLIENT_VERSION,
          ...(meta?.chatgptAccountId ? { "chatgpt-account-id": meta.chatgptAccountId } : {}),
        },
      };
    case "github-copilot": {
      const trustedBase = pickTrustedCopilotBase(meta?.copilotApiBase, grant.accessToken, defaultBase);
      return {
        baseUrl: trustedBase,
        bearerAuth: true,
        vendorHeaders: {
          "user-agent": "copilot/1.0.117 (linux v24.22.3) term/unknown client/github/cli",
          "editor-version": "copilot-cli/1.0.117",
          "copilot-integration-id": "copilot-developer-cli",
          "x-github-api-version": "2026-08-01",
          "openai-intent": "conversation-agent",
          "x-initiator": "user",
          "x-request-id": randomUUID(),
        },
      };
    }
    case "claude-oauth":
      return {
        baseUrl: defaultBase,
        bearerAuth: true,
        vendorHeaders: {
          "user-agent": `claude-cli/${CLAUDE_CLI_VERSION} (external, cli)`,
          "anthropic-version": "2023-06-01",
          "anthropic-dangerous-direct-browser-access": "true",
          "anthropic-beta": CLAUDE_BASE_BETAS,
          "x-app": "cli",
          "x-stainless-lang": "js",
          "x-stainless-runtime": "node",
          "x-stainless-runtime-version": "v26.12.1",
          "x-stainless-package-version": "0.128.0",
          "x-stainless-retry-count": "0",
          "x-stainless-timeout": "600",
          "x-stainless-arch": "arm64",
          "x-stainless-os": "MacOS",
        },
      };
    case "google-ai-ultra":
      // Billing fence: only Bearer access token + client UA; never DPoP, x-goog-api-key, or x-goog-user-project.
      return {
        baseUrl: defaultBase,
        bearerAuth: true,
        vendorHeaders: {
          "user-agent": GOOGLE_ULTRA_UA,
          "api-revision": "2026-05-20",
        },
      };
    case "google-antigravity":
      return {
        baseUrl: defaultBase,
        bearerAuth: true,
        vendorHeaders: {
          "user-agent": ANTIGRAVITY_UA,
          ...(meta?.googleOauthClient === "unified" ? { "x-aicode-account-track": "consumer" } : {}),
        },
      };
    case "google-gemini-cli":
      return {
        baseUrl: defaultBase,
        bearerAuth: true,
        vendorHeaders: {
          "user-agent": "GeminiCLI/0.34.0 (linux; x64; terminal)",
          "x-goog-api-client": "google-genai-sdk/1.41.0 gl-node/v22.19.0",
        },
      };
    case "xai-grok":
      return {
        baseUrl: defaultBase,
        bearerAuth: true,
        vendorHeaders: {
          "user-agent": `xai-grok-workspace/${GROK_CLI_VERSION}`,
          "x-xai-token-auth": "xai-grok-cli",
          "x-grok-client-identifier": "grok-shell",
          "x-grok-client-version": GROK_CLI_VERSION,
          "x-authenticateresponse": "authenticate-response",
        },
      };
    default:
      return { baseUrl: defaultBase };
  }
}

const CODEX_STRIP = new Set(["previous_response_id", "prompt_cache_retention", "safety_identifier", "max_output_tokens", "generate"]);

/** Normalizes an OpenAI Responses body for chatgpt.com/backend-api/codex/responses. */
export function codexBody(body: JsonObject): JsonObject {
  const result: JsonObject = { ...body };
  for (const key of CODEX_STRIP) delete result[key];
  result.store = false;
  result.stream = true;
  if (typeof result.instructions !== "string") result.instructions = "";
  const input = result.input;
  if (typeof input === "string") {
    result.input = [{ type: "message", role: "user", content: input }];
  } else if (Array.isArray(input)) {
    result.input = input.map((item) =>
      isObject(item) && item.role === "system" && (item.type ?? "message") === "message" ? { ...item, role: "developer" } : item,
    );
  }
  return result;
}

const XAI_STRIP = new Set(["previous_response_id", "prompt_cache_retention", "safety_identifier", "stream_options", "stop"]);

/** Normalizes an OpenAI Responses body for cli-chat-proxy.grok.com/v1/responses. */
export function xaiGrokBody(body: JsonObject): JsonObject {
  const result: JsonObject = { ...body };
  for (const key of XAI_STRIP) delete result[key];
  result.store = false;
  result.stream = true;
  return result;
}
