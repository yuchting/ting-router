// What a live smoke run may do: the providers, the cases and the limits. Nothing here contacts anything.
import { parseArgs } from "node:util";
import type { Protocol } from "../../shared/provider-types.ts";
import { planCost, PRICE_DATE } from "./pricing.ts";

export const CACHE_PREFIX_TOKENS = 8_000;
export const CACHE_PAUSE_MS = 3_000;

export type Json = Record<string, any>;

/** How a provider wants one protocol. All of it is from its documentation, see README.md. */
export interface Contract {
  /** What an admin enters in ting-router. */
  base: string;
  /** The only address that a request may go to. Written out to catch changes to path joining. */
  url: string;
  /** The field of the body with the limit of the output. */
  cap: string;
  /** The exact reasoning settings the client adds to its body. */
  settings: Json;
}

export interface Vendor {
  id: "deepseek" | "openrouter";
  label: string;
  keyVariable: string;
  maxRunPosts: number;
  isKey(key: string): boolean;
  /** A key of the right form that belongs to nobody. */
  syntheticKey(random: string): string;
  contracts: Record<Protocol, Contract>;
  note: string;
}

const PRINTABLE = /^[\x21-\x7e]{16,512}$/;
const OFF = { thinking: { type: "disabled" } };
const NONE = { reasoning: { effort: "none" } };

export const VENDORS: Record<Vendor["id"], Vendor> = {
  deepseek: {
    id: "deepseek",
    label: "DeepSeek",
    keyVariable: "DEEPSEEK_API_KEY",
    maxRunPosts: 24,
    // A key with the prefix of another vendor would be shown to the wrong one.
    isKey: (key) => PRINTABLE.test(key) && !/^sk-(?:or|ant|proj)-/.test(key),
    syntheticKey: (random) => `sk-synthetic${random}`,
    contracts: {
      "openai-chat": { base: "https://api.deepseek.com", url: "https://api.deepseek.com/chat/completions", cap: "max_tokens", settings: OFF },
      "openai-responses": { base: "https://api.deepseek.com", url: "https://api.deepseek.com/responses", cap: "max_output_tokens", settings: NONE },
      "anthropic-messages": { base: "https://api.deepseek.com/anthropic", url: "https://api.deepseek.com/anthropic/v1/messages", cap: "max_tokens", settings: OFF },
    },
    note: "Use a key that is made for this test, of an account with a small balance.",
  },
  openrouter: {
    id: "openrouter",
    label: "OpenRouter",
    keyVariable: "OPENROUTER_API_KEY",
    maxRunPosts: 48,
    // The API-key format, not an access token: see OpenRouter Authentication, "Accepted credentials".
    isKey: (key) => /^sk-or-v1-[0-9a-f]{64}$/.test(key),
    syntheticKey: (random) => `sk-or-v1-${random.padEnd(64, "0").slice(0, 64)}`,
    contracts: {
      "openai-chat": { base: "https://openrouter.ai/api/v1", url: "https://openrouter.ai/api/v1/chat/completions", cap: "max_completion_tokens", settings: NONE },
      "openai-responses": { base: "https://openrouter.ai/api/v1", url: "https://openrouter.ai/api/v1/responses", cap: "max_output_tokens", settings: NONE },
      "anthropic-messages": { base: "https://openrouter.ai/api", url: "https://openrouter.ai/api/v1/messages", cap: "max_tokens", settings: OFF },
    },
    note: "OpenRouter chooses the backend and can retry on another one. The result says nothing about which one answered. Use a key with a credit limit.",
  },
};

export type ClientName = "claude" | "opencode";
export type Task = "short" | "read" | "cache";
export type Reasoning = "off" | "low";

export interface CaseSpec {
  id: string;
  model: string;
  client: ClientName;
  protocol: Protocol;
  task: Task;
  reasoning: Reasoning;
  outputCap: number;
  /** Requests to the provider: one short reply, two with a Read, three with two sequential Reads. */
  maxPosts: number;
}

type Row = [client: ClientName, short: string, protocol: Protocol];
const MESSAGES: Row[] = [["claude", "messages", "anthropic-messages"], ["opencode", "messages", "anthropic-messages"]];
const OPENAI: Row[] = [["opencode", "chat", "openai-chat"], ["opencode", "responses", "openai-responses"]];

function casesOf(model: string, reasoning: Reasoning, rows: Row[], prefix = ""): CaseSpec[] {
  return (["short", "read", "cache"] as const).flatMap((task) => rows.map(([client, short, protocol]) => ({
    id: `${prefix}${client}-${short}-${task}`, model, client, protocol, task, reasoning,
    outputCap: reasoning === "low" ? 2048 : 512, maxPosts: task === "short" ? 1 : task === "read" ? 2 : 3,
  })));
}

export const CASES: readonly CaseSpec[] = casesOf("deepseek-flash", "off", [MESSAGES[0]!, ...OPENAI, MESSAGES[1]!]);
const MODEL_CASES: Record<Vendor["id"], readonly CaseSpec[]> = {
  deepseek: CASES,
  openrouter: ([
    ["anthropic/claude-haiku-5.5", "off", MESSAGES],
    ["anthropic/claude-sonnet-5.6", "low", MESSAGES],
    ["openai/gpt-6-luna", "off", OPENAI],
    ["openai/gpt-6.2-sol", "low", OPENAI],
  ] satisfies [string, Reasoning, Row[]][]).flatMap(([model, reasoning, rows]) => casesOf(model, reasoning, rows, `${model.split("/")[1]}-`)),
};

export function contractOf(vendor: Vendor, spec: CaseSpec): Contract {
  const contract = vendor.contracts[spec.protocol];
  if (spec.reasoning === "off") return contract;
  // OpenRouter's unified reasoning guide documents the two OpenAI shapes and native Messages mapping.
  const settings = spec.protocol === "anthropic-messages" ? { thinking: { type: "adaptive" }, output_config: { effort: "low" } } : { reasoning: { effort: "low" } };
  return { ...contract, settings };
}

export interface Plan {
  vendor: Vendor;
  cases: readonly CaseSpec[];
  maxPosts: number;
}

export interface Command {
  kind: "help" | "plan" | "run";
  plan: Plan;
  /** Against a local fixture with a synthetic key, instead of the provider. */
  rehearse: boolean;
  execute: boolean;
  log: string | null;
}

/** The message is fixed text and never repeats what was entered, which could be a key in the wrong place. */
export class UsageError extends Error {
  override name = "UsageError";
}

export function planOf(vendor: Vendor, cases: readonly CaseSpec[]): Plan {
  const maxPosts = cases.reduce((sum, { maxPosts: own }) => sum + own, 0);
  if (cases.length === 0 || maxPosts > vendor.maxRunPosts) throw new UsageError(`A run has at least one case and at most ${vendor.maxRunPosts} requests.`);
  return { vendor, cases, maxPosts };
}

export function parseCommand(vendorId: string | undefined, argv: string[]): Command {
  const vendor = Object.hasOwn(VENDORS, vendorId ?? "") ? VENDORS[vendorId as Vendor["id"]] : null;
  if (!vendor) throw new UsageError("Start this with deepseek-live-smoke.sh or openrouter-live-smoke.sh.");
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: { tier: { type: "string" }, case: { type: "string" }, model: { type: "string" }, log: { type: "string" }, plan: { type: "boolean" }, rehearse: { type: "boolean" }, execute: { type: "boolean" }, help: { type: "boolean", short: "h" } },
    }));
  } catch {
    throw new UsageError("Unknown or incomplete option. See --help.");
  }
  const { tier, case: id, model, log = null, plan: isPlan = false, rehearse = false, execute = false, help = false } = values;
  const available = MODEL_CASES[vendor.id];
  if (help) return { kind: "help", plan: planOf(vendor, available), rehearse, execute, log };
  if (tier !== undefined && id !== undefined) throw new UsageError("Choose either --tier or --case.");
  const models = model === undefined ? available : available.filter((entry) => entry.model === model);
  if (models.length === 0) throw new UsageError(`Allowed models: ${modelNames(available)}.`);
  const cases = id !== undefined ? models.filter((entry) => entry.id === id) :
    tier === undefined || tier === "full" ? models :
    tier === "basic" || tier === "cache" ? models.filter(({ task }) => task === (tier === "basic" ? "short" : "cache")) : [];
  if (cases.length === 0) throw new UsageError(`Unknown --tier or --case. Tiers: basic, cache, full. Cases: ${models.map(({ id }) => id).join(", ")}.`);
  if (log === "") throw new UsageError("--log must name a new file for the results.");
  return { kind: isPlan ? "plan" : "run", plan: planOf(vendor, cases), rehearse, execute, log };
}

const modelNames = (cases: readonly CaseSpec[]) => [...new Set(cases.map(({ model }) => model))].join(", ");

export const usage = ({ plan: { vendor, cases } }: Command) => `Usage: tests/live/${vendor.id}-live-smoke.sh [options]

Runs the installed Claude Code and OpenCode through a temporary ting-router against ${vendor.label}.
This costs money. Nothing is sent before you agree to the plan.

  --tier basic|cache|full   basic: short replies only (${cases.filter(({ task }) => task === "short").length} requests); cache: long-prefix cases only (${cases.filter(({ task }) => task === "cache").length * 3} requests); full (default): both plus Read cases (at most ${vendor.maxRunPosts} requests).
  --case ID           one case only: ${cases.map(({ id }) => id).join(", ")}
  --model NAME        narrow to one of: ${modelNames(cases)}
  --log FILE          a new results file outside the repository, or live-smoke-* directly in data/log/ (default: a private file there)
  --plan              shows the plan and ends
  --rehearse          uses a local fixture with a synthetic key instead of ${vendor.label}. Proves nothing about ${vendor.label}.
  --execute           agrees to the plan without a question
  --help              shows this text

Environment: ${vendor.keyVariable} (otherwise prompt with terminal echo), and TING_CLAUDE and TING_OPENCODE for the exact paths of the clients if they are not in PATH.
`;

export function describePlan({ vendor, cases, maxPosts }: Plan, rehearse: boolean): string {
  const target = rehearse ? "a LOCAL FIXTURE with a synthetic key. This is no live test." : `${vendor.label}, for real and at your cost`;
  const models = Map.groupBy(cases, ({ model }) => model);
  const cacheCases = cases.filter(({ task }) => task === "cache");
  const cacheCost = planCost(vendor.id, cacheCases, CACHE_PREFIX_TOKENS);
  return `${[
    `Target:   ${target}`,
    `Provider: ${vendor.label}`,
    ...(vendor.id === "openrouter" ? ["Anthropic models use the Anthropic Messages format; OpenAI models use Chat Completions and Responses to test each format natively."] : []),
    ...[...models].flatMap(([model, own]) => [
      `Model:    ${model} (at most ${own.reduce((sum, entry) => sum + entry.maxPosts, 0)} requests)`,
      ...own.map((spec) => `  ${spec.id}: ${spec.protocol} via ${spec.client}, reasoning ${spec.reasoning}, cap ${spec.outputCap} output tokens, at most ${spec.maxPosts} request${spec.maxPosts === 1 ? "" : "s"} to ${rehearse ? "the fixture in place of " : ""}${vendor.contracts[spec.protocol].url}`),
    ]),
    `Limit:    at most ${maxPosts} POST requests to the provider in total.`,
    ...(cacheCases.length ? [
      `Cache:    ${cacheCases.length} conversations × 3 requests, each with a fresh synthetic prefix of about 8,000 tokens.`,
      `          Later live requests wait ${CACHE_PAUSE_MS / 1_000}s after admission for the provider to build its cache; no delay in rehearsal.`,
      `          Cache-only extra list-price estimate (${PRICE_DATE}): ${cacheCost}; assumes 2,500 other input tokens/request and full output caps.`,
      "          Hit scenario: the first request writes the prefix, the next two read it. No-hit scenario includes applicable write premiums. Neither is a spending limit.",
      `Estimate: entire selected plan: ${planCost(vendor.id, cases, CACHE_PREFIX_TOKENS)} (same assumptions, not a bill).`,
    ] : []),
    "          This is a limit of requests, NOT a limit in USD or CNY. Input tokens and the prices of the provider are not limited here.",
    `Note:     ${vendor.note}`,
  ].join("\n")}\n`;
}
