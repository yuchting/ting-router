import type { Protocol } from "../../shared/provider-types.ts";
import type { Json } from "./plan.ts";

export interface CacheUsage {
  input: number;
  read: number;
  write: number;
  write1h: number;
  unverified: boolean;
}

interface Breakpoint {
  through: number;
  hour: boolean;
}

/** A simulated tokenizer, not a count from a real model. Retain exact text in each unit for comparison. */
function measure(protocol: Protocol, body: Json) {
  const units: string[] = [];
  const marks: Breakpoint[] = [];
  let nonce: string | null = null;
  const bytes = (text: string) => {
    const pieces = Buffer.from(text).toString("latin1").match(/[\s\S]{1,4}/g) ?? [];
    for (const piece of pieces) units.push(`b${piece}`);
  };
  const text = (value: string) => {
    const capsule = /^LIVE_SMOKE_CACHE ([0-9a-f]{24})\n([\s\S]*?)\nEND_LIVE_SMOKE_CACHE\n/.exec(value);
    if (!capsule) {
      const hr = /LIVE_SMOKE_HEADROOM ([0-9a-f]{24})\b/.exec(value);
      if (hr) nonce ??= hr[1]!;
      return bytes(JSON.stringify(value));
    }
    nonce ??= capsule[1]!;
    // Count one unit per synthetic word, not four-character chunks of the padded text.
    bytes(`"LIVE_SMOKE_CACHE ${capsule[1]}\n`);
    for (const word of capsule[2]!.match(/\s*\S+|\s+$/g) ?? []) units.push(`w${word}`);
    bytes(`\nEND_LIVE_SMOKE_CACHE\n${value.slice(capsule[0].length)}"`);
  };
  type Slot = "tool" | "system" | "message" | "content" | "block";
  const visit = (value: unknown, slot?: Slot, user = false): void => {
    // Anthropic string content is shorthand for a single text block. A client can use
    // the shorthand again after moving a breakpoint off the block; the content is the same.
    if (slot === "content" && protocol === "anthropic-messages" && typeof value === "string") return visit([{ type: "text", text: value }], slot, user);
    if (typeof value === "string" && user) return text(value);
    if (Array.isArray(value)) {
      bytes("[");
      for (const element of value as unknown[]) visit(element, slot === "system" || slot === "content" ? "block" : undefined, user);
      return bytes("]");
    }
    if (typeof value !== "object" || value === null) return bytes(JSON.stringify(value));
    const record = value as Json;
    const canMark = protocol === "anthropic-messages" && (slot === "tool" || slot === "block");
    bytes("{");
    const keys = Object.keys(record).sort();
    // The parsed prompt retains field values, not JSON member ordering. Identify the variant before its payload.
    for (const key of ["role", "type", ...keys.filter((own) => own !== "role" && own !== "type")]) {
      if (!Object.hasOwn(record, key) || (canMark && key === "cache_control")) continue;
      bytes(`${JSON.stringify(key)}:`);
      const content = key === "content" && slot === "message";
      visit(record[key], content ? "content" : undefined, (content && record.role === "user") || (slot === "block" && user && key === "text"));
    }
    bytes("}");
    if (canMark && record.cache_control?.type === "ephemeral") marks.push({ through: units.length, hour: record.cache_control.ttl === "1h" });
  };
  // The provider's context order: tools, system/instructions, then conversation. Do not count request settings.
  bytes("tools:");
  for (const tool of (body.tools ?? []) as unknown[]) visit(tool, "tool");
  bytes("system:");
  visit(protocol === "openai-responses" ? body.instructions ?? null : body.system ?? null, "system");
  bytes("conversation:");
  const conversation: unknown = body.messages ?? body.input;
  if (Array.isArray(conversation)) for (const entry of conversation as unknown[]) visit(entry, "message");
  else visit(conversation ?? null, undefined, protocol === "openai-responses");
  if (protocol === "anthropic-messages" && body.cache_control?.type === "ephemeral") marks.push({ through: units.length, hour: body.cache_control.ttl === "1h" });
  return { units, marks, nonce };
}

function commonPrefix(own: readonly string[], previous: readonly string[], limit: number): number {
  let equal = 0;
  while (equal < limit && own[equal] === previous[equal]) equal += 1;
  return equal;
}

/** The fixture models reusable prefixes of seen requests, scoped to the synthetic case nonce and model. */
export class FixtureCache {
  private readonly seen = new Map<string, string[][]>();

  measure(protocol: Protocol, body: Json, openRouter: boolean, fault: "cache-miss" | "cache-unverified" | null): CacheUsage | null {
    const { units, marks, nonce } = measure(protocol, body);
    if (nonce === null) return null;
    const key = JSON.stringify([openRouter, protocol, body.model, nonce]);
    const history = this.seen.get(key) ?? [];
    // OpenRouter Anthropic requires client breakpoints; OpenRouter OpenAI and DeepSeek are automatic.
    const manual = openRouter && protocol === "anthropic-messages";
    const minimum = manual ? 512 : openRouter ? 1024 : 1;
    const eligible = (manual ? marks : [{ through: units.length, hour: false }]).filter(({ through }) => through >= minimum);
    const through = eligible.at(-1)?.through ?? 0;
    const matched = Math.max(0, ...history.map((previous) => commonPrefix(units, previous, Math.min(through, previous.length))));
    let read = matched >= minimum ? matched : 0;
    if (fault === "cache-miss") read = Math.floor(read / 2);
    let from = 0;
    let write1h = 0;
    for (const mark of eligible) {
      if (mark.hour) write1h += Math.max(0, mark.through - Math.max(from, read));
      from = mark.through;
    }
    const unverified = fault === "cache-unverified" && history.length !== 0;
    this.seen.set(key, [...history.slice(-2), units.slice(0, through)]);
    return { input: units.length, read, write: through - read, write1h, unverified };
  }
}
