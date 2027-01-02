import type { CcrStore } from "./ccr-store.ts";
import type { CoreRequest } from "./inference/core.ts";
import type { JsonObject } from "./inference/json.ts";
import type { PrefixLedgerBackend } from "./prefix-ledger.ts";
import type { Protocol } from "../shared/provider-types.ts";
import type { HeadroomClientInterface } from "../shared/sidecar-types.ts";

export type HeadroomDegradedReason = "sidecar_error" | "ledger_uncommitted" | "sidecar_and_ledger";

export interface SidecarRuleMetrics {
  frozenItems: number;
  liveItems: number;
  degraded: boolean;
  degradedReason?: HeadroomDegradedReason;
  ccrCapturedCount: number;
  exemptToolResults: number;
}

export interface SidecarRuntime {
  keyId: string;
  comboId: string;
  sessionDigest: string;
  modifierRevision: string;
  store: unknown;
  headroom: HeadroomClientInterface;
  ledger: PrefixLedgerBackend;
  ccr: CcrStore;
  recordMetrics(metrics: SidecarRuleMetrics): void;
}

export interface BodySize {
  bytes: number;
  /** As countValues() counts them. */
  values: number;
}

/** A client's request in its own protocol. Deeply frozen while rules run. */
export interface ModifierInput {
  readonly protocol: Protocol;
  readonly body: JsonObject;
  /** The canonical form of the same request, with its opaque slots. It is made when a rule first reads it. */
  readonly request: CoreRequest;
}

/** One immutable version of a prompt pack. */
export interface PackSnapshot {
  slug: string;
  version: number;
  sha256: string;
  text: string;
  description: string | null;
  filesManifest: readonly string[];
}

export interface PackSource {
  /** Bytes of the text of this exact version, without reading it. Null if there is none with this digest. */
  size(slug: string, version: number, sha256: string): number | null;
  /** Without a version it is the active one. Null if there is none. */
  snapshot(slug: string, version?: number): PackSnapshot | null;
}

/**
 * Why a rule could not be applied. Fixed words, because they are recorded.
 *
 * - unavailable: this release does not have the rule in this version.
 * - snapshot_unavailable: what the rule refers to is missing or something else.
 * - failed: any error that the rule has not declared with a RuleFailure.
 * - invalid_result: something that is no request, or a request for another model.
 * - limit_exceeded: a result larger than the rule itself has announced.
 * - timed_out: a sidecar did not answer in time.
 */
export type RuleFailureReason = "unavailable" | "snapshot_unavailable" | "failed" | "invalid_result" | "limit_exceeded" | "timed_out";

export class RuleFailure extends Error {
  override name = "RuleFailure";
  readonly reason: RuleFailureReason;

  constructor(reason: RuleFailureReason) {
    super(reason);
    this.reason = reason;
  }
}

interface RuleBase {
  readonly type: string;
  readonly version: number;
  /** Shown to the admin. */
  readonly description: string;
  /** Returns the options to store, or throws an AppError that explains the problem. */
  validate(options: JsonObject, packs: PackSource): JsonObject;
  /**
   * Replaces references in the stored options by the immutable data that they
   * stand for. The only place that may read it: all rules of a request are
   * bound before the first one runs. The others get the result as their options.
   */
  bind?(options: JsonObject, packs: PackSource): JsonObject;
  /**
   * The largest result that bind() can have, as JSON. Needed with it: without
   * one, no result is accepted. It must not read the data itself, because the
   * memory for all rules of the request is reserved between the two.
   */
  bindLimit?(options: JsonObject, packs: PackSource): BodySize;
  /**
   * The largest result that transform() can have for a request of this size.
   * This much memory is reserved before it runs, and a larger result is an
   * error. Other memory that it needs meanwhile has to fit into this as well.
   */
  limit(size: BodySize, options: JsonObject): BodySize;
}

/**
 * The usual kind: synchronous, without I/O, and without influence from anything
 * but its arguments. Returns a new body, or the same object when nothing
 * changes. The canonical form is made anew from the result, so the readable
 * part and the slots can never contradict each other. It must keep the model,
 * the stream setting, and everything that Combos refuse out of it.
 */
export interface ModifierRule extends RuleBase {
  readonly execution?: "sync-pure";
  transform(input: ModifierInput, options: JsonObject): JsonObject;
}

/**
 * Asks a process on this machine. The same rules hold for its result. It has to
 * end soon after the signal, which stands for the client and the time limit:
 * until then it occupies one of the few places. This release has none.
 */
export interface SidecarRule extends RuleBase {
  readonly execution: "async-sidecar";
  /** At most SIDECAR_TIMEOUT_MS counts. */
  timeoutMs(options: JsonObject): number;
  transform(input: ModifierInput, options: JsonObject, signal: AbortSignal, runtime?: SidecarRuntime): Promise<JsonObject>;
}

/**
 * One kind of change to a request. A released version keeps its meaning
 * forever, because pinned sessions refer to it: a different behavior is a new
 * version next to the old one.
 */
export type Rule = ModifierRule | SidecarRule;
