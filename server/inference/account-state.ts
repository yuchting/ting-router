import { isEmpty, isObject, type JsonObject } from "./json.ts";
import type { Protocol } from "../../shared/provider-types.ts";

/** The place of a reference, or null. */
type Found = string | null;
type Visit = (entry: JsonObject, path: string) => Found;

/**
 * Finds input that only the provider account which issued it can use: IDs of
 * files, containers and stored items, approvals, and signed or encrypted parts
 * of an earlier answer. Thinking and reasoning in the turns of the assistant
 * are not reported, because continuity.ts decides about them for each provider.
 * It looks only where the protocols, as typed by the
 * pinned SDKs, place such values. Tool arguments, schemas and texts are data
 * of the client and never searched, whatever their field names are.
 */
export function accountReference(protocol: Protocol, body: JsonObject): Found {
  switch (protocol) {
    case "openai-chat":
      return (
        (isObject(body.audio) ? idIn(body.audio.voice, "audio.voice", "id") : null) ??
        first(body.messages, "messages", (message, path) => idIn(message.audio, `${path}.audio`, "id") ?? first(message.content, `${path}.content`, (part, at) => idIn(part, at, "file_id") ?? idIn(part.file, `${at}.file`, "file_id")))
      );
    case "openai-responses":
      return idIn(body.prompt_cache_options, "prompt_cache_options", "comparison_response_id") ?? inTools(body.tools, "tools") ?? first(body.input, "input", inItem);
    case "anthropic-messages":
      return (
        (isId(body.container) ? "container" : inContainer(body.container)) ??
        idIn(body.thread, "thread", "previous_message_id") ??
        idIn(body.diagnostics, "diagnostics", "previous_message_id") ??
        inBlocks(body.system, "system") ??
        first(body.messages, "messages", (message, path) => (message.role === "assistant" && Array.isArray(message.content) ? first(message.content, `${path}.content`, inAnswer) : inBlocks(message.content, `${path}.content`)))
      );
  }
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function idIn(holder: unknown, path: string, ...names: string[]): Found {
  const name = isObject(holder) ? names.find((name) => isId(holder[name])) : undefined;
  return name === undefined ? null : `${path}.${name}`;
}

/** Anything but a list of objects is left to the check of the request's form. */
function first(list: unknown, path: string, visit: Visit): Found {
  if (!Array.isArray(list)) return null;
  for (const [index, entry] of (list as unknown[]).entries()) {
    const found = isObject(entry) ? visit(entry, `${path}[${index}]`) : null;
    if (found !== null) return found;
  }
  return null;
}

function listIn(holder: JsonObject, path: string, name: string): Found {
  const list = holder[name];
  return Array.isArray(list) && list.length > 0 ? `${path}.${name}` : null;
}

// --- Responses ---

const inItem: Visit = (item, path) => {
  const { type, id, tools } = item;
  // Items that consist of their ID stand for something stored. The type of a plain reference can be left out.
  const isReference =
    (type === undefined || type === null) ? item.role === undefined
    : type === "reasoning" ? isEmpty(item.summary ?? []) && isEmpty(item.content ?? []) && !isId(item.encrypted_content)
    : type === "image_generation_call" ? !isId(item.result)
    : type === "mcp_approval_request" || type === "item_reference";
  if (isReference && isId(id)) return `${path}.id`;
  const updates = type === "configuration_update" && isObject(tools) ? tools : {};
  return (
    (type === "reasoning" ? null : idIn(item, path, "encrypted_content")) ??
    idIn(item, path, "approval_request_id", "container_id", "file_id", "fingerprint") ??
    first(item.acknowledged_safety_checks, `${path}.acknowledged_safety_checks`, (check, at) => idIn(check, at, "id")) ??
    first(item.results, `${path}.results`, (result, at) => idIn(result, at, "file_id")) ??
    inEnvironment(item.environment, `${path}.environment`) ??
    (type === "additional_tools" || type === "tool_search_output" ? inTools(tools, `${path}.tools`) : null) ??
    first(updates.replace, `${path}.tools.replace`, inDefinition) ??
    first(updates.add, `${path}.tools.add`, inDefinition) ??
    inParts(item.content, `${path}.content`) ??
    inParts(item.output, `${path}.output`)
  );
};

const inPart: Visit = (part, path) => idIn(part, path, "file_id") ?? first(part.annotations, `${path}.annotations`, (note, at) => idIn(note, at, "file_id", "container_id"));

/** The output of some tools is one object instead of a list. */
function inParts(value: unknown, path: string): Found {
  return isObject(value) ? inPart(value, path) : first(value, path, inPart);
}

const inDefinition: Visit = ({ definition }, path) => (isObject(definition) ? inTool(definition, `${path}.definition`) : null);

function inTools(tools: unknown, path: string): Found {
  return first(tools, path, inTool);
}

const inTool: Visit = (tool, path) => {
  if (tool.type === "function" || tool.type === "custom") return null;
  const { container } = tool;
  return (
    idIn(tool, path, "container", "tunnel_id") ??
    (isObject(container) ? listIn(container, `${path}.container`, "file_ids") : null) ??
    listIn(tool, path, "vector_store_ids") ??
    idIn(tool.input_image_mask, `${path}.input_image_mask`, "file_id") ??
    inEnvironment(tool.environment, `${path}.environment`)
  );
};

function inEnvironment(environment: unknown, path: string): Found {
  if (!isObject(environment)) return null;
  return idIn(environment, path, "container_id") ?? listIn(environment, path, "file_ids") ?? first(environment.skills, `${path}.skills`, (skill, at) => idIn(skill, at, "skill_id"));
}

// --- Messages ---

/** Skills of type "anthropic" are the same in every account. */
function inContainer(container: unknown): Found {
  if (!isObject(container)) return null;
  return idIn(container, "container", "id") ?? first(container.skills, "container.skills", (skill, at) => (skill.type === "anthropic" ? null : idIn(skill, at, "skill_id")));
}

const inBlock: Visit = (block, path) => {
  // Their input is an argument of the tool.
  if (block.type === "tool_use" || block.type === "server_tool_use" || block.type === "mcp_tool_use") return null;
  const { source } = block;
  return (
    (block.type === "redacted_thinking" ? idIn(block, path, "data") : null) ??
    idIn(block, path, "signature", "encrypted_content", "encrypted_stdout", "file_id") ??
    idIn(source, `${path}.source`, "file_id") ??
    first(block.citations, `${path}.citations`, (citation, at) => idIn(citation, at, "encrypted_index", "file_id")) ??
    (isObject(source) ? inBlocks(source.content, `${path}.source.content`) : null) ??
    inBlocks(block.content, `${path}.content`)
  );
};

/** Everything but the one field that makes thinking of the assistant opaque. */
const inAnswer: Visit = (block, path) => {
  const own = block.type === "thinking" ? "signature" : block.type === "redacted_thinking" ? "data" : null;
  return inBlock(own === null ? block : { ...block, [own]: null }, path);
};

/** Results of server tools hold one object, which can have content itself. The limit on levels bounds the recursion. */
function inBlocks(value: unknown, path: string): Found {
  return isObject(value) ? inBlock(value, path) : first(value, path, inBlock);
}
