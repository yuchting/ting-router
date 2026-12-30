import { AppError } from "./errors.ts";
import { bodyCost, type Reservation, type WorkBudget } from "./inference/budget.ts";
import type { CoreRequest } from "./inference/core.ts";
import { busy, GatewayError, NO_RETRY, requestTooComplex, requestTooLarge } from "./inference/errors.ts";
import { countValues, deepFreeze, isObject, type JsonLimits, type JsonObject } from "./inference/json.ts";
import { promptPack } from "./prompt-pack-rule.ts";
import { RuleFailure, type BodySize, type ModifierInput, type PackSource, type Rule, type RuleFailureReason } from "./rule-contract.ts";
import { MODIFIER_LIMITS, type RuleDescriptor } from "../shared/combo-types.ts";

export type { BodySize, ModifierInput, ModifierRule, Rule } from "./rule-contract.ts";

/** The rules of this release. Tests add their own through createTingServer(). */
export const AVAILABLE_RULES: readonly Rule[] = [promptPack];

/** What one rule did, in sizes. Never contains content. */
export interface RuleAudit {
  type: string;
  version: number;
  changed: boolean;
  bytesBefore: number;
  bytesAfter: number;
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
  const rules = readDescriptors(input).map(({ type, version, options }) => {
    const rule = find(available, type, version);
    if (!rule) throw invalid(`This release has no rule "${type}" in version ${version}.`);
    return { type, version, options: rule.validate(options, packs) };
  });
  // Options can grow while they are validated.
  return readDescriptors(rules);
}

function find(available: readonly Rule[], type: string, version: number): Rule | undefined {
  return available.find((rule) => rule.type === type && rule.version === version);
}

const SIDECARS = 8;
const SIDECAR_TIMEOUT_MS = 30_000;

/** The places for rules that wait for another process. There is no queue: without a free one the client is told to come back. */
export class Sidecars {
  private readonly work: WorkBudget;
  private readonly places: number;
  private running = 0;

  constructor(work: WorkBudget, places = SIDECARS) {
    this.work = work;
    this.places = places;
  }

  /**
   * Throws at once without a free place or memory. The promise waits no longer
   * than the client and the time limit allow. The place and the memory stay
   * taken until the rule has really ended, because until then it still has the
   * request. So does the second reservation, which is for what it makes itself.
   */
  run(rule: (signal: AbortSignal, own: Reservation) => Promise<JsonObject>, timeoutMs: number, bytes: number, client: AbortSignal): Promise<JsonObject> {
    const memory = this.work.reservation();
    const own = this.work.reservation();
    if (this.running >= this.places || !memory.hold(bytes)) throw busy();
    this.running += 1;
    const signal = AbortSignal.any([client, AbortSignal.timeout(timeoutMs)]);
    const { promise: stopped, reject } = Promise.withResolvers<never>();
    const stop = () => reject(client.aborted ? client.reason : new RuleFailure("timed_out"));
    signal.addEventListener("abort", stop, { once: true });
    const ended = () => {
      memory.release();
      own.release();
      this.running -= 1;
    };
    const running = (async () => rule(signal, own))();
    running.then(ended, ended);
    return Promise.race([running, stopped]).finally(() => signal.removeEventListener("abort", stop));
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
export async function runRules(rules: readonly RuleDescriptor[], available: readonly Rule[], { protocol, body }: Pick<ModifierInput, "protocol" | "body">, { memory, limits, signal, packs, sidecars, form, audit }: RuleEnvironment): Promise<RuleRun> {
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

  for (const { rule, options, cost } of steps) {
    signal.throwIfAborted();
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
    const inputWith = (read: () => CoreRequest): ModifierInput => ({
      protocol, body: input,
      get request() {
        if (ended) throw new RuleFailure("failed");
        return uninvolved(read);
      },
    });
    let next: JsonObject;
    try {
      const limit = announced(rule.limit({ ...before }, options));
      if (!memory.hold(bound + held + costOf(limit))) uninvolved(() => { throw busy(); });
      if (rule.execution === "async-sidecar") {
        const timeoutMs = Math.min(rule.timeoutMs(options), SIDECAR_TIMEOUT_MS);
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new RuleFailure("failed");
        // It can outlive the request, so nothing that it has is covered by a reservation of the request alone.
        const transform = async (stopping: AbortSignal, own: Reservation) => {
          try {
            return await rule.transform(inputWith(form(input, own)), options, stopping);
          } finally {
            ended = true;
          }
        };
        next = await uninvolved(() => sidecars.run(transform, timeoutMs, costOf(before) + costOf(limit) + cost, signal));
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
    audit.push({ type: rule.type, version: rule.version, changed, bytesBefore: before.bytes, bytesAfter: size.bytes });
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
