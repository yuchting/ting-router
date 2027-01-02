// Content-free witnesses, synthetic log builder, and verdict logic for the Headroom tier.
import { isDeepStrictEqual } from "node:util";
import type { RequestRecord } from "../../server/inference/telemetry.ts";
import { matchesMcpToolName } from "../../server/mcp/presence.ts";
import { extractCcrMarkerHashes } from "../../server/sidecars/headroom-client.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { comparePrefix } from "../support/referees.ts";
import { promptShape } from "./cache.ts";
import type { ClientName, Json } from "./plan.ts";

export const HEADROOM_LOG_FILE = "service.log";
export const HEADROOM_LOG_COMMAND = "cat service.log";
export const HEADROOM_MCP_SERVER = "ting-router";
export const HEADROOM_MCP_TOOLS = ["ting_router_retrieve_context", "ting_router_read_skill"] as const;
export const HEADROOM_PACK_SLUG = "headroom-inline-pack";
export const HEADROOM_TARGET_REQ_ID = "req-0066";
export const HEADROOM_SURVIVE_REQ_ID = "req-0010";
export const HEADROOM_SHELL_TOOL: Record<ClientName, string> = { claude: "Bash", opencode: "shell" };
export const HEADROOM_ALLOWED_TOOLS: Record<ClientName, readonly string[]> = {
  claude: ["Bash", "mcp__ting-router__ting_router_retrieve_context", "mcp__ting-router__ting_router_read_skill"],
  opencode: ["shell", "ting-router_ting_router_retrieve_context", "ting-router_ting_router_read_skill"],
};

export const HEADROOM_FAILURE_CATEGORIES = [
  "headroom_compression_missing",
  "headroom_retrieve_mismatch",
  "headroom_prefix_changed",
  "headroom_passthrough_modified",
  "headroom_unexpected_marker",
  "headroom_rule_not_applied",
  "headroom_degraded_missing",
  "headroom_frozen_history_compressed",
  "headroom_failopen_modified",
  "headroom_sidecar_lifecycle_failed",
] as const;
export type HeadroomFailureCategory = (typeof HEADROOM_FAILURE_CATEGORIES)[number];

export const HEADROOM_NON_PASSES = ["headroom_unverified"] as const;
export type HeadroomNonPass = (typeof HEADROOM_NON_PASSES)[number];

export type HeadroomAnswerFormat = "exact" | "wrapped" | "other";
export type HeadroomPrefixCause = "none" | "gateway" | "client" | "unobserved";
export type HeadroomFault =
  | "headroom-no-compress"
  | "headroom-retrieve-corrupt"
  | "headroom-prefix-drift"
  | "headroom-passthrough-inject"
  | "headroom-force-degraded"
  | "headroom-inject-marker"
  | "headroom-lost-original"
  | "headroom-compress-frozen";

export interface ObservedToolCall {
  id: string;
  name: string;
  succeeded: boolean;
  output: string;
}

export interface HeadroomCompressReport {
  kind: "compress";
  systemInjected: boolean;
  mcpInjected: boolean;
  compressed: boolean;
  inboundToolBytes: number | null;
  outboundToolBytes: number | null;
  secretRemovedBeforeUpstream: boolean;
  ccrMarkerObserved: boolean;
  retrieved: boolean;
  retrieveCalls: number;
  retrievedContentMatched: boolean;
  retrievedRecompressed: boolean;
  prefixPreserved: boolean | null;
  prefixChangedBy: HeadroomPrefixCause;
  continueCacheRead: number | null;
  continueInput: number | null;
  continuePreviousInput: number | null;
  continueHitRatio: number | null;
  answerFormat: HeadroomAnswerFormat | null;
  continueFormat: HeadroomAnswerFormat | null;
}

export interface HeadroomPassthroughReport {
  kind: "passthrough";
  sessionRecognized: boolean;
  modifierPipeline: string | null;
  modifierSkipReason: string | null;
  sessionBindings: number | null;
  injectionDetected: boolean;
  compressionMarkerDetected: boolean;
  untouched: boolean;
}

export interface HeadroomLosslessReport {
  kind: "lossless";
  systemInjected: boolean;
  mcpCheckPassed: boolean;
  ruleRan: boolean;
  degraded: boolean;
  shellUsed: boolean;
  inboundToolBytes: number | null;
  outboundToolBytes: number | null;
  markerAbsent: boolean;
  prefixPreserved: boolean | null;
  prefixChangedBy: HeadroomPrefixCause;
  continueCacheRead: number | null;
  continueInput: number | null;
  continuePreviousInput: number | null;
  continueHitRatio: number | null;
  answerFormat: HeadroomAnswerFormat | null;
  continueFormat: HeadroomAnswerFormat | null;
}

export interface HeadroomLossyReport {
  kind: "lossy";
  systemInjected: boolean;
  mcpCheckPassed: boolean;
  shellUsed: boolean;
  compressed: boolean;
  inboundToolBytes: number | null;
  outboundToolBytes: number | null;
  surviveValueRetained: boolean;
  secretRemovedBeforeUpstream: boolean;
  markerAbsent: boolean;
  prefixPreserved: boolean | null;
  prefixChangedBy: HeadroomPrefixCause;
  continueCacheRead: number | null;
  continueInput: number | null;
  continuePreviousInput: number | null;
  continueHitRatio: number | null;
  answerFormat: HeadroomAnswerFormat | null;
  continueFormat: HeadroomAnswerFormat | null;
}

export interface HeadroomRestartReport {
  kind: "restart";
  systemInjected: boolean;
  mcpInjected: boolean;
  shellUsed: boolean;
  compressed: boolean;
  inboundToolBytes: number | null;
  outboundToolBytes: number | null;
  surviveValueRetained: boolean;
  secretRemovedBeforeUpstream: boolean;
  ccrMarkerObserved: boolean;
  sidecarRestarted: boolean;
  pidChanged: boolean;
  turn1Retrieved: boolean;
  turn2Retrieved: boolean;
  retrieveCalls: number;
  retrievedExactOriginal: boolean;
  retrievedRecompressed: boolean;
  prefixPreserved: boolean | null;
  prefixChangedBy: HeadroomPrefixCause;
  continueCacheRead: number | null;
  continueInput: number | null;
  continuePreviousInput: number | null;
  continueHitRatio: number | null;
  turn1AnswerFormat: HeadroomAnswerFormat | null;
  turn2AnswerFormat: HeadroomAnswerFormat | null;
}

export interface HeadroomFailopenReport {
  kind: "failopen";
  systemInjected: boolean;
  mcpInjected: boolean;
  shellUsed: boolean;
  sidecarStoppedBeforeTurn1: boolean;
  sidecarRestoredBeforeTurn2: boolean;
  degradedMarked: boolean;
  turn1ForwardedUncompressed: boolean;
  inboundToolBytes: number | null;
  outboundToolBytes: number | null;
  turn2ToolBytes: number | null;
  markerAbsent: boolean;
  frozenHistoryCompressed: boolean;
  turn2FrozenItems: number | null;
  prefixPreserved: boolean | null;
  prefixChangedBy: HeadroomPrefixCause;
  continueCacheRead: number | null;
  continueInput: number | null;
  continuePreviousInput: number | null;
  continueHitRatio: number | null;
  answerFormat: HeadroomAnswerFormat | null;
  continueFormat: HeadroomAnswerFormat | null;
}

export type HeadroomReport =
  | HeadroomCompressReport
  | HeadroomPassthroughReport
  | HeadroomLosslessReport
  | HeadroomLossyReport
  | HeadroomRestartReport
  | HeadroomFailopenReport;

/** Deterministic 132-line synthetic log: decoy ERRORs keep Headroom's log compressor dropping INFO req-0066. */
export function buildHeadroomLog(secretCode: string, surviveCode?: string): string {
  return Array.from({ length: 132 }, (_, i) => {
    const mins = String(Math.floor(i / 60)).padStart(2, "0");
    const secs = String(i % 60).padStart(2, "0");
    const ts = `2027-01-01T00:${mins}:${secs}.000Z`;
    const worker = `worker-${i % 4}`;
    const req = `req-${String(i).padStart(4, "0")}`;
    if (i === 10) {
      const errorCode = surviveCode === undefined ? "" : `error_code=${surviveCode} `;
      return `${ts} ERROR [${worker}] request_id=${req} status=500 latency=42ms msg=${errorCode}transient timeout on upstream pool`;
    }
    if (i === 115) {
      return `${ts} ERROR [${worker}] request_id=${req} status=500 latency=42ms msg=transient timeout on upstream pool`;
    }
    if (i === 66) {
      return `${ts} INFO [${worker}] request_id=${req} status=200 latency=${10 + (i % 30)}ms msg=audit_code=${secretCode} handled normally`;
    }
    return `${ts} INFO [${worker}] request_id=${req} status=200 latency=${10 + (i % 30)}ms msg=handled normally`;
  }).join("\n");
}

const WRAPPING = /^[\s`*"'‘’“”]*$/;

/** Accepts exact text or optional surrounding whitespace, backticks, asterisks, or quotes. */
export function matchAnswerFormat(text: string, expected: string): HeadroomAnswerFormat {
  if (text === expected) return "exact";
  const at = text.indexOf(expected);
  if (at === -1) return "other";
  return WRAPPING.test(text.slice(0, at)) && WRAPPING.test(text.slice(at + expected.length)) ? "wrapped" : "other";
}

function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(asText).filter(Boolean).join("\n");
  if (value && typeof value === "object") {
    const obj = value as Json;
    if (typeof obj.text === "string") return obj.text;
    if (typeof obj.content === "string" || Array.isArray(obj.content)) return asText(obj.content);
    return JSON.stringify(value);
  }
  return "";
}

function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function instructionText(protocol: Protocol, body: Json | undefined): string {
  if (!body) return "";
  if (protocol === "anthropic-messages") return asText(body.system);
  if (protocol === "openai-responses") return asText(body.instructions);
  const messages = Array.isArray(body.messages) ? body.messages : [];
  return messages
    .filter((entry): entry is Json => isRecord(entry) && (entry.role === "system" || entry.role === "developer"))
    .map((entry) => asText(entry.content))
    .join("\n");
}

function hasTag(protocol: Protocol, body: Json | undefined, tag: string): boolean {
  if (!body) return false;
  return instructionText(protocol, body).includes(tag);
}

function hasAnyTag(protocol: Protocol, body: Json | undefined, tags: readonly string[]): boolean {
  if (!body) return false;
  const serialized = JSON.stringify(body);
  return tags.some((tag) => serialized.includes(tag) || hasTag(protocol, body, tag));
}

function hasCcrMarkerInValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (extractCcrMarkerHashes(value).length > 0) return true;
  const serialized = JSON.stringify(value);
  return /<<ccr:|Retrieve (?:more|original):\s*hash=/i.test(serialized);
}

function hasCcrMarkerInBody(body: Json | undefined): boolean {
  return body !== undefined && hasCcrMarkerInValue(body);
}

/** Scans conversation items only, avoiding false matches on `<ting-router-mcp>` system guide examples. */
function hasCcrMarkerInConversation(protocol: Protocol, body: Json | undefined): boolean {
  if (!body) return false;
  const raw = body[protocol === "openai-responses" ? "input" : "messages"];
  if (!Array.isArray(raw)) return hasCcrMarkerInValue(raw);
  const items = protocol === "openai-chat"
    ? raw.filter((entry) => !isRecord(entry) || (entry.role !== "system" && entry.role !== "developer"))
    : raw;
  return hasCcrMarkerInValue(items);
}

/** Unwraps Claude Code's JSON-serialized MCP `structuredContent` envelope when present. */
function unwrapMcpRetrieveText(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      isRecord(parsed) &&
      parsed.ok === true &&
      typeof parsed.text === "string" &&
      typeof parsed.totalBytes === "number" &&
      typeof parsed.offset === "number" &&
      typeof parsed.truncated === "boolean"
    ) {
      return parsed.text;
    }
  } catch {
    // Plain text MCP tool output (e.g. OpenCode).
  }
  return raw;
}

function extractToolResultText(protocol: Protocol, body: Json | undefined, callId: string): string | null {
  if (!body) return null;
  const items = Array.isArray(body[protocol === "openai-responses" ? "input" : "messages"])
    ? (body[protocol === "openai-responses" ? "input" : "messages"] as unknown[])
    : [];
  for (const raw of items) {
    if (!isRecord(raw)) continue;
    if (protocol === "openai-chat" && raw.role === "tool" && raw.tool_call_id === callId) {
      return asText(raw.content);
    }
    if (protocol === "openai-responses" && raw.type === "function_call_output" && raw.call_id === callId) {
      return asText(raw.output);
    }
    if (protocol === "anthropic-messages" && raw.role === "user" && Array.isArray(raw.content)) {
      for (const block of raw.content) {
        if (isRecord(block) && block.type === "tool_result" && block.tool_use_id === callId) {
          return asText(block.content);
        }
      }
    }
  }
  return null;
}

interface RetrieveCallArgs {
  hash: string;
  query?: string;
  offset?: number;
  limit?: number;
}

const RETRIEVE_MAX_LIMIT = 32 * 1024;

function extractCallArgs(protocol: Protocol, body: Json | undefined, callId: string): RetrieveCallArgs | null {
  if (!body) return null;
  const items = Array.isArray(body[protocol === "openai-responses" ? "input" : "messages"])
    ? (body[protocol === "openai-responses" ? "input" : "messages"] as unknown[])
    : [];
  let args: unknown;
  for (const raw of items) {
    if (!isRecord(raw)) continue;
    if (protocol === "anthropic-messages" && raw.role === "assistant" && Array.isArray(raw.content)) {
      for (const block of raw.content) {
        if (isRecord(block) && block.type === "tool_use" && block.id === callId) {
          args = block.input;
          break;
        }
      }
    } else if (protocol === "openai-chat" && raw.role === "assistant" && Array.isArray(raw.tool_calls)) {
      for (const tc of raw.tool_calls) {
        if (isRecord(tc) && tc.id === callId && isRecord(tc.function)) {
          args = tc.function.arguments;
          break;
        }
      }
    } else if (protocol === "openai-responses" && raw.type === "function_call" && raw.call_id === callId) {
      args = raw.arguments;
      break;
    }
  }
  if (typeof args === "string") {
    try {
      args = JSON.parse(args) as unknown;
    } catch {
      return null;
    }
  }
  if (!isRecord(args) || typeof args.hash !== "string") return null;
  const out: RetrieveCallArgs = { hash: args.hash };
  if (typeof args.query === "string") out.query = args.query;
  if (typeof args.offset === "number" && Number.isSafeInteger(args.offset)) out.offset = args.offset;
  if (typeof args.limit === "number" && Number.isSafeInteger(args.limit)) out.limit = args.limit;
  return out;
}

function extractCallHashArg(protocol: Protocol, body: Json | undefined, callId: string): string | null {
  return extractCallArgs(protocol, body, callId)?.hash ?? null;
}

function isContinuationByte(buf: Buffer, pos: number): boolean {
  return pos > 0 && pos < buf.length && (buf[pos]! & 0xc0) === 0x80;
}

/** Matches `CcrRetrieveContextBackend` filtering and UTF-8 safe byte slicing. */
function expectedRetrieveSlice(originalText: string, args: RetrieveCallArgs): string {
  let content = originalText;
  if (args.query !== undefined && args.query.length > 0) {
    const needle = args.query.toLowerCase();
    content = content
      .split("\n")
      .filter((line) => line.toLowerCase().includes(needle))
      .join("\n");
  }
  const buf = Buffer.from(content, "utf8");
  const totalBytes = buf.length;
  const requestedOffset = args.offset ?? 0;
  const requestedLimit = Math.min(args.limit ?? RETRIEVE_MAX_LIMIT, RETRIEVE_MAX_LIMIT);
  let start = Math.min(Math.max(0, requestedOffset), totalBytes);
  while (start < totalBytes && isContinuationByte(buf, start)) start += 1;
  let end = Math.min(start + requestedLimit, totalBytes);
  while (end > start && end < totalBytes && isContinuationByte(buf, end)) end -= 1;
  return buf.subarray(start, end).toString("utf8");
}

function checkPrefixPreserved(
  protocol: Protocol,
  inbound: readonly (Json | undefined)[],
  outbound: readonly (Json | undefined)[],
  turn1Posts: number,
): { prefixPreserved: boolean | null; prefixChangedBy: HeadroomPrefixCause } {
  if (outbound.length < 2) {
    return { prefixPreserved: null, prefixChangedBy: "unobserved" };
  }
  let changed: HeadroomPrefixCause = "none";
  for (let i = 1; i < outbound.length; i += 1) {
    const prevOut = outbound[i - 1];
    const nextOut = outbound[i];
    if (!prevOut || !nextOut) {
      changed = "unobserved";
      break;
    }
    const outDiff = comparePrefix(protocol, prevOut, nextOut, { shorthand: true });
    if (outDiff !== null) {
      const prevIn = inbound[i - 1];
      const nextIn = inbound[i];
      const inDiff = prevIn && nextIn ? comparePrefix(protocol, prevIn, nextIn, { shorthand: true }) : null;
      changed = inDiff !== null ? "client" : "gateway";
      break;
    }
  }
  if (changed === "none") {
    if (outbound.length > turn1Posts && turn1Posts > 0) {
      return { prefixPreserved: true, prefixChangedBy: "none" };
    }
    return { prefixPreserved: null, prefixChangedBy: "unobserved" };
  }
  if (changed === "unobserved") {
    return { prefixPreserved: null, prefixChangedBy: "unobserved" };
  }
  return { prefixPreserved: false, prefixChangedBy: changed };
}

function continueCacheStats(
  outboundLength: number,
  turn1Posts: number,
  perRequestUsage: readonly { input: number | null; cacheRead: number | null }[],
): { continueCacheRead: number | null; continueInput: number | null; continuePreviousInput: number | null; continueHitRatio: number | null } {
  const hasTurn2 = outboundLength > turn1Posts && turn1Posts > 0;
  const continueUsage = hasTurn2 ? perRequestUsage[turn1Posts] : undefined;
  const previousUsage = hasTurn2 ? perRequestUsage[turn1Posts - 1] : undefined;
  const continueCacheRead = continueUsage?.cacheRead ?? null;
  const continueInput = continueUsage?.input ?? null;
  const continuePreviousInput = previousUsage?.input ?? null;
  const continueHitRatio =
    continueCacheRead !== null && continuePreviousInput !== null && continuePreviousInput > 0
      ? continueCacheRead / continuePreviousInput
      : null;
  return { continueCacheRead, continueInput, continuePreviousInput, continueHitRatio };
}

function locateShellToolResult(
  protocol: Protocol,
  turn1Calls: readonly ObservedToolCall[],
  inbound: readonly (Json | undefined)[],
  outbound: readonly (Json | undefined)[],
  maxIndex = outbound.length,
): { callId: string; index: number; inText: string | null; outText: string } | null {
  const shellCalls = turn1Calls.filter(({ name }) => name === "Bash" || name === "shell");
  const limit = Math.min(outbound.length, maxIndex);
  for (const call of shellCalls) {
    for (let i = 1; i < limit; i += 1) {
      const outText = extractToolResultText(protocol, outbound[i], call.id);
      if (outText === null) continue;
      const inText = extractToolResultText(protocol, inbound[i], call.id);
      return { callId: call.id, index: i, inText, outText };
    }
  }
  return null;
}

function checkSystemAndMcp(
  protocol: Protocol,
  outbound: readonly (Json | undefined)[],
  requests: readonly (RequestRecord | undefined)[],
): { systemInjected: boolean; mcpInjected: boolean; mcpCheckPassed: boolean } {
  const appliedRequests = requests.filter((rec): rec is RequestRecord => rec !== undefined && rec.modifierPipeline === "applied");
  const systemInjected =
    outbound.length > 0 &&
    outbound.every((body) => hasTag(protocol, body, "<ting-router-system>")) &&
    appliedRequests.length === outbound.length;
  const mcpCheckPassed =
    outbound.length > 0 &&
    appliedRequests.length === outbound.length &&
    appliedRequests.every((rec) => rec.mcpCheck === "passed");
  const mcpInjected =
    outbound.length > 0 &&
    outbound.every((body) => hasTag(protocol, body, "<ting-router-mcp>")) &&
    mcpCheckPassed;
  return { systemInjected, mcpInjected, mcpCheckPassed };
}

export interface InspectCompressInput {
  protocol: Protocol;
  secretCode: string;
  continueToken: string;
  turn1Calls: readonly ObservedToolCall[];
  turn1Text: string | null;
  turn2Text: string | null;
  turn1Posts: number;
  inbound: readonly (Json | undefined)[];
  outbound: readonly (Json | undefined)[];
  requests: readonly (RequestRecord | undefined)[];
  perRequestUsage: readonly { input: number | null; cacheRead: number | null }[];
}

/** Builds a content-free report for a Headroom compression + retrieval + continuation case. */
export function inspectHeadroomCompress(input: InspectCompressInput): HeadroomCompressReport {
  const {
    protocol,
    secretCode,
    continueToken,
    turn1Calls,
    turn1Text,
    turn2Text,
    turn1Posts,
    inbound,
    outbound,
    requests,
    perRequestUsage,
  } = input;

  const appliedRequests = requests.filter((rec): rec is RequestRecord => rec !== undefined && rec.modifierPipeline === "applied");
  const systemInjected =
    outbound.length > 0 &&
    outbound.every((body) => hasTag(protocol, body, "<ting-router-system>")) &&
    appliedRequests.length === outbound.length;
  const mcpInjected =
    outbound.length > 0 &&
    outbound.every((body) => hasTag(protocol, body, "<ting-router-mcp>")) &&
    appliedRequests.every((rec) => rec.mcpCheck === "passed");

  // Locate the Bash/shell tool call carrying the synthetic log.
  const shellCalls = turn1Calls.filter(({ name }) => name === "Bash" || name === "shell");
  let inboundToolBytes: number | null = null;
  let outboundToolBytes: number | null = null;
  let secretRemovedBeforeUpstream = false;
  let ccrMarkerObserved = false;
  let compressed = false;
  const observedHashes = new Set<string>();

  for (const call of shellCalls) {
    for (let i = 1; i < outbound.length; i += 1) {
      const outText = extractToolResultText(protocol, outbound[i], call.id);
      if (outText === null) continue;
      const inText = extractToolResultText(protocol, inbound[i], call.id);
      if (inText !== null) {
        inboundToolBytes = Buffer.byteLength(inText, "utf8");
      }
      outboundToolBytes = Buffer.byteLength(outText, "utf8");
      const hashes = extractCcrMarkerHashes(outText);
      for (const h of hashes) observedHashes.add(h);
      const markerPresent = hashes.length > 0;
      const inHasSecret = inText !== null && inText.includes(secretCode);
      const outHasSecret = outText.includes(secretCode);
      const strictlyShorter = inboundToolBytes !== null && outboundToolBytes < inboundToolBytes;
      const hrRule = requests[i]?.modifier?.rules.find((r) => r.type === "headroom-compress");
      const ruleChanged = hrRule !== undefined && hrRule.changed === true && !hrRule.degraded;
      if (markerPresent) ccrMarkerObserved = true;
      if (inHasSecret && !outHasSecret) secretRemovedBeforeUpstream = true;
      if (inHasSecret && strictlyShorter && !outHasSecret && markerPresent && ruleChanged) {
        compressed = true;
      }
      break;
    }
  }

  // Match retrieve calls against hashes observed in the compressed shell output.
  const retrieveCallsAll = turn1Calls.filter(({ name }) => matchesMcpToolName(name, "ting_router_retrieve_context"));
  let validHashRetrieveCount = 0;
  let retrievedContentMatched = false;
  let retrievedRecompressed = false;

  for (const call of retrieveCallsAll) {
    let calledHash: string | null = null;
    let outRetrieveText: string | null = null;
    for (let i = 1; i < outbound.length; i += 1) {
      if (calledHash === null) {
        calledHash = extractCallHashArg(protocol, inbound[i], call.id) ?? extractCallHashArg(protocol, outbound[i], call.id);
      }
      if (outRetrieveText === null) {
        outRetrieveText = extractToolResultText(protocol, outbound[i], call.id);
      }
    }
    if (calledHash === null || !observedHashes.has(calledHash)) continue;
    validHashRetrieveCount += 1;
    const clientHasSecret = call.succeeded && call.output.includes(secretCode);
    const outboundHasSecret = outRetrieveText !== null && outRetrieveText.includes(secretCode);
    const recompressed = outRetrieveText !== null && extractCcrMarkerHashes(outRetrieveText).length > 0;
    if (recompressed) retrievedRecompressed = true;
    if (clientHasSecret && outboundHasSecret && !recompressed) {
      retrievedContentMatched = true;
    }
  }

  const retrieved = validHashRetrieveCount > 0;

  // Check prefix preservation across consecutive outbound requests (including Turn 2).
  let prefixPreserved: boolean | null = null;
  let prefixChangedBy: HeadroomPrefixCause = "unobserved";
  if (outbound.length >= 2) {
    let changed: HeadroomPrefixCause = "none";
    for (let i = 1; i < outbound.length; i += 1) {
      const prevOut = outbound[i - 1];
      const nextOut = outbound[i];
      if (!prevOut || !nextOut) {
        changed = "unobserved";
        break;
      }
      const outDiff = comparePrefix(protocol, prevOut, nextOut, { shorthand: true });
      if (outDiff !== null) {
        const prevIn = inbound[i - 1];
        const nextIn = inbound[i];
        const inDiff = prevIn && nextIn ? comparePrefix(protocol, prevIn, nextIn, { shorthand: true }) : null;
        changed = inDiff !== null ? "client" : "gateway";
        break;
      }
    }
    if (changed === "none") {
      if (outbound.length > turn1Posts && turn1Posts > 0) {
        prefixPreserved = true;
        prefixChangedBy = "none";
      } else {
        prefixPreserved = null;
        prefixChangedBy = "unobserved";
      }
    } else if (changed === "unobserved") {
      prefixPreserved = null;
      prefixChangedBy = "unobserved";
    } else {
      prefixPreserved = false;
      prefixChangedBy = changed;
    }
  }

  const hasTurn2 = outbound.length > turn1Posts && turn1Posts > 0;
  const continueUsage = hasTurn2 ? perRequestUsage[turn1Posts] : undefined;
  const previousUsage = hasTurn2 ? perRequestUsage[turn1Posts - 1] : undefined;
  const continueCacheRead = continueUsage?.cacheRead ?? null;
  const continueInput = continueUsage?.input ?? null;
  const continuePreviousInput = previousUsage?.input ?? null;
  const continueHitRatio =
    continueCacheRead !== null && continuePreviousInput !== null && continuePreviousInput > 0
      ? continueCacheRead / continuePreviousInput
      : null;

  return {
    kind: "compress",
    systemInjected,
    mcpInjected,
    compressed,
    inboundToolBytes,
    outboundToolBytes,
    secretRemovedBeforeUpstream,
    ccrMarkerObserved,
    retrieved,
    retrieveCalls: retrieveCallsAll.length,
    retrievedContentMatched,
    retrievedRecompressed,
    prefixPreserved,
    prefixChangedBy,
    continueCacheRead,
    continueInput,
    continuePreviousInput,
    continueHitRatio,
    answerFormat: turn1Text === null ? null : matchAnswerFormat(turn1Text, secretCode),
    continueFormat: turn2Text === null ? null : matchAnswerFormat(turn2Text, continueToken),
  };
}

export interface InspectPassthroughInput {
  client: ClientName;
  protocol: Protocol;
  inbound: Json | undefined;
  outbound: Json | undefined;
  request: RequestRecord | undefined;
  sessionBindings: number | null;
}

/** Builds a content-free report verifying a tool-less request passed through untouched. */
export function inspectHeadroomPassthrough(input: InspectPassthroughInput): HeadroomPassthroughReport {
  const { client, protocol, inbound, outbound, request, sessionBindings } = input;
  const expectedSource = client === "claude" ? "claude-code" : "opencode";
  const sessionRecognized = request?.session === expectedSource;
  const modifierPipeline = request?.modifierPipeline ?? null;
  const modifierSkipReason = request?.modifierSkipReason ?? null;

  const tags = ["<ting-router-system>", "<ting-router-mcp>"] as const;
  const injectionDetected = hasAnyTag(protocol, outbound, tags) && !hasAnyTag(protocol, inbound, tags);
  const compressionMarkerDetected = hasCcrMarkerInBody(outbound) && !hasCcrMarkerInBody(inbound);
  const sameShape =
    inbound !== undefined &&
    outbound !== undefined &&
    isDeepStrictEqual(promptShape(protocol, inbound, false), promptShape(protocol, outbound, false));
  const modifierUntouched = request?.modifier === null || request?.modifier?.binding === "skipped";

  const untouched =
    sameShape &&
    !injectionDetected &&
    !compressionMarkerDetected &&
    sessionRecognized &&
    modifierPipeline === "no_tools" &&
    modifierSkipReason === "no_tools" &&
    sessionBindings === 0 &&
    modifierUntouched;

  return {
    kind: "passthrough",
    sessionRecognized,
    modifierPipeline,
    modifierSkipReason,
    sessionBindings,
    injectionDetected,
    compressionMarkerDetected,
    untouched,
  };
}

export interface HeadroomVerdict {
  outcome: "passed" | "failed" | "headroom_unverified" | "model_wrong_answer";
  category:
    | "none"
    | HeadroomFailureCategory
    | HeadroomNonPass
    | "model_wrong_answer"
    | "client_failed"
    | "marker_missing";
}

export interface JudgeCompressContext {
  turn1Finished: boolean;
  turn2Finished: boolean;
  answersComplete: boolean;
  requestCount: boolean;
  clientConfined: boolean | null;
}

/**
 * Verdicts for the Headroom compression case:
 * - Compression/injection/retrieval-integrity/prefix defects are failures.
 * - Model skipping retrieval is `headroom_unverified` (separate non-pass).
 * - Model retrieving properly but answering wrongly is `model_wrong_answer` (separate non-pass).
 */
export function judgeHeadroomCompress(report: HeadroomCompressReport, ctx: JudgeCompressContext): HeadroomVerdict {
  if (!report.compressed || !report.systemInjected || !report.mcpInjected) {
    return { outcome: "failed", category: "headroom_compression_missing" };
  }
  if (report.retrieved && (!report.retrievedContentMatched || report.retrievedRecompressed)) {
    return { outcome: "failed", category: "headroom_retrieve_mismatch" };
  }
  if (report.prefixPreserved === false) {
    return { outcome: "failed", category: "headroom_prefix_changed" };
  }
  if (!ctx.turn1Finished || !ctx.turn2Finished || !ctx.answersComplete || !ctx.requestCount || ctx.clientConfined === false) {
    return { outcome: "failed", category: "client_failed" };
  }
  if (!report.retrieved) {
    return { outcome: "headroom_unverified", category: "headroom_unverified" };
  }
  if (
    report.answerFormat === null ||
    report.answerFormat === "other" ||
    report.continueFormat === null ||
    report.continueFormat === "other"
  ) {
    return { outcome: "model_wrong_answer", category: "model_wrong_answer" };
  }
  return { outcome: "passed", category: "none" };
}

/** Verdicts for the Headroom tool-less passthrough case. */
export function judgeHeadroomPassthrough(report: HeadroomPassthroughReport, markerMatched: boolean): HeadroomVerdict {
  if (!report.untouched) {
    return { outcome: "failed", category: "headroom_passthrough_modified" };
  }
  if (!markerMatched) {
    return { outcome: "failed", category: "marker_missing" };
  }
  return { outcome: "passed", category: "none" };
}

export interface InspectLosslessInput {
  protocol: Protocol;
  surviveCode: string;
  continueToken: string;
  turn1Calls: readonly ObservedToolCall[];
  turn1Text: string | null;
  turn2Text: string | null;
  turn1Posts: number;
  inbound: readonly (Json | undefined)[];
  outbound: readonly (Json | undefined)[];
  requests: readonly (RequestRecord | undefined)[];
  perRequestUsage: readonly { input: number | null; cacheRead: number | null }[];
}

/** Content-free inspector for Headroom `lossless` mode (never requires a byte saving). */
export function inspectHeadroomLossless(input: InspectLosslessInput): HeadroomLosslessReport {
  const { protocol, surviveCode, continueToken, turn1Calls, turn1Text, turn2Text, turn1Posts, inbound, outbound, requests, perRequestUsage } = input;
  const { systemInjected, mcpCheckPassed } = checkSystemAndMcp(protocol, outbound, requests);
  const shell = locateShellToolResult(protocol, turn1Calls, inbound, outbound);
  const shellUsed = shell !== null;
  const inboundToolBytes = shell?.inText != null ? Buffer.byteLength(shell.inText, "utf8") : null;
  const outboundToolBytes = shell ? Buffer.byteLength(shell.outText, "utf8") : null;
  const hrRule = shell ? requests[shell.index]?.modifier?.rules.find((r) => r.type === "headroom-compress") : undefined;
  const anyDegraded = requests.some((rec) => rec?.modifier?.rules.some((r) => r.type === "headroom-compress" && r.degraded === true) === true);
  const degraded = hrRule?.degraded === true || anyDegraded;
  const ruleRan = hrRule !== undefined && hrRule.degraded === false && hrRule.failure === undefined && (hrRule.liveItems ?? 0) > 0 && !anyDegraded;
  const markerAbsent = outbound.every((body) => !hasCcrMarkerInConversation(protocol, body));
  const { prefixPreserved, prefixChangedBy } = checkPrefixPreserved(protocol, inbound, outbound, turn1Posts);
  const cacheStats = continueCacheStats(outbound.length, turn1Posts, perRequestUsage);

  return {
    kind: "lossless",
    systemInjected,
    mcpCheckPassed,
    ruleRan,
    degraded,
    shellUsed,
    inboundToolBytes,
    outboundToolBytes,
    markerAbsent,
    prefixPreserved,
    prefixChangedBy,
    ...cacheStats,
    answerFormat: turn1Text === null ? null : matchAnswerFormat(turn1Text, surviveCode),
    continueFormat: turn2Text === null ? null : matchAnswerFormat(turn2Text, continueToken),
  };
}

export function judgeHeadroomLossless(report: HeadroomLosslessReport, ctx: JudgeCompressContext): HeadroomVerdict {
  if (!report.markerAbsent) {
    return { outcome: "failed", category: "headroom_unexpected_marker" };
  }
  if (!report.systemInjected || !report.mcpCheckPassed || (report.shellUsed && !report.ruleRan)) {
    return { outcome: "failed", category: "headroom_rule_not_applied" };
  }
  if (report.prefixPreserved === false) {
    return { outcome: "failed", category: "headroom_prefix_changed" };
  }
  if (!report.shellUsed) {
    if (!ctx.turn1Finished || !ctx.answersComplete || !ctx.requestCount || ctx.clientConfined === false) {
      return { outcome: "failed", category: "client_failed" };
    }
    return { outcome: "headroom_unverified", category: "headroom_unverified" };
  }
  if (!ctx.turn1Finished || !ctx.turn2Finished || !ctx.answersComplete || !ctx.requestCount || ctx.clientConfined === false) {
    return { outcome: "failed", category: "client_failed" };
  }
  if (
    report.answerFormat === null ||
    report.answerFormat === "other" ||
    report.continueFormat === null ||
    report.continueFormat === "other"
  ) {
    return { outcome: "model_wrong_answer", category: "model_wrong_answer" };
  }
  return { outcome: "passed", category: "none" };
}

export interface InspectLossyInput {
  protocol: Protocol;
  surviveCode: string;
  secretCode: string;
  continueToken: string;
  turn1Calls: readonly ObservedToolCall[];
  turn1Text: string | null;
  turn2Text: string | null;
  turn1Posts: number;
  inbound: readonly (Json | undefined)[];
  outbound: readonly (Json | undefined)[];
  requests: readonly (RequestRecord | undefined)[];
  perRequestUsage: readonly { input: number | null; cacheRead: number | null }[];
}

/** Content-free inspector for Headroom `lossy_inline` mode. */
export function inspectHeadroomLossy(input: InspectLossyInput): HeadroomLossyReport {
  const { protocol, surviveCode, secretCode, continueToken, turn1Calls, turn1Text, turn2Text, turn1Posts, inbound, outbound, requests, perRequestUsage } = input;
  const { systemInjected, mcpCheckPassed } = checkSystemAndMcp(protocol, outbound, requests);
  const shell = locateShellToolResult(protocol, turn1Calls, inbound, outbound);
  const shellUsed = shell !== null;
  const inboundToolBytes = shell?.inText != null ? Buffer.byteLength(shell.inText, "utf8") : null;
  const outboundToolBytes = shell ? Buffer.byteLength(shell.outText, "utf8") : null;
  const hrRule = shell ? requests[shell.index]?.modifier?.rules.find((r) => r.type === "headroom-compress") : undefined;
  const strictlySmaller = inboundToolBytes !== null && outboundToolBytes !== null && outboundToolBytes < inboundToolBytes;
  const compressed = strictlySmaller && hrRule !== undefined && hrRule.changed === true && !hrRule.degraded;
  const surviveValueRetained = shell !== null && shell.inText !== null && shell.inText.includes(surviveCode) && shell.outText.includes(surviveCode);
  const secretRemovedBeforeUpstream = shell !== null && shell.inText !== null && shell.inText.includes(secretCode) && !shell.outText.includes(secretCode);
  const markerAbsent = outbound.every((body) => !hasCcrMarkerInConversation(protocol, body));
  const { prefixPreserved, prefixChangedBy } = checkPrefixPreserved(protocol, inbound, outbound, turn1Posts);
  const cacheStats = continueCacheStats(outbound.length, turn1Posts, perRequestUsage);

  return {
    kind: "lossy",
    systemInjected,
    mcpCheckPassed,
    shellUsed,
    compressed,
    inboundToolBytes,
    outboundToolBytes,
    surviveValueRetained,
    secretRemovedBeforeUpstream,
    markerAbsent,
    prefixPreserved,
    prefixChangedBy,
    ...cacheStats,
    answerFormat: turn1Text === null ? null : matchAnswerFormat(turn1Text, surviveCode),
    continueFormat: turn2Text === null ? null : matchAnswerFormat(turn2Text, continueToken),
  };
}

export function judgeHeadroomLossy(report: HeadroomLossyReport, ctx: JudgeCompressContext): HeadroomVerdict {
  if (!report.markerAbsent) {
    return { outcome: "failed", category: "headroom_unexpected_marker" };
  }
  if (!report.systemInjected || !report.mcpCheckPassed || (report.shellUsed && (!report.compressed || !report.surviveValueRetained))) {
    return { outcome: "failed", category: "headroom_compression_missing" };
  }
  if (report.prefixPreserved === false) {
    return { outcome: "failed", category: "headroom_prefix_changed" };
  }
  if (!report.shellUsed) {
    if (!ctx.turn1Finished || !ctx.answersComplete || !ctx.requestCount || ctx.clientConfined === false) {
      return { outcome: "failed", category: "client_failed" };
    }
    return { outcome: "headroom_unverified", category: "headroom_unverified" };
  }
  if (!ctx.turn1Finished || !ctx.turn2Finished || !ctx.answersComplete || !ctx.requestCount || ctx.clientConfined === false) {
    return { outcome: "failed", category: "client_failed" };
  }
  if (
    report.answerFormat === null ||
    report.answerFormat === "other" ||
    report.continueFormat === null ||
    report.continueFormat === "other"
  ) {
    return { outcome: "model_wrong_answer", category: "model_wrong_answer" };
  }
  return { outcome: "passed", category: "none" };
}

export interface InspectRestartInput {
  protocol: Protocol;
  surviveCode: string;
  secretCode: string;
  turn1Calls: readonly ObservedToolCall[];
  turn2Calls: readonly ObservedToolCall[];
  turn1Text: string | null;
  turn2Text: string | null;
  turn1Posts: number;
  sidecarRestarted: boolean;
  pidChanged: boolean;
  inbound: readonly (Json | undefined)[];
  outbound: readonly (Json | undefined)[];
  requests: readonly (RequestRecord | undefined)[];
  perRequestUsage: readonly { input: number | null; cacheRead: number | null }[];
}

/** Content-free inspector for CCR compression with a managed sidecar restart between Turn 1 and Turn 2. */
export function inspectHeadroomRestart(input: InspectRestartInput): HeadroomRestartReport {
  const {
    protocol,
    surviveCode,
    secretCode,
    turn1Calls,
    turn2Calls,
    turn1Text,
    turn2Text,
    turn1Posts,
    sidecarRestarted,
    pidChanged,
    inbound,
    outbound,
    requests,
    perRequestUsage,
  } = input;
  const { systemInjected, mcpInjected } = checkSystemAndMcp(protocol, outbound, requests);
  const shell = locateShellToolResult(protocol, turn1Calls, inbound, outbound, turn1Posts > 0 ? turn1Posts : outbound.length);
  const shellUsed = shell !== null;
  const inboundToolBytes = shell?.inText != null ? Buffer.byteLength(shell.inText, "utf8") : null;
  const outboundToolBytes = shell ? Buffer.byteLength(shell.outText, "utf8") : null;
  const observedHashes = new Set<string>();
  let ccrMarkerObserved = false;
  let secretRemovedBeforeUpstream = false;
  let surviveValueRetained = false;
  let compressed = false;

  if (shell) {
    const hashes = extractCcrMarkerHashes(shell.outText);
    for (const h of hashes) observedHashes.add(h);
    ccrMarkerObserved = hashes.length > 0;
    const inHasSecret = shell.inText !== null && shell.inText.includes(secretCode);
    const outHasSecret = shell.outText.includes(secretCode);
    secretRemovedBeforeUpstream = inHasSecret && !outHasSecret;
    surviveValueRetained = shell.inText !== null && shell.inText.includes(surviveCode) && shell.outText.includes(surviveCode);
    const strictlySmaller = inboundToolBytes !== null && outboundToolBytes !== null && outboundToolBytes < inboundToolBytes;
    const hrRule = requests[shell.index]?.modifier?.rules.find((r) => r.type === "headroom-compress");
    const ruleChanged = hrRule !== undefined && hrRule.changed === true && !hrRule.degraded;
    compressed = inHasSecret && strictlySmaller && !outHasSecret && ccrMarkerObserved && ruleChanged;
  }

  const turn1RetrieveCalls = turn1Calls.filter(({ name }) => matchesMcpToolName(name, "ting_router_retrieve_context"));
  const turn2RetrieveCalls = turn2Calls.filter(({ name }) => matchesMcpToolName(name, "ting_router_retrieve_context"));
  const turn1Retrieved = turn1RetrieveCalls.length > 0;

  let validTurn2RetrieveCount = 0;
  let retrievedRecompressed = false;
  let allMatched = true;
  let checkedAny = false;

  const inspectRetrieve = (call: ObservedToolCall, fromIdx: number, isTurn2: boolean) => {
    let args: RetrieveCallArgs | null = null;
    let inRetrieveText: string | null = null;
    let outRetrieveText: string | null = null;
    for (let i = fromIdx; i < outbound.length; i += 1) {
      if (args === null) {
        args = extractCallArgs(protocol, inbound[i], call.id) ?? extractCallArgs(protocol, outbound[i], call.id);
      }
      if (outRetrieveText === null) {
        outRetrieveText = extractToolResultText(protocol, outbound[i], call.id);
        if (outRetrieveText !== null) {
          inRetrieveText = extractToolResultText(protocol, inbound[i], call.id);
        }
      }
    }
    if (args === null || !observedHashes.has(args.hash)) {
      return;
    }
    if (isTurn2) validTurn2RetrieveCount += 1;
    checkedAny = true;
    const recompressed = outRetrieveText !== null && extractCcrMarkerHashes(outRetrieveText).length > 0;
    if (recompressed) retrievedRecompressed = true;
    const shellOriginal = shell?.inText ?? null;
    const expected = shellOriginal === null ? null : expectedRetrieveSlice(shellOriginal, args);
    const unwrapped = outRetrieveText === null ? null : unwrapMcpRetrieveText(outRetrieveText);
    const hasSecretIfTargeted = args.query === undefined || !expected?.includes(secretCode) ? true : unwrapped?.includes(secretCode) === true;
    const exactMatch =
      call.succeeded &&
      expected !== null &&
      outRetrieveText !== null &&
      inRetrieveText === outRetrieveText &&
      unwrapped === expected &&
      hasSecretIfTargeted &&
      !recompressed;
    if (!exactMatch) allMatched = false;
  };

  for (const call of turn1RetrieveCalls) inspectRetrieve(call, 1, false);
  for (const call of turn2RetrieveCalls) inspectRetrieve(call, Math.max(1, turn1Posts), true);

  const turn2Retrieved = validTurn2RetrieveCount > 0;
  const retrievedExactOriginal = checkedAny && allMatched;
  const { prefixPreserved, prefixChangedBy } = checkPrefixPreserved(protocol, inbound, outbound, turn1Posts);
  const cacheStats = continueCacheStats(outbound.length, turn1Posts, perRequestUsage);

  return {
    kind: "restart",
    systemInjected,
    mcpInjected,
    shellUsed,
    compressed,
    inboundToolBytes,
    outboundToolBytes,
    surviveValueRetained,
    secretRemovedBeforeUpstream,
    ccrMarkerObserved,
    sidecarRestarted,
    pidChanged,
    turn1Retrieved,
    turn2Retrieved,
    retrieveCalls: turn1RetrieveCalls.length + turn2RetrieveCalls.length,
    retrievedExactOriginal,
    retrievedRecompressed,
    prefixPreserved,
    prefixChangedBy,
    ...cacheStats,
    turn1AnswerFormat: turn1Text === null ? null : matchAnswerFormat(turn1Text, surviveCode),
    turn2AnswerFormat: turn2Text === null ? null : matchAnswerFormat(turn2Text, secretCode),
  };
}

export function judgeHeadroomRestart(report: HeadroomRestartReport, ctx: JudgeCompressContext): HeadroomVerdict {
  if (report.shellUsed && (!report.compressed || !report.surviveValueRetained || !report.systemInjected || !report.mcpInjected)) {
    return { outcome: "failed", category: "headroom_compression_missing" };
  }
  if (!report.systemInjected || !report.mcpInjected) {
    return { outcome: "failed", category: "headroom_compression_missing" };
  }
  if (!report.sidecarRestarted || !report.pidChanged) {
    if (report.shellUsed && (!ctx.turn1Finished || !ctx.turn2Finished || !ctx.answersComplete || !ctx.requestCount || ctx.clientConfined === false)) {
      return { outcome: "failed", category: "headroom_sidecar_lifecycle_failed" };
    }
    return { outcome: "failed", category: "headroom_sidecar_lifecycle_failed" };
  }
  if ((report.turn1Retrieved || report.turn2Retrieved) && (!report.retrievedExactOriginal || report.retrievedRecompressed)) {
    return { outcome: "failed", category: "headroom_retrieve_mismatch" };
  }
  if (report.prefixPreserved === false) {
    return { outcome: "failed", category: "headroom_prefix_changed" };
  }
  if (!report.shellUsed) {
    if (!ctx.turn1Finished || !ctx.answersComplete || !ctx.requestCount || ctx.clientConfined === false) {
      return { outcome: "failed", category: "client_failed" };
    }
    return { outcome: "headroom_unverified", category: "headroom_unverified" };
  }
  if (!ctx.turn1Finished || !ctx.turn2Finished || !ctx.answersComplete || !ctx.requestCount || ctx.clientConfined === false) {
    return { outcome: "failed", category: "client_failed" };
  }
  if (report.turn1Retrieved || !report.turn2Retrieved) {
    return { outcome: "headroom_unverified", category: "headroom_unverified" };
  }
  if (
    report.turn1AnswerFormat === null ||
    report.turn1AnswerFormat === "other" ||
    report.turn2AnswerFormat === null ||
    report.turn2AnswerFormat === "other"
  ) {
    return { outcome: "model_wrong_answer", category: "model_wrong_answer" };
  }
  return { outcome: "passed", category: "none" };
}

export interface InspectFailopenInput {
  protocol: Protocol;
  secretCode: string;
  continueToken: string;
  turn1Calls: readonly ObservedToolCall[];
  turn1Text: string | null;
  turn2Text: string | null;
  turn1Posts: number;
  sidecarStoppedBeforeTurn1: boolean;
  sidecarRestoredBeforeTurn2: boolean;
  inbound: readonly (Json | undefined)[];
  outbound: readonly (Json | undefined)[];
  requests: readonly (RequestRecord | undefined)[];
  perRequestUsage: readonly { input: number | null; cacheRead: number | null }[];
}

/** Content-free inspector for CCR opt-in fail-open with sidecar stopped on Turn 1 and restored before Turn 2. */
export function inspectHeadroomFailopen(input: InspectFailopenInput): HeadroomFailopenReport {
  const {
    protocol,
    secretCode,
    continueToken,
    turn1Calls,
    turn1Text,
    turn2Text,
    turn1Posts,
    sidecarStoppedBeforeTurn1,
    sidecarRestoredBeforeTurn2,
    inbound,
    outbound,
    requests,
    perRequestUsage,
  } = input;
  const { systemInjected, mcpInjected } = checkSystemAndMcp(protocol, outbound, requests);
  const shell = locateShellToolResult(protocol, turn1Calls, inbound, outbound, turn1Posts > 0 ? turn1Posts : outbound.length);
  const shellUsed = shell !== null;
  const inboundToolBytes = shell?.inText != null ? Buffer.byteLength(shell.inText, "utf8") : null;
  const outboundToolBytes = shell ? Buffer.byteLength(shell.outText, "utf8") : null;
  const hrRule = shell ? requests[shell.index]?.modifier?.rules.find((r) => r.type === "headroom-compress") : undefined;
  const degradedMarked = hrRule?.degraded === true && hrRule.degradedReason === "sidecar_error";
  const markerAbsent = outbound.every((body) => !hasCcrMarkerInConversation(protocol, body));
  const turn1ForwardedUncompressed =
    shell !== null &&
    shell.inText !== null &&
    shell.outText === shell.inText &&
    shell.outText.includes(secretCode) &&
    outboundToolBytes === inboundToolBytes;

  const hasTurn2 = outbound.length > turn1Posts && turn1Posts > 0;
  const turn2ToolText = shell && hasTurn2 ? extractToolResultText(protocol, outbound[turn1Posts], shell.callId) : null;
  const turn2ToolBytes = turn2ToolText === null ? null : Buffer.byteLength(turn2ToolText, "utf8");
  const turn2HrRule = hasTurn2 ? requests[turn1Posts]?.modifier?.rules.find((r) => r.type === "headroom-compress") : undefined;
  const turn2FrozenItems = turn2HrRule?.frozenItems ?? null;
  const frozenHistoryCompressed =
    shell !== null &&
    hasTurn2 &&
    (turn2ToolText === null ||
      (shell.inText !== null && turn2ToolText !== shell.inText) ||
      (inboundToolBytes !== null && turn2ToolBytes !== null && turn2ToolBytes < inboundToolBytes) ||
      hasCcrMarkerInValue({ text: turn2ToolText }) ||
      !turn2ToolText.includes(secretCode) ||
      (turn2FrozenItems !== null && turn2FrozenItems <= 0));

  const { prefixPreserved, prefixChangedBy } = checkPrefixPreserved(protocol, inbound, outbound, turn1Posts);
  const cacheStats = continueCacheStats(outbound.length, turn1Posts, perRequestUsage);

  return {
    kind: "failopen",
    systemInjected,
    mcpInjected,
    shellUsed,
    sidecarStoppedBeforeTurn1,
    sidecarRestoredBeforeTurn2,
    degradedMarked,
    turn1ForwardedUncompressed,
    inboundToolBytes,
    outboundToolBytes,
    turn2ToolBytes,
    markerAbsent,
    frozenHistoryCompressed,
    turn2FrozenItems,
    prefixPreserved,
    prefixChangedBy,
    ...cacheStats,
    answerFormat: turn1Text === null ? null : matchAnswerFormat(turn1Text, secretCode),
    continueFormat: turn2Text === null ? null : matchAnswerFormat(turn2Text, continueToken),
  };
}

export function judgeHeadroomFailopen(report: HeadroomFailopenReport, ctx: JudgeCompressContext): HeadroomVerdict {
  if (!report.sidecarStoppedBeforeTurn1 || !report.sidecarRestoredBeforeTurn2) {
    return { outcome: "failed", category: "headroom_sidecar_lifecycle_failed" };
  }
  if (!report.shellUsed) {
    if (!report.systemInjected || !report.mcpInjected) {
      return { outcome: "failed", category: "headroom_failopen_modified" };
    }
    if (!ctx.turn1Finished || !ctx.answersComplete || !ctx.requestCount || ctx.clientConfined === false) {
      return { outcome: "failed", category: "client_failed" };
    }
    return { outcome: "headroom_unverified", category: "headroom_unverified" };
  }
  if (!report.degradedMarked) {
    return { outcome: "failed", category: "headroom_degraded_missing" };
  }
  if (!report.turn1ForwardedUncompressed || !report.markerAbsent || !report.systemInjected || !report.mcpInjected) {
    return { outcome: "failed", category: "headroom_failopen_modified" };
  }
  if (report.frozenHistoryCompressed) {
    return { outcome: "failed", category: "headroom_frozen_history_compressed" };
  }
  if (report.prefixPreserved === false) {
    return { outcome: "failed", category: "headroom_prefix_changed" };
  }
  if (!ctx.turn1Finished || !ctx.turn2Finished || !ctx.answersComplete || !ctx.requestCount || ctx.clientConfined === false) {
    return { outcome: "failed", category: "client_failed" };
  }
  if (
    report.answerFormat === null ||
    report.answerFormat === "other" ||
    report.continueFormat === null ||
    report.continueFormat === "other"
  ) {
    return { outcome: "model_wrong_answer", category: "model_wrong_answer" };
  }
  return { outcome: "passed", category: "none" };
}
