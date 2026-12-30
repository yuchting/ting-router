import type { CostState, UsageRequestRow } from "../shared/usage-types.ts";

export { LINK } from "./ui.tsx";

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

/** In bytes below 1 KiB, and otherwise rounded. */
export function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  const [value, unit] = bytes < 1024 * 1024 ? [bytes / 1024, "KiB"] : [bytes / 1024 / 1024, "MiB"];
  return `${value.toLocaleString(undefined, { maximumFractionDigits: 1 })} ${unit}`;
}

export function duration(ms: number): string {
  return ms < 10_000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}
