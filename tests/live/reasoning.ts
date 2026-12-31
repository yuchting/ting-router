// In-memory witness for a native reasoning/tool turn. Never records reasoning text or opaque values in results.
import { isDeepStrictEqual } from "node:util";
import type { Protocol } from "../../shared/provider-types.ts";
import type { CaseSpec, Json, Vendor } from "./plan.ts";

export type ReasoningReplay = "verified" | "not_produced" | "not_replayed" | "observation_failed" | "not_observed" | "not_applicable";
export type ReasoningIssue = "invalid_stream" | "client_call_missing" | "call_not_observed" | "incomplete_block" | "block_without_trace" | "unsupported_trace";
export type ReasoningShape = { blocks: number; withText: number; withSignature: number };
export type ReasoningObservation = { issue: ReasoningIssue | null; shape: ReasoningShape | null };
export type ReasoningInspection = ReasoningObservation & { replay: ReasoningReplay };

const rows = (value: unknown): Json[] => Array.isArray(value) ? value.filter((own): own is Json => own !== null && typeof own === "object" && !Array.isArray(own)) : [];
const string = (value: unknown): string => typeof value === "string" ? value : "";
const isThinking = ({ type }: Json) => type === "thinking" || type === "redacted_thinking";
const thinking = ({ type, thinking, signature, data }: Json) => type === "thinking" ? { type, thinking, signature } : { type, data };
const isReasoning = ({ type }: Json) => type === "reasoning";
/** A field that is null or an empty list says as little as one that is absent. */
const filled = (item: Json): Json => Object.fromEntries(Object.entries(item).filter(([, value]) => value != null && !(Array.isArray(value) && value.length === 0)));
const reasoningItem = ({ type, id, summary, content, signature, encrypted_content }: Json) => filled({ type, id, summary, content, signature, encrypted_content });
const hasReasoningText = (value: unknown, type: string) => rows(value).some((part) => part.type === type && !!string(part.text));
const responseText = (item: Json) => hasReasoningText(item.content, "reasoning_text") || hasReasoningText(item.summary, "summary_text");
const responseSignature = (item: Json) => !!string(item.signature) || !!string(item.encrypted_content);
const thinkingText = (item: Json) => item.type === "thinking" && !!string(item.thinking);
const thinkingSignature = (item: Json) => !!string(item.type === "thinking" ? item.signature : item.data);
const detailText = (item: Json) => !!string(item.text) || !!string(item.summary);
const detailSignature = (item: Json) => !!string(item.signature) || !!string(item.data);
const detailTrace = (item: Json) => detailText(item) || detailSignature(item);
const shapeOf = (items: Json[], text: (item: Json) => boolean, signature: (item: Json) => boolean): ReasoningShape => ({
  blocks: items.length, withText: items.filter(text).length, withSignature: items.filter(signature).length,
});

export function missingReasoning(applicable: boolean, callId: string | null): ReasoningInspection {
  return applicable ? { replay: "not_observed", issue: callId === null ? "client_call_missing" : "call_not_observed", shape: null } : { replay: "not_applicable", issue: null, shape: null };
}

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

type ReplayBoundary = "client_missing" | "gateway_changed" | "unchanged" | "unobserved";

/** Attribute a native plaintext replay loss only with the same observed continuation on both sides. */
export function assessReplay(vendor: Vendor["id"], spec: Pick<CaseSpec, "task" | "client" | "protocol">, replay: ReasoningReplay, callId: string | null,
  inbound: Json | undefined, outbound: Json | undefined) {
  const scoped = vendor === "deepseek" && spec.task === "reasoning" && spec.client === "opencode" && spec.protocol === "openai-responses";
  const boundary = scoped && (replay === "verified" || replay === "not_replayed") ? responsesBoundary(callId, inbound, outbound) : null;
  const category = boundary === "gateway_changed" ? "reasoning_gateway_changed"
    : replay === "observation_failed" || replay === "not_observed" ? "reasoning_observation_failed"
    : replay === "not_replayed" ? boundary === "client_missing" ? "known_client_limitation" : "reasoning_not_replayed" : null;
  return { boundary, category } as const;
}

function responsesBoundary(callId: string | null, inbound: Json | undefined, outbound: Json | undefined): ReplayBoundary {
  if (callId === null) return "unobserved";
  const isCall = (item: Json) => item.type === "function_call" && item.call_id === callId;
  const continuation = (body: Json | undefined) => {
    if (!Array.isArray(body?.input)) return null;
    const items = rows(body.input);
    if (items.length !== body.input.length || items.filter(isCall).length !== 1) return null;
    const result = items[items.findIndex(isCall) + 1];
    return result?.type === "function_call_output" && result.call_id === callId ? items : null;
  };
  const before = continuation(inbound);
  const after = continuation(outbound);
  if (!before || !after) return "unobserved";
  // Include even empty reasoning items: an absent item is not the same as a client replaying an incomplete one.
  if (!isDeepStrictEqual(project(before, isCall, isReasoning, (item) => item), project(after, isCall, isReasoning, (item) => item))) return "gateway_changed";
  // A summary-only shell is not the native item. Malformed or empty text inside a supplied content part is an attempted replay, not omission.
  const nativeContent = before.some((item) => isReasoning(item) && item.content != null && !(Array.isArray(item.content) && item.content.length === 0));
  if (nativeContent) return "unchanged";
  return isDeepStrictEqual(before, after) ? "client_missing" : "unobserved";
}

export class ReasoningWitness {
  private readonly blocks = new Map<number, Json>();
  private readonly pendingBlocks = new Set<number>();
  private readonly responses: Json[] = [];
  private readonly pendingItems = new Set<string>();
  private readonly streamedText = new Set<string>();
  private responseOutput: Json[] | null = null;
  private text = "";
  private readonly details: Json[] = [];
  private readonly chatCalls = new Set<string>();
  private unexpectedChatText = "";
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
        if (event.type === "content_block_start" && block && (isThinking(block) || block.type === "tool_use")) {
          this.blocks.set(index, { ...block });
          if (isThinking(block)) this.pendingBlocks.add(index);
        }
        if (event.type === "content_block_stop") this.pendingBlocks.delete(index);
        if (event.type !== "content_block_delta") break;
        const own = this.blocks.get(index);
        if (own?.type !== "thinking") break;
        if (delta?.type === "thinking_delta") own.thinking = string(own.thinking) + string(delta.thinking);
        if (delta?.type === "signature_delta") own.signature = string(own.signature) + string(delta.signature);
        break;
      }
      case "openai-responses":
        if (event.type === "response.output_item.added" && event.item?.type === "reasoning") this.pendingItems.add(string(event.item.id));
        if (["response.reasoning_text.delta", "response.reasoning_text.done", "response.reasoning_summary_text.delta", "response.reasoning_summary_text.done"].includes(event.type)) {
          this.pendingItems.add(string(event.item_id));
          if (string(event.delta) || string(event.text)) this.streamedText.add(string(event.item_id));
        }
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
            this.unexpectedChatText += string(delta.reasoning);
          } else {
            this.text += string(delta.reasoning ?? delta.reasoning_content);
          }
          this.details.push(...rows(delta.reasoning_details));
          for (const call of rows(delta.tool_calls)) if (string(call.id)) this.chatCalls.add(call.id as string);
        }
        break;
    }
  }

  shape(): ReasoningShape {
    if (this.protocol === "anthropic-messages") return shapeOf([...this.blocks.values()].filter(isThinking), thinkingText, thinkingSignature);
    if (this.protocol === "openai-chat") return shapeOf([
      ...(this.text || this.unexpectedChatText ? [{ text: this.text || this.unexpectedChatText }] : []), ...joinDetails(this.details),
    ], detailText, detailSignature);
    // Do not count the same Responses item again when it is repeated in the terminal output.
    const shapes = new Map<string, { text: boolean; signature: boolean }>();
    for (const copy of [this.responses, this.responseOutput ?? []]) {
      for (const [index, item] of copy.filter(isReasoning).entries()) {
        const key = string(item.id) || `#${index}`;
        const seen = shapes.get(key);
        shapes.set(key, { text: responseText(item) || !!seen?.text, signature: responseSignature(item) || !!seen?.signature });
      }
    }
    for (const id of new Set([...this.pendingItems, ...this.streamedText])) {
      const seen = shapes.get(id);
      shapes.set(id, { text: this.streamedText.has(id) || !!seen?.text, signature: !!seen?.signature });
    }
    const items = [...shapes.values()];
    return { blocks: items.length, withText: items.filter(({ text }) => text).length, withSignature: items.filter(({ signature }) => signature).length };
  }

  inspect(body: Json | undefined, callId: string | null, invalidStream = false): ReasoningInspection {
    const shape = this.shape();
    const report = (replay: ReasoningReplay, issue: ReasoningIssue | null = null): ReasoningInspection => ({ replay, issue, shape });
    const absentCall = () => report(shape.withText || shape.withSignature ? "observation_failed" : "not_observed", "call_not_observed");
    const result = (matches: boolean) => report(matches ? "verified" : "not_replayed");
    if (invalidStream) return report("observation_failed", "invalid_stream");
    if (callId === null) return report("not_observed", "client_call_missing");
    switch (this.protocol) {
      case "anthropic-messages": {
        const isCall = ({ type, id }: Json) => type === "tool_use" && id === callId;
        const upstream = [...this.blocks].sort(([a], [b]) => a - b).map(([, block]) => block);
        const isProof = (block: Json) => isThinking(block) && (thinkingText(block) || thinkingSignature(block));
        if (this.pendingBlocks.size) return report("observation_failed", "incomplete_block");
        if (!upstream.some(isCall)) return absentCall();
        if (!upstream.some(isProof)) return report("not_produced");
        // DeepSeek documents plaintext `thinking` replay without requiring a signature. A received signature still must match.
        if (!this.deepseek && upstream.some((block) => isProof(block) && !thinkingSignature(block))) return report("observation_failed", "block_without_trace");
        const select = this.deepseek ? (block: Json) => ({ ...thinking(block), signature: string(block.signature) }) : thinking;
        const expected = project(upstream, isCall, isProof, select);
        const turn = rows(body?.messages).find(({ role, content }) => role === "assistant" && rows(content).some(isCall));
        return result(isDeepStrictEqual(project(rows(turn?.content), isCall, isProof, select), expected));
      }
      case "openai-responses": {
        const isCall = ({ type, call_id }: Json) => type === "function_call" && call_id === callId;
        // A client may keep either completed copy, but an empty copy cannot stand in for a trace.
        const copies = [this.responses, this.responseOutput ?? []];
        const items = copies.flat().filter(isReasoning);
        const completed = new Set(items.map((item) => string(item.id)));
        if ([...this.pendingItems].some((id) => !completed.has(id))) return report("observation_failed", "incomplete_block");
        if (!copies.some((copy) => copy.some(isCall))) return absentCall();
        const isProof = (item: Json) => isReasoning(item) && (responseText(item) || responseSignature(item));
        const issued = new Set(items.filter(isProof).map((item) => string(item.id)));
        if ([...this.streamedText].some((id) => !issued.has(id))) return report("observation_failed", "block_without_trace");
        if (!issued.size) return report("not_produced");
        // DeepSeek accepts plaintext reasoning content, not summaries or encrypted-only history.
        const expected = copies.filter((copy) => copy.some(isCall) && [...issued].every((id) => copy.some((item) => isProof(item) && string(item.id) === id)))
          .map((copy) => project(copy, isCall, isProof, reasoningItem));
        if (!expected.length) return report("observation_failed", "block_without_trace");
        const native = expected.filter((copy) => !this.deepseek || copy.every((item) => item === null || hasReasoningText(item.content, "reasoning_text")));
        if (!native.length) return report("observation_failed", "unsupported_trace");
        const returned = project(rows(body?.input), isCall, isProof, reasoningItem);
        return result(native.some((own) => isDeepStrictEqual(returned, own)));
      }
      case "openai-chat": {
        const details = joinDetails(this.details).filter(detailTrace);
        if (!this.chatCalls.has(callId)) return absentCall();
        if (!details.length && !this.text && !this.unexpectedChatText) return report("not_produced");
        if (this.deepseek && !this.text) return report("observation_failed", "unsupported_trace");
        const turn = rows(body?.messages).find(({ role, tool_calls }) => role === "assistant" && rows(tool_calls).some(({ id }) => id === callId));
        if (this.deepseek) return result(turn?.reasoning_content === this.text);
        const matches = details.length ? isDeepStrictEqual(joinDetails(rows(turn?.reasoning_details)).filter(detailTrace), details) : (turn?.reasoning ?? turn?.reasoning_content) === this.text;
        return result(matches);
      }
    }
  }
}
