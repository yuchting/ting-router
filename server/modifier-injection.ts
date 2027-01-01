import { isObject, type JsonObject } from "./inference/json.ts";
import type { BodySize } from "./rule-contract.ts";
import { readSkillFrontmatter, sanitizeInjectionText } from "../shared/prompt-pack-frontmatter.ts";
import type { Protocol } from "../shared/provider-types.ts";

export type SkillInjectionEntry =
  | { readonly mode: "inline"; readonly slug: string; readonly content: string }
  | {
      readonly mode: "recallable";
      readonly slug: string;
      readonly version: number;
      readonly description: string | null;
      readonly filesManifest: readonly string[];
    };

export interface SystemInjectionInput {
  readonly skills: readonly SkillInjectionEntry[];
  readonly headroomCcr?: boolean;
}

export interface RenderedInjectionItem {
  readonly kind: "inline-skill" | "recallable-skill" | "headroom-ccr";
  readonly container: "system" | "mcp";
  readonly slug?: string;
  readonly version?: number;
  readonly text: string;
}

export interface RenderedSystemInjection {
  readonly systemContainer: string | null;
  readonly mcpContainer: string | null;
  readonly containers: readonly string[];
  readonly items: readonly RenderedInjectionItem[];
}

const RECALLABLE_HEADER =
  "Recallable skills are available via the ting-router MCP server. Call ting_router_read_skill(skill, version, path?) with the exact skill name and pinned version below when a task matches:";

const HEADROOM_CCR_GUIDE =
  "Compressed tool output markers such as [N items compressed to M. Retrieve more: hash=<id>] or <<ccr:<id> ...>> can be expanded losslessly via the ting-router MCP server. Call ting_router_retrieve_context(hash, query?, offset?, limit?) on demand when you need the original content.";

/**
 * Conservative upper bound for applying `entries` (and optional Headroom CCR
 * guide) to a body of `size`, computed purely from input lengths without
 * rendering the containers first so callers can reserve `WorkBudget` before
 * allocating output strings.
 */
export function estimateInjectionLimit(size: BodySize, entries: readonly SkillInjectionEntry[], headroomCcr = false): BodySize {
  if (entries.length === 0 && !headroomCcr) return { ...size };
  let hasInline = false;
  let hasRecallable = false;
  let addedBytes = 0;
  for (const entry of entries) {
    if (entry.mode === "inline") {
      hasInline = true;
      // Worst-case JSON escaping is 2x; `<` -> `&lt;` only triggers on >=6-byte forbidden tags (<=1.5x), so 2x bounds both.
      addedBytes += 2 * Buffer.byteLength(entry.content) + Buffer.byteLength(entry.slug) + 64;
    } else {
      hasRecallable = true;
      const manifestBytes = entry.filesManifest.reduce((sum, path) => sum + 2 * Buffer.byteLength(path) + 4, 0);
      addedBytes += Buffer.byteLength(entry.slug) + 2 * Buffer.byteLength(entry.description ?? "") + manifestBytes + 64;
    }
  }
  if (hasInline) addedBytes += 64;
  if (hasRecallable) addedBytes += Buffer.byteLength(RECALLABLE_HEADER) + 64;
  if (headroomCcr) addedBytes += Buffer.byteLength(HEADROOM_CCR_GUIDE) + 64;
  if (hasRecallable || headroomCcr) addedBytes += 64;
  return { bytes: size.bytes + addedBytes + 256, values: size.values + 24 };
}

/**
 * Pure deterministic renderer for `<ting-router-system>` and `<ting-router-mcp>`.
 * Performs no I/O, reads no clock, and uses no randomness.
 *
 * Duplicate slugs are resolved deterministically in caller order (first wins).
 * Any forbidden container/skill tags in stored text, descriptions, or auxiliary
 * paths are neutralized so legacy rows cannot close or forge either container.
 */
export function renderSystemInjection({ skills, headroomCcr = false }: SystemInjectionInput): RenderedSystemInjection {
  const seen = new Set<string>();
  const inlineSections: string[] = [];
  const recallableLines: string[] = [];
  const items: RenderedInjectionItem[] = [];

  for (const skill of skills) {
    if (seen.has(skill.slug)) continue;
    seen.add(skill.slug);

    if (skill.mode === "inline") {
      const body = sanitizeInjectionText(readSkillFrontmatter(skill.content).body);
      const section = `<skill name="${skill.slug}">\n${body}\n</skill>`;
      inlineSections.push(section);
      items.push({ kind: "inline-skill", container: "system", slug: skill.slug, text: section });
    } else {
      const safeDesc = sanitizeDescription(skill.description);
      const aux = skill.filesManifest
        .filter((path) => path !== "SKILL.md")
        .map((path) => sanitizeInjectionText(path));
      const line = `- ${skill.slug} (version ${skill.version})${safeDesc ? `: ${safeDesc}` : ""}${aux.length > 0 ? ` [files: ${aux.join(", ")}]` : ""}`;
      recallableLines.push(line);
      items.push({ kind: "recallable-skill", container: "mcp", slug: skill.slug, version: skill.version, text: line });
    }
  }

  const systemContainer = inlineSections.length > 0
    ? `<ting-router-system>\n${inlineSections.join("\n\n")}\n</ting-router-system>`
    : null;

  const mcpSections: string[] = [];
  if (recallableLines.length > 0) {
    mcpSections.push(`${RECALLABLE_HEADER}\n${recallableLines.join("\n")}`);
  }
  if (headroomCcr) {
    mcpSections.push(HEADROOM_CCR_GUIDE);
    items.push({ kind: "headroom-ccr", container: "mcp", text: HEADROOM_CCR_GUIDE });
  }
  const mcpContainer = mcpSections.length > 0
    ? `<ting-router-mcp>\n${mcpSections.join("\n\n")}\n</ting-router-mcp>`
    : null;

  const containers: string[] = [];
  if (systemContainer !== null) containers.push(systemContainer);
  if (mcpContainer !== null) containers.push(mcpContainer);

  return { systemContainer, mcpContainer, containers, items };
}

/**
 * Places rendered containers at the protocol-correct tail without mutating
 * the input body, `system[0]`, or any client `cache_control` marker.
 */
export function applySystemInjection(protocol: Protocol, body: JsonObject, rendered: RenderedSystemInjection): JsonObject {
  if (rendered.containers.length === 0) return body;
  switch (protocol) {
    case "anthropic-messages": {
      const existing: unknown[] = Array.isArray(body.system)
        ? body.system
        : nonEmptyText(body.system).map((text) => ({ type: "text", text }));
      const added = rendered.containers.map((text) => ({ type: "text", text }));
      return { ...body, system: [...existing, ...added] };
    }
    case "openai-chat": {
      const messages = body.messages as unknown[];
      const first = messages.findIndex((message) => !isObject(message) || (message.role !== "system" && message.role !== "developer"));
      const added = rendered.containers.map((content) => ({ role: "system", content }));
      return { ...body, messages: messages.toSpliced(first === -1 ? messages.length : first, 0, ...added) };
    }
    case "openai-responses": {
      return { ...body, instructions: [...nonEmptyText(body.instructions), ...rendered.containers].join("\n\n") };
    }
  }
}

function nonEmptyText(value: unknown): string[] {
  return typeof value === "string" && value !== "" ? [value] : [];
}

function sanitizeDescription(description: string | null): string {
  if (description === null) return "";
  const singleLine = description.replace(/[\r\n\t\p{Cc}]+/gu, " ").replace(/ {2,}/g, " ").trim();
  return sanitizeInjectionText(singleLine);
}
