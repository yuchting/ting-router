// What a live smoke run may do: the providers, the cases and the limits. Nothing here contacts anything.
import { parseArgs } from "node:util";
import type { Protocol } from "../../shared/provider-types.ts";

export type Json = Record<string, any>;

/** Upper limit of the output of one answer. Every request has to carry it. */
export const MAX_OUTPUT_TOKENS = 512;
/** Upper limit of the requests to a provider in one run, whatever is selected. */
export const MAX_RUN_POSTS = 12;

/** How a provider wants one protocol. All of it is from its documentation, see README.md. */
export interface Contract {
  /** What an admin enters in ting-router. */
  base: string;
  /** The only address that a request may go to. Written out, so that a change of how ting-router joins paths shows up. */
  url: string;
  /** The field of the body with the limit of the output. */
  cap: string;
  /** Fields that the client adds to its body. They turn thinking off, which would otherwise use up the output. */
  settings: Json;
}

export interface Vendor {
  id: "deepseek" | "openrouter";
  label: string;
  /** The only variable from which the key is read. */
  keyVariable: string;
  defaultModel: string | null;
  modelHint: string;
  isModel(name: string): boolean;
  isKey(key: string): boolean;
  /** A key of the right form that belongs to nobody. */
  syntheticKey(random: string): string;
  contracts: Record<Protocol, Contract>;
  note: string;
}

const PRINTABLE = /^[\x21-\x7e]{16,512}$/;
const OFF = { thinking: { type: "disabled" } };

export const VENDORS: Record<Vendor["id"], Vendor> = {
  deepseek: {
    id: "deepseek",
    label: "DeepSeek",
    keyVariable: "DEEPSEEK_API_KEY",
    defaultModel: "deepseek-flash",
    modelHint: "deepseek-flash (default) or deepseek-v4-pro",
    // Other names are refused here, because DeepSeek serves "claude*" names with a model of its own choice.
    isModel: (name) => ["deepseek-flash", "deepseek-v4-pro"].includes(name),
    // A key with the prefix of another vendor would be shown to the wrong one.
    isKey: (key) => PRINTABLE.test(key) && !/^sk-(?:or|ant|proj)-/.test(key),
    syntheticKey: (random) => `sk-synthetic${random}`,
    contracts: {
      "openai-chat": { base: "https://api.deepseek.com", url: "https://api.deepseek.com/chat/completions", cap: "max_tokens", settings: OFF },
      "openai-responses": { base: "https://api.deepseek.com", url: "https://api.deepseek.com/responses", cap: "max_output_tokens", settings: { reasoning: { effort: "none" } } },
      "anthropic-messages": { base: "https://api.deepseek.com/anthropic", url: "https://api.deepseek.com/anthropic/v1/messages", cap: "max_tokens", settings: OFF },
    },
    note: "Use a key that is made for this test, of an account with a small balance.",
  },
  openrouter: {
    id: "openrouter",
    label: "OpenRouter",
    keyVariable: "OPENROUTER_API_KEY",
    defaultModel: null,
    modelHint: "one exact model ID such as author/model or author/model:free, without a router, preset, alias or other suffix",
    isModel: (name) => /^[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,95}(?::free)?$/.test(name) && !name.startsWith("openrouter/"),
    // The API-key format, not an access token: see OpenRouter Authentication, "Accepted credentials".
    isKey: (key) => /^sk-or-v1-[0-9a-f]{64}$/.test(key),
    syntheticKey: (random) => `sk-or-v1-${random.padEnd(64, "0").slice(0, 64)}`,
    contracts: {
      "openai-chat": { base: "https://openrouter.ai/api/v1", url: "https://openrouter.ai/api/v1/chat/completions", cap: "max_completion_tokens", settings: { reasoning: { effort: "none" } } },
      "openai-responses": { base: "https://openrouter.ai/api/v1", url: "https://openrouter.ai/api/v1/responses", cap: "max_output_tokens", settings: { reasoning: { effort: "none" } } },
      "anthropic-messages": { base: "https://openrouter.ai/api", url: "https://openrouter.ai/api/v1/messages", cap: "max_tokens", settings: OFF },
    },
    note: "OpenRouter chooses the backend and can retry on another one. The result says nothing about which one answered. Use a key with a credit limit.",
  },
};

export type ClientName = "claude" | "opencode";
export type Task = "short" | "read";

export interface CaseSpec {
  id: string;
  client: ClientName;
  protocol: Protocol;
  task: Task;
  /** Requests to the provider that this case may make. A short reply needs one, a tool with its result two. */
  maxPosts: number;
}

const ROWS: [client: ClientName, short: string, protocol: Protocol][] = [
  ["claude", "messages", "anthropic-messages"],
  ["opencode", "chat", "openai-chat"],
  ["opencode", "responses", "openai-responses"],
  ["opencode", "messages", "anthropic-messages"],
];
const casesOf = (task: Task, maxPosts: number): CaseSpec[] => ROWS.map(([client, short, protocol]) => ({ id: `${client}-${short}-${task}`, client, protocol, task, maxPosts }));
const SHORT = casesOf("short", 1);
export const CASES: readonly CaseSpec[] = [...SHORT, ...casesOf("read", 2)];
const TIERS: Record<string, readonly CaseSpec[]> = { basic: SHORT, full: CASES };

export interface Plan {
  vendor: Vendor;
  model: string;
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

export function planOf(vendor: Vendor, model: string, cases: readonly CaseSpec[]): Plan {
  const maxPosts = cases.reduce((sum, { maxPosts: own }) => sum + own, 0);
  if (cases.length === 0 || maxPosts > MAX_RUN_POSTS) throw new UsageError(`A run has at least one case and at most ${MAX_RUN_POSTS} requests.`);
  return { vendor, model, cases, maxPosts };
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
  const { tier, case: id, model = vendor.defaultModel, log = null, plan: isPlan = false, rehearse = false, execute = false, help = false } = values;
  if (help) return { kind: "help", plan: planOf(vendor, vendor.defaultModel ?? "author/model", SHORT), rehearse, execute, log };
  if (tier !== undefined && id !== undefined) throw new UsageError("Choose either --tier or --case.");
  const selectedTier = tier ?? "full";
  const cases = id === undefined ? (Object.hasOwn(TIERS, selectedTier) ? TIERS[selectedTier]! : []) : CASES.filter((entry) => entry.id === id);
  if (cases.length === 0) throw new UsageError(`Unknown --tier or --case. Tiers: ${Object.keys(TIERS).join(", ")}. Cases: ${CASES.map((entry) => entry.id).join(", ")}.`);
  if (model === null || !vendor.isModel(model)) throw new UsageError(`Name the model with --model: ${vendor.modelHint}.`);
  if (log === "") throw new UsageError("--log must name a new file for the results.");
  return { kind: isPlan ? "plan" : "run", plan: planOf(vendor, model, cases), rehearse, execute, log };
}

export const usage = ({ plan: { vendor } }: Command) => `Usage: tests/live/${vendor.id}-live-smoke.sh [options]

Runs the installed Claude Code and OpenCode through a temporary ting-router against ${vendor.label}.
This costs money. Nothing is sent before you agree to the plan.

  --tier basic|full   basic: four short replies, at most 4 requests. full (default): also four Read round trips, at most ${MAX_RUN_POSTS} requests.
  --case ID           one case only: ${CASES.map(({ id }) => id).join(", ")}
  --model NAME        ${vendor.modelHint}
  --log FILE          a new results file outside the repository, or live-smoke-* directly in data/log/ (default: a private file there)
  --plan              shows the plan and ends
  --rehearse          uses a local fixture with a synthetic key instead of ${vendor.label}. Proves nothing about ${vendor.label}.
  --execute           agrees to the plan without a question
  --help              shows this text

Environment: ${vendor.keyVariable}, and TING_CLAUDE and TING_OPENCODE for the exact paths of the clients if they are not in PATH.
`;

export function describePlan({ vendor, model, cases, maxPosts }: Plan, rehearse: boolean): string {
  const target = rehearse ? "a LOCAL FIXTURE with a synthetic key. This is no live test." : `${vendor.label}, for real and at your cost`;
  return `${[
    `Target:   ${target}`,
    `Provider: ${vendor.label}`,
    `Model:    ${model}`,
    "Cases:",
    ...cases.map(({ id, protocol, maxPosts: own }) => `  ${id.padEnd(26)} ${protocol.padEnd(19)} at most ${own} request${own === 1 ? "" : "s"} to ${rehearse ? "the fixture in place of " : ""}${vendor.contracts[protocol].url}`),
    `Limit:    at most ${maxPosts} POST requests to the provider in total, each with at most ${MAX_OUTPUT_TOKENS} output tokens requested.`,
    "          This is a limit of requests, NOT a limit in USD. Input tokens and the prices of the provider are not limited here.",
    `Note:     ${vendor.note}`,
  ].join("\n")}\n`;
}
