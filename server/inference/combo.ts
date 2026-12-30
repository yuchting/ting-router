import type { ComboCandidate, ComboRoute } from "../combos.ts";
import { GatewayError, providerUnavailable, unknownKey, unknownModel } from "./errors.ts";

export interface ComboLimits {
  /** Longest time until one candidate has a valid beginning of a stream, or a complete single response. */
  candidateTimeoutMs: number;
  /** The same for all candidates together. */
  comboTimeoutMs: number;
}

export interface ComboSteps<T> {
  /** One request to one provider. When it throws a GatewayError, nothing of it is left. */
  attempt(candidate: ComboCandidate, position: number, signal: AbortSignal): Promise<T>;
  skipped(candidate: ComboCandidate, position: number, error: GatewayError): void;
  /** What an admin has withdrawn since the request began. */
  withdrawn(candidate: ComboCandidate): "key" | "combo" | "candidate" | null;
}

/**
 * Tries the candidates one after another, in the order of the admin and
 * whatever protocol they speak, until one has the valid beginning of an
 * answer. The client has received nothing up to then. Once this returns,
 * the answer is final: whatever happens to it later, no other candidate is used.
 */
export async function tryInOrder<T>(route: ComboRoute, alias: string, limits: ComboLimits, signal: AbortSignal, steps: ComboSteps<T>): Promise<T> {
  const end = performance.now() + limits.comboTimeoutMs;
  const failures: GatewayError[] = [];
  for (const [position, candidate] of route.candidates.entries()) {
    signal.throwIfAborted();
    const left = end - performance.now();
    if (left <= 0) break;
    // For the first one too: another process can have written since the route was read. An attempt that got past this point may finish.
    const withdrawn = steps.withdrawn(candidate);
    if (withdrawn === "key") throw unknownKey();
    if (withdrawn === "combo") throw unknownModel(alias);
    if (withdrawn === "candidate" || !candidate.usable) {
      const error = providerUnavailable();
      steps.skipped(candidate, position, error);
      failures.push(error);
      continue;
    }
    try {
      return await within(Math.min(left, limits.candidateTimeoutMs), signal, (limited) => steps.attempt(candidate, position, limited));
    } catch (error) {
      if (signal.aborted || !(error instanceof GatewayError) || error.kind === "terminal") throw error;
      failures.push(error);
    }
  }
  throw summary(failures);
}

/** The time limit ends with the attempt. The client's signal stays connected to the answer. */
async function within<T>(ms: number, signal: AbortSignal, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(new DOMException("No answer in time.", "TimeoutError")), ms);
  try {
    return await run(AbortSignal.any([signal, limit.signal]));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The error that describes the whole request best: the last temporary failure,
 * with its status and retry advice, since a repetition starts from the top.
 * Otherwise a problem of a provider. Only if every candidate refused the
 * content of the request is that the answer.
 */
function summary(failures: GatewayError[]): GatewayError {
  return failures.findLast((error) => error.kind === "transient") ?? failures.findLast((error) => error.status >= 500) ?? failures[0] ?? providerUnavailable();
}
