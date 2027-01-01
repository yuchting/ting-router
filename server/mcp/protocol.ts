import { deepFreeze, isObject, type JsonObject } from "../inference/json.ts";

/**
 * Official MCP protocol revisions supported on the stateless POST /mcp endpoint:
 * - 2026-07-28: https://modelcontextprotocol.io/specification/2026-07-28
 *   (stateless core, no `initialize` handshake, `server/discover`, `resultType: "complete"`,
 *   `MCP-Protocol-Version` header + `_meta["io.modelcontextprotocol/protocolVersion"]`,
 *   `-32022` UnsupportedProtocolVersionError)
 * - 2025-11-25: https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle
 * - 2025-11-25 transports: https://modelcontextprotocol.io/specification/2025-11-25/basic/transports
 * - Legacy compatible revisions: 2025-06-18, 2025-03-26
 */
export const MODERN_MCP_VERSION = "2026-07-28";
export const LEGACY_DEFAULT_VERSION = "2025-11-25";
export const SUPPORTED_MCP_VERSIONS = [MODERN_MCP_VERSION, "2025-11-25", "2025-06-18", "2025-03-26"] as const;
export const LEGACY_MCP_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
export const PROTOCOL_VERSION_META_KEY = "io.modelcontextprotocol/protocolVersion";
export const SERVER_INFO_META_KEY = "io.modelcontextprotocol/serverInfo";

const SUPPORTED_SET: ReadonlySet<string> = new Set(SUPPORTED_MCP_VERSIONS);
const LEGACY_SET: ReadonlySet<string> = new Set(LEGACY_MCP_VERSIONS);

export const MCP_SERVER_INFO = Object.freeze({
  name: "ting-router-mcp",
  version: "0.1.0",
});

export interface McpToolDefinition {
  readonly name: "ting_router_retrieve_context" | "ting_router_read_skill";
  readonly description: string;
  readonly inputSchema: JsonObject;
  readonly annotations: {
    readonly readOnlyHint: true;
    readonly destructiveHint: false;
    readonly idempotentHint: true;
    readonly openWorldHint: false;
  };
}

/**
 * Permanently fixed 2-tool surface. Never varies by Combo, Profile, or Revision
 * so downstream tool schemas never churn Prompt Cache.
 */
export const MCP_TOOLS: readonly McpToolDefinition[] = deepFreeze([
  {
    name: "ting_router_retrieve_context",
    description: "Retrieve original uncompressed tool output captured during Headroom CCR compression.",
    inputSchema: {
      type: "object",
      properties: {
        hash: { type: "string", description: "CCR marker hash identifier." },
        query: { type: "string", description: "Optional substring filter." },
        offset: { type: "integer", minimum: 0, description: "Optional byte offset." },
        limit: { type: "integer", minimum: 1, maximum: 32768, description: "Optional maximum bytes to return." },
      },
      required: ["hash"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "ting_router_read_skill",
    description: "Read an immutable recallable skill snapshot (SKILL.md or an allowlisted read-only file) enabled for this API key.",
    inputSchema: {
      type: "object",
      properties: {
        skill: { type: "string", description: "Skill short name (slug)." },
        version: { type: "integer", minimum: 1, description: "Pinned skill version number." },
        path: { type: "string", description: "Optional relative file path from files_manifest (defaults to SKILL.md)." },
      },
      required: ["skill"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
]);

export const HEADER_MISMATCH_CODE = -32020;
export const UNSUPPORTED_VERSION_CODE = -32022;

const BASE64_PREFIX = "=?base64?";
const BASE64_SUFFIX = "?=";
const RFC4648_BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const HEADER_SAFE_ASCII = /^[\t\x20-\x7e]*$/;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export type HeaderDecodeResult =
  | { ok: true; value: string }
  | { ok: false; message: string };

/**
 * Decodes a 2026-07-28 Streamable HTTP mirrored header value (`Mcp-Name` or `Mcp-Param-*`).
 * Accepts either plain RFC 9110 header-safe ASCII (0x09, 0x20-0x7E) or the exact lowercase
 * `=?base64?<RFC 4648 standard base64 of UTF-8>?=` sentinel encoding.
 */
export function decodeMcpHeaderValue(raw: string): HeaderDecodeResult {
  if (raw.startsWith(BASE64_PREFIX) && raw.endsWith(BASE64_SUFFIX)) {
    const encoded = raw.slice(BASE64_PREFIX.length, raw.length - BASE64_SUFFIX.length);
    if (encoded.length % 4 !== 0 || !RFC4648_BASE64.test(encoded)) {
      return { ok: false, message: "Malformed base64 encoding in MCP header." };
    }
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.toString("base64") !== encoded) {
      return { ok: false, message: "Non-canonical base64 encoding in MCP header." };
    }
    try {
      return { ok: true, value: utf8Decoder.decode(bytes) };
    } catch {
      return { ok: false, message: "Invalid UTF-8 in base64-encoded MCP header." };
    }
  }
  if (!HEADER_SAFE_ASCII.test(raw)) {
    return { ok: false, message: "Invalid characters in MCP header." };
  }
  return { ok: true, value: raw };
}

export type VersionResolution =
  | { ok: true; version: string; modern: boolean }
  | { ok: false; code: -32602 | -32020 | -32022; message: string; data?: Record<string, unknown> };

export function negotiateInitializeVersion(requested: unknown): string {
  if (typeof requested === "string" && LEGACY_SET.has(requested)) return requested;
  return LEGACY_DEFAULT_VERSION;
}

/**
 * Resolves the effective MCP protocol version and era (`modern`: `2026-07-28`, `legacy`: older).
 *
 * Era classification:
 * - Modern (`2026-07-28`) if `MCP-Protocol-Version` is `"2026-07-28"`, or
 *   `params._meta["io.modelcontextprotocol/protocolVersion"]` is `"2026-07-28"`, or
 *   `method === "server/discover"`, or a 2026-only routing header (`Mcp-Method` / `Mcp-Name`)
 *   is present without a supported legacy `MCP-Protocol-Version`.
 * - Legacy otherwise (supported legacy `MCP-Protocol-Version`, or omitted version/routing
 *   headers on non-`server/discover` methods).
 */
export function resolveRequestVersion(
  headerVersion: string | undefined,
  params: JsonObject | undefined,
  method?: string,
  hasModernHeader = false,
): VersionResolution {
  const meta = params && isObject(params._meta) ? params._meta : undefined;
  const rawMetaVersion = meta?.[PROTOCOL_VERSION_META_KEY];
  if (rawMetaVersion !== undefined && typeof rawMetaVersion !== "string") {
    return { ok: false, code: -32602, message: `Invalid ${PROTOCOL_VERSION_META_KEY} metadata.` };
  }
  const metaVersion = rawMetaVersion as string | undefined;
  if (headerVersion !== undefined && metaVersion !== undefined && headerVersion !== metaVersion) {
    return { ok: false, code: HEADER_MISMATCH_CODE, message: "MCP-Protocol-Version header does not match params._meta protocol version." };
  }
  const effective = headerVersion ?? metaVersion;
  if (effective !== undefined && !SUPPORTED_SET.has(effective)) {
    return {
      ok: false,
      code: UNSUPPORTED_VERSION_CODE,
      message: "Unsupported protocol version",
      data: { supported: [...SUPPORTED_MCP_VERSIONS], requested: effective },
    };
  }
  const modern = effective === MODERN_MCP_VERSION
    || method === "server/discover"
    || (hasModernHeader && (effective === undefined || !LEGACY_SET.has(effective)));
  if (modern && headerVersion === undefined) {
    return { ok: false, code: HEADER_MISMATCH_CODE, message: "Missing required MCP-Protocol-Version header for 2026-07-28 request." };
  }
  if (effective === undefined) {
    return { ok: true, version: LEGACY_DEFAULT_VERSION, modern: false };
  }
  return { ok: true, version: effective, modern: effective === MODERN_MCP_VERSION };
}

export function buildDiscoverResult(): Record<string, unknown> {
  return {
    resultType: "complete",
    supportedVersions: [...SUPPORTED_MCP_VERSIONS],
    capabilities: { tools: {} },
    _meta: { [SERVER_INFO_META_KEY]: MCP_SERVER_INFO },
    ttlMs: 3_600_000,
    cacheScope: "public",
  };
}

export function buildInitializeResult(protocolVersion: string): Record<string, unknown> {
  return {
    protocolVersion,
    capabilities: { tools: {} },
    serverInfo: MCP_SERVER_INFO,
  };
}

export function buildToolsListResult(modern: boolean): Record<string, unknown> {
  if (modern) {
    return {
      resultType: "complete",
      tools: MCP_TOOLS,
      ttlMs: 3_600_000,
      cacheScope: "public",
    };
  }
  return { tools: MCP_TOOLS };
}

export function buildToolCallResult(
  modern: boolean,
  isError: boolean,
  text: string,
  structuredContent: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...(modern ? { resultType: "complete" } : {}),
    content: [{ type: "text", text }],
    structuredContent,
    isError,
  };
}

export function jsonRpcResult(id: string | number, result: Record<string, unknown>): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

export function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: Record<string, unknown>,
): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } };
}
