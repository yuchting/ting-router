import { LEVEL_TO_BUDGET, reasoningToEffort, type CoreReasoning } from "./core.ts";
import { invalidForProvider } from "./errors.ts";

export type GeminiThinkingLevel = "minimal" | "low" | "medium" | "high" | "xhigh";

export interface GeminiBudgetProfile {
  kind: "budget";
  canDisable: boolean;
  minBudget: number;
  maxBudget?: number;
  autoBudget: number;
}

export type GeminiThinkingProfile =
  | { kind: "level"; levels: readonly GeminiThinkingLevel[] }
  | GeminiBudgetProfile
  | { kind: "unsupported" };

/** Classifies a Gemini or Antigravity target model's thinking configuration API. */
export function classifyGeminiThinking(model: string): GeminiThinkingProfile {
  const leaf = model.trim().toLowerCase().replace(/^models\//, "").split("/").pop() ?? "";
  if (/^gemini-helium(?:$|-)/.test(leaf)) {
    return { kind: "level", levels: ["minimal", "low", "medium", "high", "xhigh"] };
  }
  if (/^gemini-4-(?:hydrogen|neon)(?:$|-)/.test(leaf)) {
    return { kind: "level", levels: ["low", "medium", "high", "xhigh"] };
  }
  if (/^gemini-3(?:\.0)?-pro(?:$|-)/.test(leaf)) {
    return { kind: "level", levels: ["low", "high"] };
  }
  if (/^(?:gemini-4-(?:carbon|argon)|gemini-3\.[1-9]\d*-pro|gemini-3\.[78]-flash)(?:$|-)/.test(leaf)) {
    return { kind: "level", levels: ["low", "medium", "high"] };
  }
  if (/^(?:gemini-3(?:\.[0-6])?-flash|gemini-flash-lite)(?:$|-)/.test(leaf)) {
    return { kind: "level", levels: ["minimal", "low", "medium", "high"] };
  }
  if (/^gemini-2\.5-pro(?:$|-)/.test(leaf)) {
    return { kind: "budget", canDisable: false, minBudget: 128, maxBudget: 32768, autoBudget: -1 };
  }
  if (/^gemini-2\.5-flash-lite(?:$|-)/.test(leaf)) {
    return { kind: "budget", canDisable: true, minBudget: 512, maxBudget: 24576, autoBudget: -1 };
  }
  if (/^gemini-2\.5-flash(?:$|-)/.test(leaf)) {
    return { kind: "budget", canDisable: true, minBudget: 1, maxBudget: 24576, autoBudget: -1 };
  }
  if (/^claude-/.test(leaf)) {
    return { kind: "budget", canDisable: true, minBudget: 1024, autoBudget: 8192 };
  }
  if (/^gemini-[3-9](?:$|-|\.)/.test(leaf)) {
    return { kind: "level", levels: ["low", "medium", "high"] };
  }
  return { kind: "unsupported" };
}

/** Resolves a portable CoreReasoning into a supported Gemini thinking level, or throws 400. */
export function resolveGeminiThinkingLevel(
  reasoning: CoreReasoning,
  model: string,
  levels: readonly GeminiThinkingLevel[],
): GeminiThinkingLevel | undefined {
  if (reasoning.mode === "auto") return undefined;
  if (reasoning.mode === "none") {
    if (levels.includes("minimal")) return "minimal";
    throw invalidForProvider("reasoning", `disabling thinking is not supported by ${model}`);
  }
  if (reasoning.mode === "level") {
    const target: GeminiThinkingLevel = reasoning.level === "max"
      ? (levels.includes("xhigh") ? "xhigh" : "high")
      : reasoning.level;
    if (!levels.includes(target)) {
      throw invalidForProvider("reasoning", `thinking level "${target}" is not supported by ${model}`);
    }
    return target;
  }
  const mapped = reasoningToEffort(reasoning) as GeminiThinkingLevel;
  if (!levels.includes(mapped)) {
    throw invalidForProvider("reasoning", `thinking budget ${reasoning.budgetTokens} maps to "${mapped}", which is not supported by ${model}`);
  }
  return mapped;
}

/** Resolves a portable CoreReasoning into a bounded numeric thinkingBudget, or throws 400. */
export function resolveGeminiThinkingBudget(
  reasoning: CoreReasoning,
  model: string,
  profile: GeminiBudgetProfile,
): number {
  if (reasoning.mode === "none") {
    if (!profile.canDisable) {
      throw invalidForProvider("reasoning", `disabling thinking is not supported by ${model}`);
    }
    return 0;
  }
  if (reasoning.mode === "auto") return profile.autoBudget;
  const max = profile.maxBudget ?? Infinity;
  if (reasoning.mode === "level") {
    return Math.min(max, Math.max(profile.minBudget, LEVEL_TO_BUDGET[reasoning.level]));
  }
  const tokens = reasoning.budgetTokens;
  if (tokens < profile.minBudget || tokens > max) {
    const range = profile.maxBudget !== undefined ? `${profile.minBudget}-${profile.maxBudget}` : `>= ${profile.minBudget}`;
    throw invalidForProvider("reasoning", `thinking budget ${tokens} is out of range for ${model} (${range})`);
  }
  return tokens;
}
