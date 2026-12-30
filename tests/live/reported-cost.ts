import type { Protocol } from "../../shared/provider-types.ts";

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export function reportedCostAmount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value + 0 : null;
}

/** Read complete upstream SSE data events without retaining their content. One observer per admitted request. */
export class OpenRouterCostObserver {
  readonly #protocol: Protocol;
  #amount: number | null = null;

  constructor(protocol: Protocol) {
    this.#protocol = protocol;
  }

  get amount(): number | null {
    return this.#amount;
  }

  observe(event: unknown): void {
    const data = object(event);
    if (!data) return;
    let usage: unknown;
    switch (this.#protocol) {
      case "openai-chat":
        if (data.object === "chat.completion.chunk") usage = data.usage;
        break;
      case "openai-responses":
        if (data.type === "response.completed" || data.type === "response.incomplete") usage = object(data.response)?.usage;
        break;
      case "anthropic-messages":
        // OpenRouter documents final usage here, but does not promise its cost extension in the Messages SSE schema.
        if (data.type === "message_delta") usage = data.usage;
        break;
    }
    const amount = reportedCostAmount(object(usage)?.cost);
    if (amount !== null) this.#amount = amount;
  }
}
