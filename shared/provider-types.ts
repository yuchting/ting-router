export const PROVIDER_FORMATS = ["openai-chat", "openai-responses", "anthropic-messages"] as const;
/** Doubles as the name of the client-facing protocol with the same wire format. */
export type Protocol = (typeof PROVIDER_FORMATS)[number];

export const FORMAT_LABELS: Record<Protocol, string> = {
  "openai-chat": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic Messages",
};

export const PROVIDER_LIMITS = { providers: 200, models: 2_000, headers: 32, headerValue: 4_096, secret: 4_096 } as const;

/** "unused" means that nothing is encrypted yet, so no key file is needed. */
export type SecretKeyState = "unused" | "ready" | "missing" | "mismatch" | "unusable";

/** A default yields to a value sent by the client; an override does not. */
export type HeaderMode = "default" | "override";

export interface ManagedHeader {
  name: string;
  mode: HeaderMode;
}

export interface EffectiveHeader {
  name: string;
  /** Redacted whenever the value was entered by the admin. */
  value: string;
  source: "protocol" | "client" | "managed" | "protected";
}

export interface ModelMapping {
  alias: string;
  upstreamModel: string;
}

export interface ProviderAccount {
  id: string;
  label: string;
  /** False if this release cannot use accounts of this vendor. The provider's models are then neither listed nor served. */
  available: boolean;
}

export interface Provider {
  id: string;
  name: string;
  enabled: boolean;
  format: Protocol;
  baseUrl: string;
  /** The account whose access is used instead of an API key. */
  account: ProviderAccount | null;
  hasApiKey: boolean;
  hasHeaders: boolean;
  /** False when stored credentials cannot be decrypted; the provider is then unusable. */
  credentialsReadable: boolean;
  /** Empty when the stored headers cannot be decrypted. */
  headers: ManagedHeader[];
  effectiveHeaders: EffectiveHeader[];
  models: ModelMapping[];
  createdAt: number;
  updatedAt: number;
}

export interface DiscoveryResult {
  outcome: "complete" | "partial" | "unsupported" | "failed";
  models: string[];
  /** Explains every outcome except "complete". */
  message: string | null;
}

export interface ModelTestResult {
  /** "incomplete": the provider accepted the request but did not finish the answer. This is not a success. */
  outcome: "passed" | "incomplete" | "failed";
  status: number | null;
  durationMs: number;
  message: string;
}

export interface EgressState {
  enabled: boolean;
  proxyUrl: string | null;
  hasCredential: boolean;
  credentialReadable: boolean;
  /** The credential was discarded. The proxy is not used until an admin enters one or states that none is needed. */
  credentialRequired: boolean;
  testUrl: string;
}

export interface EgressTestResult {
  via: "proxy" | "direct";
  status: number | null;
  durationMs: number;
  error: string | null;
}

const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;

/** Public names of models and Combos. */
export function isModelAlias(value: unknown): value is string {
  return typeof value === "string" && ALIAS.test(value);
}

/** Names that providers give their models. */
export function isUpstreamModel(value: string): boolean {
  return value.length >= 1 && value.length <= 256 && value === value.trim() && !/\p{Cc}/u.test(value);
}
