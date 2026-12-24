import type { CostState, UsageRequestRow } from "../shared/usage-types.ts";

export const LINK = "break-all text-teal-800 underline";

/** Groups the digits of a decimal string of any length. */
export function tokens(count: string | number | null): string {
  return count === null ? "unknown" : BigInt(count).toLocaleString();
}

export const COST_NOTES: Record<CostState, string> = {
  complete: "",
  assumed: "unreported cache use counted as none",
  partial: "known part only",
  unknown: "unknown",
};

/** The exact amount. It is never rounded. */
export function cost({ usd, state }: UsageRequestRow["cost"]): string {
  if (state === null) return "no provider contacted";
  if (usd === null) return "unknown";
  return `$${usd}${COST_NOTES[state] && ` (${COST_NOTES[state]})`}`;
}

export function time(at: number): string {
  return new Date(at).toLocaleString();
}

export function duration(ms: number): string {
  return ms < 10_000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}
