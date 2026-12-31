// Wire-only witnesses. Keep provider and client content in memory, never in the result.
import { isDeepStrictEqual } from "node:util";
import type { Protocol } from "../../shared/provider-types.ts";
import type { Json } from "./plan.ts";

export type OpaqueProtocol = Exclude<Protocol, "openai-chat">;
type Presence = "none" | "produced" | "unknown";
export type FailoverWitnessResult = {
  outcome: "verified" | "not_produced" | "observation_failed" | "isolation_failed" | "recovery_failed";
  a: Presence;
  b: Presence;
  replay: "client_retained" | "disk_restore" | "unverified";
};

const row = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const rows = (value: unknown): Json[] => Array.isArray(value) ? value.filter(row) : [];
const list = (value: unknown): value is Json[] => Array.isArray(value) && value.every(row);
const string = (value: unknown): string => typeof value === "string" ? value : "";
const slot = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function callId(protocol: OpaqueProtocol, item: Json): string {
  return protocol === "anthropic-messages" ? (item.type === "tool_use" ? string(item.id) : "") : (item.type === "function_call" ? string(item.call_id) : "");
}

function opaqueToken(protocol: OpaqueProtocol, item: Json): string {
  if (protocol === "openai-responses") return item.type === "reasoning" ? string(item.encrypted_content) : "";
  if (item.type === "thinking") return string(item.signature);
  return item.type === "redacted_thinking" ? string(item.data) : "";
}

function opaqueFields(protocol: OpaqueProtocol, item: Json): Json {
  if (protocol === "anthropic-messages") {
    const { type, thinking, signature, data } = item;
    return type === "thinking" ? { type, thinking, signature } : { type, data };
  }
  // ResponseReasoningItem.status is optional and populated on API output. The API
  // reference says to replay the completed item, not the item from output_item.added.
  // https://platform.openai.com/docs/api-reference/responses-streaming/response/output_item/done
  const fields = { ...item };
  delete fields.status;
  return fields;
}

type Placed = { readonly index: number; readonly fields: Json };
const placed = (protocol: OpaqueProtocol, parts: readonly Json[]): Placed[] => parts.flatMap((item, index) =>
  opaqueToken(protocol, item) ? [{ index, fields: opaqueFields(protocol, item) }] : []);

type Observed = { readonly id: string; readonly opaque: readonly Placed[] };

/** One upstream tool turn. Do not use a witness for an undrained or failed SSE read. */
export class OpaqueTurnWitness {
  private invalid = false;
  private started = false;
  private stopped = false;
  private readonly parts = new Map<number, Json>();
  private readonly pending = new Map<number, Json>();
  private output: Json[] | undefined;
  private readonly protocol: OpaqueProtocol;

  constructor(protocol: OpaqueProtocol) {
    this.protocol = protocol;
  }

  observe(event: Json): void {
    if (this.invalid) return;
    if (this.protocol === "anthropic-messages") this.message(event);
    else this.responses(event);
  }

  completed(protocol: OpaqueProtocol): Observed | undefined {
    if (protocol !== this.protocol || this.invalid || !this.stopped || this.pending.size !== 0) return undefined;
    const parts = this.output;
    if (!parts) return undefined;
    const calls = parts.filter((item) => item.type === (protocol === "anthropic-messages" ? "tool_use" : "function_call"));
    if (calls.length !== 1) return undefined;
    const id = callId(protocol, calls[0]!);
    if (!id || parts.some((item) => invalidOpaque(protocol, item))) return undefined;
    return { id, opaque: placed(protocol, parts) };
  }

  private message(event: Json): void {
    const { type, index, message, content_block: block, delta } = event;
    if (!["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"].includes(type)) return;
    if (this.stopped || (type === "message_start" ? this.started : !this.started)) {
      this.invalid = true;
      return;
    }
    switch (type) {
      case "message_start":
        this.started = true;
        this.invalid = message?.role !== "assistant" || !Array.isArray(message.content) || message.content.length !== 0;
        break;
      case "content_block_start":
        if (!slot(index) || index !== this.parts.size || !row(block) || typeof block.type !== "string") this.invalid = true;
        else {
          const own = { ...block };
          this.parts.set(index, own);
          this.pending.set(index, own);
        }
        break;
      case "content_block_delta": {
        const own = this.pending.get(index);
        if (!own || !row(delta)) this.invalid = true;
        else if (delta.type === "thinking_delta" || delta.type === "signature_delta") {
          const field = delta.type === "thinking_delta" ? "thinking" : "signature";
          if (own.type !== "thinking" || typeof delta[field] !== "string" || (own[field] !== undefined && typeof own[field] !== "string")) this.invalid = true;
          else own[field] = string(own[field]) + delta[field];
        }
        break;
      }
      case "content_block_stop":
        if (!this.pending.delete(index)) this.invalid = true;
        break;
      case "message_stop":
        this.stopped = true;
        this.output = [...this.parts.values()];
        break;
    }
  }

  private responses(event: Json): void {
    const { type, output_index: index, item, response } = event;
    if (type === "response.completed") {
      if (this.stopped || !list(response?.output)) this.invalid = true;
      else {
        this.stopped = true;
        this.output = response.output;
        // A Responses stream supplies each finished item, then the ordered output
        // again at completion. An inconsistent copy cannot witness a precise slot.
        for (const [position, block] of this.parts) {
          const other = this.output?.[position];
          if (!other || !isDeepStrictEqual(opaqueFields(this.protocol, block), opaqueFields(this.protocol, other))) this.invalid = true;
        }
        for (const [position, block] of this.pending) {
          const other = this.output?.[position];
          if (!other || !sameItem(block, other)) this.invalid = true;
        }
        this.pending.clear();
      }
    } else if (type === "response.output_item.added" || type === "response.output_item.done") {
      if (this.stopped || !slot(index) || !row(item) || typeof item.type !== "string" || this.parts.has(index)) this.invalid = true;
      else if (type === "response.output_item.added") {
        if (this.pending.has(index)) this.invalid = true;
        else this.pending.set(index, item);
      } else {
        const added = this.pending.get(index);
        if (added && !sameItem(added, item)) this.invalid = true;
        this.pending.delete(index);
        this.parts.set(index, item);
      }
    }
  }
}

function sameItem(a: Json, b: Json): boolean {
  return a.type === b.type && (a.id === undefined || a.id === b.id) && (a.call_id === undefined || a.call_id === b.call_id);
}

function invalidOpaque(protocol: OpaqueProtocol, item: Json): boolean {
  if (protocol === "openai-responses") return item.type === "reasoning" && (
    (item.encrypted_content != null && typeof item.encrypted_content !== "string") ||
    (!!opaqueToken(protocol, item) && (!string(item.id) || item.status === "in_progress" || item.status === "incomplete")));
  if (item.type === "redacted_thinking") return !string(item.data);
  return item.type === "thinking" && ((item.signature != null && typeof item.signature !== "string") || (!!string(item.signature) && typeof item.thinking !== "string"));
}

const ANSWER_ITEMS = new Set(["reasoning", "function_call", "custom_tool_call", "web_search_call", "local_shell_call", "shell_call", "apply_patch_call"]);
type Group = { readonly start: number; readonly answer: boolean; readonly parts: Json[] };

function groupsOf(protocol: OpaqueProtocol, body: Json | undefined): Group[] | undefined {
  if (protocol === "anthropic-messages") {
    if (!list(body?.messages) || body.messages.some(({ content }: Json) => typeof content !== "string" && !list(content))) return undefined;
    return body.messages.map(({ role, content }, start) => ({ start, answer: role === "assistant", parts: rows(content) }));
  }
  if (!list(body?.input)) return undefined;
  const groups: Group[] = [];
  body.input.forEach((item, start) => {
    const answer = ANSWER_ITEMS.has(item.type) || (item.type === "message" && item.role === "assistant");
    const last = groups.at(-1);
    if (answer && last?.answer) last.parts.push(item);
    else groups.push({ start, answer, parts: [item] });
  });
  return groups;
}

function turns(protocol: OpaqueProtocol, groups: Group[], id: string): Group[] {
  return groups.filter(({ answer, parts }) => {
    const calls = parts.map((item) => callId(protocol, item)).filter(Boolean);
    return answer && calls.length === 1 && calls[0] === id;
  });
}

function pair(protocol: OpaqueProtocol, groups: Group[], a: string, b: string): readonly (Group | undefined)[] {
  const aTurns = turns(protocol, groups, a);
  // Issuers can independently choose the same call ID. Require exactly two
  // distinct turns with that ID in the known chronological order in that case.
  if (a === b) return aTurns.length === 2 ? aTurns : [];
  const bTurns = turns(protocol, groups, b);
  return [aTurns.length === 1 ? aTurns[0] : undefined, bTurns.length === 1 ? bTurns[0] : undefined];
}

const containsOpaque = (protocol: OpaqueProtocol, groups: Group[]) => groups.some(({ parts }) => placed(protocol, parts).length > 0);
const presence = (own: Observed | undefined): Presence => own ? (own.opaque.length ? "produced" : "none") : "unknown";

/** Supply the three actual sends, excluding the injected failure; acceptance and attempt order are separate checks. */
export function witnessFailover(protocol: OpaqueProtocol, observations: readonly (OpaqueTurnWitness | undefined)[], outbound: readonly Json[], thirdInbound: Json | undefined): FailoverWitnessResult {
  const [a, b] = observations.map((source) => source?.completed(protocol));
  const result = (outcome: FailoverWitnessResult["outcome"], replay: FailoverWitnessResult["replay"] = "unverified"): FailoverWitnessResult => ({ outcome, a: presence(a), b: presence(b), replay });
  const [first, second, third] = outbound.map((body) => groupsOf(protocol, body));
  const inbound = groupsOf(protocol, thirdInbound);
  if (observations.length !== 2 || outbound.length !== 3 || !first?.length || !second || !third || !inbound || !a || !b || first.at(-1)?.answer || containsOpaque(protocol, first)) return result("observation_failed");
  if (containsOpaque(protocol, second)) return result("isolation_failed");

  const [sentA, sentB] = pair(protocol, third, a.id, b.id);
  const replayed = placed(protocol, sentA?.parts ?? []);
  const outside = third.filter((own) => own !== sentA).flatMap(({ parts }) => placed(protocol, parts));
  // Catch a foreign part even if it was put into A's turn. If both issuers
  // emit the same bytes, compare all fields rather than the token alone.
  const sameToken = (left: Placed, right: Placed) => left.fields.type === right.fields.type && opaqueToken(protocol, left.fields) === opaqueToken(protocol, right.fields);
  const sameFields = (left: Placed, right: Placed) => isDeepStrictEqual(left.fields, right.fields);
  const wasIssuedByA = (part: Placed) => a.opaque.some((old) => sameToken(old, part));
  const wasIssuedByB = (part: Placed) => !a.opaque.some((old) => sameFields(old, part)) &&
    (b.opaque.some((old) => sameFields(old, part)) || (!wasIssuedByA(part) && b.opaque.some((old) => sameToken(old, part))));
  if (replayed.some(wasIssuedByB) || outside.some((part) => wasIssuedByB(part) || !wasIssuedByA(part))) return result("isolation_failed");

  const firstEnd = protocol === "anthropic-messages" ? outbound[0]!.messages.length : outbound[0]!.input.length;
  const [receivedA, receivedB] = pair(protocol, inbound, a.id, b.id);
  const earlierA = turns(protocol, second, a.id);
  if (earlierA.length !== 1 || earlierA[0]?.start !== firstEnd || !receivedA || !receivedB || receivedA.start >= receivedB.start) return result("observation_failed");
  if (!sentA || !sentB || sentA.start >= sentB.start || sentA.start !== firstEnd || outside.length || !isDeepStrictEqual(replayed, a.opaque)) return result("recovery_failed");
  if (a.opaque.length === 0) return result("not_produced");

  const received = placed(protocol, receivedA.parts);
  if (receivedA.start === sentA.start && isDeepStrictEqual(received, a.opaque)) return result("verified", "client_retained");
  const previouslyReceived = inbound.some(({ parts }) => placed(protocol, parts).some(wasIssuedByA));
  if (receivedA.start === sentA.start && received.length === 0 && !previouslyReceived) {
    // Native Combos can restore only from disk, and this cannot happen if
    // Responses was in digest-only mode when collected or when replayed.
    if (protocol === "openai-responses" && [outbound[0], outbound[2], thirdInbound].some((body) => body?.store === false)) return result("recovery_failed");
    return result("verified", "disk_restore");
  }
  return result("verified");
}

const BILLING_HEADER = "x-anthropic-billing-header";
const CROSS_DROPS = ["cache_control", "metadata", BILLING_HEADER, "context_management", "include", "store", "prompt_cache_key", "prompt_cache_retention", "stream_options"] as const;
export type CrossDrop = typeof CROSS_DROPS[number];

function cacheMarkers(body: Json): boolean {
  const marked = (own: Json): boolean => Object.hasOwn(own, "cache_control");
  const content = (value: unknown): boolean => rows(value).some((item) => marked(item) || (item.type === "tool_result" && rows(item.content).some(marked)));
  // Tool arguments, schemas and prompt strings cannot be protocol markers.
  return marked(body) || rows(body.system).some(marked) || rows(body.tools).some(marked) || [...rows(body.messages), ...rows(body.input)].some((item) => marked(item) || content(item.content));
}

function hasBillingLine(protocol: Protocol, body: Json): boolean {
  const texts = (value: unknown): string[] => typeof value === "string" ? [value] : rows(value).map(({ text }) => string(text));
  const instructions = protocol === "anthropic-messages" ? texts(body.system) : [
    ...(protocol === "openai-responses" ? texts(body.instructions) : []),
    ...rows(protocol === "openai-responses" ? body.input : body.messages).flatMap(({ role, content }) => role === "system" || role === "developer" ? texts(content) : []),
  ];
  return instructions.some((text) => text.split(/\r?\n/).some((line) => line.startsWith(`${BILLING_HEADER}:`)));
}

/** Report only fixed wire names that disappeared in at least one observed request pair; never infer a semantic loss. */
export function witnessCrossDrops(from: Protocol, to: Protocol, inbound: readonly Json[], outbound: readonly Json[]): readonly CrossDrop[] {
  if (from === to || inbound.length !== outbound.length) return [];
  return CROSS_DROPS.filter((name) => inbound.some((body, index) => {
    const sent = outbound[index]!;
    switch (name) {
      case "cache_control": return cacheMarkers(body) && !cacheMarkers(sent);
      case BILLING_HEADER: return from === "anthropic-messages" && hasBillingLine(from, body) && !hasBillingLine(to, sent);
      default: return Object.hasOwn(body, name) && !Object.hasOwn(sent, name);
    }
  }));
}
