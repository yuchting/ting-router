// What a live smoke run may do: the providers, the cases and the limits. Nothing here contacts anything.
import { parseArgs } from "node:util";
import type { Protocol } from "../../shared/provider-types.ts";
import { planCost, PRICE_DATE } from "./pricing.ts";
import { HEADROOM_CACHE_ENV, HEADROOM_DEFAULT_CACHE_DISPLAY, HEADROOM_FIRST_RUN_NOTE, HEADROOM_VERSION, resolveHeadroomCache } from "./headroom-cache.ts";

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
  maxRunInjections: number;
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
    maxRunPosts: 102,
    maxRunInjections: 2,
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
    maxRunPosts: 129,
    maxRunInjections: 3,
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
export type Task = "short" | "read" | "cache" | "reasoning" | "cross" | "failover" | "headroom-compress" | "headroom-passthrough" | "headroom-lossless" | "headroom-lossy" | "headroom-restart" | "headroom-failopen";
export type Reasoning = "off" | "low" | "medium" | "high";

export interface CaseSpec {
  id: string;
  model: string;
  client: ClientName;
  protocol: Protocol;
  task: Task;
  reasoning: Reasoning;
  outputCap: number;
  /** Maximum transmitted requests; the one local failure never uses this allowance. */
  maxPosts: number;
  upstreamProtocol?: Protocol;
  backupModel?: string;
}

export const upstreamOf = (spec: CaseSpec) => spec.upstreamProtocol ?? spec.protocol;
export const chained = ({ task }: CaseSpec) => task === "cache" || task === "failover";
export const needsReplay = ({ task, reasoning }: CaseSpec) => task === "reasoning" || (task === "read" && reasoning === "low");
export const isHeadroomBase = ({ task }: CaseSpec) => task === "headroom-compress" || task === "headroom-passthrough";
export const isHeadroomExt = ({ task }: CaseSpec) => task === "headroom-lossless" || task === "headroom-lossy" || task === "headroom-restart" || task === "headroom-failopen";
export const isHeadroom = (spec: CaseSpec) => isHeadroomBase(spec) || isHeadroomExt(spec);
export const isHeadroomToolTask = (spec: CaseSpec) => isHeadroom(spec) && spec.task !== "headroom-passthrough";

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
const NATIVE_CASES: Record<Vendor["id"], readonly CaseSpec[]> = {
  deepseek: CASES,
  openrouter: ([
    ["anthropic/claude-haiku-5.5", "off", MESSAGES],
    ["anthropic/claude-sonnet-5.6", "low", MESSAGES],
    ["openai/gpt-6-luna", "off", OPENAI],
    ["openai/gpt-6.2-sol", "low", OPENAI],
  ] satisfies [string, Reasoning, Row[]][]).flatMap(([model, reasoning, rows]) => casesOf(model, reasoning, rows, `${model.split("/")[1]}-`)),
};

const HAIKU = "anthropic/claude-haiku-5.5";
const SONNET = "anthropic/claude-sonnet-5.6";
const LUNA = "openai/gpt-6-luna";
const SOL = "openai/gpt-6.2-sol";
const CROSS: readonly [Row, Protocol, string][] = [
  [MESSAGES[0]!, "openai-chat", "chat"], [MESSAGES[0]!, "openai-responses", "responses"],
  [OPENAI[0]!, "anthropic-messages", "messages"], [OPENAI[1]!, "anthropic-messages", "messages"],
  [OPENAI[0]!, "openai-responses", "responses"], [OPENAI[1]!, "openai-chat", "chat"],
];

function backlog(deepseek: boolean): CaseSpec[] {
  const flash = "deepseek-flash";
  return [
    ...[...MESSAGES, ...OPENAI].map(([client, short, protocol]): CaseSpec => ({
      id: `reasoning-${client}-${short}`, client, protocol, model: deepseek ? flash : protocol === "anthropic-messages" ? SONNET : SOL,
      task: "reasoning", reasoning: deepseek ? "high" : "medium", outputCap: 4096, maxPosts: 2,
    })),
    ...CROSS.map(([[client, short, protocol], upstreamProtocol, to]): CaseSpec => ({
      id: `cross-${client}-${short}-to-${to}`, client, protocol, upstreamProtocol, model: deepseek ? flash : upstreamProtocol === "anthropic-messages" ? HAIKU : LUNA,
      task: "cross", reasoning: "off", outputCap: 512, maxPosts: 2,
    })),
    // Chat has no issuer-bound field in ting-router; DeepSeek Responses explicitly does not support encrypted reasoning.
    ...(deepseek ? MESSAGES : [...MESSAGES, OPENAI[1]!]).map(([client, short, protocol]): CaseSpec => ({
      id: `failover-${client}-${short}`, client, protocol, model: deepseek ? flash : protocol === "anthropic-messages" ? SONNET : SOL,
      backupModel: deepseek ? flash : protocol === "anthropic-messages" ? HAIKU : LUNA,
      task: "failover", reasoning: deepseek ? "high" : "medium", outputCap: 4096, maxPosts: 3,
    })),
    ...[MESSAGES[0]!, ...OPENAI, MESSAGES[1]!].flatMap(([client, short, protocol]): CaseSpec[] => {
      const model = deepseek ? flash : protocol === "anthropic-messages" ? HAIKU : LUNA;
      return [
        { id: `headroom-${client}-${short}-compress`, client, protocol, model, task: "headroom-compress", reasoning: "off", outputCap: 512, maxPosts: 5 },
        { id: `headroom-${client}-${short}-passthrough`, client, protocol, model, task: "headroom-passthrough", reasoning: "off", outputCap: 512, maxPosts: 1 },
      ];
    }),
    ...[MESSAGES[0]!, OPENAI[1]!].flatMap(([client, short, protocol]): CaseSpec[] => {
      const model = deepseek ? flash : protocol === "anthropic-messages" ? HAIKU : LUNA;
      return [
        { id: `headroom-ext-${client}-${short}-lossless`, client, protocol, model, task: "headroom-lossless", reasoning: "off", outputCap: 512, maxPosts: 3 },
        { id: `headroom-ext-${client}-${short}-lossy`, client, protocol, model, task: "headroom-lossy", reasoning: "off", outputCap: 512, maxPosts: 3 },
        { id: `headroom-ext-${client}-${short}-restart`, client, protocol, model, task: "headroom-restart", reasoning: "off", outputCap: 512, maxPosts: 5 },
        { id: `headroom-ext-${client}-${short}-failopen`, client, protocol, model, task: "headroom-failopen", reasoning: "off", outputCap: 512, maxPosts: 3 },
      ];
    }),
  ];
}

const MODEL_CASES = { deepseek: [...NATIVE_CASES.deepseek, ...backlog(true)], openrouter: [...NATIVE_CASES.openrouter, ...backlog(false)] };

export function contractOf(vendor: Vendor, spec: CaseSpec): Contract {
  const contract = vendor.contracts[spec.protocol];
  if (spec.task === "cross" && spec.protocol === "openai-chat") return { ...contract, settings: { reasoning_effort: "none" } };
  if (spec.reasoning === "off") return contract;
  const { reasoning: effort } = spec;
  const settings = spec.protocol === "anthropic-messages"
    ? { thinking: { type: vendor.id === "deepseek" && spec.task === "reasoning" ? "enabled" : "adaptive" }, output_config: { effort } }
    : vendor.id === "deepseek" && spec.protocol === "openai-chat" ? { thinking: { type: "enabled" } } : { reasoning: { effort } };
  return { ...contract, settings };
}

/** Exact final wire contract for the chosen route. The translator uses the documented legacy Chat cap and effort. */
export function outboundContract(vendor: Vendor, spec: CaseSpec): Contract {
  const protocol = upstreamOf(spec);
  if (spec.task !== "cross") return contractOf(vendor, spec);
  const base = vendor.contracts[protocol];
  return protocol === "openai-chat" ? { ...base, cap: "max_tokens", settings: { reasoning_effort: "none" } } : base;
}

export interface Plan {
  vendor: Vendor;
  cases: readonly CaseSpec[];
  maxPosts: number;
  maxInjections: number;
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
  const maxInjections = cases.filter(({ task }) => task === "failover").length;
  if (cases.length === 0 || maxPosts > vendor.maxRunPosts || maxInjections > vendor.maxRunInjections) throw new UsageError(`A run has at least one case and at most ${vendor.maxRunPosts} provider requests and ${vendor.maxRunInjections} local failures.`);
  return { vendor, cases, maxPosts, maxInjections };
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
    tier === "headroom" ? models.filter(isHeadroomBase) :
    tier === "headroom-ext" ? models.filter(isHeadroomExt) :
    ["basic", "cache", "reasoning", "cross", "failover"].includes(tier) ? models.filter(({ task }) => task === (tier === "basic" ? "short" : tier)) : [];
  if (cases.length === 0) throw new UsageError(`Unknown --tier or --case. Tiers: basic, cache, reasoning, cross, failover, headroom, headroom-ext, full. Cases: ${models.map(({ id }) => id).join(", ")}.`);
  if (log === "") throw new UsageError("--log must name a new file for the results.");
  return { kind: isPlan ? "plan" : "run", plan: planOf(vendor, cases), rehearse, execute, log };
}

const modelNames = (cases: readonly CaseSpec[]) => [...new Set(cases.map(({ model }) => model))].join(", ");

export const usage = ({ plan: { vendor, cases } }: Command) => `Usage: tests/live/${vendor.id}-live-smoke.sh [options]

Runs the installed Claude Code and OpenCode through a temporary ting-router against ${vendor.label}.
This costs money. Use --plan to preview without sending.
Live runs start after the plan and key entry, or right after the plan if the key is already set.
At the key prompt, an empty line or Ctrl+C cancels without sending. Live runs are refused in CI.
Wrong computed answers and the scoped known client limitation are non-blocking outcomes, never passed.

  --tier basic|cache|reasoning|cross|failover|headroom|headroom-ext|full
                      Select one tier. Full (default): all cases, at most ${vendor.maxRunPosts} provider requests and ${vendor.maxRunInjections} unsent local failures.
  --case ID           one case only: ${cases.map(({ id }) => id).join(", ")}
  --model NAME        narrow to one of: ${modelNames(cases)}
  --log FILE          a new results file outside the repository, or live-smoke-* directly in data/log/ (default: a private file there)
  --plan              shows the plan and ends
  --rehearse          uses a local fixture with a synthetic key instead of ${vendor.label}. Proves nothing about ${vendor.label}.
  --execute           permits a non-terminal live run with an environment key
  --help              shows this text

Environment: ${vendor.keyVariable} (otherwise prompt with terminal echo), TING_CLAUDE and TING_OPENCODE for the exact paths of the clients if they are not in PATH, and ${HEADROOM_CACHE_ENV} to override the reusable Headroom cache path (default: ${HEADROOM_DEFAULT_CACHE_DISPLAY}).
`;

function headroomPlanNote(spec: CaseSpec): string {
  switch (spec.task) {
    case "headroom-lossless":
      return "; Combo with headroom-compress lossless, strictMcpCheck on, inline prompt pack";
    case "headroom-lossy":
      return "; Combo with headroom-compress lossy_inline, strictMcpCheck on, inline prompt pack";
    case "headroom-restart":
      return "; Combo with headroom-compress ccr (sidecar restart mid-session), strictMcpCheck on, inline prompt pack";
    case "headroom-failopen":
      return "; Combo with headroom-compress ccr (allowFailOpenOnSidecarError on, sidecar stopped then restored), strictMcpCheck on, inline prompt pack";
    default:
      return isHeadroom(spec) ? "; Combo with headroom-compress ccr, strictMcpCheck on, inline prompt pack" : "";
  }
}

export function describePlan({ vendor, cases, maxPosts, maxInjections }: Plan, rehearse: boolean, env: NodeJS.ProcessEnv = process.env): string {
  const target = rehearse ? "a LOCAL FIXTURE with a synthetic key. This is no live test." : `${vendor.label}, for real and at your cost`;
  const models = Map.groupBy(cases, ({ model }) => model);
  const cacheCases = cases.filter(({ task }) => task === "cache");
  const cacheCost = planCost(vendor.id, cacheCases, CACHE_PREFIX_TOKENS);
  const headroomCases = cases.filter(isHeadroom);
  const headroomBaseCases = cases.filter(isHeadroomBase);
  const headroomExtCases = cases.filter(isHeadroomExt);
  const extra = cases.filter(({ task }) => task === "reasoning" || task === "cross" || task === "failover");
  let headroomCacheDisplay = HEADROOM_DEFAULT_CACHE_DISPLAY;
  try {
    headroomCacheDisplay = resolveHeadroomCache(env);
  } catch {
    // Keep the documented default placeholder if the environment override is invalid; run validation will refuse it.
  }
  return `${[
    `Target:   ${target}`,
    `Provider: ${vendor.label}`,
    ...(vendor.id === "openrouter" ? ["Anthropic models use the Anthropic Messages format; OpenAI models use Chat Completions and Responses to test each format natively."] : []),
    ...[...models].flatMap(([model, own]) => [
      `Model:    ${model} (primary or sole model)`,
      ...own.map((spec) => `  ${spec.id}: ${spec.protocol}${spec.task === "cross" ? ` -> ${upstreamOf(spec)}` : ""} via ${spec.client}, reasoning ${spec.reasoning}, cap ${spec.outputCap} output tokens, at most ${spec.maxPosts} request${spec.maxPosts === 1 ? "" : "s"} to ${rehearse ? "the fixture in place of " : ""}${vendor.contracts[upstreamOf(spec)].url}${spec.backupModel ? `; A -> B (${spec.backupModel}, separate provider entry) -> A, 1 unsent injected_failure on turn 2` : ""}${headroomPlanNote(spec)}`),
    ]),
    `Limit:    at most ${maxPosts} POST requests to the provider in total${maxInjections ? `, plus ${maxInjections} unsent local failures (${maxPosts + maxInjections} total admissions)` : ""}.`,
    ...(cases.some(({ task }) => task === "reasoning" || task === "failover") ? [
      "Route:    Solve a randomized ordering and balance puzzle in the first prompt to select one of four synthetic files before the first Read.",
      "          Wrong computed answers and the scoped DeepSeek/OpenCode Responses client limitation are non-blocking, never passed; missing traces remain unverified and other failures still fail.",
    ] : []),
    ...(extra.length ? [
      `Extra tiers list-price estimate (${PRICE_DATE}): typical ${planCost(vendor.id, extra, 0, true)}; full cap ${planCost(vendor.id, extra, 0)}.`,
      "          Assumes 2,500 uncached input tokens/send, up to 256 output tokens with thinking off or 1,024 with thinking on for typical; full cap charges every output token allowed. Local failures cost nothing. Neither is a spending limit.",
    ] : []),
    ...(headroomCases.length ? [
      `Headroom: ${headroomCases.length} cases against managed Headroom ${HEADROOM_VERSION} (reusable cache: ${headroomCacheDisplay}; override with ${HEADROOM_CACHE_ENV}).`,
      `          ${HEADROOM_FIRST_RUN_NOTE}`,
      "          No provider key is passed to the installer or sidecar. Rehearsal requires an already prepared cache offline.",
      ...(headroomBaseCases.length ? [`          Headroom tier list-price estimate (${PRICE_DATE}): typical ${planCost(vendor.id, headroomBaseCases, 0, true)}; full cap ${planCost(vendor.id, headroomBaseCases, 0)}.`] : []),
      ...(headroomExtCases.length ? [`          Headroom-ext tier list-price estimate (${PRICE_DATE}): typical ${planCost(vendor.id, headroomExtCases, 0, true)}; full cap ${planCost(vendor.id, headroomExtCases, 0)}.`] : []),
      "          Assumes 10,000 uncached input tokens/request, up to 256 output tokens for typical or 512 for full cap. Neither is a spending limit.",
    ] : []),
    ...(cacheCases.length ? [
      `Cache:    ${cacheCases.length} conversations × 3 requests, each with a fresh synthetic prefix of about 8,000 tokens.`,
      `          Later live requests wait ${CACHE_PAUSE_MS / 1_000}s after admission for the provider to build its cache; no delay in rehearsal.`,
      `          Cache-only extra list-price estimate (${PRICE_DATE}): ${cacheCost}; assumes 2,500 other input tokens/request and full output caps.`,
      "          Hit scenario: the first request writes the prefix, the next two read it. No-hit scenario includes applicable write premiums. Neither is a spending limit.",
      `Estimate: entire selected plan: ${planCost(vendor.id, cases, CACHE_PREFIX_TOKENS)} (headroom assumes 10,000 uncached input tokens/request; other cases assume 2,500; not a bill).`,
    ] : []),
    ...(vendor.id === "deepseek" && cases.some(({ protocol, reasoning }) => protocol === "anthropic-messages" && reasoning !== "off") ? [
      "          DeepSeek documents that Messages compatibility can raise the effective output cap for certain thinking requests from these clients.",
    ] : []),
    "          This is a limit of requests, NOT a limit in USD or CNY. Input tokens and the prices of the provider are not limited here.",
    `Note:     ${vendor.note}`,
  ].join("\n")}\n`;
}
