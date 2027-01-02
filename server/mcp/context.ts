import type { CcrStore } from "../ccr-store.ts";

/** Narrow backend interface for `ting_router_retrieve_context`, strictly scoped to `keyId`. */
export interface RetrieveContextQuery {
  hash: string;
  query?: string | undefined;
  offset?: number | undefined;
  limit?: number | undefined;
}

export type RetrieveContextResult =
  | { found: false; reason: "not_found" }
  | { found: true; text: string; totalBytes: number; offset: number; truncated: boolean };

export interface RetrieveContextBackend {
  retrieve(keyId: string, query: RetrieveContextQuery, signal?: AbortSignal): Promise<RetrieveContextResult>;
}

/** Fallback placeholder returning structured `not_found`. */
export class NotFoundContextBackend implements RetrieveContextBackend {
  async retrieve(keyId: string, query: RetrieveContextQuery, signal?: AbortSignal): Promise<RetrieveContextResult> {
    void keyId;
    void query;
    void signal;
    return { found: false, reason: "not_found" };
  }
}

/**
 * Checks whether byte offset `pos` inside a valid UTF-8 Buffer sits on a
 * UTF-8 continuation byte (`0b10xxxxxx`).
 */
function isContinuationByte(buf: Buffer, pos: number): boolean {
  return pos > 0 && pos < buf.length && (buf[pos]! & 0xc0) === 0x80;
}

/**
 * Dual-backed CCR retrieval backend serving `ting_router_retrieve_context`.
 * Checks the volatile RAM LRU first (zero disk I/O), then falls back to
 * encrypted `context.db` `ccr_entries` bound to `keyId`. Any store error
 * fails closed as uniform `not_found`.
 */
export class CcrRetrieveContextBackend implements RetrieveContextBackend {
  private readonly ccr: CcrStore;
  private readonly maxLimit: number;

  constructor(ccr: CcrStore, maxLimit = 32 * 1024) {
    this.ccr = ccr;
    this.maxLimit = Math.max(1, maxLimit);
  }

  async retrieve(keyId: string, query: RetrieveContextQuery, signal?: AbortSignal): Promise<RetrieveContextResult> {
    let entry = await this.ccr.get(keyId, query.hash, { store: false, signal });
    if (!entry) {
      try {
        entry = await this.ccr.get(keyId, query.hash, { store: true, signal });
      } catch {
        return { found: false, reason: "not_found" };
      }
    }
    if (!entry) return { found: false, reason: "not_found" };

    try {
      let content = entry.payload.toString("utf8");
      if (query.query !== undefined && query.query.length > 0) {
        const needle = query.query.toLowerCase();
        content = content
          .split("\n")
          .filter((line) => line.toLowerCase().includes(needle))
          .join("\n");
      }

      const buf = Buffer.from(content, "utf8");
      const totalBytes = buf.length;
      const requestedOffset = query.offset ?? 0;
      const requestedLimit = Math.min(query.limit ?? this.maxLimit, this.maxLimit);

      let start = Math.min(Math.max(0, requestedOffset), totalBytes);
      while (start < totalBytes && isContinuationByte(buf, start)) start += 1;

      let end = Math.min(start + requestedLimit, totalBytes);
      while (end > start && end < totalBytes && isContinuationByte(buf, end)) end -= 1;

      const text = buf.subarray(start, end).toString("utf8");
      return {
        found: true,
        text,
        totalBytes,
        offset: start,
        truncated: end < totalBytes,
      };
    } finally {
      entry.release?.();
    }
  }
}
