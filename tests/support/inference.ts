import { join } from "node:path";
import { ApiKeys } from "../../server/api-keys.ts";
import { Providers } from "../../server/providers.ts";
import { SecretStore } from "../../server/secret-store.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { startUpstream, type FakeUpstream } from "./fake-upstream.ts";
import { startTing, type StartOptions, type TestInstance } from "./ting.ts";

export const PROVIDER_KEY = "sk-synthetic-provider-key";
export const PROTOCOLS: readonly Protocol[] = ["openai-chat", "openai-responses", "anthropic-messages"];
/** The path below the mount root that serves each client protocol. */
export const ROUTES: Record<Protocol, string> = { "openai-chat": "/v1/chat/completions", "openai-responses": "/v1/responses", "anthropic-messages": "/v1/messages" };

export interface InferenceSetup {
  ting: TestInstance;
  upstream: FakeUpstream;
  keys: ApiKeys;
  providers: Providers;
  /** A managed inference key. */
  secret: string;
  /** Sends a JSON body with the managed key. */
  post(protocol: Protocol, body: unknown, options?: { headers?: Record<string, string>; signal?: AbortSignal; search?: string }): Promise<Response>;
  stop(): Promise<void>;
}

/** The base URL an admin would enter: OpenAI formats include /v1, Anthropic does not. */
export const providerBase = (origin: string, format: Protocol) => `${origin}/api${format === "anthropic-messages" ? "" : "/v1"}`;

/**
 * A real server with one provider per format. The alias of each is "via-<format>", its model "real-model".
 * With "keyless", the providers need no key, so that no credential is stored and there is no key file.
 */
export async function startInference(options: Pick<StartOptions, "limits" | "peerAddress" | "hooks" | "rules" | "sessionLimits" | "history" | "headroomOptions" | "contextMaxBytes"> & { keyless?: boolean } = {}): Promise<InferenceSetup> {
  const upstream = await startUpstream();
  const ting = await startTing({ ...options, bootstrapped: false, privateUpstreams: new Set([upstream.origin]) });
  const keys = new ApiKeys(ting.db);
  const { secret } = keys.create("client");
  const providers = new Providers(ting.db, new SecretStore(ting.db, join(ting.dataDir, "provider.key")), new Set([upstream.origin]));
  for (const format of PROTOCOLS) {
    const { id } = providers.create({ name: format, format, baseUrl: providerBase(upstream.origin, format), ...(options.keyless ? {} : { apiKey: PROVIDER_KEY }) });
    providers.setModels(id, [{ upstreamModel: "real-model", alias: `via-${format}` }]);
  }
  return {
    ting,
    upstream,
    keys,
    providers,
    secret,
    post: (protocol, body, { headers = {}, signal, search = "" } = {}) =>
      fetch(ting.origin + ROUTES[protocol] + search, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, ...(protocol === "anthropic-messages" ? { "anthropic-version": "2023-06-01" } : {}), ...headers },
        body: typeof body === "string" ? body : JSON.stringify(body),
        signal: signal ?? AbortSignal.timeout(20_000),
      }),
    stop: async () => {
      await ting.stop();
      await upstream.close();
    },
  };
}

/** The smallest valid request of each protocol. */
export function minimal(protocol: Protocol, format: Protocol = protocol, extra: object = {}): Record<string, unknown> {
  const model = `via-${format}`;
  if (protocol === "openai-responses") return { model, input: "hi", ...extra };
  return { model, messages: [{ role: "user", content: "hi" }], ...(protocol === "anthropic-messages" ? { max_tokens: 16 } : {}), ...extra };
}
