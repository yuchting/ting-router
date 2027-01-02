import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import type { ApiKeys } from "../api-keys.ts";
import { BODY_COST, type WorkBudget } from "../inference/budget.ts";
import { countValues, isObject, JSON_LIMITS, type JsonObject } from "../inference/json.ts";
import { AttemptLimiter } from "../rate-limit.ts";
import type { PackSource } from "../rule-contract.ts";
import type { Transport } from "../transport.ts";
import type { RequestContext } from "../http-boundary.ts";
import { NotFoundContextBackend, type RetrieveContextBackend } from "./context.ts";
import {
  buildDiscoverResult,
  buildInitializeResult,
  buildToolCallResult,
  buildToolsListResult,
  decodeMcpHeaderValue,
  HEADER_MISMATCH_CODE,
  jsonRpcError,
  jsonRpcResult,
  negotiateInitializeVersion,
  resolveRequestVersion,
} from "./protocol.ts";
import { MemoryLimitError, readAuthorizedSkill } from "./skills.ts";

export interface McpLimits {
  maxRequestBytes: number;
  maxActive: number;
  retrieveMaxLimit: number;
}

export const DEFAULT_MCP_LIMITS: McpLimits = {
  maxRequestBytes: 64 * 1024,
  maxActive: 64,
  retrieveMaxLimit: 32 * 1024,
};

const AUTH_RATE_LIMIT = { perClient: 20, overall: 120, refillMs: 10_000, maxClients: 1_000 };

export interface McpServerOptions {
  db: DatabaseSync;
  keys: ApiKeys;
  packs: PackSource;
  work: WorkBudget;
  contextBackend?: RetrieveContextBackend | undefined;
  limits?: Partial<McpLimits> | undefined;
}

/**
 * Stateless Streamable HTTP MCP handler mounted at `<PublicUrl>/mcp`.
 * Serves both 2026-07-28 (handshake-free) and legacy (initialize handshake) clients
 * with zero server-side session state.
 */
export function createMcpHandler({
  db,
  keys,
  packs,
  work,
  contextBackend = new NotFoundContextBackend(),
  limits: overrides = {},
}: McpServerOptions) {
  const limits = { ...DEFAULT_MCP_LIMITS, ...overrides };
  const authLimiter = new AttemptLimiter(AUTH_RATE_LIMIT);
  let active = 0;

  return async ({ req, res, search }: RequestContext, transport: Transport): Promise<void> => {
    res.setHeader("X-Accel-Buffering", "no");

    if (!transport.trusted) {
      return sendHttpError(res, 403, "insecure_transport", "This port is for a TLS proxy only.");
    }
    if (!isOriginAllowed(req, transport.origins)) {
      return sendHttpError(res, 403, "origin_rejected", "Origin is not allowed.");
    }
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      return sendHttpError(res, 405, "method_not_allowed", "Use POST for MCP Streamable HTTP requests.");
    }
    if (search !== "") {
      return sendHttpError(res, 400, "invalid_request", "Query parameters are not supported on /mcp.");
    }
    if (!acceptsJson(req.headers.accept)) {
      return sendHttpError(res, 406, "not_acceptable", "Accept must allow application/json.");
    }
    const contentType = req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
    const encoding = req.headers["content-encoding"];
    if (contentType !== "application/json" || (encoding !== undefined && encoding !== "identity")) {
      return sendHttpError(res, 415, "unsupported_media_type", "Send uncompressed application/json.");
    }

    const clientIp = req.socket.remoteAddress ?? "unknown";
    const key = authenticateBearer(keys, req);
    if (!key) {
      const wait = authLimiter.take(clientIp);
      if (wait > 0) {
        res.setHeader("Retry-After", String(Math.max(1, Math.ceil(wait / 1000))));
        return sendHttpError(res, 429, "too_many_attempts", "Too many failed authentication attempts.");
      }
      res.setHeader("WWW-Authenticate", 'Bearer realm="ting-router-mcp"');
      return sendHttpError(res, 401, "invalid_api_key", "Provide a valid Authorization: Bearer API key.");
    }
    authLimiter.reset(clientIp);

    if (active >= limits.maxActive) {
      res.setHeader("Retry-After", "1");
      return sendHttpError(res, 503, "server_busy", "Too many MCP requests in progress.");
    }
    active += 1;

    const canceled = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) canceled.abort();
    });
    const reqReservation = work.reservation();
    const outReservation = work.reservation();
    try {
      const raw = await readBoundedBody(req, limits.maxRequestBytes, (size) => {
        if (!reqReservation.hold(size * BODY_COST)) throw new BusyError();
      });
      // Re-verify the Bearer key in case it was disabled/revoked while the body arrived.
      const activeKey = authenticateBearer(keys, req);
      if (!activeKey) {
        res.setHeader("WWW-Authenticate", 'Bearer realm="ting-router-mcp"');
        return sendHttpError(res, 401, "invalid_api_key", "Provide a valid Authorization: Bearer API key.");
      }

      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        return sendJsonRpc(res, 400, jsonRpcError(null, -32700, "Parse error"));
      }
      if (countValues(raw, JSON_LIMITS) === null) {
        return sendJsonRpc(res, 400, jsonRpcError(null, -32600, "Invalid Request: JSON structure exceeds limits."));
      }
      if (!isObject(body) || body.jsonrpc !== "2.0") {
        return sendJsonRpc(res, 400, jsonRpcError(null, -32600, "Invalid Request"));
      }

      const id = body.id;
      const hasId = id !== undefined;
      if (hasId && (typeof id !== "string" && typeof id !== "number" && id !== null)) {
        return sendJsonRpc(res, 400, jsonRpcError(null, -32600, "Invalid Request"));
      }
      const method = body.method;
      if (method === undefined) {
        // Client JSON-RPC response (no method) -> acknowledge with 202.
        if (hasId && ("result" in body || "error" in body)) {
          res.writeHead(202).end();
          return;
        }
        return sendJsonRpc(res, 400, jsonRpcError(id ?? null, -32600, "Invalid Request"));
      }
      if (typeof method !== "string") {
        return sendJsonRpc(res, 400, jsonRpcError(id ?? null, -32600, "Invalid Request"));
      }

      const params = body.params === undefined ? undefined : isObject(body.params) ? body.params : null;
      if (params === null) {
        return sendJsonRpc(res, 400, jsonRpcError(id ?? null, -32602, "Invalid params: expected object."));
      }

      // Header-based routing metadata checks (2026-07-28 Streamable HTTP spec).
      const headerMethod = singleHeader(req, "mcp-method");
      if (headerMethod === "duplicate") {
        return sendJsonRpc(res, 400, jsonRpcError(id ?? null, HEADER_MISMATCH_CODE, "Duplicate Mcp-Method header."));
      }
      const headerName = singleHeader(req, "mcp-name");
      if (headerName === "duplicate") {
        return sendJsonRpc(res, 400, jsonRpcError(id ?? null, HEADER_MISMATCH_CODE, "Duplicate Mcp-Name header."));
      }
      const headerVersion = singleHeader(req, "mcp-protocol-version");
      if (headerVersion === "duplicate") {
        return sendJsonRpc(res, 400, jsonRpcError(id ?? null, HEADER_MISMATCH_CODE, "Duplicate MCP-Protocol-Version header."));
      }

      const isRequest = hasId && id !== null;
      const version = resolveRequestVersion(headerVersion, params, method, headerMethod !== undefined || headerName !== undefined);
      if (!version.ok) {
        return sendJsonRpc(res, 400, jsonRpcError(id ?? null, version.code, version.message, version.data));
      }

      if (headerMethod !== undefined) {
        if (!/^[\x21-\x7e]+$/.test(headerMethod) || headerMethod !== method) {
          return sendJsonRpc(res, 400, jsonRpcError(id ?? null, HEADER_MISMATCH_CODE, "Mcp-Method header does not match JSON-RPC method."));
        }
      } else if (version.modern && isRequest) {
        return sendJsonRpc(res, 400, jsonRpcError(id ?? null, HEADER_MISMATCH_CODE, "Missing required Mcp-Method header for 2026-07-28 request."));
      }

      const targetName = method === "tools/call" || method === "prompts/get"
        ? params?.name
        : method === "resources/read"
          ? params?.uri
          : undefined;
      const requiresMcpName = method === "tools/call" || method === "prompts/get" || method === "resources/read";
      if (headerName !== undefined) {
        const decoded = decodeMcpHeaderValue(headerName);
        if (!decoded.ok) {
          return sendJsonRpc(res, 400, jsonRpcError(id ?? null, HEADER_MISMATCH_CODE, decoded.message));
        }
        if (requiresMcpName && (typeof targetName !== "string" || targetName !== decoded.value)) {
          return sendJsonRpc(res, 400, jsonRpcError(id ?? null, HEADER_MISMATCH_CODE, "Mcp-Name header does not match request target."));
        }
      } else if (version.modern && isRequest && requiresMcpName) {
        return sendJsonRpc(res, 400, jsonRpcError(id ?? null, HEADER_MISMATCH_CODE, "Missing required Mcp-Name header for 2026-07-28 request."));
      }

      // Notifications have no id and receive 202 Accepted with an empty body.
      if (!isRequest) {
        res.writeHead(202).end();
        return;
      }

      let result: Record<string, unknown>;
      switch (method) {
        case "initialize": {
          const negotiated = negotiateInitializeVersion(params?.protocolVersion);
          result = buildInitializeResult(negotiated);
          break;
        }
        case "server/discover": {
          result = buildDiscoverResult();
          break;
        }
        case "ping": {
          result = version.modern ? { resultType: "complete" } : {};
          break;
        }
        case "tools/list": {
          result = buildToolsListResult(version.modern);
          break;
        }
        case "tools/call": {
          result = await handleToolCall(db, packs, contextBackend, activeKey.id, params ?? {}, version.modern, limits.retrieveMaxLimit, (bytes) => outReservation.hold(bytes), canceled.signal);
          break;
        }
        default: {
          return sendJsonRpc(res, version.modern ? 404 : 200, jsonRpcError(id, -32601, "Method not found"));
        }
      }

      const payload = JSON.stringify(jsonRpcResult(id, result));
      if (!outReservation.hold(Buffer.byteLength(payload) * 2)) {
        res.setHeader("Retry-After", "1");
        return sendHttpError(res, 503, "server_busy", "Too many MCP requests in progress.");
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }).end(payload);
    } catch (error) {
      if (error instanceof TooLargeError) {
        if (!req.complete) res.setHeader("Connection", "close");
        return sendHttpError(res, 413, "request_too_large", `Request body exceeds ${limits.maxRequestBytes} bytes.`);
      }
      if (error instanceof BusyError || error instanceof MemoryLimitError) {
        res.setHeader("Retry-After", "1");
        return sendHttpError(res, 503, "server_busy", "Too many MCP requests in progress.");
      }
      throw error;
    } finally {
      active -= 1;
      outReservation.release();
      reqReservation.release();
    }
  };
}

async function handleToolCall(
  db: DatabaseSync,
  packs: PackSource,
  contextBackend: RetrieveContextBackend,
  keyId: string,
  params: JsonObject,
  modern: boolean,
  retrieveMaxLimit: number,
  reserve: (bytes: number) => boolean,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const { name, arguments: rawArgs } = params;
  if (typeof name !== "string") {
    return buildToolCallResult(modern, true, "Tool name must be a string.", { ok: false, error: "invalid_arguments" });
  }
  const args = rawArgs === undefined ? {} : isObject(rawArgs) ? rawArgs : null;
  if (args === null) {
    return buildToolCallResult(modern, true, "Tool arguments must be an object.", { ok: false, error: "invalid_arguments" });
  }

  if (name === "ting_router_read_skill") {
    const outcome = readAuthorizedSkill(db, packs, keyId, args, reserve);
    if (!outcome.ok) {
      return buildToolCallResult(modern, true, outcome.message, { ok: false, error: outcome.error });
    }
    return buildToolCallResult(modern, false, outcome.content, {
      ok: true,
      skill: outcome.skill,
      version: outcome.version,
      path: outcome.path,
      sha256: outcome.sha256,
      content: outcome.content,
    });
  }

  if (name === "ting_router_retrieve_context") {
    const { hash, query, offset, limit, ...rest } = args;
    if (
      Object.keys(rest).length > 0 ||
      typeof hash !== "string" ||
      hash.length === 0 ||
      hash.length > 256 ||
      (query !== undefined && (typeof query !== "string" || query.length > 1_024)) ||
      (offset !== undefined && (!Number.isSafeInteger(offset) || Number(offset) < 0)) ||
      (limit !== undefined && (!Number.isSafeInteger(limit) || Number(limit) < 1 || Number(limit) > retrieveMaxLimit))
    ) {
      return buildToolCallResult(modern, true, "Invalid arguments for ting_router_retrieve_context.", { ok: false, error: "invalid_arguments" });
    }
    const found = await contextBackend.retrieve(keyId, {
      hash,
      query: query as string | undefined,
      offset: offset as number | undefined,
      limit: limit as number | undefined,
    }, signal);
    if (!found.found) {
      return buildToolCallResult(modern, true, "Context entry not found.", { ok: false, error: "not_found" });
    }
    if (!reserve(Buffer.byteLength(found.text) * 2 + 512)) throw new MemoryLimitError();
    return buildToolCallResult(modern, false, found.text, {
      ok: true,
      text: found.text,
      totalBytes: found.totalBytes,
      offset: found.offset,
      truncated: found.truncated,
    });
  }

  return buildToolCallResult(modern, true, "Unknown tool.", { ok: false, error: "unknown_tool" });
}

class TooLargeError extends Error {}
class BusyError extends Error {}

function isOriginAllowed(req: IncomingMessage, allowedOrigins: readonly string[]): boolean {
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin" && site !== "none") return false;
  const origins = req.headersDistinct.origin;
  if (!origins || origins.length === 0) return true;
  if (origins.length > 1) return false;
  return allowedOrigins.includes(origins[0]!);
}

function acceptsJson(accept: string | undefined): boolean {
  if (accept === undefined || accept.trim() === "") return true;
  return accept.split(",").some((part) => {
    const [media, ...params] = part.trim().toLowerCase().split(";");
    const type = media?.trim();
    if (type !== "application/json" && type !== "application/*" && type !== "*/*") return false;
    const qParam = params.find((p) => p.trim().startsWith("q="));
    if (!qParam) return true;
    const q = Number(qParam.split("=")[1]?.trim());
    return Number.isFinite(q) && q > 0;
  });
}

function singleHeader(req: IncomingMessage, name: string): string | "duplicate" | undefined {
  const values = req.headersDistinct[name];
  if (!values || values.length === 0) return undefined;
  if (values.length > 1) return "duplicate";
  return values[0]?.trim();
}

function authenticateBearer(keys: ApiKeys, req: IncomingMessage) {
  const authHeaders = req.headersDistinct.authorization;
  if (!authHeaders || authHeaders.length !== 1) return null;
  const match = /^Bearer +(\S+)$/i.exec(authHeaders[0]!);
  if (!match) return null;
  return keys.authenticate(match[1]!);
}

async function readBoundedBody(req: IncomingMessage, limit: number, onSize: (bytes: number) => void): Promise<string> {
  if (Number(req.headers["content-length"] ?? 0) > limit) throw new TooLargeError();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new TooLargeError();
    onSize(size);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendHttpError(res: ServerResponse, status: number, code: string, message: string): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify({ error: { code, message } }));
}

function sendJsonRpc(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(body));
}
