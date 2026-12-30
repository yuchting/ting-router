import { formatCost } from "../../server/cost.ts";
import type { AttemptRecord } from "../../server/inference/telemetry.ts";
import type { Transport } from "./gate.ts";
import type { Vendor } from "./plan.ts";
import { estimateCost, PRICE_DATE } from "./pricing.ts";
import { reportedCostAmount } from "./reported-cost.ts";

const COUNTS = ["input", "cacheRead", "cacheWrite", "output", "reasoning"] as const;
type VendorId = Vendor["id"];

interface Count {
  /** Null when no request reported the field. Otherwise a lower bound if any request did not report it. */
  known: number | null;
  unknownRequests: number;
}

interface ReportedCost {
  basis: "openrouter_reported";
  currency: "USD";
  /** Sum of known charges; null if no admitted request reported a charge. */
  amount: number | null;
  unknownRequests: number;
  /** Case requests in admission order. Omitted on model and run totals. */
  perRequest?: readonly (number | null)[];
}

export interface UsageReport {
  requests: number;
  /** Input includes the cache categories; output includes reasoning. */
  tokens: Record<(typeof COUNTS)[number], Count>;
  cost: {
    currency: "CNY" | "USD";
    /** Exact decimal estimate from list prices, never a bill. */
    amount: string | null;
    /** Number of sent requests that could not be priced fully. */
    unknownRequests: number;
    /** Chinese public holidays were not checked for requests priced at the DeepSeek peak rate. */
    peakRequests: number;
    priceDate: string;
    basis: "list_price_estimate";
  };
  reportedCost?: ReportedCost;
}

function reportedCost(requests: number, unknownRequests: number, amounts: readonly (number | null)[]): ReportedCost {
  let units = 0n;
  let power = 0;
  for (const amount of amounts) {
    if (amount === null) continue;
    // Sum the decimal representations without imposing the precision of the list-price table.
    const [mantissa, exponent = "0"] = amount.toString().split("e");
    const [whole, fraction = ""] = mantissa!.split(".");
    const scale = Number(exponent) - fraction.length;
    const commonPower = Math.min(power, scale);
    units = units * 10n ** BigInt(power - commonPower) + BigInt(whole! + fraction) * 10n ** BigInt(scale - commonPower);
    power = commonPower;
  }
  const sum = Number(`${units}e${power}`);
  const amount = (requests > 0 && unknownRequests === requests) || !Number.isFinite(sum) ? null : sum;
  return { basis: "openrouter_reported", currency: "USD", amount, unknownRequests };
}

function report(vendor: VendorId, requests: number): UsageReport {
  const newCount = () => ({ known: requests === 0 ? 0 : null, unknownRequests: 0 });
  return {
    requests,
    tokens: { input: newCount(), cacheRead: newCount(), cacheWrite: newCount(), output: newCount(), reasoning: newCount() },
    cost: {
      currency: vendor === "deepseek" ? "CNY" : "USD", amount: requests === 0 ? "0" : null,
      unknownRequests: 0, peakRequests: 0, priceDate: PRICE_DATE, basis: "list_price_estimate",
    },
  };
}

/** Count only admitted sends, including those missing their end record, not all server attempts. */
export function caseUsage(
  vendor: VendorId, model: string, posts: number, attempts: readonly AttemptRecord[],
  sentAtByTrace?: ReadonlyMap<string, number>, reportedByAdmission?: readonly (number | null)[],
): UsageReport {
  const result = report(vendor, posts);
  if (vendor === "openrouter") {
    const perRequest = Array.from({ length: posts }, (_, index) => reportedCostAmount(reportedByAdmission?.[index]));
    result.reportedCost = { ...reportedCost(posts, perRequest.filter((amount) => amount === null).length, perRequest), perRequest };
  }
  const byTrace = new Map(attempts.map((attempt) => [attempt.traceId, attempt]));
  let unpaired = posts;
  let pico = 0n;
  for (const [traceId, sentAt] of sentAtByTrace ?? []) {
    if (unpaired === 0) break;
    unpaired -= 1;
    const attempt = byTrace.get(traceId);
    const usage = attempt?.contacted ? attempt.usage : null;
    for (const name of COUNTS) {
      const tokens = usage?.[name];
      const sum = result.tokens[name];
      if (tokens == null) sum.unknownRequests += 1;
      else sum.known = (sum.known ?? 0) + tokens;
    }
    const cost = estimateCost(vendor, model, attempt?.format ?? null, usage, sentAt);
    if (cost.peak) result.cost.peakRequests += 1;
    if (cost.lowerBound) result.cost.unknownRequests += 1;
    if (cost.amount !== null) {
      pico += cost.amount;
      result.cost.amount = formatCost(pico);
    }
  }
  for (const name of COUNTS) result.tokens[name].unknownRequests += unpaired;
  result.cost.unknownRequests += unpaired;
  return result;
}

/** Input reports have already been priced request by request, including all per-request tiers. */
export function totalUsage(vendor: VendorId, cases: readonly UsageReport[]): UsageReport {
  const total = report(vendor, cases.reduce((sum, own) => sum + own.requests, 0));
  if (vendor === "openrouter") {
    const unknown = cases.reduce((sum, own) => sum + (own.reportedCost?.unknownRequests ?? own.requests), 0);
    total.reportedCost = reportedCost(total.requests, unknown, cases.map((own) => own.reportedCost?.amount ?? null));
  }
  let pico = 0n;
  for (const own of cases) {
    if (own.requests === 0) continue;
    for (const name of COUNTS) {
      const { known, unknownRequests } = own.tokens[name];
      const sum = total.tokens[name];
      if (known !== null) sum.known = (sum.known ?? 0) + known;
      sum.unknownRequests += unknownRequests;
    }
    total.cost.unknownRequests += own.cost.unknownRequests;
    total.cost.peakRequests += own.cost.peakRequests;
    if (own.cost.amount !== null) {
      const [whole, fraction = ""] = own.cost.amount.split(".");
      pico += BigInt(whole! + fraction.padEnd(12, "0"));
      total.cost.amount = formatCost(pico);
    }
  }
  return total;
}

export function formatUsage({ requests, tokens, cost, reportedCost }: UsageReport, mode: Transport["mode"]): string {
  const show = (known: number | string | null, unknownRequests: number) => (
    known === null ? "unknown" : `${known}${unknownRequests ? ` (lower bound; ${unknownRequests} incomplete)` : ""}`
  );
  const count = ({ known, unknownRequests }: Count) => show(known, unknownRequests);
  const reported = reportedCost
    ? `; ${mode === "fixture" ? "simulated OpenRouter-reported cost" : "cost reported by OpenRouter"} ${reportedCost.currency} ${show(reportedCost.amount, reportedCost.unknownRequests)}`
    : "";
  return `${requests} requests; input ${count(tokens.input)} tokens (of which cache read ${count(tokens.cacheRead)}, cache write ${count(tokens.cacheWrite)}); ` +
    `output ${count(tokens.output)} tokens (reasoning ${count(tokens.reasoning)}); estimated cost ${cost.currency} ${show(cost.amount, cost.unknownRequests)} ` +
    `(list prices ${cost.priceDate}, not a bill)${cost.peakRequests ? `; peak window: ${cost.peakRequests} requests, Chinese public holidays not checked` : ""}` +
    reported + `${mode === "fixture" ? "; rehearsal amounts are not real" : ""}`;
}
