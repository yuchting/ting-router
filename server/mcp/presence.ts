import { isObject, type JsonObject } from "../inference/json.ts";
import { packReference } from "../prompt-pack-rule.ts";
import type { RuleDescriptor } from "../../shared/combo-types.ts";
import type { Protocol } from "../../shared/provider-types.ts";

export type McpToolName = "ting_router_read_skill" | "ting_router_retrieve_context";

export const CANONICAL_MCP_TOOLS: readonly McpToolName[] = [
  "ting_router_read_skill",
  "ting_router_retrieve_context",
];

/**
 * Exact alias syntax for `<alias>_<tool>` and `mcp__<alias>__<tool>` name-boundary checks.
 * Accepts alphanumerics, `.`, `-`, and single interior `_` (matching Claude Code, Codex,
 * and OpenCode alias normalization) while rejecting empty aliases, leading/trailing `_`,
 * and interior `__`.
 */
const ALIAS_PART = /^[A-Za-z0-9](?:[A-Za-z0-9.-]|_(?!_)){0,126}[A-Za-z0-9.-]$|^[A-Za-z0-9]$/;
/** Claude Code 2.1.x plain-text deferred tool listing heading. */
const CLAUDE_DEFERRED_HEADING = /^The following deferred tools are now available via ToolSearch\b[^\n]*:\s*$/m;
/** Single non-whitespace tool identifier (optional leading bullet `- `). */
const TOOL_LINE = /^(?:-\s+)?([A-Za-z0-9_.-]+)$/;

/**
 * Determines whether an inbound request declares at least one tool in its own protocol.
 * Includes standard/custom/function tools, provider built-in/server tools, Anthropic
 * `mcp_servers[]` / `mcp_toolset` / `defer_loading`, OpenAI Chat legacy `functions[]`
 * and `web_search_options`, and OpenAI Responses `input[]` `additional_tools` /
 * `configuration_update` (`tools.add` / `tools.replace`).
 *
 * `tool_choice: "none"` with declared tools returns `true`. Tool call/result history
 * without declared tools returns `false`.
 */
export function hasDeclaredTools(protocol: Protocol, body: JsonObject): boolean {
  if (Array.isArray(body.tools) && body.tools.length > 0) return true;
  if (protocol === "openai-chat") {
    if (Array.isArray(body.functions) && body.functions.length > 0) return true;
    if (isObject(body.web_search_options)) return true;
    return false;
  }
  if (protocol === "anthropic-messages") {
    return Array.isArray(body.mcp_servers) && body.mcp_servers.length > 0;
  }
  if (protocol === "openai-responses" && Array.isArray(body.input)) {
    for (const item of body.input) {
      if (!isObject(item)) continue;
      if (item.type === "additional_tools" && Array.isArray(item.tools) && item.tools.length > 0) return true;
      if (item.type === "configuration_update" && isObject(item.tools)) {
        if (Array.isArray(item.tools.add) && item.tools.add.length > 0) return true;
        if (Array.isArray(item.tools.replace) && item.tools.replace.length > 0) return true;
      }
    }
  }
  return false;
}

/**
 * Computes required canonical MCP tools from a resolved revision's rules:
 * - `ting_router_read_skill`: when at least one effective `prompt-pack` rule has `mode: "recallable"`
 *   (respecting the renderer's duplicate-slug first-wins rule).
 * - `ting_router_retrieve_context`: whenever a `headroom-compress` rule is present (every compression
 *   mode requires `ting-router-mcp`, subject to `strictMcpCheck`).
 */
export function requiredMcpTools(rules: readonly RuleDescriptor[]): McpToolName[] {
  let needReadSkill = false;
  let needRetrieveContext = false;
  const seenSlugs = new Set<string>();

  for (const descriptor of rules) {
    if (descriptor.type === "headroom-compress") {
      needRetrieveContext = true;
      continue;
    }
    let ref;
    try {
      ref = packReference(descriptor);
    } catch {
      continue;
    }
    if (ref === null) continue;
    if (seenSlugs.has(ref.pack)) continue;
    seenSlugs.add(ref.pack);
    if (ref.mode === "recallable") {
      needReadSkill = true;
    }
  }

  const required: McpToolName[] = [];
  if (needReadSkill) required.push("ting_router_read_skill");
  if (needRetrieveContext) required.push("ting_router_retrieve_context");
  return required;
}

/**
 * Matches a tool name strictly at a protocol name boundary:
 * - bare canonical name: `ting_router_read_skill`
 * - `mcp__<alias>__<tool>`: `mcp__ting-router__ting_router_read_skill`
 * - `<alias>_<tool>`: `ting-router_ting_router_read_skill`
 *
 * Rejects loose substrings, empty aliases, trailing suffixes, whitespace, and malformed delimiters.
 */
export function matchesMcpToolName(candidate: string, tool: McpToolName): boolean {
  if (candidate === tool) return true;
  const doubleSuffix = `__${tool}`;
  if (candidate.startsWith("mcp__") && candidate.endsWith(doubleSuffix)) {
    const alias = candidate.slice("mcp__".length, candidate.length - doubleSuffix.length);
    return ALIAS_PART.test(alias);
  }
  const singleSuffix = `_${tool}`;
  if (!candidate.startsWith("mcp__") && candidate.endsWith(singleSuffix)) {
    const alias = candidate.slice(0, candidate.length - singleSuffix.length);
    return ALIAS_PART.test(alias);
  }
  return false;
}

/**
 * Detects which required canonical MCP tools are present in an inbound request body.
 *
 * Structured `tools[]` support:
 * - Anthropic Messages: standard `name`, `defer_loading: true`, and `mcp_toolset.configs` entries
 *   not explicitly disabled (`enabled !== false`). Bare `mcp_toolset` without matching config keys is not accepted.
 * - OpenAI Chat Completions: `function.name` and top-level `name`.
 * - OpenAI Responses: top-level `name`, `function.name`, and Codex `type: "namespace"` inner `tools[]`.
 *
 * Deferred-tool text listing support (Anthropic Messages / Claude Code only):
 * - Gated strictly on a `ToolSearch` tool declaration in `tools[]`.
 * - Parses `<available-deferred-tools>...</available-deferred-tools>`, `<system-reminder>...</system-reminder>`,
 *   and Claude Code 2.1.x's `"The following deferred tools are now available via ToolSearch..."` line block.
 * - Accepts only standalone identifier lines matching `matchesMcpToolName()`.
 */
export function detectMcpTools(
  protocol: Protocol,
  body: JsonObject,
  required: readonly McpToolName[],
): { found: McpToolName[]; missing: McpToolName[] } {
  if (required.length === 0) return { found: [], missing: [] };
  const tools = Array.isArray(body.tools) ? body.tools : [];
  if (tools.length === 0) return { found: [], missing: [...required] };

  const candidates = new Set<string>();
  let hasToolSearch = false;

  for (const raw of tools) {
    if (!isObject(raw)) continue;
    if (typeof raw.name === "string") {
      candidates.add(raw.name);
      if (raw.name === "ToolSearch") hasToolSearch = true;
    }
    if (isObject(raw.function) && typeof raw.function.name === "string") {
      candidates.add(raw.function.name);
    }
    if (raw.type === "namespace" && Array.isArray(raw.tools)) {
      for (const inner of raw.tools) {
        if (!isObject(inner)) continue;
        if (typeof inner.name === "string") candidates.add(inner.name);
        if (isObject(inner.function) && typeof inner.function.name === "string") {
          candidates.add(inner.function.name);
        }
      }
    }
    if (protocol === "anthropic-messages" && raw.type === "mcp_toolset" && isObject(raw.configs)) {
      for (const [toolName, cfg] of Object.entries(raw.configs)) {
        if (isObject(cfg) && cfg.enabled === false) continue;
        candidates.add(toolName);
      }
    }
  }

  if (protocol === "anthropic-messages" && hasToolSearch) {
    collectDeferredListingNames(body.system, candidates);
    collectDeferredListingNames(body.messages, candidates);
  }

  const found: McpToolName[] = [];
  const missing: McpToolName[] = [];
  for (const req of required) {
    let matched = false;
    for (const candidate of candidates) {
      if (matchesMcpToolName(candidate, req)) {
        matched = true;
        break;
      }
    }
    if (matched) found.push(req);
    else missing.push(req);
  }
  return { found, missing };
}

function collectDeferredListingNames(node: unknown, out: Set<string>): void {
  if (typeof node === "string") {
    for (const match of node.matchAll(/<(available-deferred-tools|system-reminder)>([\s\S]*?)<\/\1>/g)) {
      parseToolLines(match[2]!, out);
    }
    const heading = CLAUDE_DEFERRED_HEADING.exec(node);
    if (heading) {
      const after = node.slice(heading.index + heading[0].length);
      const stop = after.search(/\r?\n\s*\r?\n|<\/[a-z-]+>/i);
      parseToolLines(stop === -1 ? after : after.slice(0, stop), out);
    }
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectDeferredListingNames(item, out);
    return;
  }
  if (isObject(node) && node.type === "text" && typeof node.text === "string") {
    collectDeferredListingNames(node.text, out);
    return;
  }
  if (isObject(node) && node.content !== undefined) {
    collectDeferredListingNames(node.content, out);
  }
}

function parseToolLines(block: string, out: Set<string>): void {
  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "") continue;
    const match = TOOL_LINE.exec(line);
    if (match) out.add(match[1]!);
  }
}
