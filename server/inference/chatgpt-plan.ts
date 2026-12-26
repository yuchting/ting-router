import type { StreamState } from "./budget.ts";
import { mediaType, type ProviderResponse } from "../provider-client.ts";
import type { Dialect } from "./core.ts";
import { incompleteStream, invalidResponse, unsupportedParameter } from "./errors.ts";
import { isEmpty, isObject, type JsonObject } from "./json.ts";
import { isComment, readMessages, release } from "./sse.ts";

// NOT USED BY THE RELEASE. Only an adapter with the route "chatgpt-plan" leads
// here, and only tests pass one to createTingServer(). Nothing in this file was
// ever checked against the real endpoint.
//
// The Responses API accepts less when it is used with a ChatGPT plan. These are
// the rules in https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations
// A request that would lose its meaning is refused. In particular the plan takes
// no output limit, so clients of the Messages protocol, which demands one,
// cannot use it.

/** Refused there, whatever the value is. A value that says the same as leaving the field out is left out. */
const REFUSED: Record<string, (value: unknown) => boolean> = {
  background: (value) => value === false,
  conversation: () => false,
  max_output_tokens: () => false,
  max_tool_calls: () => false,
  metadata: isEmpty,
  moderation: () => false,
  multi_agent: () => false,
  previous_response_id: () => false,
  prompt: () => false,
  prompt_cache_retention: () => false,
  safety_identifier: () => false,
  temperature: (value) => value === 1,
  top_logprobs: (value) => value === 0,
  top_p: (value) => value === 1,
  truncation: (value) => value === "disabled",
  user: () => false,
};

/**
 * Brings a request into the accepted form, or refuses it:
 *
 * - Nothing is stored, and the answer is always a stream.
 * - A text as input becomes a message, and system messages become developer messages.
 * - Function and custom tools move into an "additional_tools" item.
 * - Web search and namespaces of such tools stay. Every other kind of tool is refused.
 */
export function planBody(body: JsonObject): JsonObject {
  const result: JsonObject = { ...body };
  for (const [name, isNeutral] of Object.entries(REFUSED)) {
    const value = result[name];
    if (value !== undefined && value !== null && !isNeutral(value)) throw unsupportedParameter(name);
    delete result[name];
  }
  if (result.store === true) throw unsupportedParameter("store");
  result.store = false;
  result.stream = true;

  const { input } = result;
  let items: unknown[] = Array.isArray(input) ? input : [{ type: "message", role: "user", content: input }];
  items = items.map((item) => (isObject(item) && item.role === "system" && (item.type ?? "message") === "message" ? { ...item, role: "developer" } : item));
  const tools = Array.isArray(result.tools) ? (result.tools as unknown[]) : [];
  const own: unknown[] = [];
  const hosted: unknown[] = [];
  for (const [index, tool] of tools.entries()) {
    if (isOwnTool(tool)) own.push(tool);
    else if (isObject(tool) && (tool.type === "web_search" || (tool.type === "namespace" && Array.isArray(tool.tools) && (tool.tools as unknown[]).every(isOwnTool)))) hosted.push(tool);
    else throw unsupportedParameter(`tools[${index}].type`);
  }
  for (const [index, item] of items.entries()) {
    if (isObject(item) && item.type === "additional_tools" && !(Array.isArray(item.tools) && (item.tools as unknown[]).every(isOwnTool))) throw unsupportedParameter(`input[${index}].tools`);
  }
  const { tool_choice: choice } = result;
  if (isObject(choice) && !isOwnTool(choice) && choice.type !== "web_search") throw unsupportedParameter("tool_choice");
  if (own.length > 0) items = [{ type: "additional_tools", role: "developer", tools: own }, ...items];
  if (hosted.length > 0) result.tools = hosted;
  else delete result.tools;
  result.input = items;
  return result;
}

/** A tool that the client runs itself. */
function isOwnTool(tool: unknown): boolean {
  return isObject(tool) && (tool.type === "function" || tool.type === "custom");
}

/** Reads the stream to its end and returns the finished response as JSON, for a client that did not ask for a stream. */
export async function collectResponse(response: ProviderResponse, dialect: Dialect, state: StreamState): Promise<string> {
  let complete = false;
  try {
    if (mediaType(response) !== "text/event-stream") throw invalidResponse("The provider did not answer with an event stream.");
    const monitor = dialect.createMonitor(state);
    const finished = new Map<number, string>();
    const begun = new Set<unknown>();
    for await (const message of readMessages(response.body, state)) {
      if (isComment(message)) continue;
      const value = state.json.parse(message.data);
      const phase = monitor.step(message, value);
      if (value?.type === "response.output_item.added") {
        state.entry();
        begun.add(value.output_index);
      }
      if (value?.type === "response.output_item.done" && typeof value.output_index === "number") {
        const text = JSON.stringify(value.item) ?? "null";
        state.entry();
        state.retain(text.length);
        finished.set(value.output_index, text);
      }
      if (phase !== "done") {
        state.json.release();
        continue;
      }
      complete = true;
      const result = value!.response as JsonObject;
      // The last event can leave out the items that were sent before. All of them have to be complete then.
      const { output, ...rest } = result;
      const isSilent = !Array.isArray(output) || output.length === 0;
      if (isSilent && result.status !== "failed" && [...begun].some((index) => !finished.has(index as number))) throw incompleteStream();
      const isPart = isSilent && finished.size > 0;
      const items = isPart ? `[${[...finished].sort(([a], [b]) => a - b).map(([, text]) => text).join(",")}]` : JSON.stringify(output ?? []);
      const text = `${JSON.stringify(rest).slice(0, -1)}${Object.keys(rest).length > 0 ? "," : ""}"output":${items}}`;
      state.json.release();
      return text;
    }
    throw incompleteStream();
  } finally {
    await release(response.body, complete);
  }
}

/**
 * The account's model list has a form of its own. Models that are not meant to
 * be chosen are left out. OpenAI documents it for a plan, where only the mark
 * "list" makes a model visible, so there "marked" leaves out those without any:
 * https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference
 */
export function planModels(body: unknown, { marked = false } = {}): unknown[] | null {
  if (!isObject(body) || !Array.isArray(body.models)) return null;
  return (body.models as unknown[]).filter((model) => !isObject(model) || (model.visibility === undefined && !marked) || model.visibility === "list").map((model) => ({ id: isObject(model) ? model.slug : null }));
}
