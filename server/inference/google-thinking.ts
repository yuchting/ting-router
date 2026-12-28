import { reasoningToEffort, type CoreReasoning } from "./core.ts";
import { invalidForProvider } from "./errors.ts";

export type GeminiThinkingLevel = "minimal" | "low" | "medium" | "high" | "xhigh";

export type GeminiThinkingProfile =
  | { kind: "level"; levels: readonly GeminiThinkingLevel[] }
  | { kind: "budget"; canDisable: boolean }
  | { kind: "unsupported" };

/** Classifies a Gemini or Antigravity target model's thinking configuration API. */
export function classifyGeminiThinking(model: string): GeminiThinkingProfile {
  const leaf = model.trim().toLowerCase().replace(/^models\//, "").split("/").pop() ?? "";
  if (/^gemini-4-(?:hydrogen|neon)(?:$|-)/.test(leaf)) {
    return { kind: "level", levels: ["low", "medium", "high", "xhigh"] };
  }
  if (/^(?:gemini-4-(?:carbon|argon)|gemini-3(?:\.\d+)?-pro|gemini-3\.[78]-flash)(?:$|-)/.test(leaf)) {
    return { kind: "level", levels: ["low", "medium", "high"] };
  }
  if (/^(?:gemini-3(?:\.[0-6])?-flash|gemini-3\.5-flash-lite|gemini-flash-lite|gemini-helium)(?:$|-)/.test(leaf)) {
    return { kind: "level", levels: ["minimal", "low", "medium", "high"] };
  }
  if (/^gemini-2\.5-pro(?:$|-)/.test(leaf)) {
    return { kind: "budget", canDisable: false };
  }
  if (/^gemini-2\.5-flash(?:$|-)/.test(leaf)) {
    return { kind: "budget", canDisable: true };
  }
  if (/^claude-/.test(leaf)) {
    return { kind: "budget", canDisable: true };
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
