import { randomUUID } from "node:crypto";
import type { VendorHeaderEntry } from "../../shared/account-types.ts";
import { pickTrustedCopilotBase, type Grant } from "../accounts/oauth-client.ts";
import type { VendorAdapter } from "../accounts/vendor.ts";
import type { VendorHeaderConfig } from "../outbound-headers.ts";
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

/** Static built-in headers for each OAuth vendor, shown in the console and customizable per vendor. */
export function defaultVendorHeaders(vendorId: string): VendorHeaderEntry[] {
  switch (vendorId) {
    case "codex":
      return [
        { name: "originator", value: "codex_cli_rs" },
        { name: "User-Agent", value: `codex_cli_rs/${CODEX_CLIENT_VERSION}` },
        { name: "version", value: CODEX_CLIENT_VERSION },
      ];
    case "github-copilot":
      return [
        { name: "User-Agent", value: "copilot/1.0.117 (linux v24.22.3) term/unknown client/github/cli" },
        { name: "editor-version", value: "copilot-cli/1.0.117" },
        { name: "copilot-integration-id", value: "copilot-developer-cli" },
        { name: "x-github-api-version", value: "2026-08-01" },
        { name: "openai-intent", value: "conversation-agent" },
        { name: "x-initiator", value: "user" },
      ];
    case "claude":
      return [
        { name: "User-Agent", value: `claude-cli/${CLAUDE_CLI_VERSION} (external, cli)` },
        { name: "anthropic-version", value: "2023-06-01" },
        { name: "anthropic-dangerous-direct-browser-access", value: "true" },
        { name: "anthropic-beta", value: CLAUDE_BASE_BETAS },
        { name: "x-app", value: "cli" },
        { name: "x-stainless-lang", value: "js" },
        { name: "x-stainless-runtime", value: "node" },
        { name: "x-stainless-runtime-version", value: "v26.12.1" },
        { name: "x-stainless-package-version", value: "0.128.0" },
        { name: "x-stainless-retry-count", value: "0" },
        { name: "x-stainless-timeout", value: "600" },
        { name: "x-stainless-arch", value: "arm64" },
        { name: "x-stainless-os", value: "MacOS" },
      ];
    case "google-ai-ultra":
      return [
        { name: "User-Agent", value: GOOGLE_ULTRA_UA },
        { name: "api-revision", value: "2026-05-20" },
      ];
    case "google-antigravity":
      return [{ name: "User-Agent", value: ANTIGRAVITY_UA }];
    case "xai":
      return [
        { name: "User-Agent", value: `xai-grok-workspace/${GROK_CLI_VERSION}` },
        { name: "x-xai-token-auth", value: "xai-grok-cli" },
        { name: "x-grok-client-identifier", value: "grok-shell" },
        { name: "x-grok-client-version", value: GROK_CLI_VERSION },
        { name: "x-authenticateresponse", value: "authenticate-response" },
      ];
    default:
      return [];
  }
}

/** Applies a vendor header diff (deleted names + overrides) to the runtime request headers. */
export function applyVendorHeaderConfig(defaults: Record<string, string>, config: VendorHeaderConfig | null): Record<string, string> {
  if (!config) return { ...defaults };
  const deleted = new Set(config.deleted.map((name) => name.toLowerCase()));
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(defaults)) {
    if (!deleted.has(name.toLowerCase())) result[name] = value;
  }
  for (const [rawName, value] of Object.entries(config.overrides)) {
    const lower = rawName.toLowerCase();
    for (const existing of Object.keys(result)) {
      if (existing.toLowerCase() === lower) delete result[existing];
    }
    result[lower] = value;
  }
  return result;
}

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
