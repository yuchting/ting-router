// In-memory witness for a native reasoning/tool turn. Never records reasoning text or opaque values in results.
import { isDeepStrictEqual } from "node:util";
import type { Protocol } from "../../shared/provider-types.ts";
import type { Json, Vendor } from "./plan.ts";

export type ReasoningReplay = "verified" | "not_produced" | "not_replayed" | "observation_failed" | "not_observed" | "not_applicable";

const rows = (value: unknown): Json[] => Array.isArray(value) ? value.filter((own): own is Json => own !== null && typeof own === "object" && !Array.isArray(own)) : [];
const string = (value: unknown): string => typeof value === "string" ? value : "";
const isThinking = ({ type }: Json) => type === "thinking" || type === "redacted_thinking";
const thinking = ({ type, thinking, signature, data }: Json) => type === "thinking" ? { type, thinking, signature } : { type, data };
const isReasoning = ({ type }: Json) => type === "reasoning";
/** A field that is null or an empty list says as little as one that is absent. */
const filled = (item: Json): Json => Object.fromEntries(Object.entries(item).filter(([, value]) => value != null && !(Array.isArray(value) && value.length === 0)));
const reasoningItem = ({ type, id, summary, content, signature, encrypted_content }: Json) => filled({ type, id, summary, content, signature, encrypted_content });
const hasReasoningText = (value: unknown, type: string) => rows(value).some((part) => part.type === type && !!string(part.text));
const hasNativeResponseTrace = (item: Json, deepseek: boolean): boolean =>
  hasReasoningText(item.content, "reasoning_text") || (!deepseek && (hasReasoningText(item.summary, "summary_text") || !!string(item.encrypted_content) || !!string(item.signature)));

const PIECES = ["summary", "text", "data"];
/** Chat Completions streams one detail in pieces with the same index. A client may return the pieces, or the detail that they make. */
function joinDetails(details: Json[]): Json[] {
  const joined: Json[] = [];
  for (const piece of details.map(filled)) {
    const last = joined.at(-1);
    if (!last || last.type !== piece.type || last.index === undefined || last.index !== piece.index) joined.push({ ...piece });
    else for (const [name, value] of Object.entries(piece)) last[name] = PIECES.includes(name) ? string(last[name]) + string(value) : value;
  }
  return joined;
}

// Keep the call position in the evidence, but not the call itself. A move across the call is a change.
const project = (items: Json[], isCall: (item: Json) => boolean, isProof: (item: Json) => boolean, select: (item: Json) => Json) =>
  items.flatMap((own) => isCall(own) ? [null] : isProof(own) ? [select(own)] : []);

export class ReasoningWitness {
  private readonly blocks = new Map<number, Json>();
  private readonly responses: Json[] = [];
  private readonly pendingItems = new Set<string>();
  private responseOutput: Json[] | null = null;
  private text = "";
  private readonly details: Json[] = [];
  private readonly chatCalls = new Set<string>();
  private unexpectedChatReasoning = false;
  private readonly protocol: Protocol;
  private readonly deepseek: boolean;

  constructor(protocol: Protocol, vendor: Vendor["id"] = "openrouter") {
    this.protocol = protocol;
    this.deepseek = vendor === "deepseek";
  }

  observe(event: Json): void {
    switch (this.protocol) {
      case "anthropic-messages": {
        const index: unknown = event.index;
        if (typeof index !== "number") break;
        const { content_block: block, delta } = event;
        if (event.type === "content_block_start" && block && (isThinking(block) || block.type === "tool_use")) this.blocks.set(index, { ...block });
        if (event.type !== "content_block_delta") break;
        const own = this.blocks.get(index);
        if (own?.type !== "thinking") break;
        if (delta?.type === "thinking_delta") own.thinking = string(own.thinking) + string(delta.thinking);
        if (delta?.type === "signature_delta") own.signature = string(own.signature) + string(delta.signature);
        break;
      }
      case "openai-responses":
        if (event.type === "response.output_item.added" && event.item?.type === "reasoning") this.pendingItems.add(string(event.item.id));
        if (event.type === "response.reasoning_text.delta" || event.type === "response.reasoning_text.done") this.pendingItems.add(string(event.item_id));
        if (event.type === "response.output_item.done" && (event.item?.type === "reasoning" || event.item?.type === "function_call")) {
          if (event.item.type === "reasoning") this.pendingItems.delete(string(event.item.id));
          this.responses.push(event.item as Json);
        }
        if ((event.type === "response.completed" || event.type === "response.incomplete") && Array.isArray(event.response?.output)) this.responseOutput = rows(event.response.output);
        break;
      case "openai-chat":
        for (const { index, delta } of rows(event.choices)) {
          if (index !== 0 || !delta) continue;
          if (this.deepseek) {
            // DeepSeek's tool continuation requires the native field, not the OpenRouter alias or trace details.
            this.text += string(delta.reasoning_content);
            this.unexpectedChatReasoning ||= !!string(delta.reasoning) || rows(delta.reasoning_details).length > 0;
          } else {
            this.text += string(delta.reasoning ?? delta.reasoning_content);
            this.details.push(...rows(delta.reasoning_details));
          }
          for (const call of rows(delta.tool_calls)) if (string(call.id)) this.chatCalls.add(call.id as string);
        }
        break;
    }
  }

  replayed(body: Json | undefined, callId: string): ReasoningReplay {
    switch (this.protocol) {
      case "anthropic-messages": {
        const isCall = ({ type, id }: Json) => type === "tool_use" && id === callId;
        const upstream = [...this.blocks].sort(([a], [b]) => a - b).map(([, block]) => block);
        // DeepSeek documents plaintext `thinking` replay; its input signature is nullable and not validated.
        // Compare an actual signature if present, without requiring one to witness plaintext replay.
        const select = this.deepseek ? (block: Json) => ({ ...thinking(block), signature: string(block.signature) }) : thinking;
        const hasTrace = this.deepseek ? (block: Json) => block.type === "thinking" && !!string(block.thinking) : (block: Json) => !!string(block.signature ?? block.data);
        const expected = project(upstream, isCall, isThinking, select);
        if (!upstream.some(isThinking)) return expected.includes(null) ? "not_produced" : "not_observed";
        if (!expected.includes(null) || expected.some((own) => own !== null && !hasTrace(own))) return "observation_failed";
        const turn = rows(body?.messages).find(({ role, content }) => role === "assistant" && rows(content).some(isCall));
        return isDeepStrictEqual(project(rows(turn?.content), isCall, isThinking, select), expected) ? "verified" : "not_replayed";
      }
      case "openai-responses": {
        const isCall = ({ type, call_id }: Json) => type === "function_call" && call_id === callId;
        // The provider sends each item when it is done, and all of them again at the end. A client may keep either copy.
        const copies = [this.responses, this.responseOutput ?? []];
        const withReasoning = copies.filter((items) => items.some(isReasoning));
        const completed = new Set(withReasoning.flat().filter(isReasoning).map((own) => string(own.id)));
        if ([...this.pendingItems].some((id) => !completed.has(id))) return "observation_failed";
        if (withReasoning.length === 0) return copies.some((items) => items.some(isCall)) ? "not_produced" : "not_observed";
        // DeepSeek accepts plaintext reasoning content, not summaries or encrypted history. OpenRouter can carry either.
        const expected = withReasoning.map((items) => project(items, isCall, isReasoning, reasoningItem))
          .filter((own) => own.includes(null) && own.every((item) => item === null || hasNativeResponseTrace(item, this.deepseek)));
        if (expected.length === 0) return "observation_failed";
        const returned = project(rows(body?.input), isCall, isReasoning, reasoningItem);
        return expected.some((own) => isDeepStrictEqual(returned, own)) ? "verified" : "not_replayed";
      }
      case "openai-chat": {
        if (this.details.length === 0 && this.text.length === 0) {
          if (this.unexpectedChatReasoning) return "observation_failed";
          return this.chatCalls.has(callId) ? "not_produced" : "not_observed";
        }
        if (!this.chatCalls.has(callId)) return "observation_failed";
        const turn = rows(body?.messages).find(({ role, tool_calls }) => role === "assistant" && rows(tool_calls).some(({ id }) => id === callId));
        if (this.deepseek) return turn?.reasoning_content === this.text ? "verified" : "not_replayed";
        const matches = this.details.length ? isDeepStrictEqual(joinDetails(rows(turn?.reasoning_details)), joinDetails(this.details)) : (turn?.reasoning ?? turn?.reasoning_content) === this.text;
        return matches ? "verified" : "not_replayed";
      }
    }
  }
}
