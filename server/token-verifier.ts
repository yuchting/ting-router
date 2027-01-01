import { CredentialGuard } from "./credential-guard.ts";
import { EgressError, type Egress } from "./egress.ts";
import { AppError } from "./errors.ts";
import { GatewayError } from "./inference/errors.ts";
import { assertJsonLimits, parseJsonObject } from "./inference/json.ts";
import { closeBody } from "./inference/sse.ts";
import { USER_AGENT } from "./outbound-headers.ts";
import { assertPlainEncoding, callProvider, failureOf, readBounded, visibleError } from "./provider-client.ts";
import type { Providers, ProviderTarget } from "./providers.ts";
import { endpointUrl, parseUpstreamUrl } from "./upstream-url.ts";
import type {
  ExactVerificationEntry,
  VerifierProviderOption,
  VerifierSelection,
  VerifierTargetInfo,
} from "../shared/modifier-preview-types.ts";
import type { Provider } from "../shared/provider-types.ts";

/**
 * Official upstream token-counting endpoints grounded in vendor documentation:
 * - Anthropic Messages count_tokens:
 *   https://platform.claude.com/docs/en/build-with-claude/token-counting
 *   https://platform.claude.com/docs/en/api/messages-count-tokens
 * - Google Gemini countTokens:
 *   https://ai.google.dev/api/tokens
 *   https://ai.google.dev/gemini-api/docs/tokens
 */
export const OFFICIAL_ANTHROPIC_HOST = "api.anthropic.com";
export const OFFICIAL_ANTHROPIC_ORIGIN = `https://${OFFICIAL_ANTHROPIC_HOST}`;
export const OFFICIAL_GEMINI_HOST = "generativelanguage.googleapis.com";
export const OFFICIAL_GEMINI_ORIGIN = `https://${OFFICIAL_GEMINI_HOST}`;

const ANTHROPIC_OFFICIAL_INCLUDES =
  "Includes the static rendered preview text in a single user message plus Anthropic count_tokens message-wrapper overhead.";
const GOOGLE_OFFICIAL_INCLUDES =
  "Includes the static rendered preview text in a single user content block plus Gemini countTokens request-framing overhead.";

const MAX_RESPONSE_BYTES = 64 * 1024;
const VERIFY_TIMEOUT_MS = 15_000;
const MAX_CACHE_ENTRIES = 256;

interface SelectedTarget {
  providerId: string;
  providerName: string;
  host: string;
  official: boolean;
  model: string;
}

interface CacheEntry {
  tokens: number;
  includes: string;
}

export interface VerifySelectionInput {
  anthropic?: VerifierSelection | null | undefined;
  google?: VerifierSelection | null | undefined;
}

/**
 * On-demand upstream token verification against configured API providers only.
 * OAuth accounts are never used. All outbound traffic goes strictly through
 * `server/egress.ts` (proxy honored, no redirects, TLS verified).
 */
export class TokenVerifier {
  private readonly egress: Egress;
  private readonly providers: Providers;
  private readonly cache = new Map<string, CacheEntry>();
  private epoch = 0;
  private globalEpoch = 0;
  private readonly providerEpoch = new Map<string, number>();

  constructor(egress: Egress, providers: Providers) {
    this.egress = egress;
    this.providers = providers;
    providers.onChange((providerId) => this.invalidate(providerId));
  }

  /** Clears cached counts for a specific provider (or all entries) and advances change epochs. */
  invalidate(providerId?: string): void {
    this.epoch += 1;
    if (providerId === undefined) {
      this.globalEpoch = this.epoch;
      this.cache.clear();
      return;
    }
    this.providerEpoch.set(providerId, this.epoch);
    const marker = `\0${providerId}\0`;
    for (const key of this.cache.keys()) {
      if (key.includes(marker)) this.cache.delete(key);
    }
  }

  private epochOf(providerId: string): number {
    return Math.max(this.globalEpoch, this.providerEpoch.get(providerId) ?? 0);
  }

  availability(): { anthropic: VerifierTargetInfo; google: VerifierTargetInfo } {
    const anthropicOptions = this.anthropicOptions();
    const googleOptions = this.googleOptions();
    return {
      anthropic: toTargetInfo(
        anthropicOptions,
        "No enabled Anthropic-compatible API provider with a configured model is available.",
      ),
      google: toTargetInfo(
        googleOptions,
        `No enabled API provider targeting ${OFFICIAL_GEMINI_HOST} with an API key and configured model is available.`,
      ),
    };
  }

  async verify(
    text: string,
    textSha256: string,
    signal: AbortSignal,
    selection: VerifySelectionInput = {},
  ): Promise<{ anthropic: ExactVerificationEntry; google: ExactVerificationEntry }> {
    const anthropicOptions = this.anthropicOptions();
    const googleOptions = this.googleOptions();

    const anthropicTarget = resolveSelection("Anthropic", anthropicOptions, selection.anthropic);
    const googleTarget = resolveSelection("Google", googleOptions, selection.google);

    if (text.length === 0) {
      return {
        anthropic: { status: "unavailable", reason: "No rendered injection text to verify." },
        google: { status: "unavailable", reason: "No rendered injection text to verify." },
      };
    }

    const [anthropic, google] = await Promise.all([
      selection.anthropic === null
        ? Promise.resolve<ExactVerificationEntry>({ status: "unavailable", reason: "Skipped by selection." })
        : anthropicTarget
          ? this.verifyVendor("anthropic", anthropicTarget, text, textSha256, signal)
          : Promise.resolve<ExactVerificationEntry>({
              status: "unavailable",
              reason: "No enabled Anthropic-compatible API provider with a configured model is available. OAuth accounts are not used.",
            }),
      selection.google === null
        ? Promise.resolve<ExactVerificationEntry>({ status: "unavailable", reason: "Skipped by selection." })
        : googleTarget
          ? this.verifyVendor("google", googleTarget, text, textSha256, signal)
          : Promise.resolve<ExactVerificationEntry>({
              status: "unavailable",
              reason: `No enabled API provider targeting ${OFFICIAL_GEMINI_HOST} with an API key and configured model is available. OAuth accounts are not used.`,
            }),
    ]);

    return { anthropic, google };
  }

  private async verifyVendor(
    vendor: "anthropic" | "google",
    selected: SelectedTarget,
    text: string,
    textSha256: string,
    canceled: AbortSignal,
  ): Promise<ExactVerificationEntry> {
    const cacheKey = `${vendor}\0${selected.providerId}\0${selected.model}\0${textSha256}`;
    const cached = this.cache.get(cacheKey);
    const status = selected.official ? "exact" : "provider_reported";
    if (cached) {
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, cached);
      return {
        status,
        tokens: cached.tokens,
        providerId: selected.providerId,
        providerName: selected.providerName,
        host: selected.host,
        official: selected.official,
        model: selected.model,
        cached: true,
        includes: cached.includes,
      };
    }

    const startEpoch = this.epochOf(selected.providerId);
    let target: ProviderTarget;
    try {
      target = this.providers.target(selected.providerId);
    } catch {
      return {
        status: "error",
        providerId: selected.providerId,
        providerName: selected.providerName,
        host: selected.host,
        model: selected.model,
        message: "The provider credentials could not be read.",
      };
    }

    const guard = new CredentialGuard(target);
    const signal = AbortSignal.any([canceled, AbortSignal.timeout(VERIFY_TIMEOUT_MS)]);

    try {
      const { tokens, includes } = vendor === "anthropic"
        ? await this.callAnthropic(target, selected, text, signal)
        : await this.callGoogle(target, selected.model, text, signal);

      // Do not cache a count obtained before a provider/model/credential change occurred during the call.
      if (this.epochOf(selected.providerId) === startEpoch) {
        this.setCache(cacheKey, { tokens, includes });
      }
      return {
        status,
        tokens,
        providerId: selected.providerId,
        providerName: selected.providerName,
        host: selected.host,
        official: selected.official,
        model: selected.model,
        cached: false,
        includes,
      };
    } catch (error) {
      return {
        status: "error",
        providerId: selected.providerId,
        providerName: selected.providerName,
        host: selected.host,
        model: selected.model,
        message: describeFailure(error, guard),
      };
    }
  }

  private async callAnthropic(
    target: ProviderTarget,
    selected: SelectedTarget,
    text: string,
    signal: AbortSignal,
  ): Promise<CacheEntry> {
    const response = await callProvider(this.egress, target, {
      endpoint: "/v1/messages/count_tokens",
      body: JSON.stringify({ model: selected.model, messages: [{ role: "user", content: text }] }),
      stream: false,
      signal,
      headersTimeoutMs: VERIFY_TIMEOUT_MS,
    });
    try {
      if (response.statusCode !== 200) throw await failureOf(response);
      assertPlainEncoding(response);
      const raw = await readBounded(response.body, MAX_RESPONSE_BYTES);
      assertJsonLimits(raw);
      const parsed = parseJsonObject(raw);
      const count = parsed?.input_tokens;
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
        throw new Error("The Anthropic count_tokens response did not include a valid input_tokens count.");
      }
      const includes = selected.official
        ? ANTHROPIC_OFFICIAL_INCLUDES
        : `Provider-reported count from ${selected.host} for the static rendered preview text in a single user message (includes endpoint message-wrapper overhead; not verified by ${OFFICIAL_ANTHROPIC_HOST}).`;
      return { tokens: count, includes };
    } finally {
      await closeBody(response.body);
    }
  }

  private async callGoogle(
    target: ProviderTarget,
    model: string,
    text: string,
    signal: AbortSignal,
  ): Promise<CacheEntry> {
    if (target.apiKey === null) {
      throw new Error("The configured Google API provider has no API key.");
    }
    const normalizedModel = model.startsWith("models/") ? model.slice("models/".length) : model;
    if (!normalizedModel || normalizedModel.includes("/") || normalizedModel.includes("..")) {
      throw new Error("The configured Google model name cannot be used with countTokens.");
    }
    const originBase = parseUpstreamUrl(target.baseUrl.origin);
    const url = endpointUrl(originBase, `/v1beta/models/${encodeURIComponent(normalizedModel)}:countTokens`);
    const headers: Record<string, string> = {
      accept: "application/json",
      "accept-encoding": "identity",
      "content-type": "application/json",
      "user-agent": USER_AGENT,
    };
    for (const header of target.headers) {
      if (header.name === "authorization" || header.name === "x-api-key" || header.name === "x-goog-api-key") continue;
      headers[header.name] = header.value;
    }
    headers["x-goog-api-key"] = target.apiKey;

    const response = await this.egress.request({
      url,
      method: "POST",
      headers,
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text }] }] }),
      signal,
      headersTimeoutMs: VERIFY_TIMEOUT_MS,
    });
    response.body.on("error", () => undefined);
    try {
      if (response.statusCode !== 200) throw await failureOf(response);
      assertPlainEncoding(response);
      const raw = await readBounded(response.body, MAX_RESPONSE_BYTES);
      assertJsonLimits(raw);
      const parsed = parseJsonObject(raw);
      const count = parsed?.totalTokens;
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
        throw new Error("The Gemini countTokens response did not include a valid totalTokens count.");
      }
      return { tokens: count, includes: GOOGLE_OFFICIAL_INCLUDES };
    } finally {
      await closeBody(response.body);
    }
  }

  private setCache(key: string, value: CacheEntry): void {
    this.cache.delete(key);
    this.cache.set(key, value);
    while (this.cache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  private eligibleApiProviders(): Provider[] {
    return this.providers
      .list()
      .filter((provider) => (
        provider.account === null
        && provider.enabled
        && provider.credentialsReadable
        && provider.models.length > 0
        && (provider.connections.length === 0 || provider.connections.some((conn) => conn.enabled))
      ));
  }

  private anthropicOptions(): VerifierProviderOption[] {
    const options: VerifierProviderOption[] = [];
    for (const provider of this.eligibleApiProviders()) {
      if (provider.format !== "anthropic-messages") continue;
      let parsed;
      try {
        parsed = parseUpstreamUrl(provider.baseUrl);
      } catch {
        continue;
      }
      options.push({
        providerId: provider.id,
        providerName: provider.name,
        host: new URL(parsed.origin).host,
        official: parsed.origin === OFFICIAL_ANTHROPIC_ORIGIN,
        models: [...new Set(provider.models.map((m) => m.upstreamModel))].sort((a, b) => a.localeCompare(b)),
      });
    }
    return sortOptions(options);
  }

  private googleOptions(): VerifierProviderOption[] {
    const options: VerifierProviderOption[] = [];
    for (const provider of this.eligibleApiProviders()) {
      const hasKey = provider.connections.length > 0
        ? provider.connections.some((conn) => conn.enabled && conn.hasApiKey)
        : provider.hasApiKey;
      if (!hasKey) continue;
      let parsed;
      try {
        parsed = parseUpstreamUrl(provider.baseUrl);
      } catch {
        continue;
      }
      if (parsed.origin !== OFFICIAL_GEMINI_ORIGIN) continue;
      options.push({
        providerId: provider.id,
        providerName: provider.name,
        host: new URL(parsed.origin).host,
        official: true,
        models: [...new Set(provider.models.map((m) => m.upstreamModel))].sort((a, b) => a.localeCompare(b)),
      });
    }
    return sortOptions(options);
  }
}

function sortOptions(options: VerifierProviderOption[]): VerifierProviderOption[] {
  return options.sort((a, b) => {
    if (a.official !== b.official) return a.official ? -1 : 1;
    return a.providerName.localeCompare(b.providerName) || a.providerId.localeCompare(b.providerId);
  });
}

function toTargetInfo(options: readonly VerifierProviderOption[], reason: string): VerifierTargetInfo {
  const first = options[0];
  if (!first || first.models.length === 0) return { available: false, reason, options: [] };
  return {
    available: true,
    providerId: first.providerId,
    providerName: first.providerName,
    host: first.host,
    official: first.official,
    model: first.models[0]!,
    options,
  };
}

function resolveSelection(
  vendorLabel: string,
  options: readonly VerifierProviderOption[],
  selection: VerifierSelection | null | undefined,
): SelectedTarget | null {
  if (selection === null) return null;
  if (selection === undefined) {
    const first = options[0];
    if (!first || first.models.length === 0) return null;
    return {
      providerId: first.providerId,
      providerName: first.providerName,
      host: first.host,
      official: first.official,
      model: first.models[0]!,
    };
  }
  const provider = options.find((opt) => opt.providerId === selection.providerId);
  if (!provider || !provider.models.includes(selection.model)) {
    throw new AppError(422, "invalid_verifier", `The selected ${vendorLabel} provider or model is not eligible for token verification.`);
  }
  return {
    providerId: provider.providerId,
    providerName: provider.providerName,
    host: provider.host,
    official: provider.official,
    model: selection.model,
  };
}

function describeFailure(error: unknown, guard: CredentialGuard): string {
  if (error instanceof GatewayError) return visibleError(error, guard).message;
  if (error instanceof EgressError) return guard.clean(error.message);
  if (error instanceof Error) return guard.clean(error.message).slice(0, 300);
  return "Token verification failed.";
}
