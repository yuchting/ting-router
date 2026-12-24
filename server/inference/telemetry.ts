import type { Ending } from "./core.ts";
import type { SessionSource } from "./downstream-session.ts";
import type { FailureKind } from "./errors.ts";
import type { ModifierSnapshot } from "../session-bindings.ts";
import type { RuleAudit } from "../modifier-rules.ts";
import type { Protocol } from "../../shared/provider-types.ts";

/** What the context modifier did for one request. Bounded by the number of rules, and without content. */
export type ModifierAudit = Omit<ModifierSnapshot, "rules"> & { rules: RuleAudit[] };

/** One HTTP request of a client, whatever number of attempts it took. */
export interface RequestRecord {
  /** Identifies this request only. It is neither a session nor a provider's request ID. */
  traceId: string;
  protocol: Protocol;
  stream: boolean;
  keyId: string | null;
  /** The direct model or the Combo that the public name stood for. Null if it was refused before. */
  route: { kind: "model" | "combo"; id: string } | null;
  /** Where the session ID came from, or null without one. Never the ID. */
  session: SessionSource | null;
  modifier: ModifierAudit | null;
  attempts: number;
  /**
   * How the request ended in substance: "completed" only if the provider said
   * so and the client got all of it. "failed" is also an answer with status 200
   * in which the provider reports its failure. "interrupted": the answer had
   * started and was broken off, or the client stopped reading it.
   */
  outcome: Ending | "interrupted";
  /** Of the error response, if there was one. */
  status: number | null;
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
  /** Time to the valid beginning. Null if there was none, so that nothing of this attempt reached the client. */
  readyMs: number | null;
  /** The code is one of this server, or the provider's own one without credentials. */
  failure: Failure | null;
  durationMs: number;
}

export interface Failure {
  kind: FailureKind;
  status: number;
  code: string;
}

/**
 * The two levels at which usage can be recorded later. Nothing is recorded in
 * this release. Hooks run synchronously and must return quickly.
 *
 * For each candidate whose turn came: ready() at most once, then attempt()
 * exactly once. After all of them: request() exactly once.
 */
export interface InferenceHooks {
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
