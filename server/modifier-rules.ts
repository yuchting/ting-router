import { AppError } from "./errors.ts";
import { bodyCost, type Reservation, type WorkBudget } from "./inference/budget.ts";
import type { CoreRequest } from "./inference/core.ts";
import { busy, GatewayError, NO_RETRY, requestTooComplex, requestTooLarge } from "./inference/errors.ts";
import { countValues, deepFreeze, isObject, type JsonLimits, type JsonObject } from "./inference/json.ts";
import { headroomCompress, HEADROOM_COMPRESS_TYPE, isHeadroomCcrMode } from "./headroom-compress-rule.ts";
import { applySystemInjection, estimateInjectionLimit, renderSystemInjection } from "./modifier-injection.ts";
import { boundSkillEntry, packReference, promptPack } from "./prompt-pack-rule.ts";
import { RuleFailure, type BodySize, type HeadroomDegradedReason, type ModifierInput, type PackSource, type Rule, type RuleFailureReason, type SidecarRuleMetrics, type SidecarRuntime } from "./rule-contract.ts";
import { MODIFIER_LIMITS, type RuleDescriptor } from "../shared/combo-types.ts";
import type { McpCheckStatus } from "../shared/usage-types.ts";

export type { BodySize, ModifierInput, ModifierRule, Rule } from "./rule-contract.ts";

/** The rules of this release. Tests add their own through createTingServer(). */
export const AVAILABLE_RULES: readonly Rule[] = [promptPack, headroomCompress];

/** What one rule did, in sizes. Never contains content. */
export interface RuleAudit {
  type: string;
  version: number;
  changed: boolean;
  bytesBefore: number;
  bytesAfter: number;
  /** Number of unique prompt packs included in an aggregated prompt-pack injection. */
  packCount?: number;
  /** Number of frozen prefix items replayed from the Prefix Ledger. */
  frozenItems?: number;
  /** Number of live-zone items processed on this turn. */
  liveItems?: number;
  /** True when a sidecar error or uncommitted ledger degraded to uncompressed live bytes. */
  degraded?: boolean;
  /** Reason recorded when `degraded` is true. */
  degradedReason?: HeadroomDegradedReason;
  /** Number of CCR originals fetched and persisted on this turn. */
  ccrCapturedCount?: number;
  /** Number of Live Zone MCP tool results exempted from re-compression. */
  exemptToolResults?: number;
  /** Set when the resolved revision requires built-in MCP tools. */
  mcpCheck?: McpCheckStatus;
  /** Only for the rule that ended the request. */
  failure?: RuleFailureReason;
}

const TYPE = /^[a-z][a-z0-9-]{0,63}$/;

function invalid(message: string): AppError {
  return new AppError(422, "invalid_rules", message);
}

/** Checks the form only, so that it also works for stored rules that this release does not know. */
export function readDescriptors(input: unknown): RuleDescriptor[] {
  if (!Array.isArray(input) || input.length > MODIFIER_LIMITS.rules) throw invalid(`Send a list of at most ${MODIFIER_LIMITS.rules} rules.`);
  if (JSON.stringify(input).length > MODIFIER_LIMITS.rulesBytes) throw invalid(`The rules are larger than ${MODIFIER_LIMITS.rulesBytes} characters.`);
  return (input as unknown[]).map((entry) => {
    const { type, version, options = {}, ...rest } = isObject(entry) ? entry : {};
    if (typeof type !== "string" || !TYPE.test(type) || !Number.isSafeInteger(version) || Number(version) < 1 || !isObject(options) || Object.keys(rest).length > 0) {
      throw invalid('Each rule needs a "type", a "version" and, if it has any, "options".');
    }
    return { type, version: Number(version), options };
  });
}

/** Checks rules that an admin wants to store. */
export function parseRules(input: unknown, available: readonly Rule[], packs: PackSource): RuleDescriptor[] {
  const seenPacks = new Set<string>();
  let seenHeadroom = false;
  const rules = readDescriptors(input).map(({ type, version, options }) => {
    const rule = find(available, type, version);
    if (!rule) throw invalid(`This release has no rule "${type}" in version ${version}.`);
    const validated = rule.validate(options, packs);
    const descriptor = { type, version, options: validated };
    const reference = packReference(descriptor);
    if (reference !== null) {
      if (seenPacks.has(reference.pack)) {
        throw invalid(`The prompt pack "${reference.pack}" can appear only once in a profile.`);
      }
      seenPacks.add(reference.pack);
    }
    if (type === HEADROOM_COMPRESS_TYPE) {
      if (seenHeadroom) {
        throw invalid(`The rule "${HEADROOM_COMPRESS_TYPE}" can appear only once in a profile.`);
      }
      seenHeadroom = true;
    }
    return descriptor;
  });
  // Options can grow while they are validated.
  return readDescriptors(rules);
}

function find(available: readonly Rule[], type: string, version: number): Rule | undefined {
  return available.find((rule) => rule.type === type && rule.version === version);
}

const SIDECARS = 8;
const SIDECAR_TIMEOUT_MS = 45_000;

interface SidecarWaiter {
  bytes: number;
  memory: Reservation;
  wake(): void;
}

/**
 * The places for rules that wait for another process. Active concurrency stays
 * capped at `places`; additional requests wait in a bounded FIFO queue holding
 * zero extra sidecar bytes until a place and memory free up, or their deadline
 * / client signal cancels them.
 */
export class Sidecars {
  private readonly work: WorkBudget;
  private readonly places: number;
  private readonly maxWaiting: number;
  private running = 0;
  private readonly waiters: SidecarWaiter[] = [];

  constructor(work: WorkBudget, places = SIDECARS, maxWaiting = Math.max(places * 8, 64)) {
    this.work = work;
    this.places = places;
    this.maxWaiting = maxWaiting;
    this.work.onRelease(() => this.drain());
  }

  private drain(): void {
    while (this.waiters.length > 0 && this.running < this.places) {
      const next = this.waiters[0]!;
      if (!next.memory.hold(next.bytes)) return;
      this.waiters.shift();
      this.running += 1;
      next.wake();
    }
  }

  /**
   * Queues (bounded in count and time) when all places or memory are busy.
   * The promise waits no longer than the client and the time limit allow. The
   * place and the memory stay taken until the rule has really ended, because
   * until then it still has the request. So does the second reservation, which
   * is for what it makes itself.
   */
  async run(rule: (signal: AbortSignal, own: Reservation) => Promise<JsonObject>, timeoutMs: number, bytes: number, client: AbortSignal): Promise<JsonObject> {
    client.throwIfAborted();
    if (bytes > this.work.capacity) throw busy();
    const deadline = Date.now() + timeoutMs;
    const memory = this.work.reservation();
    const acquire = async (): Promise<void> => {
      if (this.waiters.length === 0 && this.running < this.places && memory.hold(bytes)) {
        this.running += 1;
        return;
      }
      if (this.waiters.length >= this.maxWaiting) {
        memory.release();
        throw busy();
      }
      await new Promise<void>((resolve, reject) => {
        const waiter: SidecarWaiter = {
          bytes,
          memory,
          wake: () => {
            cleanup();
            resolve();
          },
        };
        const remove = () => {
          const at = this.waiters.indexOf(waiter);
          if (at !== -1) this.waiters.splice(at, 1);
        };
        const onAbort = () => {
          cleanup();
          remove();
          memory.release();
          reject(client.reason);
        };
        const timer = setTimeout(() => {
          cleanup();
          remove();
          memory.release();
          reject(busy());
        }, Math.max(0, deadline - Date.now()));
        const cleanup = () => {
          clearTimeout(timer);
          client.removeEventListener("abort", onAbort);
        };
        client.addEventListener("abort", onAbort, { once: true });
        this.waiters.push(waiter);
      });
    };
    await acquire();
    if (client.aborted) {
      memory.release();
      this.running -= 1;
      this.drain();
      throw client.reason;
    }
    const own = this.work.reservation();
    const remainingMs = Math.max(1, deadline - Date.now());
    const timeoutController = new AbortController();
    const timeoutTimer = setTimeout(() => timeoutController.abort(), remainingMs);
    const signal = AbortSignal.any([client, timeoutController.signal]);
    const { promise: stopped, reject } = Promise.withResolvers<never>();
    const stop = () => reject(client.aborted ? client.reason : new RuleFailure("timed_out"));
    signal.addEventListener("abort", stop, { once: true });
    const ended = () => {
      memory.release();
      own.release();
      this.running -= 1;
      this.drain();
    };
    const running = (async () => rule(signal, own))();
    running.then(ended, ended);
    return Promise.race([running, stopped]).finally(() => {
      clearTimeout(timeoutTimer);
      signal.removeEventListener("abort", stop);
    });
  }
}

export interface RuleEnvironment {
  /** Covers the changed copy, and while rules run what they are bound to. The caller releases it when the copy is no longer referenced. */
  memory: Reservation;
  limits: JsonLimits & { maxRequestBytes: number };
  /** Aborted when the client leaves. */
  signal: AbortSignal;
  packs: PackSource;
  sidecars: Sidecars;
  /**
   * Decodes this body when it is first called, and only then. Without a
   * reservation it takes the one of the request: the form that was made before
   * with that is not used any more.
   */
  form(body: JsonObject, own?: Reservation): () => CoreRequest;
  /** Gets an entry for each rule, also when a rule ends the request. */
  audit: RuleAudit[];
  /** Result of the MCP presence check when required by this revision. */
  mcpCheck?: McpCheckStatus | undefined;
  /** Runtime handles supplied to async sidecar rules (Headroom, Prefix Ledger, CCR store). */
  sidecarContext?: Omit<SidecarRuntime, "recordMetrics"> | undefined;
}

export interface RuleRun {
  body: JsonObject;
  /** The canonical form of exactly this body. */
  core: () => CoreRequest;
}

/**
 * Runs the rules once for a logical request. Without rules it returns the body
 * itself and reserves nothing.
 *
 * While a rule runs, up to three forms exist: the original, which the caller
 * has reserved, the copy that the rule gets, and the one that it makes. What the
 * rules are bound to comes on top, from before it is read until the last one
 * has run.
 */
export async function runRules(rules: readonly RuleDescriptor[], available: readonly Rule[], { protocol, body }: Pick<ModifierInput, "protocol" | "body">, { memory, limits, signal, packs, sidecars, form, audit, mcpCheck, sidecarContext }: RuleEnvironment): Promise<RuleRun> {
  if (rules.length === 0) return { body, core: form(body) };
  const measure = (json: string): BodySize => {
    const bytes = Buffer.byteLength(json);
    if (bytes > limits.maxRequestBytes) throw requestTooLarge(limits.maxRequestBytes);
    const values = countValues(json, limits);
    if (values === null) throw requestTooComplex(limits.maxJsonValues, limits.maxJsonDepth);
    return { bytes, values };
  };
  const costOf = ({ bytes, values }: BodySize) => bodyCost(bytes, values);
  // As it would be sent, and not as the client has written it: that is also how results are measured.
  let size = measure(JSON.stringify(body));
  let current = deepFreeze(body);
  let core = form(current);
  /** For the copy in "current", or nothing while that is the original. */
  let held = 0;

  /** Turns an error of a rule into the one answer that clients get, and records its reason. */
  const end = ({ type, version }: Pick<RuleDescriptor, "type" | "version">, error: unknown): never => {
    // Nothing else of the error is used, not even its name: any member could contain a part of the request.
    const declared: unknown = error instanceof RuleFailure ? error.reason : null;
    const reason = REASONS.find((known) => known === declared) ?? "failed";
    audit.push({ type, version, changed: false, bytesBefore: size.bytes, bytesAfter: size.bytes, failure: reason });
    console.error(`context modifier rule ${type}@${version} failed: ${reason}`);
    // The request is not sent without the rule: that would change the session's context without notice.
    throw new GatewayError(503, "context_modifier_failed", `A context modifier rule of this session ${PROBLEMS[reason]}. Ask the administrator to check it.`, { headers: NO_RETRY });
  };

  signal.throwIfAborted();
  /** For what the rules are bound to: first as much as they announce, and then what they really have. */
  let bound = 0;
  // A pinned session must not silently get something else than what it was pinned to.
  const found = rules.map(({ type, version, options }) => {
    try {
      const rule = find(available, type, version);
      if (!rule) throw new RuleFailure("unavailable");
      const limit = rule.bind ? announced(rule.bindLimit?.(options, packs) ?? { bytes: 0, values: 0 }) : null;
      if (limit) bound += costOf(limit);
      return { rule, stored: options, limit };
    } catch (error) {
      return end({ type, version }, error);
    }
  });
  if (!memory.hold(bound)) throw busy();
  bound = 0;
  const steps = found.map(({ rule, stored, limit }) => {
    if (!rule.bind || !limit) return { rule, options: stored, cost: 0 };
    try {
      const options = rule.bind(stored, packs);
      if (!isObject(options)) throw new RuleFailure("invalid_result");
      const json = serialize(options);
      const [bytes, values] = [Buffer.byteLength(json), countValues(json, limits)];
      if (values === null || bytes > limit.bytes || values > limit.values) throw new RuleFailure("limit_exceeded");
      const cost = costOf({ bytes, values });
      bound += cost;
      return { rule, options: deepFreeze(options), cost };
    } catch (error) {
      return end(rule, error);
    }
  });
  memory.hold(bound);

  // Aggregate prompt-pack rules into one <ting-router-system> and one trailing <ting-router-mcp> container in rule order,
  // applied once at the position of the last prompt-pack rule with a single truthful content-free audit.
  const packIndices = steps.flatMap((step, index) => (step.rule === promptPack ? [index] : []));
  const lastPackIndex = packIndices.length > 0 ? packIndices.at(-1)! : -1;
  const allPackEntries = packIndices.length > 0 ? packIndices.map((index) => boundSkillEntry(steps[index]!.options)) : [];
  const hasHeadroomCcr = steps.some((step) => step.rule.type === HEADROOM_COMPRESS_TYPE && isHeadroomCcrMode(step.options));
  let ccrGuideInjected = false;

  for (let stepIndex = 0; stepIndex < steps.length; stepIndex++) {
    const { rule, options, cost } = steps[stepIndex]!;
    signal.throwIfAborted();
    if (rule === promptPack && stepIndex < lastPackIndex) continue;
    const before = size;
    const input = current;
    /** What is wrong with the server or the request, and not with the rule. */
    let interruption: { error: unknown } | null = null;
    const uninvolved = <T>(run: () => T): T => {
      try {
        return run();
      } catch (error) {
        interruption = { error };
        throw error;
      }
    };
    let ended = false;
    /** For the turn of this rule only: afterwards nobody would give back the memory for a canonical form. */
    const inputWith = (read: () => CoreRequest, bodyForRule: JsonObject = input): ModifierInput => ({
      protocol, body: bodyForRule,
      get request() {
        if (ended) throw new RuleFailure("failed");
        return uninvolved(read);
      },
    });
    const isAggregatedFinal = rule === promptPack && stepIndex === lastPackIndex;
    const injectCcrWithRule = packIndices.length === 0 && !ccrGuideInjected && rule.type === HEADROOM_COMPRESS_TYPE && hasHeadroomCcr;
    let packCount: number | undefined;
    let sidecarMetrics: SidecarRuleMetrics | null = null;
    let next: JsonObject;
    try {
      const baseLimit = announced(
        isAggregatedFinal ? estimateInjectionLimit({ ...before }, allPackEntries, hasHeadroomCcr) : rule.limit({ ...before }, options),
      );
      const limit = injectCcrWithRule ? estimateInjectionLimit(baseLimit, [], true) : baseLimit;
      if (!memory.hold(bound + held + costOf(limit))) uninvolved(() => { throw busy(); });
      if (isAggregatedFinal) {
        try {
          const rendered = renderSystemInjection({ skills: allPackEntries, headroomCcr: hasHeadroomCcr });
          packCount = rendered.items.length;
          ccrGuideInjected ||= hasHeadroomCcr;
          next = applySystemInjection(protocol, current, rendered);
        } finally {
          ended = true;
        }
      } else if (rule.execution === "async-sidecar") {
        const bodyForRule = injectCcrWithRule
          ? applySystemInjection(protocol, input, renderSystemInjection({ skills: [], headroomCcr: true }))
          : input;
        if (injectCcrWithRule) ccrGuideInjected = true;
        const timeoutMs = Math.min(rule.timeoutMs(options), SIDECAR_TIMEOUT_MS);
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new RuleFailure("failed");
        const runtime: SidecarRuntime | undefined = sidecarContext
          ? {
              ...sidecarContext,
              recordMetrics: (metrics) => {
                sidecarMetrics = metrics;
              },
            }
          : undefined;
        // It can outlive the request, so nothing that it has is covered by a reservation of the request alone.
        const transform = async (stopping: AbortSignal, own: Reservation) => {
          try {
            return await rule.transform(inputWith(form(bodyForRule, own), bodyForRule), options, stopping, runtime);
          } finally {
            ended = true;
          }
        };
        next = await sidecars.run(transform, timeoutMs, costOf(before) + costOf(limit) + cost, signal).catch((error) => {
          if (error instanceof GatewayError && error.code === "server_busy") {
            interruption = { error };
          }
          throw error;
        });
      } else {
        try {
          next = rule.transform(inputWith(core), options);
        } finally {
          ended = true;
        }
      }
      if (next !== current) {
        if (!isObject(next) || next.model !== body.model || next.stream !== body.stream) throw new RuleFailure("invalid_result");
        const json = serialize(next);
        size = uninvolved(() => measure(json));
        if (size.bytes > limit.bytes || size.values > limit.values) throw new RuleFailure("limit_exceeded");
        // Here, because it reads the result once more.
        deepFreeze(next);
      }
    } catch (error) {
      size = before;
      if (interruption) throw (interruption as { error: unknown }).error;
      if (signal.aborted) throw signal.reason;
      return end(rule, error);
    }
    const changed = next !== current;
    if (changed) {
      current = next;
      core = form(current);
      held = costOf(size);
    }
    // The previous copy, or the room that was not needed, is free from here on.
    memory.hold(bound + held);
    const hasRecallable = isAggregatedFinal && allPackEntries.some((entry) => entry.mode === "recallable");
    const isHeadroom = rule.type === HEADROOM_COMPRESS_TYPE;
    const metrics = sidecarMetrics as SidecarRuleMetrics | null;
    audit.push({
      type: rule.type,
      version: rule.version,
      changed,
      bytesBefore: before.bytes,
      bytesAfter: size.bytes,
      ...(packCount === undefined ? {} : { packCount }),
      ...(metrics === null ? {} : {
        frozenItems: metrics.frozenItems,
        liveItems: metrics.liveItems,
        degraded: metrics.degraded,
        ...(metrics.degradedReason ? { degradedReason: metrics.degradedReason } : {}),
        ccrCapturedCount: metrics.ccrCapturedCount,
        exemptToolResults: metrics.exemptToolResults,
      }),
      ...((hasRecallable || isHeadroom) && mcpCheck !== undefined ? { mcpCheck } : {}),
    });
  }
  memory.hold(held);
  return { body: current, core };
}

function announced(limit: BodySize): BodySize {
  if (![limit.bytes, limit.values].every((value) => Number.isSafeInteger(value) && value >= 0)) throw new RuleFailure("invalid_result");
  return limit;
}

const PROBLEMS: Record<RuleFailureReason, string> = {
  unavailable: "is not available in this release",
  snapshot_unavailable: "refers to a prompt pack that is not available",
  failed: "failed",
  invalid_result: "returned an invalid request",
  limit_exceeded: "exceeded its own limit",
  timed_out: "did not finish in time",
};
const REASONS = Object.keys(PROBLEMS) as RuleFailureReason[];

function serialize(body: JsonObject): string {
  try {
    return JSON.stringify(body);
  } catch {
    throw new RuleFailure("invalid_result");
  }
}
