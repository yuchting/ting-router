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
  | "headroom-passthrough-inject";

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

export type HeadroomReport = HeadroomCompressReport | HeadroomPassthroughReport;

/** Deterministic 132-line synthetic log: decoy ERRORs keep Headroom's log compressor dropping INFO req-0066. */
export function buildHeadroomLog(secretCode: string): string {
  return Array.from({ length: 132 }, (_, i) => {
    const mins = String(Math.floor(i / 60)).padStart(2, "0");
    const secs = String(i % 60).padStart(2, "0");
    const ts = `2027-01-01T00:${mins}:${secs}.000Z`;
    const worker = `worker-${i % 4}`;
    const req = `req-${String(i).padStart(4, "0")}`;
    if (i === 10 || i === 115) {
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

function hasCcrMarkerInBody(body: Json | undefined): boolean {
  if (!body) return false;
  if (extractCcrMarkerHashes(body).length > 0) return true;
  const serialized = JSON.stringify(body);
  return /<<ccr:|Retrieve (?:more|original):\s*hash=/i.test(serialized);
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

function extractCallHashArg(protocol: Protocol, body: Json | undefined, callId: string): string | null {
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
  return isRecord(args) && typeof args.hash === "string" ? args.hash : null;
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
