import { randomUUID } from "node:crypto";
import { onlyTexts, portable, type CoreEvent, type CoreFinish, type CoreRequest, type CoreResult, type CoreUsage, type StreamMessage } from "./core.ts";
import { incompleteStream, invalidForProvider, invalidResponse } from "./errors.ts";
import { classifyGeminiThinking, resolveGeminiThinkingBudget, resolveGeminiThinkingLevel } from "./google-thinking.ts";
import { isObject, type JsonObject } from "./json.ts";

export const CLOUDCODE_STREAM_ENDPOINT = "/v1internal:streamGenerateContent";
export const CLOUDCODE_GENERATE_ENDPOINT = "/v1internal:generateContent";
export const CLOUDCODE_MODELS_ENDPOINT = "/v1internal:fetchAvailableModels";

const FINISH_MAP: Record<string, CoreFinish> = {
  STOP: "stop",
  MAX_TOKENS: "length",
  SAFETY: "refusal",
  RECITATION: "refusal",
  BLOCKLIST: "refusal",
  PROHIBITED_CONTENT: "refusal",
  SPII: "refusal",
};

/** Translates a portable CoreRequest into a Google Cloud Code v1internal envelope. */
export function encodeCloudCodeBody(core: CoreRequest, model: string, options: { projectId?: string | undefined; antigravity: boolean }): JsonObject {
  const request = portable(core);
  const contents: JsonObject[] = [];
  const callNames = new Map<string, string>();
  for (const turn of request.turns) {
    if (turn.role === "user") {
      const parts = turn.blocks.flatMap((block) => (block.type === "text" ? [{ text: block.text }] : []));
      if (parts.length > 0) contents.push({ role: "user", parts });
    } else if (turn.role === "assistant") {
      const parts: JsonObject[] = [];
      for (const block of turn.blocks) {
        if (block.type === "thinking") continue;
        if (block.type === "text") {
          parts.push({ text: block.text });
        } else {
          callNames.set(block.id, block.name);
          parts.push({ functionCall: { id: block.id, name: block.name, args: parseArgs(block.arguments) } });
        }
      }
      if (parts.length > 0) contents.push({ role: "model", parts });
    } else if (turn.role === "tool") {
      const parts = turn.blocks.map((block) => ({
        functionResponse: {
          id: block.id,
          name: callNames.get(block.id) ?? block.id,
          response: { result: onlyTexts(block.texts).join("\n") },
        },
      }));
      if (parts.length > 0) contents.push({ role: "user", parts });
    }
  }

  const inner: JsonObject = { contents };
  const systemText = request.system.join("\n\n").trim();
  if (systemText) inner.systemInstruction = { parts: [{ text: systemText }] };

  if (request.tools.length > 0) {
    inner.tools = [
      {
        functionDeclarations: request.tools.map((tool) => ({
          name: tool.name,
          description: tool.description ?? "",
          parameters: tool.parameters,
        })),
      },
    ];
    if (options.antigravity) {
      inner.toolConfig = { functionCallingConfig: { mode: "VALIDATED" } };
    } else if (request.toolChoice !== undefined) {
      if (request.toolChoice === "none") inner.toolConfig = { functionCallingConfig: { mode: "NONE" } };
      else if (request.toolChoice === "required") inner.toolConfig = { functionCallingConfig: { mode: "ANY" } };
      else if (typeof request.toolChoice === "object") {
        inner.toolConfig = { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [request.toolChoice.name] } };
      }
    }
  }

  const generationConfig: JsonObject = {};
  if (request.maxTokens !== undefined) generationConfig.maxOutputTokens = request.maxTokens;
  if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
  if (request.topP !== undefined) generationConfig.topP = request.topP;
  if (request.stop && request.stop.length > 0) generationConfig.stopSequences = [...request.stop];
  if (request.reasoning !== undefined) {
    const profile = classifyGeminiThinking(model);
    if (profile.kind === "level") {
      const level = resolveGeminiThinkingLevel(request.reasoning, model, profile.levels);
      generationConfig.thinkingConfig = {
        ...(level !== undefined ? { thinkingLevel: level.toUpperCase() } : {}),
        includeThoughts: request.reasoning.mode !== "none" && request.reasoningDisplay !== "omitted",
      };
    } else if (profile.kind === "budget") {
      const thinkingBudget = resolveGeminiThinkingBudget(request.reasoning, model, profile);
      generationConfig.thinkingConfig = {
        thinkingBudget,
        includeThoughts: request.reasoning.mode !== "none" && request.reasoningDisplay !== "omitted",
      };
    } else {
      throw invalidForProvider("reasoning", `thinking configuration is not supported by ${model}`);
    }
  } else if (request.reasoningDisplay !== undefined) {
    const profile = classifyGeminiThinking(model);
    if (profile.kind !== "unsupported") {
      generationConfig.thinkingConfig = { includeThoughts: request.reasoningDisplay !== "omitted" };
    }
  }
  if (Object.keys(generationConfig).length > 0) inner.generationConfig = generationConfig;

  return {
    ...(options.projectId ? { project: options.projectId } : {}),
    ...(options.antigravity ? { requestId: `agent/${randomUUID()}/${Date.now()}/${randomUUID()}/1`, userAgent: "antigravity" } : {}),
    model,
    request: inner,
  };
}

export function cloudCodeTestBody(model: string, options: { projectId?: string | undefined; antigravity: boolean }): JsonObject {
  return encodeCloudCodeBody(
    {
      stream: false,
      system: [],
      turns: [{ role: "user", blocks: [{ type: "text", text: "Reply with the word OK." }] }],
      tools: [],
      maxTokens: 16,
    },
    model,
    options,
  );
}

/** Decodes a non-stream Cloud Code v1internal response JSON into a CoreResult. */
export function decodeCloudCodeResult(body: JsonObject): CoreResult {
  const payload = isObject(body.response) ? body.response : body;
  const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
  const candidate = isObject(candidates[0]) ? candidates[0] : null;
  if (!candidate) {
    if (body.error !== undefined) throw invalidResponse("The Google Cloud Code response contained an error.");
    throw invalidResponse("The Google Cloud Code response contained no candidates.");
  }
  const content = isObject(candidate.content) ? candidate.content : null;
  const parts = Array.isArray(content?.parts) ? content.parts : [];
  const blocks: CoreResult["blocks"] = [];
  let sawTools = false;
  for (const part of parts) {
    if (!isObject(part)) continue;
    if (typeof part.text === "string" && part.thought === true && part.text.length > 0) {
      const last = blocks.at(-1);
      if (last?.type === "thinking") last.text += part.text;
      else blocks.push({ type: "thinking", text: part.text });
    } else if (typeof part.text === "string" && part.thought !== true && part.text.length > 0) {
      const last = blocks.at(-1);
      if (last?.type === "text") last.text += part.text;
      else blocks.push({ type: "text", text: part.text });
    } else if (isObject(part.functionCall) && typeof part.functionCall.name === "string") {
      sawTools = true;
      const id = typeof part.functionCall.id === "string" && part.functionCall.id ? part.functionCall.id : `call_${blocks.length}`;
      const args = isObject(part.functionCall.args) ? JSON.stringify(part.functionCall.args) : "{}";
      blocks.push({ type: "tool_call", id, name: part.functionCall.name, arguments: args });
    }
  }
  const rawReason = typeof candidate.finishReason === "string" ? candidate.finishReason : "";
  const finish: CoreFinish = sawTools && (!rawReason || rawReason === "STOP") ? "tool_calls" : FINISH_MAP[rawReason] ?? "stop";
  return { blocks, finish, truncated: false, usage: decodeUsage(payload.usageMetadata) };
}

/** Decodes Cloud Code v1internal SSE events into portable CoreEvents. */
export class CloudCodeEventDecoder {
  private nextToolIndex = 0;
  private finished = false;
  private sawTools = false;
  private lastUsage: CoreUsage | null = null;

  step(_message: StreamMessage, value: JsonObject | null): CoreEvent[] {
    if (!value || this.finished) return [];
    const payload = isObject(value.response) ? value.response : value;
    if (isObject(payload.error)) throw invalidResponse("The Google Cloud Code stream reported an error.");
    const events: CoreEvent[] = [];
    const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
    const candidate = isObject(candidates[0]) ? candidates[0] : null;
    if (candidate) {
      const content = isObject(candidate.content) ? candidate.content : null;
      const parts = Array.isArray(content?.parts) ? content.parts : [];
      for (const part of parts) {
        if (!isObject(part)) continue;
        if (typeof part.text === "string" && part.thought === true && part.text.length > 0) {
          events.push({ type: "thinking", text: part.text });
        } else if (typeof part.text === "string" && part.thought !== true && part.text.length > 0) {
          events.push({ type: "text", text: part.text });
        } else if (isObject(part.functionCall) && typeof part.functionCall.name === "string") {
          const toolIndex = this.nextToolIndex++;
          this.sawTools = true;
          const id = typeof part.functionCall.id === "string" && part.functionCall.id ? part.functionCall.id : `call_${toolIndex}`;
          const args = isObject(part.functionCall.args) ? JSON.stringify(part.functionCall.args) : "{}";
          events.push({ type: "tool_start", index: toolIndex, id, name: part.functionCall.name });
          events.push({ type: "tool_arguments", index: toolIndex, text: args });
        }
      }
      const usage = decodeUsage(payload.usageMetadata);
      if (usage) this.lastUsage = usage;
      if (typeof candidate.finishReason === "string" && candidate.finishReason !== "") {
        const mapped = FINISH_MAP[candidate.finishReason] ?? "stop";
        const finish: CoreFinish = this.sawTools && mapped === "stop" ? "tool_calls" : mapped;
        this.finished = true;
        events.push({ type: "finish", finish, usage: this.lastUsage, truncated: false });
      }
    }
    return events;
  }

  end(): CoreEvent[] {
    if (!this.finished) throw incompleteStream();
    return [];
  }
}

export function extractCloudCodeModels(body: unknown): string[] | null {
  if (!isObject(body) || !isObject(body.models)) return null;
  return Object.keys(body.models).filter((name) => name.length > 0 && name.length <= 256);
}

function decodeUsage(raw: unknown): CoreUsage | null {
  if (!isObject(raw)) return null;
  const input = typeof raw.promptTokenCount === "number" ? raw.promptTokenCount : undefined;
  const output = typeof raw.candidatesTokenCount === "number" ? raw.candidatesTokenCount : undefined;
  if (input === undefined || output === undefined) return null;
  const cacheRead = typeof raw.cachedContentTokenCount === "number" ? raw.cachedContentTokenCount : undefined;
  const reasoning = typeof raw.thoughtsTokenCount === "number" ? raw.thoughtsTokenCount : undefined;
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
