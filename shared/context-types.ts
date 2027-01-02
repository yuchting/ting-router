import type { SecretKeyState } from "./provider-types.ts";

/** Sizes and counts of the context store. Never content, identifiers or paths. */
export interface ContextStats {
  /** What the quota limits. */
  payloadBytes: number;
  /** Of the file and its -wal file. Larger than the payloads, and not limited by the quota. */
  fileBytes: number;
  rows: Record<"signature_sidecar" | "response_chains" | "prefix_snapshots" | "prefix_lineages" | "ccr_entries", number>;
  /** Of these rows, waiting for the cleanup. They are not used any more. */
  expired: number;
  /** Whether the key file fits the entries. */
  key: SecretKeyState;
}

export interface ContextStoreState {
  /** Null if there is no store. It is created with the first entry. */
  stats: ContextStats | null;
  /** Limit of the encrypted payloads together. */
  maxBytes: number;
  ttlMs: number;
}

export interface ContextCleared {
  /** Null if there was no store. */
  deleted: { entries: number; bytes: number } | null;
}
