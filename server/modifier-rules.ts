import { AppError } from "./errors.ts";
import { bodyCost, type Reservation } from "./inference/budget.ts";
import { busy, GatewayError, NO_RETRY, requestTooComplex, requestTooLarge } from "./inference/errors.ts";
import { countValues, isObject, type JsonLimits, type JsonObject } from "./inference/json.ts";
import { MODIFIER_LIMITS, type RuleDescriptor } from "../shared/combo-types.ts";
import type { Protocol } from "../shared/provider-types.ts";

export interface BodySize {
  bytes: number;
  /** As countValues() counts them. */
  values: number;
}

/** A client's request in its own protocol. Deeply frozen while rules run. */
export interface ModifierInput {
  protocol: Protocol;
  body: JsonObject;
}

/**
 * One kind of change to a request. A released version keeps its meaning
 * forever, because pinned sessions refer to it: a different behavior is a new
 * version next to the old one.
 */
export interface ModifierRule {
  readonly type: string;
  readonly version: number;
  /** Shown to the admin. */
  readonly description: string;
  /** Returns the options to store, or throws an AppError that explains the problem. */
  validate(options: JsonObject): JsonObject;
  /**
   * The largest result that transform() can have for a request of this size.
   * This much memory is reserved before it runs, and a larger result is an
   * error. Other memory that it needs meanwhile has to fit into this as well.
   */
  limit(size: BodySize, options: JsonObject): BodySize;
  /**
   * Synchronous, and without influence from anything but its arguments. Returns
   * a new body, or the same object when nothing changes. It must keep the
   * model, the stream setting, and everything that Combos refuse out of it.
   */
  transform(input: ModifierInput, options: JsonObject): JsonObject;
}

/** The rules of this release: none. Tests add their own through createTingServer(). */
export const AVAILABLE_RULES: readonly ModifierRule[] = [];

/** What one rule did, in sizes. Never contains content. */
export interface RuleAudit {
  type: string;
  version: number;
  changed: boolean;
  bytesBefore: number;
  bytesAfter: number;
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
export function parseRules(input: unknown, available: readonly ModifierRule[]): RuleDescriptor[] {
  const rules = readDescriptors(input).map(({ type, version, options }) => {
    const rule = find(available, type, version);
    if (!rule) throw invalid(`This release has no rule "${type}" in version ${version}.`);
    return { type, version, options: rule.validate(options) };
  });
  // Options can grow while they are validated.
  return readDescriptors(rules);
}

function find(available: readonly ModifierRule[], type: string, version: number): ModifierRule | undefined {
  return available.find((rule) => rule.type === type && rule.version === version);
}

export interface RuleRun {
  body: JsonObject;
  audit: RuleAudit[];
}

/**
 * Runs the rules once for a logical request. Without rules it returns the body
 * itself and reserves nothing. Otherwise the caller's reservation covers the
 * changed copy and has to be released when that is no longer referenced.
 *
 * While a rule runs, up to three forms exist: the original, which the caller
 * has reserved, the copy that the rule gets, and the one that it makes.
 */
export function runRules(rules: readonly RuleDescriptor[], available: readonly ModifierRule[], { protocol, body }: ModifierInput, text: string, memory: Reservation, limits: JsonLimits & { maxRequestBytes: number }): RuleRun {
  if (rules.length === 0) return { body, audit: [] };
  // A pinned session must not silently get something else than what it was pinned to.
  const steps = rules.map(({ type, version, options }) => ({ rule: find(available, type, version) ?? fail("is not available in this release"), options }));
  const measure = (json: string): BodySize => {
    const bytes = Buffer.byteLength(json);
    if (bytes > limits.maxRequestBytes) throw requestTooLarge(limits.maxRequestBytes);
    const values = countValues(json, limits);
    if (values === null) throw requestTooComplex(limits.maxJsonValues, limits.maxJsonDepth);
    return { bytes, values };
  };
  const costOf = ({ bytes, values }: BodySize) => bodyCost(bytes, values);
  let size = measure(text);
  let current = freeze(body);
  /** For the copy in "current", or nothing while that is the original. */
  let held = 0;
  const audit = steps.map(({ rule, options }): RuleAudit => {
    const before = size;
    const limit = attempt(rule, () => rule.limit({ ...before }, options));
    if (![limit.bytes, limit.values].every((value) => Number.isSafeInteger(value) && value >= 0)) throw fail("has an invalid limit");
    if (!memory.hold(held + costOf(limit))) throw busy();
    const next = attempt(rule, () => rule.transform({ protocol, body: current }, options));
    const changed = next !== current;
    if (changed) {
      if (!isObject(next) || next.model !== body.model || next.stream !== body.stream) throw fail("returned an invalid request");
      size = measure(serialize(next));
      if (size.bytes > limit.bytes || size.values > limit.values) throw fail("exceeded its own limit");
      current = freeze(next);
      held = costOf(size);
    }
    // The previous copy, or the room that was not needed, is free from here on.
    memory.hold(held);
    return { type: rule.type, version: rule.version, changed, bytesBefore: before.bytes, bytesAfter: size.bytes };
  });
  return { body: current, audit };
}

function attempt<T>(rule: ModifierRule, run: () => T): T {
  try {
    return run();
  } catch (error) {
    // The message could contain a part of the request.
    console.error(`context modifier rule ${rule.type} failed:`, error instanceof Error ? error.name : "unknown error");
    return fail("failed");
  }
}

function serialize(body: JsonObject): string {
  try {
    return JSON.stringify(body);
  } catch {
    return fail("returned an invalid request");
  }
}

/** The request is not sent without the rule: that would change the session's context without notice. */
function fail(problem: string): never {
  throw new GatewayError(503, "context_modifier_failed", `A context modifier rule of this session ${problem}. Ask the administrator to check it.`, { headers: NO_RETRY });
}

/** Without recursion. The structure limit bounds the work. */
function freeze(root: JsonObject): JsonObject {
  const open: object[] = [root];
  for (let value = open.pop(); value; value = open.pop()) {
    Object.freeze(value);
    for (const child of Object.values(value) as unknown[]) if (typeof child === "object" && child !== null) open.push(child);
  }
  return root;
}
