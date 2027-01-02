import http from "node:http";
import {
  HEADROOM_MODES,
  type HeadroomCallOptions,
  type HeadroomClientInterface,
  type HeadroomCompressRequest,
  type HeadroomCompressResponse,
  type HeadroomLivezResult,
  type HeadroomMode,
  type HeadroomRetrieveResponse,
} from "../../shared/sidecar-types.ts";

export type HeadroomClientErrorCode =
  | "invalid_request"
  | "timeout"
  | "aborted"
  | "connection_failed"
  | "http_error"
  | "compression_skipped"
  | "invalid_response";

export class HeadroomClientError extends Error {
  override name = "HeadroomClientError";
  readonly code: HeadroomClientErrorCode;
  readonly statusCode: number | undefined;

  constructor(code: HeadroomClientErrorCode, message: string, statusCode?: number) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface HeadroomClientOptions {
  socketPath: string;
  defaultTimeoutMs?: number | undefined;
  maxResponseBytes?: number | undefined;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const VALID_MODES = new Set<string>(HEADROOM_MODES);
const VALID_HASH = /^[A-Za-z0-9._-]{1,128}$/;

const MARKER_PATTERNS = [
  /Retrieve (?:more|original):\s*hash=([A-Za-z0-9._-]{1,128})/g,
  /<<ccr:([A-Za-z0-9._-]{1,128})(?:[,>\s]|$)/g,
  /\[[^\[\]\n]{0,200}?compressed[^\[\]\n]{0,200}?hash=([a-fA-F0-9]{12,64})\]/gi,
];

function isValidHash(value: string): boolean {
  return value !== "." && value !== ".." && VALID_HASH.test(value);
}

function collectMarkerHashes(value: unknown, out: Set<string>, seen: Set<object>): void {
  if (typeof value === "string") {
    for (const pattern of MARKER_PATTERNS) {
      pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(value)) !== null) {
        const hash = match[1];
        if (hash && isValidHash(hash)) out.add(hash);
      }
    }
    return;
  }
  if (!value || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectMarkerHashes(item, out, seen);
    return;
  }
  for (const child of Object.values(value as Record<string, unknown>)) {
    collectMarkerHashes(child, out, seen);
  }
}

/** Parses CCR marker hashes from Headroom compress output messages without mutating them. */
export function extractCcrMarkerHashes(value: unknown): string[] {
  const out = new Set<string>();
  collectMarkerHashes(value, out, new Set());
  return [...out];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function validateCompressRequest(request: HeadroomCompressRequest): void {
  if (!isPlainRecord(request) || !Array.isArray(request.messages)) {
    throw new HeadroomClientError("invalid_request", "Headroom compress request requires a messages array.");
  }
  if (typeof request.model !== "string" || request.model.trim().length === 0) {
    throw new HeadroomClientError("invalid_request", "Headroom compress request requires a non-empty model string.");
  }
  if (!isPlainRecord(request.config)) {
    throw new HeadroomClientError("invalid_request", "Headroom compress request requires a config object.");
  }
  const mode = request.config.mode;
  if (typeof mode !== "string" || !VALID_MODES.has(mode)) {
    throw new HeadroomClientError(
      "invalid_request",
      `Headroom mode must be one of ${HEADROOM_MODES.join(", ")}.`,
    );
  }
  const frozen = request.config.frozen_message_count;
  if (frozen !== undefined && (typeof frozen !== "number" || !Number.isSafeInteger(frozen) || frozen < 0)) {
    throw new HeadroomClientError("invalid_request", "frozen_message_count must be a non-negative integer.");
  }
  if (request.gateway !== undefined) {
    if (!isPlainRecord(request.gateway)) {
      throw new HeadroomClientError("invalid_request", "gateway must be an object when provided.");
    }
    if ((request.gateway as Record<string, unknown>).can_redrive === true) {
      throw new HeadroomClientError("invalid_request", "gateway.can_redrive=true is forbidden.");
    }
  }
}

function parseOriginalContent(data: Record<string, unknown>): string {
  for (const field of ["original_content", "content", "original", "data", "value"] as const) {
    const val = data[field];
    if (typeof val === "string") return val;
    if (val !== undefined && val !== null) return JSON.stringify(val);
  }
  return JSON.stringify(data);
}

/**
 * Unix-Domain-Socket-only IPC client for the managed local Headroom sidecar.
 * Never opens TCP connections and never goes through `server/egress.ts`.
 */
export class HeadroomClient implements HeadroomClientInterface {
  readonly socketPath: string;
  private readonly defaultTimeoutMs: number;
  private readonly maxResponseBytes: number;

  constructor(options: HeadroomClientOptions) {
    if (!options.socketPath || !options.socketPath.trim()) {
      throw new HeadroomClientError("invalid_request", "socketPath must be non-empty.");
    }
    this.socketPath = options.socketPath;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  }

  async livez(options?: HeadroomCallOptions): Promise<HeadroomLivezResult> {
    const response = await this.request("GET", "/livez", undefined, options);
    if (response.statusCode !== 200) {
      throw new HeadroomClientError("http_error", `Headroom /livez returned HTTP ${response.statusCode}.`, response.statusCode);
    }
    let body: Record<string, unknown> | string | null = null;
    if (response.body.length > 0) {
      try {
        const parsed: unknown = JSON.parse(response.body);
        body = isPlainRecord(parsed) ? parsed : response.body;
      } catch {
        body = response.body;
      }
    }
    return { ok: true, statusCode: response.statusCode, body };
  }

  async compress(request: HeadroomCompressRequest, options?: HeadroomCallOptions): Promise<HeadroomCompressResponse> {
    validateCompressRequest(request);
    const mode: HeadroomMode = request.config.mode;
    const payload = JSON.stringify({
      ...request,
      config: { ...request.config, mode },
    });
    const response = await this.request("POST", "/v1/compress", payload, options);
    if (response.statusCode !== 200) {
      throw new HeadroomClientError("http_error", `Headroom /v1/compress returned HTTP ${response.statusCode}.`, response.statusCode);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(response.body);
    } catch {
      throw new HeadroomClientError("invalid_response", "Headroom /v1/compress returned invalid JSON.", response.statusCode);
    }
    if (!isPlainRecord(parsed)) {
      throw new HeadroomClientError("invalid_response", "Headroom /v1/compress returned a non-object JSON payload.", response.statusCode);
    }
    const skipped = parsed.compression_skipped;
    if (skipped === true || (typeof skipped === "string" && skipped.length > 0) || (skipped !== undefined && skipped !== false && skipped !== null)) {
      const rawReason = parsed.skip_reason ?? parsed.reason ?? (typeof skipped === "string" ? skipped : undefined);
      const reason =
        typeof rawReason === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(rawReason)
          ? ` (${rawReason})`
          : "";
      throw new HeadroomClientError("compression_skipped", `Headroom skipped compression${reason}.`, response.statusCode);
    }
    if (!Array.isArray(parsed.messages)) {
      throw new HeadroomClientError("invalid_response", "Headroom /v1/compress response is missing messages array.", response.statusCode);
    }

    const reportedCcrHashes: string[] = [];
    if (Array.isArray(parsed.ccr_hashes)) {
      for (const item of parsed.ccr_hashes) {
        if (typeof item === "string" && isValidHash(item) && !reportedCcrHashes.includes(item)) {
          reportedCcrHashes.push(item);
        }
      }
    }
    const markerCcrHashes = extractCcrMarkerHashes(parsed.messages);
    const union = new Set<string>([...reportedCcrHashes, ...markerCcrHashes]);
    const transformsApplied = Array.isArray(parsed.transforms_applied)
      ? parsed.transforms_applied.filter((entry): entry is string => typeof entry === "string")
      : [];

    const tokensBefore = asFiniteNumber(parsed.tokens_before);
    const tokensAfter = asFiniteNumber(parsed.tokens_after);
    const explicitSavings = asFiniteNumber(parsed.savings_percent);
    const savingsPercent =
      explicitSavings !== null
        ? explicitSavings
        : tokensBefore !== null && tokensAfter !== null && tokensBefore > 0
          ? Math.round(((tokensBefore - tokensAfter) / tokensBefore) * 10_000) / 100
          : null;

    return {
      messages: parsed.messages,
      ccrHashes: [...union],
      reportedCcrHashes,
      markerCcrHashes,
      tokensBefore,
      tokensAfter,
      savingsPercent,
      transformsApplied,
      raw: parsed,
    };
  }

  async retrieve(hash: string, options?: HeadroomCallOptions): Promise<HeadroomRetrieveResponse | null> {
    if (typeof hash !== "string" || !isValidHash(hash)) {
      throw new HeadroomClientError("invalid_request", "Invalid CCR hash.");
    }
    const response = await this.request("GET", `/v1/retrieve/${encodeURIComponent(hash)}`, undefined, options);
    if (response.statusCode === 404) return null;
    if (response.statusCode !== 200) {
      throw new HeadroomClientError("http_error", `Headroom /v1/retrieve returned HTTP ${response.statusCode}.`, response.statusCode);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(response.body);
    } catch {
      throw new HeadroomClientError("invalid_response", "Headroom /v1/retrieve returned invalid JSON.", response.statusCode);
    }
    if (!isPlainRecord(parsed)) {
      throw new HeadroomClientError("invalid_response", "Headroom /v1/retrieve returned a non-object JSON payload.", response.statusCode);
    }
    return {
      hash,
      originalContent: parseOriginalContent(parsed),
      metadata: isPlainRecord(parsed.metadata) ? parsed.metadata : null,
      raw: parsed,
    };
  }

  private async request(
    method: "GET" | "POST",
    path: string,
    body: string | undefined,
    options: HeadroomCallOptions | undefined,
  ): Promise<{ statusCode: number; body: string }> {
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;
    const signal = options?.signal;
    if (signal?.aborted) {
      throw new HeadroomClientError("aborted", "Headroom IPC request was aborted.");
    }
    const bodyBuf = body === undefined ? undefined : Buffer.from(body, "utf8");
    const headers: Record<string, string> = {
      accept: "application/json",
      connection: "close",
    };
    if (bodyBuf !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = String(bodyBuf.length);
    }

    return await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
      let settled = false;
      const req = http.request({
        socketPath: this.socketPath,
        method,
        path,
        headers,
      });

      const onAbort = () => {
        req.destroy();
        finish(() => reject(new HeadroomClientError("aborted", "Headroom IPC request was aborted.")));
      };

      const timer = setTimeout(() => {
        req.destroy();
        finish(() => reject(new HeadroomClientError("timeout", `Headroom IPC request timed out after ${timeoutMs}ms.`)));
      }, timeoutMs);

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        fn();
      };

      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      req.on("error", () => {
        finish(() => reject(new HeadroomClientError("connection_failed", "Could not connect to Headroom sidecar socket.")));
      });

      req.on("response", (res) => {
        const statusCode = res.statusCode ?? 0;
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > this.maxResponseBytes) {
            req.destroy();
            res.destroy();
            finish(() => reject(new HeadroomClientError("invalid_response", "Headroom IPC response exceeded size limit.", statusCode)));
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", () => {
          finish(() => reject(new HeadroomClientError("connection_failed", "Headroom IPC response stream failed.", statusCode)));
        });
        res.on("end", () => {
          finish(() => resolve({ statusCode, body: Buffer.concat(chunks).toString("utf8") }));
        });
      });

      if (bodyBuf !== undefined) req.write(bodyBuf);
      req.end();
    });
  }
}
