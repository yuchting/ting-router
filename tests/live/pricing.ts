import { formatCost, parseRate } from "../../server/cost.ts";
import type { ObservedUsage } from "../../server/inference/usage.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import type { CaseSpec, Vendor } from "./plan.ts";

export const PRICE_DATE = "2026-12-30";

// List prices per million tokens, as of PRICE_DATE. Columns are uncached input,
// output, cache read, cache write (5m or the general rate), and cache write (1h).
// DeepSeek (CNY): https://api-docs.deepseek.com/zh-cn/quick_start/pricing
// OpenRouter (USD): https://openrouter.ai/api/v1/models
const PRICE_LIST = {
  deepseek: {
    "deepseek-flash": { base: ["1", "4", "0.02"], peak: ["2", "8", "0.04"] },
  },
  openrouter: {
    "anthropic/claude-haiku-5.5": { base: ["0.10", "0.50", "0.01", "0.125", "0.20"], over: 100_000, long: ["0.50", "2.50", "0.05", "0.625", "1.00"] },
    "anthropic/claude-sonnet-5.6": { base: ["2", "10", "0.10", "2.50", "4"] },
    "openai/gpt-6-luna": { base: ["0.10", "0.50", "0.01", "0.125"], over: 272_000, long: ["0.20", "0.75", "0.02", "0.25"] },
    "openai/gpt-6.2-sol": { base: ["2", "10", "0.10", "2.50"], over: 272_000, long: ["4", "15", "0.20", "5"] },
  },
} as const satisfies Record<Vendor["id"], Record<string, PriceRow>>;

type ListRates = readonly [uncached: string, output: string, read: string, write5m?: string, write1h?: string];
interface PriceRow {
  base: ListRates;
  peak?: ListRates;
  over?: number;
  long?: ListRates;
}

interface Estimate {
  /** Trillionths of the indicated currency. Like our server's USD costs, these are exact. */
  amount: bigint | null;
  lowerBound: boolean;
  peak: boolean;
}

const BEIJING = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Shanghai", weekday: "short", hour: "2-digit", hourCycle: "h23",
});

/** Chinese public holidays are not checked. The report flags any use of a peak rate. */
function isPeak(sentAt: number): boolean {
  const parts = BEIJING.formatToParts(sentAt);
  const weekday = parts.find(({ type }) => type === "weekday")?.value;
  const hour = Number(parts.find(({ type }) => type === "hour")?.value);
  return weekday !== "Sat" && weekday !== "Sun" && ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18));
}

/** A partial Messages report may already prove the higher context tier. */
function inputFloor({ input, uncachedInput, cacheRead, cacheWrite, cacheWrite5m, cacheWrite1h }: ObservedUsage): number {
  return input ?? (uncachedInput ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? (cacheWrite5m ?? 0) + (cacheWrite1h ?? 0));
}

/** Estimate one admitted request at its own send time; missing observations are never assumed to be zero. */
export function estimateCost(vendor: Vendor["id"], model: string, protocol: Protocol | null, usage: ObservedUsage | null, sentAt: number): Estimate {
  const catalog: Readonly<Record<string, PriceRow>> = PRICE_LIST[vendor];
  const row = Object.hasOwn(catalog, model) ? catalog[model] : undefined;
  const peak = !!row?.peak && isPeak(sentAt);
  if (!row || !usage || protocol === null) return { amount: null, lowerBound: true, peak };

  const high = row.over !== undefined && inputFloor(usage) > row.over;
  const [inRate, outRate, readRate, shortWriteRate, longWriteRate] = (peak ? row.peak! : high ? row.long! : row.base).map((rate) => rate === undefined ? null : parseRate(rate));
  let missing = usage.cacheUnclear || (!high && row.over !== undefined && usage.input === null);
  let amount = 0n;
  const add = (tokens: number | null, rate: bigint | null | undefined) => {
    if (tokens === null || (tokens > 0 && rate == null)) missing = true;
    else amount += BigInt(tokens) * (rate ?? 0n);
  };
  const { input, uncachedInput, cacheRead, cacheWrite, cacheWrite5m, cacheWrite1h, otherLifetime, output } = usage;

  if (vendor === "deepseek") {
    // DeepSeek has two input rates: a cache hit or a cache miss. There is no extra cache write charge.
    if (input !== null && cacheRead !== null) add(input - cacheRead, inRate);
    else {
      add(uncachedInput, inRate);
      if (cacheWrite !== null) add(cacheWrite, inRate);
      else {
        if (cacheWrite5m !== null) add(cacheWrite5m, inRate);
        if (cacheWrite1h !== null) add(cacheWrite1h, inRate);
        missing = true;
      }
    }
  } else {
    // The server's OpenAI-format uncached count means "not reported as cached".
    // If writes are unreported, the remainder can only be priced at the cheaper
    // rate as a lower bound. Do not do that for an explicitly unpriced lifetime.
    add(protocol !== "anthropic-messages" && cacheWrite === null && otherLifetime ? null : uncachedInput, inRate);
    if (cacheWrite5m !== null) add(cacheWrite5m, shortWriteRate);
    if (cacheWrite1h !== null) add(cacheWrite1h, longWriteRate);
    if (cacheWrite === null) {
      missing = true;
    } else {
      const unclassified = cacheWrite - (cacheWrite5m ?? 0) - (cacheWrite1h ?? 0);
      if (unclassified > 0 && protocol === "anthropic-messages") {
        // The split is needed for an estimate of all charges. The cheaper of
        // the two documented TTLs gives a lower bound on the unclassified part.
        missing = true;
        add(unclassified, otherLifetime ? null : shortWriteRate);
      } else add(unclassified, otherLifetime ? null : shortWriteRate);
    }
  }

  add(cacheRead, readRate);
  add(output, outRate); // Reasoning is already part of this number.
  return { amount: missing && amount === 0n ? null : amount, lowerBound: missing, peak };
}

/** A planning scenario, not a bound on the inputs, backend charges, or applicable rates. */
export function planCost(vendor: Vendor["id"], cases: readonly CaseSpec[], prefix: number, typical = false): string {
  const catalog: Readonly<Record<string, PriceRow>> = PRICE_LIST[vendor];
  const cost = (peak: boolean, hits: boolean) => formatCost(cases.reduce((sum, { model, task, maxPosts, outputCap, backupModel, reasoning }) => {
    const rates = (name: string) => {
      const row = catalog[name]!;
      const [inputRate, outputRate, readRate, writeRate = inputRate] = peak && row.peak ? row.peak : row.base;
      return [inputRate, outputRate, readRate, writeRate].map((rate) => parseRate(rate)!) as [bigint, bigint, bigint, bigint];
    };
    const [input, output, read, write] = rates(model);
    const tokens = BigInt(typical ? Math.min(outputCap, reasoning === "off" ? 256 : 1024) : outputCap);
    const inputTokens = task === "headroom-compress" || task === "headroom-passthrough" ? 10_000n : 2_500n;
    const baseline = BigInt(maxPosts - Number(!!backupModel)) * (inputTokens * input + tokens * output);
    const [backupInput, backupOutput] = backupModel ? rates(backupModel) : [0n, 0n];
    return sum + baseline + 2_500n * backupInput + tokens * backupOutput + (task === "cache" ? BigInt(prefix) * (hits ? write + 2n * read : 3n * write) : 0n);
  }, 0n));
  const show = (hits: boolean) => vendor === "deepseek" ? `CNY ${cost(false, hits)} off-peak / ${cost(true, hits)} peak` : `USD ${cost(false, hits)}`;
  return prefix === 0 ? show(false) : `${show(true)} with hits; ${show(false)} without hits`;
}
