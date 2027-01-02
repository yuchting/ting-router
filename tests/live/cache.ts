// In-memory witnesses for cache cases. None of these helpers edits a request or returns its content.
import { isDeepStrictEqual } from "node:util";
import type { Protocol } from "../../shared/provider-types.ts";
import { CACHE_PREFIX_TOKENS, type Json } from "./plan.ts";

const WORDS = ("apple forest stone bread river glass blue cat road town beach green horse table silver bird house water leaf paper " +
  "bridge book cloud tree wind snow grass garden train chair rain orange hill song light street red field flower dog " +
  "cup mountain fish boat moon door school wheel clock milk rock sea wall fire yellow star room child fruit sky " +
  "cake wood valley earth night sun shell lamp floor road plant food bell mouse spring summer lake hand window").split(" ");

/** Common words approximate one token apiece; the provider's usage is still the size witness. */
export function cachePrefix(nonce: string): string {
  let state = (parseInt(nonce.slice(0, 8), 16) ^ parseInt(nonce.slice(8, 16), 16) ^ parseInt(nonce.slice(16), 16)) >>> 0;
  const words = Array.from({ length: CACHE_PREFIX_TOKENS }, () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return WORDS[state % WORDS.length];
  });
  return `LIVE_SMOKE_CACHE ${nonce}\n${words.join(" ")}\nEND_LIVE_SMOKE_CACHE\n`;
}

const record = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);
const list = (value: unknown): unknown[] | null => Array.isArray(value) ? value : null;

/** Remove only actual marker positions, not a key of that name in tool arguments or schema. */
export function promptShape(protocol: Protocol, body: Json, ignorePositions: boolean) {
  let markers = false;
  const holder = (value: unknown): unknown => {
    if (protocol !== "anthropic-messages" || !record(value)) return value;
    const { cache_control, ...content } = value;
    if (record(cache_control) && cache_control.type === "ephemeral") markers = true;
    return ignorePositions ? content : value;
  };
  const tools = list(body.tools)?.map(holder) ?? body.tools;
  const system = protocol === "openai-responses" ? body.instructions : list(body.system)?.map(holder) ?? body.system;
  const messages = list(protocol === "openai-responses" ? body.input : body.messages)?.map((value) => {
    if (!record(value)) return value;
    // Moving a marker off a text block can restore Anthropic's equivalent
    // string shorthand. Compare the exact text, not the marker's JSON wrapper.
    if (ignorePositions && protocol === "anthropic-messages" && typeof value.content === "string") {
      return { ...value, content: [{ type: "text", text: value.content }] };
    }
    const content = list(value.content);
    return content ? { ...value, content: content.map(holder) } : value;
  }) ?? null;
  const automatic = protocol === "anthropic-messages" ? body.cache_control as unknown : undefined;
  if (record(automatic) && automatic.type === "ephemeral") markers = true;
  return { tools, system, messages, automatic: ignorePositions ? undefined : automatic, markers: ignorePositions ? false : markers };
}

function stable(protocol: Protocol, previous: Json, next: Json): boolean {
  const old = promptShape(protocol, previous, true);
  const fresh = promptShape(protocol, next, true);
  if (!old.messages || !fresh.messages || fresh.messages.length < old.messages.length) return false;
  return isDeepStrictEqual(old, { ...fresh, messages: fresh.messages.slice(0, old.messages.length) });
}

function carries(protocol: Protocol, body: Json, expected: string): boolean {
  return promptShape(protocol, body, true).messages?.some((message) => record(message) && message.role === "user" && (
    typeof message.content === "string" ? message.content.startsWith(expected) :
      list(message.content)?.some((block) => record(block) && typeof block.text === "string" && block.text.startsWith(expected))
  )) === true;
}

export type PrefixOutcome = "preserved" | "gateway_changed_prefix" | "client_changed_prefix" | "cache_observation_failed";
export type UpstreamOutcome = "hit" | "upstream_cache_miss" | "cache_unverified";
export interface CacheCheck {
  request: number;
  prefix: PrefixOutcome;
  upstream: UpstreamOutcome;
  /** Null for providers where client markers are not required. True requires them on both requests. */
  clientMarkers: boolean | null;
  previousInputHitRatio: number | null;
}

export const CACHE_CATEGORIES = ["gateway_changed_prefix", "client_changed_prefix", "cache_observation_failed", "client_cache_markers_missing", "upstream_cache_miss", "cache_unverified"] as const;
export type CacheCategory = typeof CACHE_CATEGORIES[number];

/** Compare each hop and both continuations; don't infer one axis from the other. */
export function cacheChecks(
  protocol: Protocol, needsMarkers: boolean, expected: string,
  inbound: readonly (Json | undefined)[], outbound: readonly (Json | undefined)[],
  usage: readonly { input: number | null; cacheRead: number | null }[],
): CacheCheck[] {
  return [1, 2].map((index) => {
    const before = inbound[index - 1], after = inbound[index];
    const sentBefore = outbound[index - 1], sentAfter = outbound[index];
    const previousInput = usage[index - 1]?.input;
    const cacheRead = usage[index]?.cacheRead;
    const previousInputHitRatio = previousInput != null && previousInput > 0 && cacheRead != null ? cacheRead / previousInput : null;
    const upstream = (usage[0]?.input ?? 0) < CACHE_PREFIX_TOKENS || previousInputHitRatio === null ? "cache_unverified" :
      previousInputHitRatio >= 0.8 ? "hit" : "upstream_cache_miss";
    const observation = before && after && sentBefore && sentAfter;
    if (!observation) return { request: index + 1, prefix: "cache_observation_failed", upstream, clientMarkers: null, previousInputHitRatio };
    const beforeShape = promptShape(protocol, before, false);
    const afterShape = promptShape(protocol, after, false);
    const clientMarkers = needsMarkers ? beforeShape.markers && afterShape.markers : null;
    const preservedInbound = stable(protocol, before, after);
    const changedByGateway = !isDeepStrictEqual(beforeShape, promptShape(protocol, sentBefore, false)) ||
      !isDeepStrictEqual(afterShape, promptShape(protocol, sentAfter, false)) || (preservedInbound && !stable(protocol, sentBefore, sentAfter));
    const prefix = changedByGateway ? "gateway_changed_prefix" :
      !preservedInbound || !carries(protocol, before, expected) || !carries(protocol, after, expected) ? "client_changed_prefix" : "preserved";
    return { request: index + 1, prefix, upstream, clientMarkers, previousInputHitRatio };
  });
}

/** Unverified inputs, client limitations and misses are non-passes, but not gateway failures. */
export function cacheCategory(checks: readonly CacheCheck[]): CacheCategory | "none" {
  for (const category of ["gateway_changed_prefix", "cache_observation_failed", "client_changed_prefix"] as const) {
    if (checks.some(({ prefix }) => prefix === category)) return category;
  }
  if (checks.some(({ clientMarkers }) => clientMarkers === false)) return "client_cache_markers_missing";
  if (checks.some(({ upstream }) => upstream === "cache_unverified")) return "cache_unverified";
  if (checks.some(({ upstream }) => upstream === "upstream_cache_miss")) return "upstream_cache_miss";
  return "none";
}
