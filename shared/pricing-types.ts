export const PRICE_LIMITS = { templates: 2_000, versions: 500 } as const;

/** One rate per kind of token. A token is counted in exactly one of them. */
export const RATE_NAMES = ["input", "cacheRead", "cacheWrite", "cacheWrite5m", "cacheWrite1h", "output"] as const;
export type RateName = (typeof RATE_NAMES)[number];

export const RATE_LABELS: Record<RateName, string> = {
  input: "Input, not cached",
  cacheRead: "Cache read",
  cacheWrite: "Cache write, lifetime not reported",
  cacheWrite5m: "Cache write, 5 minutes",
  cacheWrite1h: "Cache write, 1 hour",
  output: "Output, including reasoning",
};

/** USD per million tokens as decimal strings. Null: not configured, so the cost is unknown. "0" is a real price. */
export type PriceRates = Record<RateName, string | null>;

export interface PriceVersion {
  id: string;
  version: number;
  rates: PriceRates;
  /** Count input as uncached if the provider does not report cache use. */
  assumeUncached: boolean;
  /** In force from this time until the next version. */
  createdAt: number;
}

export interface PriceTemplate {
  id: string;
  providerId: string;
  provider: string;
  /** The model name that the provider bills, never the name of a Combo. */
  model: string;
  current: PriceVersion;
  createdAt: number;
}
