import type { IncomingHttpHeaders } from "node:http";
import type { Ending } from "./core.ts";
import type { SessionSource } from "./downstream-session.ts";
import type { FailureKind } from "./errors.ts";
import type { JsonObject } from "./json.ts";
import type { ObservedUsage } from "./usage.ts";
import type { ModifierSnapshot } from "../session-bindings.ts";
import type { RuleAudit } from "../modifier-rules.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import type { McpCheckStatus, ModifierPipelineState, ModifierSkipReason } from "../../shared/usage-types.ts";

/** What the context modifier did for one request. Bounded by the number of rules, and without content. */
export type ModifierAudit = Omit<ModifierSnapshot, "rules" | "strictMcpCheck" | "binding"> & {
  binding: ModifierSnapshot["binding"] | "skipped";
  rules: RuleAudit[];
};

/** One HTTP request of a client, whatever number of attempts it took. */
export interface RequestRecord {
  /** Identifies this request only. It is neither a session nor a provider's request ID. */
  traceId: string;
  /** Unix time in milliseconds. */
  startedAt: number;
  protocol: Protocol;
  stream: boolean;
  /** Null until a key was accepted. */
  keyId: string | null;
  /** The direct model or the Combo that the public name stood for. Null if it was refused before. */
  route: { kind: "model" | "combo"; id: string } | null;
  /** The public name, once it stands for a route. An unknown name is a text of the client and not kept. */
  alias: string | null;
  /** Where the session ID came from, or null without one. Never the ID. */
  session: SessionSource | null;
  modifier: ModifierAudit | null;
  /** Set when a Combo has a Modifier Profile but the pipeline was skipped (e.g., no recognized session ID or no declared tools). */
  modifierSkipReason?: ModifierSkipReason | null;
  /** Pipeline outcome on a profiled Combo: "applied", "no_session", or "no_tools". */
  modifierPipeline?: ModifierPipelineState | null;
  /** Bounded, sanitized User-Agent recorded only in the console warning when modifiers are skipped. */
  skippedUserAgent?: string | null;
  /** Outcome of the MCP presence check when required by the resolved revision. */
  mcpCheck?: McpCheckStatus | null;
  /** Count of missing required MCP tools (content-free; set only when warned). */
  mcpMissing?: number;
  attempts: number;
  /**
   * How the request ended in substance: "completed" only if the provider said
   * so and the client got all of it. "failed" is also an answer with status 200
   * in which the provider reports its failure. "interrupted": the answer had
   * started and was broken off, or the client stopped reading it. "denied":
   * refused before its content was read, so there is no attempt.
   */
  outcome: Ending | "interrupted" | "denied";
  /** Of the error response, if there was one. */
  status: number | null;
  /** Of the error response, or of the error that ended a stream. One of a fixed set, see Failure. */
  code: string | null;
  durationMs: number;
}

interface Attempted {
  /** The one of the request. Together with the position it identifies the attempt. */
  traceId: string;
  /** From 0, in the order of the Combo. */
  position: number;
  modelId: string;
  providerId: string | null;
}

/** The answer of this attempt has a valid beginning and goes to the client. That says nothing about its end. */
export interface AttemptReady extends Attempted {
  readyMs: number;
}

/** The end of one candidate's part in a request. */
export interface AttemptRecord extends Attempted {
  /**
   * "skipped": it was not contacted, because it is not available. "canceled":
   * the client left or stopped reading, or the answer was canceled at the provider.
   */
  outcome: Ending | "skipped";
  /** Unix time in milliseconds. */
  startedAt: number;
  /** Whether a request to the provider was begun. Only then it can have used tokens. */
  contacted: boolean;
  /** Format of the provider. Null if its settings could not be read. */
  format: Protocol | null;
  /** The configured name of the model at the provider. */
  upstreamModel: string | null;
  /** The name in the provider's answer. */
  reportedModel: string | null;
  /** What the provider reported, also for an answer that failed or was not delivered. Null if it reported nothing. */
  usage: ObservedUsage | null;
  /** Time to the valid beginning. Null if there was none, so that nothing of this attempt reached the client. */
  readyMs: number | null;
  failure: Failure | null;
  durationMs: number;
  mcpCheck?: McpCheckStatus | null;
}

export interface Failure {
  kind: FailureKind;
  status: number;
  /** A code of this server, or a fixed category in place of the one that the provider chose. */
  code: string;
}

/** One request to a provider, without address, credentials and content. */
export interface AttemptContext {
  format: Protocol;
  endpoint: string;
  /** The client speaks another protocol. */
  translated: boolean;
  upstreamModel: string;
}

/**
 * Takes a detailed record of one request. Each method makes its own reduced
 * copy at once and keeps no reference to what it gets. Once the record was
 * given up or revoked, they do nothing.
 */
export interface DetailCapture {
  original(body: JsonObject, bytes: number): void;
  /** What a context modifier made of it. Not called when nothing was changed. */
  modified(body: JsonObject): void;
  attempt(position: number, context: AttemptContext): void;
  /** The error text that a client could see. */
  failed(position: number, message: string): void;
  /** An answer that was not streamed, in the form that goes to the client. */
  answer(body: JsonObject): void;
}

/**
 * Where usage is recorded. Hooks run synchronously and must return quickly.
 *
 * For each candidate whose turn came: ready() at most once, then attempt()
 * exactly once. After all of them: request() exactly once. A request that is
 * refused early has request() only.
 */
export interface InferenceHooks {
  /** Called once the request was parsed. Null, the usual case, means that no detail is wanted. */
  capture?(traceId: string, headers: IncomingHttpHeaders, body: JsonObject): DetailCapture | null;
  ready?(record: AttemptReady): void;
  attempt?(record: AttemptRecord): void;
  request?(record: RequestRecord): void;
}

/** Recording must never change what a client gets. */
export function notify(report: () => void): void {
  try {
    report();
  } catch (error) {
    console.error("inference hook failed:", error instanceof Error ? error.name : "unknown error");
  }
}

/** Passes every report on to all of them. A failure of one does not concern the others. */
export function combineHooks(...all: InferenceHooks[]): InferenceHooks {
  return {
    capture: (...input) => all.map((hooks) => hooks.capture?.(...input) ?? null).find((capture) => capture !== null) ?? null,
    ready: (record) => all.forEach((hooks) => notify(() => hooks.ready?.(record))),
    attempt: (record) => all.forEach((hooks) => notify(() => hooks.attempt?.(record))),
    request: (record) => all.forEach((hooks) => notify(() => hooks.request?.(record))),
  };
}
