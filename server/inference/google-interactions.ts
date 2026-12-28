import type { ProviderResponse } from "../provider-client.ts";
import { mediaType } from "../provider-client.ts";
import type { StreamState } from "./budget.ts";
import type { CoreEvent, CoreFinish, CoreRequest, CoreResult, CoreUsage, StreamMessage } from "./core.ts";
import { incompleteStream, invalidResponse } from "./errors.ts";
import { isObject, type JsonObject } from "./json.ts";
import { isComment, readMessages, release } from "./sse.ts";

export const GOOGLE_ULTRA_MODELS: readonly string[] = [
  "gemini-4-hydrogen",
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-3.5-flash-lite",
  "gemini-flash-lite-latest",
];

export const INTERACTIONS_ENDPOINT = "/v1beta/interactions:createPerUserQuota";

const FINISH_MAP: Record<string, CoreFinish> = {
  completed: "stop",
  requires_action: "tool_calls",
  incomplete: "length",
};

/** Translates a portable CoreRequest into a stateless Gemini Interactions API body. */
export function encodeInteractionsBody(request: CoreRequest, model: string): JsonObject {
  const input: JsonObject[] = [];
  for (const turn of request.turns) {
    if (turn.role === "user") {
      const content = turn.blocks.map((block) => ({ type: "text", text: block.text }));
      if (content.length > 0) input.push({ type: "user_input", content });
    } else if (turn.role === "assistant") {
      for (const block of turn.blocks) {
        if (block.type === "thinking") continue;
        if (block.type === "text") {
          const last = input.at(-1);
          if (last?.type === "model_output" && Array.isArray(last.content)) {
            (last.content as JsonObject[]).push({ type: "text", text: block.text });
          } else {
            input.push({ type: "model_output", content: [{ type: "text", text: block.text }] });
          }
        } else {
          input.push({
            type: "function_call",
            id: block.id,
            name: block.name,
            arguments: parseArgs(block.arguments),
          });
        }
      }
    } else {
      for (const block of turn.blocks) {
        input.push({
          type: "function_result",
          call_id: block.id,
          result: block.texts.join("\n"),
          is_error: false,
        });
      }
    }
  }

  const tools = request.tools.map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description ?? "",
    parameters: tool.parameters,
  }));

  const generationConfig: JsonObject = {};
  if (request.maxTokens !== undefined) generationConfig.max_output_tokens = request.maxTokens;
  if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
  if (request.topP !== undefined) generationConfig.top_p = request.topP;
  if (request.stop && request.stop.length > 0) generationConfig.stop_sequences = [...request.stop];
  if (tools.length > 0 && request.toolChoice !== undefined) {
    if (request.toolChoice === "none") generationConfig.tool_choice = "none";
    else if (request.toolChoice === "required") generationConfig.tool_choice = "any";
    else if (typeof request.toolChoice === "object") {
      generationConfig.tool_choice = { allowed_tools: { mode: "any", tools: [request.toolChoice.name] } };
    }
  }

  const systemText = request.system.join("\n\n").trim();
  return {
    model: model.replace(/^models\//, ""),
    store: false,
    stream: true,
    ...(systemText ? { system_instruction: systemText } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    generation_config: generationConfig,
    input,
  };
}

export function interactionsTestBody(model: string): JsonObject {
  return {
    model: model.replace(/^models\//, ""),
    store: false,
    stream: true,
    generation_config: { max_output_tokens: 16 },
    input: [{ type: "user_input", content: [{ type: "text", text: "Reply with the word OK." }] }],
  };
}

interface OpenStep {
  kind: "text" | "call" | "other";
  toolIndex: number;
  sawArgs: boolean;
}

/** Decodes Gemini Interactions SSE events into portable CoreEvents. */
export class InteractionsEventDecoder {
  private readonly steps = new Map<number, OpenStep>();
  private nextToolIndex = 0;
  private finished = false;
  private hadTools = false;

  step(_message: StreamMessage, value: JsonObject | null): CoreEvent[] {
    if (!value || this.finished) return [];
    const events: CoreEvent[] = [];
    switch (value.event_type) {
      case "step.start": {
        const index = typeof value.index === "number" ? value.index : undefined;
        const stepObj = isObject(value.step) ? value.step : null;
        if (index === undefined || !stepObj || this.steps.has(index)) break;
        if (stepObj.type === "model_output") {
          this.steps.set(index, { kind: "text", toolIndex: -1, sawArgs: false });
          if (Array.isArray(stepObj.content)) {
            for (const part of stepObj.content) {
              if (isObject(part) && typeof part.text === "string" && part.text.length > 0) {
                events.push({ type: "text", text: part.text });
              }
            }
          }
        } else if (stepObj.type === "function_call") {
          const toolIndex = this.nextToolIndex++;
          this.hadTools = true;
          const id = typeof stepObj.id === "string" && stepObj.id ? stepObj.id : `call_${toolIndex}`;
          const name = typeof stepObj.name === "string" ? stepObj.name : "";
          const hasArgs = isObject(stepObj.arguments) && Object.keys(stepObj.arguments).length > 0;
          this.steps.set(index, { kind: "call", toolIndex, sawArgs: hasArgs });
          events.push({ type: "tool_start", index: toolIndex, id, name });
          if (hasArgs) events.push({ type: "tool_arguments", index: toolIndex, text: JSON.stringify(stepObj.arguments) });
        } else if (stepObj.type === "thought") {
          this.steps.set(index, { kind: "other", toolIndex: -1, sawArgs: false });
          if (Array.isArray(stepObj.content)) {
            for (const part of stepObj.content) {
              if (isObject(part) && typeof part.text === "string" && part.text.length > 0) {
                events.push({ type: "thinking", text: part.text });
              }
            }
          }
        } else {
          this.steps.set(index, { kind: "other", toolIndex: -1, sawArgs: false });
        }
        break;
      }
      case "step.delta": {
        const index = typeof value.index === "number" ? value.index : undefined;
        const delta = isObject(value.delta) ? value.delta : null;
        if (index === undefined || !delta) break;
        let open = this.steps.get(index);
        if (!open) {
          if (delta.type === "text") {
            open = { kind: "text", toolIndex: -1, sawArgs: false };
            this.steps.set(index, open);
          } else if (delta.type === "arguments_delta") {
            const toolIndex = this.nextToolIndex++;
            this.hadTools = true;
            open = { kind: "call", toolIndex, sawArgs: false };
            this.steps.set(index, open);
            events.push({ type: "tool_start", index: toolIndex, id: `call_${toolIndex}`, name: "" });
          } else {
            break;
          }
        }
        if (delta.type === "thought" && typeof delta.text === "string" && delta.text.length > 0) {
          events.push({ type: "thinking", text: delta.text });
        } else if (delta.type === "text" && open.kind === "text" && typeof delta.text === "string" && delta.text.length > 0) {
          events.push({ type: "text", text: delta.text });
        } else if (delta.type === "arguments_delta" && open.kind === "call" && typeof delta.arguments === "string" && delta.arguments.length > 0) {
          open.sawArgs = true;
          events.push({ type: "tool_arguments", index: open.toolIndex, text: delta.arguments });
        }
        break;
      }
      case "step.stop": {
        const index = typeof value.index === "number" ? value.index : undefined;
        if (index === undefined) break;
        const open = this.steps.get(index);
        if (open?.kind === "call" && !open.sawArgs) {
          events.push({ type: "tool_arguments", index: open.toolIndex, text: "{}" });
        }
        this.steps.delete(index);
        break;
      }
      case "interaction.completed": {
        for (const open of this.steps.values()) {
          if (open.kind === "call" && !open.sawArgs) events.push({ type: "tool_arguments", index: open.toolIndex, text: "{}" });
        }
        this.steps.clear();
        const interaction = isObject(value.interaction) ? value.interaction : {};
        const status = typeof interaction.status === "string" ? interaction.status : "";
        const mapped = FINISH_MAP[status];
        if (!mapped) throw invalidResponse(`The Google AI Ultra interaction ended with status "${status || "unknown"}".`);
        const finish: CoreFinish = mapped === "stop" && this.hadTools ? "tool_calls" : mapped;
        const usage = decodeUsage(interaction.usage);
        this.finished = true;
        events.push({ type: "finish", finish, usage, truncated: false });
        break;
      }
      case "error": {
        const err = isObject(value.error) && typeof value.error.message === "string" ? value.error.message : "The Google AI Ultra stream reported an error.";
        throw invalidResponse(err);
      }
    }
    return events;
  }

  end(): CoreEvent[] {
    if (!this.finished) throw incompleteStream();
    return [];
  }
}

/** Collects a streamed Interactions SSE response into a single CoreResult. */
export async function collectInteractionsResult(response: ProviderResponse, state: StreamState): Promise<CoreResult> {
  if (mediaType(response) !== "text/event-stream") throw invalidResponse("The provider did not answer with an event stream.");
  const decoder = new InteractionsEventDecoder();
  const blocks: CoreResult["blocks"] = [];
  const toolBuffers = new Map<number, { id: string; name: string; args: string }>();
  let finish: CoreFinish = "stop";
  let usage: CoreUsage | null = null;
  let truncated = false;
  let complete = false;

  const consume = (events: CoreEvent[]) => {
    for (const event of events) {
      if (event.type === "thinking") {
        const last = blocks.at(-1);
        if (last?.type === "thinking") last.text += event.text;
        else blocks.push({ type: "thinking", text: event.text });
      } else if (event.type === "text") {
        const last = blocks.at(-1);
        if (last?.type === "text") last.text += event.text;
        else blocks.push({ type: "text", text: event.text });
      } else if (event.type === "tool_start") {
        toolBuffers.set(event.index, { id: event.id, name: event.name, args: "" });
      } else if (event.type === "tool_arguments") {
        const buffer = toolBuffers.get(event.index);
        if (buffer) buffer.args += event.text;
      } else {
        for (const [, call] of [...toolBuffers].sort(([a], [b]) => a - b)) {
          blocks.push({ type: "tool_call", id: call.id, name: call.name, arguments: call.args || "{}" });
        }
        toolBuffers.clear();
        finish = event.finish;
        usage = event.usage;
        truncated = event.truncated;
        complete = true;
      }
    }
  };

  try {
    for await (const message of readMessages(response.body, state)) {
      if (isComment(message)) continue;
      const value = state.json.parse(message.data);
      consume(decoder.step(message, value));
      state.json.release();
      if (complete) return { blocks, finish, truncated, usage };
    }
    consume(decoder.end());
    return { blocks, finish, truncated, usage };
  } finally {
    await release(response.body, complete);
  }
}

function decodeUsage(raw: unknown): CoreUsage | null {
  if (!isObject(raw)) return null;
  const input = typeof raw.total_input_tokens === "number" ? raw.total_input_tokens : undefined;
  const output = typeof raw.total_output_tokens === "number" ? raw.total_output_tokens : undefined;
  if (input === undefined || output === undefined) return null;
  const cacheRead = typeof raw.total_cached_tokens === "number" ? raw.total_cached_tokens : undefined;
  const reasoning = typeof raw.total_thought_tokens === "number" ? raw.total_thought_tokens : undefined;
  return {
    input,
    output,
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
  };
}

function parseArgs(raw: string): JsonObject {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
