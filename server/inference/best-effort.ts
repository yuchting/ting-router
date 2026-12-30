import { createHash } from "node:crypto";
import type { Protocol } from "../../shared/provider-types.ts";
import type { JsonWork } from "./budget.ts";
import { BILLING_PREFIX } from "./claude-oauth.ts";
import { isSlot, type CoreRequest, type CoreTool, type CoreToolChoice, type CoreTurn, type MediaBlock, type OpaqueSlot, type OutputFormat, type PortableTurn, type TextBlock, type ThinkingBlock, type ToolCall, type ToolResult } from "./core.ts";
import { invalidForProvider } from "./errors.ts";
import { isEmpty, isObject, type JsonObject } from "./json.ts";

// What a Combo sends to a model of another protocol than the client's. A direct
// model refuses whatever has no exact equivalent there. A Combo keeps to its
// order instead: it carries over everything that has a place in the other
// protocol, and leaves the rest out in the same way each time. Nothing is made
// up for what is missing, and nothing of it is passed on.
//
// Four things are still a reason not to ask the model: a credential for another
// service, a request for no answer at all, a newest turn of which nothing is
// left, and earlier reasoning that the provider demands (openai-chat.ts).

/** What one protocol has a place for. */
export interface Target {
  takes(media: MediaBlock, place: "prompt" | "result"): boolean;
  /** Instructions can stand between two turns. Otherwise they go to the end of the first ones, never into a prompt. */
  hasLateSystem: boolean;
  /** Texts of an answer come before its calls. */
  hasCallsLast: boolean;
  /** Calls need arguments that are a JSON object, and IDs of a few characters only. */
  hasStrictCalls: boolean;
  hasStop: boolean;
  maxTemperature: number;
}

const isWeb = (media: MediaBlock) => "url" in media.source && /^https?:/i.test(media.source.url);
const hasType = (media: MediaBlock, pattern: RegExp) => "data" in media.source && pattern.test(media.source.mimeType);

export const TARGETS: Record<Protocol | "google-interactions" | "google-cloudcode", Target> = {
  // Files need their content here, and results can only have texts.
  "openai-chat": { takes: (media, place) => place === "prompt" && (media.kind === "image" || "data" in media.source), hasLateSystem: true, hasCallsLast: true, hasStrictCalls: false, hasStop: true, maxTemperature: 2 },
  "openai-responses": { takes: () => true, hasLateSystem: true, hasCallsLast: false, hasStrictCalls: false, hasStop: false, maxTemperature: 2 },
  // Only some models of this protocol know instructions between turns, and only in some places.
  "anthropic-messages": {
    takes: (media) => isWeb(media) || hasType(media, media.kind === "image" ? /^image\/(?:jpeg|png|gif|webp)$/ : /^application\/pdf$/),
    hasLateSystem: false, hasCallsLast: false, hasStrictCalls: true, hasStop: true, maxTemperature: 1,
  },
  "google-interactions": { takes: (media) => isWeb(media) || hasType(media, /^(?:image\/.+|application\/pdf)$/), hasLateSystem: false, hasCallsLast: false, hasStrictCalls: false, hasStop: true, maxTemperature: 2 },
  // Its form for media is not documented, so none are sent.
  "google-cloudcode": { takes: () => false, hasLateSystem: false, hasCallsLast: false, hasStrictCalls: false, hasStop: true, maxTemperature: 2 },
};

type Turn = PortableTurn;
type Part = string | MediaBlock;

/** One turn of the client, as far as it can be read. */
interface Reading {
  turns: Turn[];
  /** It is something that the client says, and not a part of an answer or an instruction. */
  isInput: boolean;
}

/** The readable request for one provider. The canonical form is not changed, and shares its texts with the result. */
export function bestEffort(core: CoreRequest, target: Target, json: JsonWork): CoreRequest {
  const { native, opaque = [] } = core;
  const setting = (tag: string): unknown => opaque.find((slot) => slot.tag === tag)?.raw;
  const list = native?.protocol === "openai-responses" ? "input" : "messages";
  assertNoCredential(core, setting("mcp_servers"));
  if (setting("max_tokens") === 0) throw invalidForProvider("max_tokens", "asks for no answer, which the protocol of this model cannot express");

  const { turns, late } = readTurns(core.turns, list, target, json);
  const system = [...core.system.flatMap((entry) => textsOf(isSlot(entry) ? entry.raw : entry)), ...late];
  const { tools, toolChoice } = readTools(core, setting("tool_choice"));
  const format = readFormat(setting("response_format") ?? setting("text.format") ?? setting("output_config.format"));
  return {
    stream: core.stream,
    // Says to the vendor of the client which program has sent the request, and is no instruction.
    system: native?.protocol === "anthropic-messages" ? system.filter((text) => !text.startsWith(BILLING_PREFIX)) : system,
    turns,
    tools,
    ...(tools.length > 0 ? { toolChoice, parallelTools: core.parallelTools } : {}),
    maxTokens: core.maxTokens,
    ...((core.temperature ?? 0) <= target.maxTemperature ? { temperature: core.temperature } : {}),
    topP: core.topP,
    ...(target.hasStop ? { stop: core.stop } : {}),
    reasoning: core.reasoning,
    reasoningDisplay: core.reasoningDisplay,
    ...(format ? { format } : {}),
  };
}

// --- Turns ---

function readTurns(source: readonly CoreTurn[], list: string, target: Target, json: JsonWork): { turns: Turn[]; late: string[] } {
  const turns: Turn[] = [];
  const late: string[] = [];
  /** Calls that were left out. Their results cannot be sent either. Some providers number their calls anew in each answer. */
  const lost = new Set<string>();
  /** The entry before this one was kept as a whole, so what follows was not joined with what came before it. */
  let isSeam = false;
  /** Whether anything is left of the newest turn. */
  let hasNewest = false;

  const add = (turn: Turn): boolean => {
    if (turn.role === "system") {
      const texts = turn.blocks.map(({ text }) => text);
      if (target.hasLateSystem && texts.length > 0) turns.push(turn);
      else late.push(...texts);
      return false;
    }
    if (turn.role === "user") {
      const blocks = turn.blocks.filter((block) => block.type === "text" || target.takes(block, "prompt"));
      if (blocks.length > 0) turns.push({ role: "user", blocks });
      return blocks.length > 0;
    }
    const last = turns.at(-1);
    if (turn.role === "tool") {
      const blocks = turn.blocks.filter(({ id }) => !lost.has(id)).map((result) => ({ ...result, id: idFor(result.id, target), texts: result.texts.filter((part) => typeof part === "string" || target.takes(part, "result")) }));
      if (blocks.length === 0) return false;
      if (isSeam && last?.role === "tool") last.blocks.push(...blocks);
      else turns.push({ role: "tool", blocks });
      return true;
    }
    const blocks = turn.blocks.flatMap((block): typeof turn.blocks => {
      if (block.type !== "tool_call") return [block];
      if (target.hasStrictCalls && block.arguments.trim() !== "" && !json.accepts(block.arguments)) {
        lost.add(block.id);
        return [];
      }
      lost.delete(block.id);
      return [{ ...block, id: idFor(block.id, target) }];
    });
    if (blocks.length === 0) return false;
    if (isSeam && last?.role === "assistant") last.blocks.push(...blocks);
    else turns.push({ role: "assistant", blocks });
    return true;
  };

  for (const [index, turn] of source.entries()) {
    const isPast = () => source.slice(index + 1).some(({ role }) => role === "user" || role === "tool");
    const isWhole = turn.role === "opaque";
    const { turns: read, isInput } = isWhole ? readWhole(turn.blocks[0]?.raw, lost, isPast) : readTurn(turn, lost);
    isSeam ||= isWhole;
    const isKept = read.map(add).some(Boolean);
    if (isKept) hasNewest = true;
    else if (isInput) hasNewest = false;
    if (!isWhole && isKept) isSeam = false;
  }
  if (!hasNewest) throw invalidForProvider(list, "has nothing in its newest turn that the protocol of this model can express");
  if (target.hasCallsLast) {
    for (const turn of turns) if (turn.role === "assistant") turn.blocks.sort((a, b) => Number(a.type === "tool_call") - Number(b.type === "tool_call"));
  }
  return { turns, late };
}

function readTurn(turn: Exclude<CoreTurn, { role: "opaque" }>, lost: Set<string>): Reading {
  switch (turn.role) {
    case "system":
      return { turns: [{ role: "system", blocks: turn.blocks.flatMap((block) => (isSlot(block) ? [] : [textBlock(block.text)])) }], isInput: false };
    case "user": {
      // A result after a text is not where it belongs, but it is one.
      const isResult = (block: unknown): block is OpaqueSlot => isSlot(block) && block.tag === "tool_result";
      const results = turn.blocks.filter(isResult).flatMap(({ raw }) => resultOf(raw, "tool_use_id", "content"));
      const blocks = turn.blocks.filter((block) => !isResult(block)).flatMap((block) => (isSlot(block) ? partsOf(block.raw) : block.type === "text" ? partsOf(block.text) : [block]));
      return { turns: [...(results.length > 0 ? [{ role: "tool" as const, blocks: results }] : []), { role: "user", blocks: blocks.map(asBlock) }], isInput: true };
    }
    case "assistant":
      return { turns: [{ role: "assistant", blocks: turn.blocks.flatMap((block) => (isSlot(block) ? answerPart(block.raw, lost) : plain(block))) }], isInput: false };
    case "tool":
      return {
        turns: [{
          role: "tool",
          blocks: turn.blocks.flatMap((block) => {
            if (isSlot(block)) return resultOf(block.raw, "tool_use_id", "content");
            const texts = block.texts.flatMap((part) => (isSlot(part) ? partsOf(part.raw) : [part]));
            return [{ type: "tool_result" as const, id: block.id, texts, ...(hasFailed(block.opaque) ? { isError: true } : {}) }];
          }),
        }],
        isInput: true,
      };
  }
}

/** A message or item that the protocol of the client has and the canonical form does not. */
function readWhole(raw: unknown, lost: Set<string>, isPast: () => boolean): Reading {
  const nothing = { turns: [], isInput: false };
  if (!isObject(raw)) return nothing;
  const { type, role } = raw;
  if (role === "system" || role === "developer") {
    // A reminder for one turn of the Messages protocol is not shown any more after the next prompt.
    const isOver = raw.clear_at === "next_user_message" && isPast();
    return { turns: isOver ? [] : [{ role: "system", blocks: textsOf(raw).map(textBlock) }], isInput: false };
  }
  if (type === "custom_tool_call") return { turns: [{ role: "assistant", blocks: customCall(raw.call_id, raw.name, raw.input) }], isInput: false };
  if (type === "custom_tool_call_output" || type === "function_call_output") return { turns: [{ role: "tool", blocks: resultOf(raw, "call_id", "output") }], isInput: true };
  if (role === "assistant") {
    const calls = Array.isArray(raw.tool_calls) ? (raw.tool_calls as unknown[]) : [];
    return { turns: [{ role: "assistant", blocks: [...[...textsOf(raw), ...strings(raw.refusal)].map(textBlock), ...calls.flatMap((call) => answerPart(call, lost))] }], isInput: false };
  }
  for (const id of [raw.id, raw.call_id]) if (typeof id === "string") lost.add(id);
  return { turns: [], isInput: role !== undefined || String(type).endsWith("_output") };
}

/** A block without the fields that were kept next to it. Thinking without any text means nothing to others. */
function plain(block: ThinkingBlock | TextBlock | ToolCall): (ThinkingBlock | TextBlock | ToolCall)[] {
  if (block.type === "tool_call") return [{ type: block.type, id: block.id, name: block.name, arguments: block.arguments }];
  return block.text === "" ? [] : [{ type: block.type, text: block.text }];
}

function answerPart(raw: unknown, lost: Set<string>): (TextBlock | ToolCall)[] {
  if (!isObject(raw)) return [];
  if (raw.type === "custom" && isObject(raw.custom)) return customCall(raw.id, raw.custom.name, raw.custom.input);
  if (raw.type === "function" && isObject(raw.function)) {
    const { id, function: { name, arguments: args } } = raw as { id: unknown; function: JsonObject };
    if (typeof id === "string" && typeof name === "string" && typeof args === "string") return [{ type: "tool_call", id, name, arguments: args }];
  }
  if (typeof raw.id === "string") lost.add(raw.id);
  return textsOf(raw).map(textBlock);
}

/** The input of a custom tool is one text. As the only argument of a function it stays exactly that. */
function customCall(id: unknown, name: unknown, input: unknown): ToolCall[] {
  return typeof id === "string" && typeof name === "string" && typeof input === "string" ? [{ type: "tool_call", id, name, arguments: JSON.stringify({ input }) }] : [];
}

function resultOf(raw: unknown, idName: string, contentName: string): ToolResult[] {
  if (!isObject(raw)) return [];
  const { [idName]: id, [contentName]: content } = raw;
  if (typeof id !== "string") return [];
  // Some servers take one object as the result of a function.
  return [{ type: "tool_result", id, texts: isObject(content) ? [JSON.stringify(content)] : partsOf(content), ...(raw.is_error === true ? { isError: true } : {}) }];
}

function hasFailed(opaque: readonly OpaqueSlot[] = []): boolean {
  return opaque.some(({ tag, raw }) => (tag === "is_error" && raw === true) || (tag === "status" && raw === "failed"));
}

/** The same new ID for the same old one, in the call, in its result, and in each later request. */
function idFor(id: string, { hasStrictCalls }: Target): string {
  return !hasStrictCalls || /^[A-Za-z0-9_-]+$/.test(id) ? id : `call_${createHash("sha256").update(id, "utf8").digest("hex").slice(0, 32)}`;
}

// --- Content ---

const strings = (value: unknown): string[] => (typeof value === "string" && value !== "" ? [value] : []);
const textBlock = (text: string): TextBlock => ({ type: "text", text });
const asBlock = (part: Part): TextBlock | MediaBlock => (typeof part === "string" ? textBlock(part) : part);
const textsOf = (value: unknown): string[] => partsOf(value).filter((part) => typeof part === "string");

/** Every text, image and PDF file in the content of one of the three protocols, in its order. The limit on levels bounds the recursion. */
function partsOf(value: unknown): Part[] {
  if (Array.isArray(value)) return value.flatMap(partsOf);
  if (!isObject(value)) return strings(value);
  const { source } = value;
  switch (value.type) {
    case "text": case "input_text": case "output_text":
      return strings(value.text);
    case "refusal":
      return strings(value.refusal);
    case "image":
      return isObject(source) ? media("image", source.type === "url" ? source.url : null, source.data, source.media_type) : [];
    case "image_url":
      return isObject(value.image_url) ? media("image", value.image_url.url, null, null, { detail: value.image_url.detail }) : media("image", value.image_url, null, null);
    case "input_image":
      return media("image", value.image_url, null, null, { detail: value.detail });
    case "document":
      if (!isObject(source)) return [];
      if (source.type === "text") return strings(source.data);
      if (source.type === "content") return partsOf(source.content);
      return media("document", source.type === "url" ? source.url : null, source.data, source.media_type, { name: value.title });
    case "file": case "input_file":
      return fileOf(value.type === "file" ? value.file : value);
    // A message, a result of the client's own search, and a readable summary of earlier turns.
    case "message": case "search_result": case "compaction": case undefined:
      return partsOf(value.content);
    default:
      return [];
  }
}

const DATA_URL = /^data:([^;,]+);base64,/i;

function media(kind: MediaBlock["kind"], url: unknown, data: unknown, mimeType: unknown, extra: { detail?: unknown; name?: unknown } = {}): MediaBlock[] {
  const more = Object.fromEntries(Object.entries(extra).filter(([, value]) => typeof value === "string" && value !== ""));
  if (typeof data === "string" && typeof mimeType === "string") return [{ type: "media", kind, source: { mimeType: mimeType.toLowerCase(), data }, ...more }];
  if (typeof url !== "string" || url === "") return [];
  const inline = DATA_URL.exec(url);
  return [{ type: "media", kind, source: inline ? { mimeType: inline[1]!.toLowerCase(), data: url.slice(inline[0].length) } : { url }, ...more }];
}

/** PDF is the only type of file that all protocols have. */
function fileOf(file: unknown): MediaBlock[] {
  if (!isObject(file)) return [];
  const { file_data: data, file_url: url, filename: name } = file;
  if (typeof data === "string") {
    const isBare = !data.startsWith("data:") && /\.pdf$/i.test(String(name));
    return media("document", data, isBare ? data : null, isBare ? "application/pdf" : null, { name }).filter((block) => hasType(block, /^application\/pdf$/));
  }
  return typeof url === "string" && URL.canParse(url) && /\.pdf$/i.test(new URL(url).pathname) ? media("document", url, null, null, { name }) : [];
}

// --- Settings ---

function readTools({ tools, toolChoice, turns }: CoreRequest, rawChoice: unknown): { tools: CoreTool[]; toolChoice?: CoreToolChoice | undefined } {
  const gone = withdrawnTools(turns);
  const functions = tools.filter((tool): tool is CoreTool => !isSlot(tool) && !gone.has(tool.name)).map((tool) => {
    const own = { ...tool };
    delete own.opaque;
    return own;
  });
  // The client allows some of its tools only. The others are not offered at all then.
  if (isObject(rawChoice) && rawChoice.type === "allowed_tools") {
    const { mode, tools: allowed } = isObject(rawChoice.allowed_tools) ? rawChoice.allowed_tools : rawChoice;
    const names = new Set((Array.isArray(allowed) ? (allowed as unknown[]) : []).filter(isObject).map((tool) => (isObject(tool.function) ? tool.function.name : tool.type === "function" ? tool.name : undefined)));
    return { tools: functions.filter(({ name }) => names.has(name)), toolChoice: mode === "required" ? "required" : "auto" };
  }
  const isMissing = typeof toolChoice === "object" && !functions.some(({ name }) => name === toolChoice.name);
  return { tools: functions, ...(isMissing ? {} : { toolChoice }) };
}

/** In the Messages protocol, instructions between two turns can take a tool away, and give it back. */
function withdrawnTools(turns: readonly CoreTurn[]): Set<unknown> {
  const gone = new Set<unknown>();
  for (const { raw } of turns.flatMap((turn) => (turn.role === "opaque" ? turn.blocks : []))) {
    if (!isObject(raw) || raw.role !== "system" || !Array.isArray(raw.content)) continue;
    for (const { type, tool } of (raw.content as unknown[]).filter(isObject)) {
      if (!isObject(tool) || tool.type !== "tool_reference") continue;
      if (type === "tool_removal") gone.add(tool.name);
      else if (type === "tool_addition") gone.delete(tool.name);
    }
  }
  return gone;
}

function readFormat(raw: unknown): OutputFormat | undefined {
  if (!isObject(raw)) return undefined;
  if (raw.type === "json_object") return { type: "json_object" };
  const { name, description, schema, strict } = isObject(raw.json_schema) ? raw.json_schema : raw;
  if (raw.type !== "json_schema" || !isObject(schema)) return undefined;
  return { type: "json_schema", schema, ...(typeof name === "string" ? { name } : {}), ...(typeof description === "string" ? { description } : {}), ...(typeof strict === "boolean" ? { strict } : {}) };
}

/** A credential that the client gives to its provider, for a service that the provider calls. No other one gets it, and the client is told. */
function assertNoCredential({ tools, turns }: CoreRequest, servers: unknown): void {
  const isSecret = (value: unknown) => value !== undefined && value !== null && !isEmpty(value);
  const holds = (tool: unknown): boolean => {
    if (!isObject(tool)) return false;
    const policies = [tool.container, tool.environment].map((holder) => (isObject(holder) && isObject(holder.network_policy) ? holder.network_policy : {}));
    return (tool.type === "mcp" && (isSecret(tool.authorization) || isSecret(tool.headers))) || policies.some((policy) => isSecret(policy.domain_secrets)) || holds(tool.definition);
  };
  const inList = (value: unknown) => Array.isArray(value) && value.some(holds);
  const inItem = ({ tools: own }: JsonObject) => inList(own) || (isObject(own) && [own.add, own.replace].some(inList));
  const fail = (name: string) => invalidForProvider(name, "has a credential for another service, which the provider of this model must not get");
  if (Array.isArray(servers) && servers.some((server) => isObject(server) && isSecret(server.authorization_token))) throw fail("mcp_servers");
  if (tools.some((tool) => isSlot(tool) && holds(tool.raw))) throw fail("tools");
  if (turns.some((turn) => turn.role === "opaque" && turn.blocks.some(({ raw }) => isObject(raw) && inItem(raw)))) throw fail("input");
}
