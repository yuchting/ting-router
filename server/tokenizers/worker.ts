import { parentPort } from "node:worker_threads";
import type { VendorTokenCounts } from "../../shared/modifier-preview-types.ts";
import { countAnthropicLocal } from "./anthropic-local.ts";
import { countGemma4, loadGemma4Tokenizer, type Gemma4Tokenizer } from "./gemma4.ts";

interface WorkerRequest {
  id: number;
  texts: string[];
}

type O200kEncoder = (text: string, options?: { disallowedSpecial?: Set<string> }) => number[];

let encodeO200k: O200kEncoder | null = null;
let gemma4: Gemma4Tokenizer | null = null;

async function ensureLoaded(): Promise<{ encodeO200k: O200kEncoder; gemma4: Gemma4Tokenizer }> {
  if (!encodeO200k) {
    const mod = await import("gpt-tokenizer/encoding/o200k_base");
    encodeO200k = (text, options) => mod.encode(text, options);
  }
  if (!gemma4) {
    gemma4 = loadGemma4Tokenizer();
  }
  return { encodeO200k, gemma4 };
}

const NO_DISALLOWED = new Set<string>();

parentPort!.on("message", (request: WorkerRequest) => {
  void (async () => {
    try {
      const loaded = await ensureLoaded();
      const counts: VendorTokenCounts[] = request.texts.map((text) => ({
        openai: {
          tokens: text.length === 0 ? 0 : loaded.encodeO200k(text, { disallowedSpecial: NO_DISALLOWED }).length,
          accuracy: "exact",
        },
        google: {
          tokens: text.length === 0 ? 0 : countGemma4(loaded.gemma4, text),
          accuracy: "estimated",
        },
        anthropic: {
          tokens: countAnthropicLocal(text),
          accuracy: "estimated",
        },
      }));
      parentPort!.postMessage({ id: request.id, ok: true, counts });
    } catch (error) {
      parentPort!.postMessage({
        id: request.id,
        ok: false,
        error: error instanceof Error ? error.message : "Tokenizer worker failed.",
      });
    }
  })();
});
