import type { ObservedUsage } from "./inference/usage.ts";
import type { Protocol } from "../shared/provider-types.ts";
import type { RateName } from "../shared/pricing-types.ts";
import type { CostState } from "../shared/usage-types.ts";

// Money is only ever an integer here. A rate is a number of millionths of a
// dollar per million tokens. One token then costs that many picodollars
// (1e-12 USD), so that no product is ever rounded.

/** Rates as stored: millionths of a dollar per million tokens. */
export type StoredRates = Record<RateName, bigint | null>;

/** 99,999.999999 USD per million tokens. */
export const MAX_RATE = 99_999_999_999n;
/** What a 64-bit integer column holds. */
const MAX_COST = 2n ** 63n - 1n;

const RATE = /^(\d{1,5})(?:\.(\d{1,6}))?$/;

/** Reads a decimal number exactly, or returns null for anything else. */
export function parseRate(text: string): bigint | null {
  const match = RATE.exec(text);
  return match ? BigInt(match[1]!) * 1_000_000n + BigInt((match[2] ?? "").padEnd(6, "0")) : null;
}

/** An exact decimal number without trailing zeros. */
function formatDecimal(value: bigint, digits: number): string {
  const text = value.toString().padStart(digits + 1, "0");
  const fraction = text.slice(-digits).replace(/0+$/, "");
  return text.slice(0, -digits) + (fraction && `.${fraction}`);
}

export function formatRate(rate: bigint): string {
  return formatDecimal(rate, 6);
}

/** Picodollars as USD. */
export function formatCost(cost: bigint): string {
  return formatDecimal(cost, 12);
}

export interface Cost {
  /** Picodollars of everything that could be calculated. Null if nothing could. */
  amount: bigint | null;
  state: CostState;
}

const UNKNOWN: Cost = { amount: null, state: "unknown" };

/**
 * What an attempt cost at the given rates. A count or rate that is missing
 * makes the result partial; it is never replaced by zero or by another rate.
 */
export function costOf(protocol: Protocol, usage: ObservedUsage | null, price: { rates: StoredRates; assumeUncached: boolean } | null): Cost {
  if (!usage || !price) return UNKNOWN;
  const { rates, assumeUncached } = price;
  let amount = 0n;
  /** Parts with tokens and a rate. */
  let priced = 0;
  let missing = false;
  let assumed = false;
  const add = (tokens: number | null, rate: bigint | null) => {
    if (tokens === null || (tokens > 0 && rate === null)) return void (missing = true);
    if (tokens > 0) priced += 1;
    amount += BigInt(tokens) * (rate ?? 0n);
  };
  const { input, uncachedInput, cacheRead, cacheWrite, cacheWrite5m, cacheWrite1h, output, otherLifetime, cacheUnclear } = usage;
  /** Only silence of the provider can be taken for "no cache use", never a report that makes no sense. */
  const mayAssume = assumeUncached && !cacheUnclear;

  // Only Anthropic counts cache use apart from other input, so only there a missing count is a missing part of the bill.
  const separate = protocol === "anthropic-messages";
  if (separate) {
    add(uncachedInput, rates.input);
    // A lifetime without the total is a report too.
    for (const isSilent of [cacheRead === null, cacheWrite === null && cacheWrite5m === null && cacheWrite1h === null]) {
      if (!isSilent) continue;
      if (mayAssume && uncachedInput !== null) assumed = true;
      else missing = true;
    }
  } else if (uncachedInput === null && input !== null && cacheRead === null && mayAssume && input >= (cacheWrite ?? 0)) {
    assumed = true;
    add(input - (cacheWrite ?? 0), rates.input);
  } else {
    add(uncachedInput, rates.input);
  }
  if (cacheRead !== null) add(cacheRead, rates.cacheRead);
  if (cacheWrite5m !== null) add(cacheWrite5m, rates.cacheWrite5m);
  if (cacheWrite1h !== null) add(cacheWrite1h, rates.cacheWrite1h);
  // The general rate is for the part whose lifetime was not reported, and for nothing else.
  const classified = (cacheWrite5m ?? 0) + (cacheWrite1h ?? 0);
  if (cacheWrite !== null && cacheWrite >= classified) add(cacheWrite - classified, otherLifetime ? null : rates.cacheWrite);
  else if (cacheWrite !== null || cacheWrite5m !== null || cacheWrite1h !== null || cacheUnclear) missing = true;
  add(output, rates.output);

  if ((missing && priced === 0) || amount > MAX_COST) return UNKNOWN;
  return { amount, state: missing ? "partial" : assumed ? "assumed" : "complete" };
}
