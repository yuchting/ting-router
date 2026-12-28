export const PROVIDER_FORMATS = ["openai-chat", "openai-responses", "anthropic-messages"] as const;
/** Doubles as the name of the client-facing protocol with the same wire format. */
export type Protocol = (typeof PROVIDER_FORMATS)[number];

export const FORMAT_LABELS: Record<Protocol, string> = {
  "openai-chat": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic Messages",
};

export const PROVIDER_LIMITS = { providers: 200, models: 2_000, connections: 50, headers: 32, headerValue: 4_096, secret: 4_096 } as const;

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
  /** Belongs to this mapping for good. A model that is removed and added again gets another one. */
  id: string;
  alias: string;
  upstreamModel: string;
}

/** The answer to a replacement of the models of a provider. */
export interface ReplacedModels {
  provider: Provider;
  /** Provider models that are no longer public because of it. */
  removed: string[];
}

export interface ProviderAccount {
  id: string;
  label: string;
  vendor: string;
  /** False if this release cannot use accounts of this vendor. The provider's models are then neither listed nor served. */
  available: boolean;
}

export interface ProviderConnection {
  id: string;
  name: string;
  enabled: boolean;
  position: number;
  hasApiKey: boolean;
  credentialsReadable: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ConnectionTestResult extends DraftTestResult {
  connectionId: string;
  name: string;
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
  roundRobin: boolean;
  thinkingCompat: boolean;
  connections: ProviderConnection[];
  /** Empty when the stored headers cannot be decrypted. */
  headers: ManagedHeader[];
  effectiveHeaders: EffectiveHeader[];
  models: ModelMapping[];
  createdAt: number;
  updatedAt: number;
}

/**
 * Why no client can use the stored models of a provider, as the end of a
 * sentence, or null if they are served. The server routes by the same facts.
 * Whether an upstream request then succeeds is another matter.
 */
export function unservedReason({ enabled, credentialsReadable, account, connections }: Pick<Provider, "enabled" | "credentialsReadable" | "account"> & { connections?: readonly Pick<ProviderConnection, "enabled">[] }): string | null {
  if (account?.available === false) return "this release cannot use the account of this provider";
  if (!credentialsReadable) return "the stored credentials of this provider cannot be read";
  if (!enabled) return "this provider is disabled";
  if (!account && connections && connections.length > 0 && connections.every((connection) => !connection.enabled)) {
    return "all connections of this provider are disabled";
  }
  return null;
}

export interface DiscoveryResult {
  outcome: "complete" | "partial" | "unsupported" | "failed";
  models: string[];
  /** Explains every outcome except "complete", and says if listed models were left out. */
  message: string | null;
  /** Set when the names are those that this release contains, because no list of the vendor could be read. */
  builtIn?: true;
}

/**
 * What a test of an unsaved provider has shown. None of it says anything about inference.
 *
 * - authenticated: models are listed with the key, and the provider demands one without it.
 * - reachable: models are listed, but nothing shows that the key was the reason. The message says what happened without it.
 * - refused: the request was denied. The message says whether the provider gave the key as the reason.
 * - unsupported: the address answers, but has no model list to test with. Nothing is confirmed.
 * - failed: no usable answer.
 */
export interface DraftTestResult {
  outcome: "authenticated" | "reachable" | "refused" | "unsupported" | "failed";
  status: number | null;
  durationMs: number;
  message: string;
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

const THINKING_COMPAT_HOST = /(?:^|\.)(?:deepseek\.com|moonshot\.(?:cn|ai)|kimi\.com|bigmodel\.cn|z\.ai|minimax\.io|minimaxi\.com)$/i;
const THINKING_COMPAT_NAME = /\b(?:deepseek|kimi|moonshot|glm|zhipu|bigmodel|z\.ai|minimax)\b/i;

/** Suggests thinking history compatibility for OpenAI-compatible vendors known to require reasoning_content on tool loops. */
export function suggestsThinkingCompat(baseUrl: string, name = ""): boolean {
  try {
    if (URL.canParse(baseUrl) && THINKING_COMPAT_HOST.test(new URL(baseUrl).hostname)) return true;
  } catch {
    // Ignore malformed URLs while typing.
  }
  return THINKING_COMPAT_NAME.test(name);
}
