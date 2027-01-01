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
  retrieve(keyId: string, query: RetrieveContextQuery): Promise<RetrieveContextResult>;
}

/** Phase 1.5 backend placeholder: returns structured `not_found` until Phase 2 connects `ccr_entries`. */
export class NotFoundContextBackend implements RetrieveContextBackend {
  async retrieve(keyId: string, query: RetrieveContextQuery): Promise<RetrieveContextResult> {
    void keyId;
    void query;
    return { found: false, reason: "not_found" };
  }
}
