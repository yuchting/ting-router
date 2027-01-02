import { AppError } from "../../server/errors.ts";
import { Combos } from "../../server/combos.ts";
import type { ModifierRule } from "../../server/modifier-rules.ts";
import { Modifiers } from "../../server/modifiers.ts";
import type { Combo } from "../../shared/combo-types.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import type { FakeUpstream } from "./fake-upstream.ts";
import { minimal, startInference, type InferenceSetup } from "./inference.ts";

export interface ComboSetup extends InferenceSetup {
  combos: Combos;
  modifiers: Modifiers;
  combo: Combo;
  /** The answer of each provider, by its name. */
  replies: Record<string, FakeUpstream["reply"]>;
  /** Names of the contacted providers, in order. */
  tried(): string[];
  /** Forgets earlier requests. */
  reset(): void;
  providerId(name: string): string;
  modelId(name: string): string;
  /** Sends the smallest request to the Combo. */
  ask(client: Protocol, extra?: object, options?: Parameters<InferenceSetup["post"]>[2]): Promise<Response>;
}

export const keyOf = (name: string) => `sk-synthetic-key-of-provider-${name}`;

/** Providers "a", "b", ... in the given formats, all on one local server, and the Combo "best" that tries them in this order. */
export async function startCombo(formats: Protocol[], options: Parameters<typeof startInference>[0] = {}): Promise<ComboSetup> {
  const setup = await startInference(options);
  const { ting, providers, upstream } = setup;
  const combos = new Combos(ting.db, providers);
  const modifiers = new Modifiers(ting.db, options.rules);
  const names = formats.map((_, index) => String.fromCharCode(97 + index));
  const ids = new Map<string, string>();
  for (const [index, format] of formats.entries()) {
    const name = names[index]!;
    const baseUrl = `${upstream.origin}/${name}${format === "anthropic-messages" ? "" : "/v1"}`;
    const { id } = providers.create({ name, format, baseUrl, ...(options.keyless ? {} : { apiKey: keyOf(name) }) });
    providers.setModels(id, [{ upstreamModel: `real-${name}`, alias: `direct-${name}` }]);
    ids.set(name, id);
  }
  const modelId = (name: string) => combos.selectable().find(({ alias }) => alias === `direct-${name}`)!.id;
  const combo = combos.create({ alias: "best", candidates: names.map(modelId) });
  const replies: ComboSetup["replies"] = {};
  const nameOf = (url: string) => url.split("/")[1]!;
  upstream.reply = (res, request) => (replies[nameOf(request.url)] ?? ((response) => response.writeHead(500).end()))(res, request);
  return {
    ...setup, combos, modifiers, combo, replies, modelId,
    tried: () => upstream.requests.map(({ url }) => nameOf(url)),
    reset: () => void (upstream.requests.length = 0),
    providerId: (name) => ids.get(name)!,
    ask: (client, extra = {}, postOptions = {}) => setup.post(client, { ...minimal(client), model: "best", ...extra }, postOptions),
  };
}

/** Appends a text to the instructions of a Chat Completions request. Only for tests. */
export const markRule: ModifierRule = {
  type: "test-mark",
  version: 1,
  description: "Adds a text to the messages. Only for tests.",
  validate(options) {
    if (typeof options.text !== "string") throw new AppError(422, "invalid_rules", "Enter a text.");
    return { text: options.text };
  },
  // One more list entry with an object of two members.
  limit: ({ bytes, values }, { text }) => ({ bytes: bytes + Buffer.byteLength(JSON.stringify(text)) + 32, values: values + 4 }),
  transform: ({ body }, { text }) => ({ ...body, messages: [...(body.messages as object[]), { role: "user", content: text }] }),
};
