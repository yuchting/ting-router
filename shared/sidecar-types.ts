export const PINNED_HEADROOM_VERSION = "0.47.0";

export const HEADROOM_MODES = ["ccr", "lossless", "lossy_inline"] as const;
export type HeadroomMode = (typeof HEADROOM_MODES)[number];

export type HeadroomLifecycleState =
  | "unavailable"
  | "not_installed"
  | "stopped"
  | "starting"
  | "running"
  | "stopping"
  | "installing"
  | "upgrading"
  | "error";

export interface HeadroomPythonStatus {
  available: boolean;
  executable: string | null;
  version: string | null;
  hasVenv: boolean;
  reason: string | null;
}

export interface HeadroomHealthResult {
  healthy: boolean;
  statusCode: number | null;
  checkedAt: number;
  latencyMs: number | null;
  error: string | null;
}

export type HeadroomDesiredState = "running" | "stopped";

export interface HeadroomSidecarStatus {
  state: HeadroomLifecycleState;
  desiredState: HeadroomDesiredState;
  restartAttempts: number;
  pinnedVersion: string;
  installedVersion: string | null;
  availableVersions: string[];
  pid: number | null;
  uptimeMs: number | null;
  socketPath: string;
  ipc: "unix";
  backend: "memory";
  python: HeadroomPythonStatus;
  health: HeadroomHealthResult | null;
  lastError: string | null;
}

export interface HeadroomInstallOptions {
  /** Version to install or upgrade to. Defaults to `PINNED_HEADROOM_VERSION`. */
  version?: string | undefined;
  /** Optional cancellation signal for downloads and self-check. */
  signal?: AbortSignal | undefined;
}

export interface HeadroomCompressConfig {
  mode: HeadroomMode;
  frozen_message_count?: number | undefined;
  [key: string]: unknown;
}

export interface HeadroomCompressRequest {
  messages: unknown[];
  /** Required by Headroom `POST /v1/compress` (0.47.0 returns HTTP 400 when omitted). */
  model: string;
  config: HeadroomCompressConfig;
  gateway?: { can_redrive?: false | undefined; [key: string]: unknown } | undefined;
}

export interface HeadroomCompressResponse {
  messages: unknown[];
  /** Deduplicated union of `reportedCcrHashes` and `markerCcrHashes`. */
  ccrHashes: string[];
  reportedCcrHashes: string[];
  markerCcrHashes: string[];
  tokensBefore: number | null;
  tokensAfter: number | null;
  savingsPercent: number | null;
  transformsApplied: string[];
  raw: Record<string, unknown>;
}

export interface HeadroomRetrieveResponse {
  hash: string;
  originalContent: string;
  metadata: Record<string, unknown> | null;
  raw: Record<string, unknown>;
}

export interface HeadroomLivezResult {
  ok: true;
  statusCode: number;
  body: Record<string, unknown> | string | null;
}

export interface HeadroomCallOptions {
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

export interface HeadroomClientInterface {
  readonly socketPath: string;
  livez(options?: HeadroomCallOptions): Promise<HeadroomLivezResult>;
  compress(request: HeadroomCompressRequest, options?: HeadroomCallOptions): Promise<HeadroomCompressResponse>;
  retrieve(hash: string, options?: HeadroomCallOptions): Promise<HeadroomRetrieveResponse | null>;
}

export interface HeadroomSidecarService {
  status(): Promise<HeadroomSidecarStatus>;
  health(): Promise<HeadroomHealthResult>;
  version(): Promise<string | null>;
  install(options?: HeadroomInstallOptions): Promise<HeadroomSidecarStatus>;
  upgrade(options?: HeadroomInstallOptions): Promise<HeadroomSidecarStatus>;
  start(): Promise<HeadroomSidecarStatus>;
  stop(): Promise<HeadroomSidecarStatus>;
  restart(): Promise<HeadroomSidecarStatus>;
  client(): HeadroomClientInterface;
  boot(): void;
  close(): Promise<void>;
}

/** Deterministic model identifier sent to Headroom `POST /v1/compress` (0.47.0 requires a non-empty `model`). */
export const HEADROOM_COMPRESS_MODEL = "gpt-4o";

export const HEADROOM_COMPRESS_DEFAULTS = {
  mode: "ccr" as HeadroomMode,
  timeoutMs: 5_000,
  allowFailOpenOnSidecarError: false,
  minLiveBytes: 512,
} as const;

export const HEADROOM_COMPRESS_LIMITS = {
  minTimeoutMs: 500,
  maxTimeoutMs: 30_000,
  minLiveBytes: 0,
  maxLiveBytes: 16 * 1024 * 1024,
} as const;

export interface HeadroomCompressOptions {
  mode: HeadroomMode;
  timeoutMs: number;
  allowFailOpenOnSidecarError: boolean;
  minLiveBytes: number;
}

export interface HeadroomModeInfo {
  readonly mode: HeadroomMode;
  readonly label: string;
  readonly recommended: boolean;
  readonly requiresMcp: true;
  readonly injectsRetrievalGuide: boolean;
  readonly emitsMarkers: boolean;
  readonly keeps: string;
  readonly loses: string;
  readonly saves: string;
}

/**
 * Operator-facing mode metadata shared by the admin API and UI.
 * Truthfully reflects Headroom 0.47.0 behavior without its optional ML model.
 */
export const HEADROOM_MODE_DESCRIPTIONS: readonly HeadroomModeInfo[] = [
  {
    mode: "ccr",
    label: "CCR (reversible retrieval)",
    recommended: true,
    requiresMcp: true,
    injectsRetrievalGuide: true,
    emitsMarkers: true,
    keeps: "When a marker replaces tool output, ting-router saves the original in its encrypted store (or in memory for Responses with store: false).",
    loses: "The model sees a summary and a marker instead of the full result. It can fetch the original as a new tool result, in parts if needed. This does not restore earlier history.",
    saves: "Can save tokens on structured logs and repetitive tool output. Plain prose is not compressed without Headroom's optional ML model.",
  },
  {
    mode: "lossless",
    label: "Lossless (marker-free)",
    recommended: false,
    requiresMcp: true,
    injectsRetrievalGuide: false,
    emitsMarkers: false,
    keeps: "All the content stays in the tool result. Only the formatting may change.",
    loses: "Nothing is dropped. No original is saved for retrieval because the content is still there.",
    saves: "May save nothing on logs or already-compact JSON. Plain prose is not compressed without Headroom's optional ML model.",
  },
  {
    mode: "lossy_inline",
    label: "Lossy inline (marker-free)",
    recommended: false,
    requiresMcp: true,
    injectsRetrievalGuide: false,
    emitsMarkers: false,
    keeps: "Shortened versions of eligible tool results, without retrieval markers.",
    loses: "Dropped details cannot be retrieved. No original is saved for retrieval.",
    saves: "Can save tokens on structured logs and repetitive tool output. Plain prose is not compressed without Headroom's optional ML model.",
  },
];

export type HeadroomOperationAction = "install" | "upgrade" | "start" | "stop" | "restart";
export type HeadroomOperationStatus = "running" | "succeeded" | "failed";

export interface HeadroomOperationState {
  id: string;
  action: HeadroomOperationAction;
  status: HeadroomOperationStatus;
  requestedVersion: string | null;
  startedAt: number;
  finishedAt: number | null;
  error: { code: string; message: string } | null;
}

export interface HeadroomAdminResponse {
  sidecar: HeadroomSidecarStatus;
  operation: HeadroomOperationState | null;
  modes: readonly HeadroomModeInfo[];
}
