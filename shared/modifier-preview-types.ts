export type TokenAccuracy = "exact" | "estimated";

export interface TokenCount {
  tokens: number;
  accuracy: TokenAccuracy;
}

export interface VendorTokenCounts {
  openai: TokenCount;
  google: TokenCount;
  anthropic: TokenCount;
}

export type PreviewRowKind = "inline-skill" | "recallable-skill" | "headroom-ccr" | "mcp-tools-schema";
export type PreviewRowContainer = "system" | "mcp" | "tools";

export interface PreviewRow {
  id: string;
  kind: PreviewRowKind;
  label: string;
  container: PreviewRowContainer;
  slug?: string;
  version?: number;
  bytes: number;
  counts: VendorTokenCounts;
}

export interface VerifierProviderOption {
  providerId: string;
  providerName: string;
  host: string;
  official: boolean;
  models: readonly string[];
}

export interface VerifierSelection {
  providerId: string;
  model: string;
}

export interface VerifierTargetInfo {
  available: boolean;
  providerId?: string;
  providerName?: string;
  host?: string;
  official?: boolean;
  model?: string;
  reason?: string;
  options: readonly VerifierProviderOption[];
}

export interface ModifierPreviewResponse {
  systemContainer: string | null;
  mcpContainer: string | null;
  combinedText: string;
  textSha256: string;
  requiresMcp: boolean;
  requiredMcpTools: readonly string[];
  rows: readonly PreviewRow[];
  /** Exact UTF-8 bytes of container tags, headers, and separators not inside item rows. */
  containerOverheadBytes: number;
  subtotal: {
    bytes: number;
    counts: VendorTokenCounts;
  };
  mcpSchemaRow: PreviewRow;
  verifiers: {
    anthropic: VerifierTargetInfo;
    google: VerifierTargetInfo;
  };
}

export type ExactVerificationEntry =
  | {
      status: "exact" | "provider_reported";
      tokens: number;
      providerId: string;
      providerName: string;
      host: string;
      official: boolean;
      model: string;
      cached: boolean;
      includes: string;
    }
  | {
      status: "unavailable";
      reason: string;
    }
  | {
      status: "error";
      providerId: string;
      providerName: string;
      host: string;
      model: string;
      message: string;
    };

export interface VerifyTokensResponse {
  textSha256: string;
  bytes: number;
  anthropic: ExactVerificationEntry;
  google: ExactVerificationEntry;
}
