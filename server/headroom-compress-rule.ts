import {
  HEADROOM_COMPRESS_DEFAULTS,
  HEADROOM_COMPRESS_LIMITS,
  HEADROOM_COMPRESS_MODEL,
  HEADROOM_MODES,
  type HeadroomCompressOptions,
  type HeadroomMode,
} from "../shared/sidecar-types.ts";
import type { Protocol } from "../shared/provider-types.ts";
import { AppError } from "./errors.ts";
import { canonicalJson, isObject, type JsonObject } from "./inference/json.ts";
import { matchesMcpToolName } from "./mcp/presence.ts";
import type {
  CommitTurnResult,
  LineageResolution,
  LineageScope,
} from "./prefix-ledger.ts";
import { RuleFailure, type BodySize, type HeadroomDegradedReason, type SidecarRule, type SidecarRuleMetrics, type SidecarRuntime } from "./rule-contract.ts";
import { extractCcrMarkerHashes, HeadroomClientError } from "./sidecars/headroom-client.ts";

export const HEADROOM_COMPRESS_TYPE = "headroom-compress";
export const HEADROOM_COMPRESS_VERSION = 1;

const VALID_MODES = new Set<string>(HEADROOM_MODES);
const MAX_TOOL_ARGS_BYTES = 4 * 1024;
const MAX_USER_CONTEXT_CHARS = 1_024;
const VIEW_CALL_PREFIX = "ting_hr_slot_";

interface CallInfo {
  name: string;
  arguments: string;
  exempt: boolean;
}

interface CompressibleSlot {
  itemIndex: number;
  kind:
    | "anthropic-tool-string"
    | "anthropic-tool-block"
    | "chat-tool-string"
    | "chat-tool-part"
    | "responses-output-string"
    | "responses-output-part";
  blockIndex: number;
  subBlockIndex: number;
  toolName: string;
  toolArgs: string;
  originalText: string;
  originalBytes: number;
  preExistingMarkers: Set<string>;
}

class SealViolationError extends Error {
  override name = "SealViolationError";
}

export function readHeadroomOptions(options: JsonObject): HeadroomCompressOptions {
  const { mode, timeoutMs, allowFailOpenOnSidecarError, minLiveBytes, ...rest } = options;
  if (Object.keys(rest).length > 0) {
    throw new AppError(422, "invalid_rules", `Unknown option for "${HEADROOM_COMPRESS_TYPE}".`);
  }
  const resolvedMode = mode === undefined ? HEADROOM_COMPRESS_DEFAULTS.mode : mode;
  if (typeof resolvedMode !== "string" || !VALID_MODES.has(resolvedMode)) {
    throw new AppError(422, "invalid_rules", `Option "mode" must be one of ${HEADROOM_MODES.join(", ")}.`);
  }
  const resolvedTimeout = timeoutMs === undefined ? HEADROOM_COMPRESS_DEFAULTS.timeoutMs : timeoutMs;
  if (
    typeof resolvedTimeout !== "number" ||
    !Number.isSafeInteger(resolvedTimeout) ||
    resolvedTimeout < HEADROOM_COMPRESS_LIMITS.minTimeoutMs ||
    resolvedTimeout > HEADROOM_COMPRESS_LIMITS.maxTimeoutMs
  ) {
    throw new AppError(
      422,
      "invalid_rules",
      `Option "timeoutMs" must be an integer between ${HEADROOM_COMPRESS_LIMITS.minTimeoutMs} and ${HEADROOM_COMPRESS_LIMITS.maxTimeoutMs}.`,
    );
  }
  const resolvedFailOpen =
    allowFailOpenOnSidecarError === undefined
      ? HEADROOM_COMPRESS_DEFAULTS.allowFailOpenOnSidecarError
      : allowFailOpenOnSidecarError;
  if (typeof resolvedFailOpen !== "boolean") {
    throw new AppError(422, "invalid_rules", 'Option "allowFailOpenOnSidecarError" must be a boolean.');
  }
  const resolvedMinBytes = minLiveBytes === undefined ? HEADROOM_COMPRESS_DEFAULTS.minLiveBytes : minLiveBytes;
  if (
    typeof resolvedMinBytes !== "number" ||
    !Number.isSafeInteger(resolvedMinBytes) ||
    resolvedMinBytes < HEADROOM_COMPRESS_LIMITS.minLiveBytes ||
    resolvedMinBytes > HEADROOM_COMPRESS_LIMITS.maxLiveBytes
  ) {
    throw new AppError(
      422,
      "invalid_rules",
      `Option "minLiveBytes" must be an integer between ${HEADROOM_COMPRESS_LIMITS.minLiveBytes} and ${HEADROOM_COMPRESS_LIMITS.maxLiveBytes}.`,
    );
  }
  return {
    mode: resolvedMode as HeadroomMode,
    timeoutMs: resolvedTimeout,
    allowFailOpenOnSidecarError: resolvedFailOpen,
    minLiveBytes: resolvedMinBytes,
  };
}

export function isHeadroomCcrMode(options: JsonObject): boolean {
  const mode = options.mode;
  return mode === undefined || mode === "ccr";
}

function isExemptToolName(name: string): boolean {
  return matchesMcpToolName(name, "ting_router_retrieve_context") || matchesMcpToolName(name, "ting_router_read_skill");
}

function safeArgsFromValue(value: unknown): string {
  if (typeof value === "string") {
    if (Buffer.byteLength(value, "utf8") <= MAX_TOOL_ARGS_BYTES) return value;
    return "{}";
  }
  if (isObject(value)) {
    try {
      const json = JSON.stringify(value);
      return Buffer.byteLength(json, "utf8") <= MAX_TOOL_ARGS_BYTES ? json : "{}";
    } catch {
      return "{}";
    }
  }
  return "{}";
}

function splitConversation(
  protocol: Protocol,
  body: JsonObject,
): { leading: readonly unknown[]; items: readonly unknown[] } | null {
  switch (protocol) {
    case "anthropic-messages": {
      if (!Array.isArray(body.messages)) return null;
      return { leading: [], items: body.messages };
    }
    case "openai-chat": {
      if (!Array.isArray(body.messages)) return null;
      const first = body.messages.findIndex(
        (msg) => !isObject(msg) || (msg.role !== "system" && msg.role !== "developer"),
      );
      if (first === -1) return { leading: body.messages, items: [] };
      return { leading: body.messages.slice(0, first), items: body.messages.slice(first) };
    }
    case "openai-responses": {
      if (!Array.isArray(body.input)) return null;
      return { leading: [], items: body.input };
    }
  }
}

function reconstructBody(
  protocol: Protocol,
  body: JsonObject,
  leading: readonly unknown[],
  finalItems: readonly unknown[],
): JsonObject {
  switch (protocol) {
    case "anthropic-messages":
      return { ...body, messages: [...finalItems] };
    case "openai-chat":
      return { ...body, messages: [...leading, ...finalItems] };
    case "openai-responses":
      return { ...body, input: [...finalItems] };
  }
}

function collectCallInfo(protocol: Protocol, items: readonly unknown[]): Map<string, CallInfo> {
  const map = new Map<string, CallInfo>();
  for (const item of items) {
    if (!isObject(item)) continue;
    if (protocol === "anthropic-messages" && Array.isArray(item.content)) {
      for (const block of item.content) {
        if (isObject(block) && block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
          map.set(block.id, {
            name: block.name,
            arguments: safeArgsFromValue(block.input),
            exempt: isExemptToolName(block.name),
          });
        }
      }
    } else if (protocol === "openai-chat" && Array.isArray(item.tool_calls)) {
      for (const tc of item.tool_calls) {
        if (
          isObject(tc) &&
          typeof tc.id === "string" &&
          isObject(tc.function) &&
          typeof tc.function.name === "string"
        ) {
          map.set(tc.id, {
            name: tc.function.name,
            arguments: safeArgsFromValue(tc.function.arguments),
            exempt: isExemptToolName(tc.function.name),
          });
        }
      }
    } else if (
      protocol === "openai-responses" &&
      item.type === "function_call" &&
      typeof item.call_id === "string" &&
      typeof item.name === "string"
    ) {
      map.set(item.call_id, {
        name: item.name,
        arguments: safeArgsFromValue(item.arguments),
        exempt: isExemptToolName(item.name),
      });
    }
  }
  return map;
}

function collectLiveSlots(
  protocol: Protocol,
  liveRawItems: readonly unknown[],
  callMap: Map<string, CallInfo>,
): { slots: CompressibleSlot[]; exemptToolResults: number } {
  const slots: CompressibleSlot[] = [];
  let exemptToolResults = 0;

  const pushSlot = (
    itemIndex: number,
    kind: CompressibleSlot["kind"],
    blockIndex: number,
    subBlockIndex: number,
    callInfo: CallInfo | undefined,
    text: string,
  ) => {
    slots.push({
      itemIndex,
      kind,
      blockIndex,
      subBlockIndex,
      toolName: callInfo?.name ?? "tool_output",
      toolArgs: callInfo?.arguments ?? "{}",
      originalText: text,
      originalBytes: Buffer.byteLength(text, "utf8"),
      preExistingMarkers: new Set(extractCcrMarkerHashes(text)),
    });
  };

  for (let i = 0; i < liveRawItems.length; i++) {
    const item = liveRawItems[i];
    if (!isObject(item)) continue;

    if (protocol === "anthropic-messages" && item.role === "user" && Array.isArray(item.content)) {
      for (let b = 0; b < item.content.length; b++) {
        const block = item.content[b];
        if (!isObject(block) || block.type !== "tool_result") continue;
        const callId = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
        const info = callMap.get(callId);
        if (info?.exempt) {
          exemptToolResults += 1;
          continue;
        }
        if (typeof block.content === "string" && block.content.length > 0) {
          pushSlot(i, "anthropic-tool-string", b, -1, info, block.content);
        } else if (Array.isArray(block.content)) {
          for (let s = 0; s < block.content.length; s++) {
            const sub = block.content[s];
            if (isObject(sub) && sub.type === "text" && typeof sub.text === "string" && sub.text.length > 0) {
              pushSlot(i, "anthropic-tool-block", b, s, info, sub.text);
            }
          }
        }
      }
    } else if (protocol === "openai-chat" && item.role === "tool") {
      const callId = typeof item.tool_call_id === "string" ? item.tool_call_id : "";
      const info = callMap.get(callId);
      if (info?.exempt) {
        exemptToolResults += 1;
        continue;
      }
      if (typeof item.content === "string" && item.content.length > 0) {
        pushSlot(i, "chat-tool-string", -1, -1, info, item.content);
      } else if (Array.isArray(item.content)) {
        for (let b = 0; b < item.content.length; b++) {
          const part = item.content[b];
          if (isObject(part) && part.type === "text" && typeof part.text === "string" && part.text.length > 0) {
            pushSlot(i, "chat-tool-part", b, -1, info, part.text);
          }
        }
      }
    } else if (protocol === "openai-responses" && item.type === "function_call_output") {
      const callId = typeof item.call_id === "string" ? item.call_id : "";
      const info = callMap.get(callId);
      if (info?.exempt) {
        exemptToolResults += 1;
        continue;
      }
      if (typeof item.output === "string" && item.output.length > 0) {
        pushSlot(i, "responses-output-string", -1, -1, info, item.output);
      } else if (Array.isArray(item.output)) {
        for (let b = 0; b < item.output.length; b++) {
          const part = item.output[b];
          if (isObject(part) && part.type === "input_text" && typeof part.text === "string" && part.text.length > 0) {
            pushSlot(i, "responses-output-part", b, -1, info, part.text);
          }
        }
      }
    }
  }
  return { slots, exemptToolResults };
}

function stripMarkerPatterns(text: string): string {
  return text
    .replace(/Retrieve (?:more|original):\s*hash=[A-Za-z0-9._-]{1,128}/g, "")
    .replace(/<<ccr:[A-Za-z0-9._-]{1,128}(?:[,>\s]|$)/g, "")
    .replace(/\[[^\[\]\n]{0,200}?compressed[^\[\]\n]{0,200}?hash=[a-fA-F0-9]{12,64}\]/gi, "")
    .trim();
}

function extractLastUserContext(protocol: Protocol, items: readonly unknown[]): string {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (!isObject(item)) continue;
    if (protocol === "openai-responses" && item.role !== "user") continue;
    if (protocol !== "openai-responses" && item.role !== "user") continue;
    if (typeof item.content === "string") {
      const cleaned = stripMarkerPatterns(item.content);
      if (cleaned.length > 0) return cleaned.slice(0, MAX_USER_CONTEXT_CHARS);
    } else if (Array.isArray(item.content)) {
      const texts: string[] = [];
      for (const part of item.content) {
        if (isObject(part) && (part.type === "text" || part.type === "input_text") && typeof part.text === "string") {
          texts.push(part.text);
        }
      }
      const cleaned = stripMarkerPatterns(texts.join("\n"));
      if (cleaned.length > 0) return cleaned.slice(0, MAX_USER_CONTEXT_CHARS);
    }
  }
  return "Inspect tool output.";
}

function viewId(slotIndex: number): string {
  return `${VIEW_CALL_PREFIX}${slotIndex}`;
}

function buildSlotView(
  protocol: Protocol,
  rawItems: readonly unknown[],
  frozenCount: number,
  slots: readonly CompressibleSlot[],
): { messages: JsonObject[]; slotStart: number; assistantIndex: number } {
  const userQuery = extractLastUserContext(protocol, rawItems);
  const messages: JsonObject[] = [];
  for (let i = 0; i < frozenCount; i++) {
    const item = rawItems[i];
    const role = isObject(item) && item.role === "assistant" ? "assistant" : "user";
    messages.push({ role, content: "[frozen]" });
  }
  if (frozenCount === 0) {
    messages.push({ role: "user", content: userQuery });
  }
  const assistantIndex = messages.length;
  messages.push({
    role: "assistant",
    content: null,
    tool_calls: slots.map((slot, j) => ({
      id: viewId(j),
      type: "function",
      function: { name: slot.toolName, arguments: slot.toolArgs },
    })),
  });
  const slotStart = messages.length;
  for (let j = 0; j < slots.length; j++) {
    messages.push({
      role: "tool",
      tool_call_id: viewId(j),
      content: slots[j]!.originalText,
    });
  }
  return { messages, slotStart, assistantIndex };
}

function containsHeadroomRetrieve(value: unknown, seen = new Set<object>()): boolean {
  if (!value || typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some((entry) => containsHeadroomRetrieve(entry, seen));
  }
  const rec = value as Record<string, unknown>;
  if (rec.name === "headroom_retrieve") return true;
  if (isObject(rec.function) && rec.function.name === "headroom_retrieve") return true;
  return Object.values(rec).some((child) => containsHeadroomRetrieve(child, seen));
}

function verifyViewSeal(
  sentMessages: readonly JsonObject[],
  frozenCount: number,
  assistantIndex: number,
  slotStart: number,
  slots: readonly CompressibleSlot[],
  outMessages: readonly unknown[],
  rawResponse: Record<string, unknown>,
): string[] {
  if (Array.isArray(rawResponse.tools) && containsHeadroomRetrieve(rawResponse.tools)) {
    throw new SealViolationError("headroom_retrieve tool declared in response");
  }
  if (containsHeadroomRetrieve(outMessages)) {
    throw new SealViolationError("headroom_retrieve tool reference in response messages");
  }
  if (outMessages.length !== sentMessages.length) {
    throw new SealViolationError("output message count mismatch");
  }
  for (let i = 0; i < frozenCount; i++) {
    if (canonicalJson(outMessages[i]) !== canonicalJson(sentMessages[i])) {
      throw new SealViolationError(`frozen view message ${i} mutated`);
    }
  }
  // Check scaffolding messages between frozen prefix and assistant tool_calls message.
  for (let i = frozenCount; i < assistantIndex; i++) {
    const out = outMessages[i];
    const sent = sentMessages[i]!;
    if (!isObject(out) || out.role !== sent.role) {
      throw new SealViolationError(`scaffolding message ${i} role mismatch`);
    }
  }
  const assistantOut = outMessages[assistantIndex];
  const assistantSent = sentMessages[assistantIndex]!;
  if (!isObject(assistantOut) || assistantOut.role !== "assistant" || !Array.isArray(assistantOut.tool_calls)) {
    throw new SealViolationError("assistant tool_calls scaffolding mismatch");
  }
  const sentCalls = assistantSent.tool_calls as Array<{ id: string }>;
  if (assistantOut.tool_calls.length !== sentCalls.length) {
    throw new SealViolationError("assistant tool_calls count mismatch");
  }
  for (let j = 0; j < sentCalls.length; j++) {
    const outCall = assistantOut.tool_calls[j];
    if (!isObject(outCall) || outCall.id !== sentCalls[j]!.id) {
      throw new SealViolationError(`assistant tool_calls[${j}] id mismatch`);
    }
  }

  const afterTexts: string[] = [];
  for (let j = 0; j < slots.length; j++) {
    const msg = outMessages[slotStart + j];
    if (!isObject(msg) || msg.role !== "tool" || msg.tool_call_id !== viewId(j) || typeof msg.content !== "string") {
      throw new SealViolationError(`slot ${j} role/id/content mismatch`);
    }
    afterTexts.push(msg.content);
  }
  return afterTexts;
}

function spliceCompressedSlots(
  protocol: Protocol,
  liveRawItems: readonly unknown[],
  slots: readonly CompressibleSlot[],
  afterTexts: readonly string[],
): unknown[] {
  // Group edits per itemIndex to avoid mutating frozen input items.
  const updatesByItem = new Map<number, Array<{ slot: CompressibleSlot; text: string }>>();
  for (let j = 0; j < slots.length; j++) {
    const slot = slots[j]!;
    const text = afterTexts[j]!;
    if (text === slot.originalText) continue;
    let list = updatesByItem.get(slot.itemIndex);
    if (!list) {
      list = [];
      updatesByItem.set(slot.itemIndex, list);
    }
    list.push({ slot, text });
  }
  if (updatesByItem.size === 0) return [...liveRawItems];

  return liveRawItems.map((item, idx) => {
    const updates = updatesByItem.get(idx);
    if (!updates || !isObject(item)) return item;

    if (protocol === "anthropic-messages") {
      const nextContent = [...(item.content as unknown[])];
      for (const { slot, text } of updates) {
        const block = nextContent[slot.blockIndex] as JsonObject;
        if (slot.kind === "anthropic-tool-string") {
          nextContent[slot.blockIndex] = { ...block, content: text };
        } else {
          const nextSub = [...(block.content as unknown[])];
          const sub = nextSub[slot.subBlockIndex] as JsonObject;
          nextSub[slot.subBlockIndex] = { ...sub, text };
          nextContent[slot.blockIndex] = { ...block, content: nextSub };
        }
      }
      return { ...item, content: nextContent };
    }

    if (protocol === "openai-chat") {
      const first = updates[0]!;
      if (first.slot.kind === "chat-tool-string") {
        return { ...item, content: first.text };
      }
      const nextContent = [...(item.content as unknown[])];
      for (const { slot, text } of updates) {
        const part = nextContent[slot.blockIndex] as JsonObject;
        nextContent[slot.blockIndex] = { ...part, text };
      }
      return { ...item, content: nextContent };
    }

    // openai-responses
    const first = updates[0]!;
    if (first.slot.kind === "responses-output-string") {
      return { ...item, output: first.text };
    }
    const nextOutput = [...(item.output as unknown[])];
    for (const { slot, text } of updates) {
      const part = nextOutput[slot.blockIndex] as JsonObject;
      nextOutput[slot.blockIndex] = { ...part, text };
    }
    return { ...item, output: nextOutput };
  });
}

function sameExceptKeys(a: JsonObject, b: JsonObject, ignore: ReadonlySet<string>): boolean {
  const keysA = Object.keys(a).filter((k) => !ignore.has(k)).sort();
  const keysB = Object.keys(b).filter((k) => !ignore.has(k)).sort();
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i]!;
    if (key !== keysB[i]) return false;
    if (canonicalJson(a[key]) !== canonicalJson(b[key])) return false;
  }
  return true;
}

function verifyFullRequestSeal(
  protocol: Protocol,
  liveRawItems: readonly unknown[],
  nextLiveItems: readonly unknown[],
  callMap: Map<string, CallInfo>,
  allowedNewMarkers: ReadonlySet<string>,
  preExistingAll: ReadonlySet<string>,
): void {
  if (nextLiveItems.length !== liveRawItems.length) {
    throw new SealViolationError("live item count mismatch");
  }
  const ignoreContent = new Set(["content"]);
  const ignoreOutput = new Set(["output"]);
  const ignoreText = new Set(["text"]);

  for (let i = 0; i < liveRawItems.length; i++) {
    const orig = liveRawItems[i];
    const next = nextLiveItems[i];
    if (!isObject(orig) || !isObject(next)) {
      if (canonicalJson(orig) !== canonicalJson(next)) throw new SealViolationError(`item ${i} mismatch`);
      continue;
    }

    if (protocol === "anthropic-messages") {
      if (orig.role !== "user" || !Array.isArray(orig.content)) {
        if (canonicalJson(orig) !== canonicalJson(next)) throw new SealViolationError(`anthropic item ${i} mutated`);
        continue;
      }
      if (!sameExceptKeys(orig, next, ignoreContent) || !Array.isArray(next.content) || next.content.length !== orig.content.length) {
        throw new SealViolationError(`anthropic user message ${i} shape mismatch`);
      }
      for (let b = 0; b < orig.content.length; b++) {
        const ob = orig.content[b];
        const nb = next.content[b];
        if (!isObject(ob) || !isObject(nb) || ob.type !== "tool_result") {
          if (canonicalJson(ob) !== canonicalJson(nb)) throw new SealViolationError(`anthropic block ${i}.${b} mutated`);
          continue;
        }
        const callId = typeof ob.tool_use_id === "string" ? ob.tool_use_id : "";
        if (callMap.get(callId)?.exempt) {
          if (canonicalJson(ob) !== canonicalJson(nb)) throw new SealViolationError(`exempt anthropic tool_result ${i}.${b} mutated`);
          continue;
        }
        if (!sameExceptKeys(ob, nb, ignoreContent)) {
          throw new SealViolationError(`anthropic tool_result ${i}.${b} metadata mutated`);
        }
        if (Array.isArray(ob.content)) {
          if (!Array.isArray(nb.content) || nb.content.length !== ob.content.length) {
            throw new SealViolationError(`anthropic tool_result ${i}.${b} sub-block count mismatch`);
          }
          for (let s = 0; s < ob.content.length; s++) {
            const os = ob.content[s];
            const ns = nb.content[s];
            if (isObject(os) && os.type === "text" && isObject(ns) && ns.type === "text") {
              if (!sameExceptKeys(os, ns, ignoreText)) {
                throw new SealViolationError(`anthropic text sub-block ${i}.${b}.${s} metadata mutated`);
              }
            } else if (canonicalJson(os) !== canonicalJson(ns)) {
              throw new SealViolationError(`anthropic non-text sub-block ${i}.${b}.${s} mutated`);
            }
          }
        }
      }
    } else if (protocol === "openai-chat") {
      if (orig.role !== "tool") {
        if (canonicalJson(orig) !== canonicalJson(next)) throw new SealViolationError(`chat item ${i} mutated`);
        continue;
      }
      const callId = typeof orig.tool_call_id === "string" ? orig.tool_call_id : "";
      if (callMap.get(callId)?.exempt) {
        if (canonicalJson(orig) !== canonicalJson(next)) throw new SealViolationError(`exempt chat tool message ${i} mutated`);
        continue;
      }
      if (!sameExceptKeys(orig, next, ignoreContent)) {
        throw new SealViolationError(`chat tool message ${i} metadata mutated`);
      }
      if (Array.isArray(orig.content)) {
        if (!Array.isArray(next.content) || next.content.length !== orig.content.length) {
          throw new SealViolationError(`chat tool message ${i} parts mismatch`);
        }
        for (let b = 0; b < orig.content.length; b++) {
          const op = orig.content[b];
          const np = next.content[b];
          if (isObject(op) && op.type === "text" && isObject(np) && np.type === "text") {
            if (!sameExceptKeys(op, np, ignoreText)) {
              throw new SealViolationError(`chat text part ${i}.${b} metadata mutated`);
            }
          } else if (canonicalJson(op) !== canonicalJson(np)) {
            throw new SealViolationError(`chat non-text part ${i}.${b} mutated`);
          }
        }
      }
    } else {
      // openai-responses
      if (orig.type !== "function_call_output") {
        if (canonicalJson(orig) !== canonicalJson(next)) throw new SealViolationError(`responses item ${i} mutated`);
        continue;
      }
      const callId = typeof orig.call_id === "string" ? orig.call_id : "";
      if (callMap.get(callId)?.exempt) {
        if (canonicalJson(orig) !== canonicalJson(next)) throw new SealViolationError(`exempt responses output ${i} mutated`);
        continue;
      }
      if (!sameExceptKeys(orig, next, ignoreOutput)) {
        throw new SealViolationError(`responses output ${i} metadata mutated`);
      }
      if (Array.isArray(orig.output)) {
        if (!Array.isArray(next.output) || next.output.length !== orig.output.length) {
          throw new SealViolationError(`responses output ${i} parts mismatch`);
        }
        for (let b = 0; b < orig.output.length; b++) {
          const op = orig.output[b];
          const np = next.output[b];
          if (isObject(op) && op.type === "input_text" && isObject(np) && np.type === "input_text") {
            if (!sameExceptKeys(op, np, ignoreText)) {
              throw new SealViolationError(`responses input_text ${i}.${b} metadata mutated`);
            }
          } else if (canonicalJson(op) !== canonicalJson(np)) {
            throw new SealViolationError(`responses non-text part ${i}.${b} mutated`);
          }
        }
      }
    }
  }

  for (const hash of extractCcrMarkerHashes(nextLiveItems)) {
    if (!preExistingAll.has(hash) && !allowedNewMarkers.has(hash)) {
      throw new SealViolationError(`unstored or disallowed CCR marker ${hash}`);
    }
  }
}

/**
 * Synchronizes Anthropic `cache_control` markers on frozen prefix items when a
 * client moved markers between turns, without mutating content or frozen arrays.
 * Returns the exact input array when no marker moved.
 */
function syncAnthropicCacheControl(
  frozenItems: readonly unknown[],
  rawItems: readonly unknown[],
): readonly unknown[] {
  let changed = false;
  const out = frozenItems.map((frozen, idx) => {
    const raw = rawItems[idx];
    if (!isObject(frozen) || !isObject(raw)) return frozen;
    const syncBlock = (fb: unknown, rb: unknown): unknown => {
      if (!isObject(fb) || !isObject(rb)) return fb;
      const fHas = "cache_control" in fb;
      const rHas = "cache_control" in rb;
      let nextFb: JsonObject = fb;
      let blockChanged = false;
      if (fHas !== rHas || (fHas && canonicalJson(fb.cache_control) !== canonicalJson(rb.cache_control))) {
        nextFb = { ...fb };
        if (rHas) nextFb.cache_control = rb.cache_control;
        else delete nextFb.cache_control;
        blockChanged = true;
      }
      if (fb.type === "tool_result" && Array.isArray(fb.content) && Array.isArray(rb.content) && fb.content.length === rb.content.length) {
        const rbContent = rb.content;
        let subChanged = false;
        const nextSub = fb.content.map((fs, s) => {
          const synced = syncBlock(fs, rbContent[s]);
          if (synced !== fs) subChanged = true;
          return synced;
        });
        if (subChanged) {
          nextFb = { ...nextFb, content: nextSub };
          blockChanged = true;
        }
      }
      return blockChanged ? nextFb : fb;
    };
    if (Array.isArray(frozen.content) && Array.isArray(raw.content) && frozen.content.length === raw.content.length) {
      const rawContent = raw.content;
      let msgChanged = false;
      const nextContent = frozen.content.map((fb, b) => {
        const synced = syncBlock(fb, rawContent[b]);
        if (synced !== fb) msgChanged = true;
        return synced;
      });
      if (msgChanged) {
        changed = true;
        return { ...frozen, content: nextContent };
      }
      return frozen;
    }
    // Handle string shorthand <-> single plain text block when client added a cache_control marker.
    if (typeof frozen.content === "string" && Array.isArray(raw.content) && raw.content.length === 1 && isObject(raw.content[0]) && "cache_control" in raw.content[0]) {
      changed = true;
      return { ...frozen, content: [{ type: "text", text: frozen.content, cache_control: raw.content[0].cache_control }] };
    }
    if (Array.isArray(frozen.content) && frozen.content.length === 1 && isObject(frozen.content[0]) && "cache_control" in frozen.content[0] && typeof raw.content === "string") {
      changed = true;
      const rest = { ...frozen.content[0] };
      delete rest.cache_control;
      return { ...frozen, content: [rest] };
    }
    return frozen;
  });
  return changed ? out : frozenItems;
}

function finalizeItems(
  protocol: Protocol,
  body: JsonObject,
  leading: readonly unknown[],
  rawItems: readonly unknown[],
  finalItems: readonly unknown[],
  frozenCount: number,
): JsonObject {
  const synced =
    protocol === "anthropic-messages" && frozenCount > 0
      ? [...syncAnthropicCacheControl(finalItems.slice(0, frozenCount), rawItems), ...finalItems.slice(frozenCount)]
      : finalItems;
  return reconstructBody(protocol, body, leading, synced);
}

function collectViewMarkerHashes(viewMessages: readonly JsonObject[], slots: readonly CompressibleSlot[]): Set<string> {
  const markers = new Set<string>(extractCcrMarkerHashes(viewMessages));
  for (const slot of slots) {
    try {
      const parsed: unknown = JSON.parse(slot.toolArgs);
      for (const hash of extractCcrMarkerHashes(parsed)) markers.add(hash);
    } catch {
      // Non-JSON tool arguments were already scanned as raw strings via extractCcrMarkerHashes(viewMessages).
    }
  }
  return markers;
}

function metricsOf(
  frozenItems: number,
  liveItems: number,
  degraded: boolean,
  ccrCapturedCount: number,
  exemptToolResults: number,
  degradedReason?: HeadroomDegradedReason,
): SidecarRuleMetrics {
  return degradedReason
    ? { frozenItems, liveItems, degraded, degradedReason, ccrCapturedCount, exemptToolResults }
    : { frozenItems, liveItems, degraded, ccrCapturedCount, exemptToolResults };
}

export const headroomCompress: SidecarRule = {
  type: HEADROOM_COMPRESS_TYPE,
  version: HEADROOM_COMPRESS_VERSION,
  execution: "async-sidecar",
  description:
    'Compresses eligible live-zone tool outputs via the managed local Headroom sidecar. Options: "mode" ("ccr" recommended default, "lossless" which only reformats and may save nothing, or "lossy_inline" which drops content that cannot be retrieved), "timeoutMs", "allowFailOpenOnSidecarError", and "minLiveBytes". Every mode requires ting-router-mcp; plain prose is not compressed without Headroom\'s optional model.',
  validate(options) {
    return readHeadroomOptions(options) as unknown as JsonObject;
  },
  timeoutMs(options) {
    // Allow extra headroom beyond the IPC timeout so fail-open can commit uncompressed bytes to the ledger.
    return readHeadroomOptions(options).timeoutMs + 10_000;
  },
  limit(size: BodySize): BodySize {
    return {
      bytes: Math.min(16 * 1024 * 1024, size.bytes + 256 * 1024),
      values: size.values + 1024,
    };
  },
  async transform({ protocol, body }, rawOptions, signal, runtime?: SidecarRuntime) {
    if (!runtime) throw new RuleFailure("failed");
    const options = readHeadroomOptions(rawOptions);
    const split = splitConversation(protocol, body);
    if (!split || split.items.length === 0) {
      runtime.recordMetrics(metricsOf(0, 0, false, 0, 0));
      return body;
    }

    const { leading, items: rawItems } = split;
    const { computeCacheAffinityHash } = await import("./prefix-ledger.ts");
    const scope: LineageScope = {
      keyId: runtime.keyId,
      comboId: runtime.comboId,
      sessionDigest: runtime.sessionDigest,
      modifierRevision: runtime.modifierRevision,
      cacheAffinityHash: computeCacheAffinityHash(protocol, body),
      protocol,
    };

    let resolution: LineageResolution | null = null;
    let commitResult: CommitTurnResult | null = null;
    try {
      signal.throwIfAborted();
      resolution = await runtime.ledger.resolveLineage(scope, rawItems, { store: runtime.store, signal });

      if (resolution.kind === "EXACT") {
        runtime.recordMetrics(metricsOf(resolution.matchedCount, 0, false, 0, 0));
        return finalizeItems(protocol, body, leading, rawItems, resolution.frozenItems, resolution.matchedCount);
      }

      const frozenCount = resolution.kind === "EXTEND" ? resolution.matchedCount : 0;
      const frozenItems = resolution.kind === "EXTEND" ? resolution.frozenItems : [];
      const frozenSerialized = resolution.kind === "EXTEND" ? resolution.frozenSerialized : [];
      const frozenCcrHashes = resolution.kind === "EXTEND" ? resolution.ccrHashes : [];
      const base = resolution.kind === "EXTEND" ? { lineageId: resolution.lineageId, prefixHash: resolution.prefixHash } : null;
      const liveRawItems = rawItems.slice(frozenCount);

      const callMap = collectCallInfo(protocol, rawItems);
      const { slots, exemptToolResults } = collectLiveSlots(protocol, liveRawItems, callMap);
      const eligibleLiveBytes = slots.reduce((sum, slot) => sum + slot.originalBytes, 0);

      // Short-circuit when nothing eligible exceeds minLiveBytes (skip Headroom IPC).
      if (slots.length === 0 || eligibleLiveBytes < options.minLiveBytes) {
        const candidateForwarded = [...frozenItems, ...liveRawItems];
        const candidateSerialized = [...frozenSerialized, ...liveRawItems.map((item) => JSON.stringify(item))];
        try {
          commitResult = await runtime.ledger.commitTurn(
            {
              scope,
              base,
              rawItems,
              forwardedItems: candidateForwarded,
              forwardedSerialized: candidateSerialized,
              ccrHashes: [...frozenCcrHashes],
            },
            { store: runtime.store, signal },
          );
        } catch (commitError) {
          if (signal.aborted) throw signal.reason;
          if (!options.allowFailOpenOnSidecarError) {
            throw new RuleFailure("failed");
          }
          void commitError;
          runtime.recordMetrics(metricsOf(frozenCount, liveRawItems.length, true, 0, exemptToolResults, "ledger_uncommitted"));
          return finalizeItems(protocol, body, leading, rawItems, candidateForwarded, frozenCount);
        }
        if (!commitResult.committed) {
          commitResult.release();
          commitResult = null;
          runtime.recordMetrics(metricsOf(frozenCount, liveRawItems.length, true, 0, exemptToolResults, "ledger_uncommitted"));
          return finalizeItems(protocol, body, leading, rawItems, candidateForwarded, frozenCount);
        }
        runtime.recordMetrics(metricsOf(frozenCount, liveRawItems.length, false, 0, exemptToolResults));
        return finalizeItems(protocol, body, leading, rawItems, commitResult.forwardedItems, frozenCount);
      }

      // Build deterministic slot-preserving OpenAI-Chat view without opaque/system/tools/exempt MCP items.
      const view = buildSlotView(protocol, rawItems, frozenCount, slots);
      const headroomSignal = AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs)]);
      const preExistingLiveMarkers = new Set<string>(extractCcrMarkerHashes(liveRawItems));
      const preExistingViewMarkers = collectViewMarkerHashes(view.messages, slots);
      let sidecarSucceeded = false;

      try {
        const response = await runtime.headroom.compress(
          {
            model: HEADROOM_COMPRESS_MODEL,
            messages: view.messages,
            config: {
              mode: options.mode,
              frozen_message_count: frozenCount,
            },
            gateway: { can_redrive: false },
          },
          { timeoutMs: options.timeoutMs, signal: headroomSignal },
        );

        const afterTexts = verifyViewSeal(
          view.messages,
          frozenCount,
          view.assistantIndex,
          view.slotStart,
          slots,
          response.messages,
          response.raw,
        );

        // Extract NEW markers per slot directly from output (do not trust ccr_hashes alone).
        const newMarkerTool = new Map<string, string>();
        for (let j = 0; j < slots.length; j++) {
          const slot = slots[j]!;
          for (const hash of extractCcrMarkerHashes(afterTexts[j]!)) {
            if (!slot.preExistingMarkers.has(hash) && !newMarkerTool.has(hash)) {
              newMarkerTool.set(hash, slot.toolName);
            }
          }
        }

        const capturedHashes = new Set<string>();
        let ccrCapturedCount = 0;

        if (options.mode !== "ccr") {
          if (newMarkerTool.size > 0) {
            throw new SealViolationError("marker emitted in marker-free mode");
          }
          for (const reported of response.reportedCcrHashes) {
            if (!preExistingViewMarkers.has(reported)) {
              throw new SealViolationError("ccr_hashes reported in marker-free mode");
            }
          }
        } else {
          for (const [hash, toolName] of newMarkerTool) {
            const retrieved = await runtime.headroom.retrieve(hash, {
              timeoutMs: options.timeoutMs,
              signal: headroomSignal,
            });
            if (!retrieved || typeof retrieved.originalContent !== "string" || retrieved.originalContent.length === 0) {
              throw new Error(`CCR retrieve failed for ${hash}`);
            }
            const raw = retrieved.raw;
            const stored = await runtime.ccr.put(
              {
                keyId: runtime.keyId,
                hash,
                comboId: runtime.comboId,
                toolName: typeof raw.tool_name === "string" ? raw.tool_name : toolName,
                originalTokens: typeof raw.original_tokens === "number" ? raw.original_tokens : null,
                originalItemCount: typeof raw.original_item_count === "number" ? raw.original_item_count : null,
                compressedItemCount: typeof raw.compressed_item_count === "number" ? raw.compressed_item_count : null,
                payload: Buffer.from(retrieved.originalContent, "utf8"),
              },
              { store: runtime.store, signal },
            );
            if (!stored) {
              throw new Error(`CCR store failed for ${hash}`);
            }
            capturedHashes.add(hash);
            ccrCapturedCount += 1;
          }
        }

        const nextLiveItems = spliceCompressedSlots(protocol, liveRawItems, slots, afterTexts);
        verifyFullRequestSeal(protocol, liveRawItems, nextLiveItems, callMap, capturedHashes, preExistingLiveMarkers);
        sidecarSucceeded = true;

        const candidateForwarded = [...frozenItems, ...nextLiveItems];
        const candidateSerialized = [...frozenSerialized, ...nextLiveItems.map((item) => JSON.stringify(item))];
        commitResult = await runtime.ledger.commitTurn(
          {
            scope,
            base,
            rawItems,
            forwardedItems: candidateForwarded,
            forwardedSerialized: candidateSerialized,
            ccrHashes: [...frozenCcrHashes, ...capturedHashes],
          },
          { store: runtime.store, signal },
        );
        if (!commitResult.committed) {
          commitResult.release();
          commitResult = null;
          // Never forward compressed bytes that are not recorded in the ledger for the next turn.
          const rawFallback = [...frozenItems, ...liveRawItems];
          runtime.recordMetrics(metricsOf(frozenCount, liveRawItems.length, true, 0, exemptToolResults, "ledger_uncommitted"));
          return finalizeItems(protocol, body, leading, rawItems, rawFallback, frozenCount);
        }
        runtime.recordMetrics(metricsOf(frozenCount, liveRawItems.length, false, ccrCapturedCount, exemptToolResults));
        return finalizeItems(protocol, body, leading, rawItems, commitResult.forwardedItems, frozenCount);
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        if (!options.allowFailOpenOnSidecarError) {
          if (
            (error instanceof HeadroomClientError && error.code === "timeout") ||
            (headroomSignal.aborted && !signal.aborted)
          ) {
            throw new RuleFailure("timed_out");
          }
          throw new RuleFailure("failed");
        }
        // Opt-in fail-open: pass uncompressed live items AND attempt to freeze them in the Prefix Ledger.
        const fallbackItems = [...frozenItems, ...liveRawItems];
        const fallbackSerialized = [...frozenSerialized, ...liveRawItems.map((item) => JSON.stringify(item))];
        try {
          commitResult = await runtime.ledger.commitTurn(
            {
              scope,
              base,
              rawItems,
              forwardedItems: fallbackItems,
              forwardedSerialized: fallbackSerialized,
              ccrHashes: [...frozenCcrHashes],
            },
            { store: runtime.store, signal },
          );
        } catch (commitError) {
          if (signal.aborted) throw signal.reason;
          void commitError;
        }
        const degradedReason: HeadroomDegradedReason = commitResult?.committed
          ? (sidecarSucceeded ? "ledger_uncommitted" : "sidecar_error")
          : (sidecarSucceeded ? "ledger_uncommitted" : "sidecar_and_ledger");
        const finalItems = commitResult?.committed ? commitResult.forwardedItems : fallbackItems;
        runtime.recordMetrics(metricsOf(frozenCount, liveRawItems.length, true, 0, exemptToolResults, degradedReason));
        return finalizeItems(protocol, body, leading, rawItems, finalItems, frozenCount);
      }
    } finally {
      commitResult?.release();
      resolution?.release();
    }
  },
};
