import assert from "node:assert/strict";
import { test } from "node:test";
import { CloudCodeEventDecoder, decodeCloudCodeResult, encodeCloudCodeBody } from "../../server/inference/google-cloudcode.ts";
import { collectInteractionsResult, encodeInteractionsBody, InteractionsEventDecoder } from "../../server/inference/google-interactions.ts";
import { StreamState, WorkBudget } from "../../server/inference/budget.ts";
import { DEFAULT_LIMITS } from "../../server/inference/gateway.ts";
import { Readable } from "node:stream";
import type { CoreRequest } from "../../server/inference/core.ts";

const sampleRequest: CoreRequest = {
  stream: true,
  system: ["Be concise."],
  turns: [
    { role: "user", blocks: [{ type: "text", text: "Weather?" }] },
    { role: "assistant", blocks: [{ type: "tool_call", id: "c1", name: "get_weather", arguments: '{"city":"Paris"}' }] },
    { role: "tool", blocks: [{ type: "tool_result", id: "c1", texts: ["Sunny"] }] },
  ],
  tools: [{ name: "get_weather", description: "Lookup weather", parameters: { type: "object", properties: { city: { type: "string" } } } }],
  maxTokens: 200,
  temperature: 0.5,
};

test("Google Interactions encoder and decoder handle text, tools, and usage", () => {
  const encoded = encodeInteractionsBody(sampleRequest, "models/gemini-4-hydrogen");
  assert.equal(encoded.model, "gemini-4-hydrogen");
  assert.equal(encoded.store, false);
  assert.equal(encoded.stream, true);
  assert.equal(encoded.system_instruction, "Be concise.");
  assert.equal((encoded.input as unknown[]).length, 3);

  const decoder = new InteractionsEventDecoder();
  const events = [
    ...decoder.step({ event: null, data: "" }, { event_type: "step.start", index: 0, step: { type: "model_output" } }),
    ...decoder.step({ event: null, data: "" }, { event_type: "step.delta", index: 0, delta: { type: "text", text: "Sunny." } }),
    ...decoder.step({ event: null, data: "" }, { event_type: "step.stop", index: 0 }),
    ...decoder.step({ event: null, data: "" }, {
      event_type: "interaction.completed",
      interaction: { status: "completed", usage: { total_input_tokens: 10, total_output_tokens: 5, total_cached_tokens: 2, total_thought_tokens: 1 } },
    }),
  ];
  assert.deepEqual(events, [
    { type: "text", text: "Sunny." },
    { type: "finish", finish: "stop", usage: { input: 10, output: 5, cacheRead: 2, reasoning: 1 }, truncated: false },
  ]);
});

test("Google Cloud Code encoder and decoders handle Antigravity envelope, JSON, and SSE", () => {
  const encoded = encodeCloudCodeBody(sampleRequest, "gemini-3-flash-preview", { projectId: "proj-1", antigravity: true });
  assert.equal(encoded.project, "proj-1");
  assert.equal(encoded.userAgent, "antigravity");
  assert.equal((encoded.request as Record<string, unknown> & { toolConfig: { functionCallingConfig: { mode: string } } }).toolConfig.functionCallingConfig.mode, "VALIDATED");

  const result = decodeCloudCodeResult({
    response: {
      candidates: [{ content: { parts: [{ text: "Hello" }, { functionCall: { id: "t1", name: "ping", args: { n: 1 } } }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3 },
    },
  });
  assert.equal(result.finish, "tool_calls");
  assert.deepEqual(result.blocks, [
    { type: "text", text: "Hello" },
    { type: "tool_call", id: "t1", name: "ping", arguments: '{"n":1}' },
  ]);
  assert.deepEqual(result.usage, { input: 7, output: 3 });

  const decoder = new CloudCodeEventDecoder();
  const sseEvents = [
    ...decoder.step({ event: null, data: "" }, { response: { candidates: [{ content: { parts: [{ text: "Hi" }] } }] } }),
    ...decoder.step({ event: null, data: "" }, { response: { candidates: [{ content: { parts: [] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 } } }),
  ];
  assert.deepEqual(sseEvents, [
    { type: "text", text: "Hi" },
    { type: "finish", finish: "stop", usage: { input: 4, output: 2 }, truncated: false },
  ]);
});

test("Google translators preserve thought parts as thinking and skip thinking blocks in assistant history", () => {
  const withThinking: CoreRequest = {
    ...sampleRequest,
    reasoning: { mode: "level", level: "low" },
    turns: [
      { role: "user", blocks: [{ type: "text", text: "Weather?" }] },
      { role: "assistant", blocks: [{ type: "thinking", text: "checking tool" }, { type: "tool_call", id: "c1", name: "get_weather", arguments: '{"city":"Paris"}' }] },
      { role: "tool", blocks: [{ type: "tool_result", id: "c1", texts: ["Sunny"] }] },
    ],
  };

  const cloudEncoded = encodeCloudCodeBody(withThinking, "gemini-3-flash-preview", { projectId: "proj-1", antigravity: false });
  const cloudInner = cloudEncoded.request as { contents: { role: string; parts: object[] }[]; generationConfig: { thinkingConfig?: object } };
  assert.deepEqual(cloudInner.generationConfig.thinkingConfig, { thinkingLevel: "LOW", includeThoughts: true });
  assert.deepEqual(cloudInner.contents[1]!.parts, [{ functionCall: { id: "c1", name: "get_weather", args: { city: "Paris" } } }]);

  const cloudNone = encodeCloudCodeBody({ ...withThinking, reasoning: { mode: "none" } }, "gemini-3-flash-preview", { projectId: "proj-1", antigravity: false });
  assert.deepEqual((cloudNone.request as { generationConfig: { thinkingConfig?: object } }).generationConfig.thinkingConfig, { thinkingLevel: "MINIMAL", includeThoughts: false });

  const cloudHydrogenXHigh = encodeCloudCodeBody({ ...withThinking, reasoning: { mode: "level", level: "xhigh" } }, "gemini-4-hydrogen", { projectId: "proj-1", antigravity: false });
  assert.deepEqual((cloudHydrogenXHigh.request as { generationConfig: { thinkingConfig?: object } }).generationConfig.thinkingConfig, { thinkingLevel: "XHIGH", includeThoughts: true });
  assert.throws(
    () => encodeCloudCodeBody({ ...withThinking, reasoning: { mode: "none" } }, "gemini-4-hydrogen", { projectId: "proj-1", antigravity: false }),
    (error: { status?: number }) => error.status === 400,
  );
  assert.throws(
    () => encodeCloudCodeBody({ ...withThinking, reasoning: { mode: "level", level: "minimal" } }, "gemini-4-hydrogen", { projectId: "proj-1", antigravity: false }),
    (error: { status?: number }) => error.status === 400,
  );

  // Gemini 2.5 keeps numeric thinkingBudget; 2.5 Pro refuses mode: "none".
  const cloud25Flash = encodeCloudCodeBody({ ...withThinking, reasoning: { mode: "none" } }, "gemini-2.5-flash", { projectId: "proj-1", antigravity: false });
  assert.deepEqual((cloud25Flash.request as { generationConfig: { thinkingConfig?: object } }).generationConfig.thinkingConfig, { thinkingBudget: 0, includeThoughts: false });
  assert.throws(
    () => encodeCloudCodeBody({ ...withThinking, reasoning: { mode: "none" } }, "gemini-2.5-pro", { projectId: "proj-1", antigravity: false }),
    (error: { status?: number }) => error.status === 400,
  );

  const cloudResult = decodeCloudCodeResult({
    response: {
      candidates: [{ content: { parts: [{ thought: true, text: "First " }, { thought: true, text: "thought." }, { text: "Answer." }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 4, thoughtsTokenCount: 2 },
    },
  });
  assert.deepEqual(cloudResult.blocks, [
    { type: "thinking", text: "First thought." },
    { type: "text", text: "Answer." },
  ]);

  const decoder = new CloudCodeEventDecoder();
  const sseEvents = [
    ...decoder.step({ event: null, data: "" }, { response: { candidates: [{ content: { parts: [{ thought: true, text: "Thinking..." }] } }] } }),
    ...decoder.step({ event: null, data: "" }, { response: { candidates: [{ content: { parts: [{ text: "Done." }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 } } }),
  ];
  assert.deepEqual(sseEvents, [
    { type: "thinking", text: "Thinking..." },
    { type: "text", text: "Done." },
    { type: "finish", finish: "stop", usage: { input: 4, output: 2 }, truncated: false },
  ]);

  const interactionsEncoded = encodeInteractionsBody(withThinking, "models/gemini-4-hydrogen");
  const interactionsInput = interactionsEncoded.input as { type: string }[];
  assert.deepEqual(interactionsInput.map((item) => item.type), ["user_input", "function_call", "function_result"]);
  assert.deepEqual(interactionsEncoded.generation_config, {
    max_output_tokens: 200,
    temperature: 0.5,
    thinking_level: "low",
    thinking_summaries: "auto",
  });

  const cloudOmitted = encodeCloudCodeBody({ ...withThinking, reasoning: { mode: "level", level: "medium" }, reasoningDisplay: "omitted" }, "gemini-3-flash-preview", { projectId: "proj-1", antigravity: false });
  assert.deepEqual((cloudOmitted.request as { generationConfig: { thinkingConfig?: object } }).generationConfig.thinkingConfig, { thinkingLevel: "MEDIUM", includeThoughts: false });

  // Gemini 4 Hydrogen rejects minimal/none; supports xhigh.
  assert.throws(
    () => encodeInteractionsBody({ ...withThinking, reasoning: { mode: "none" } }, "models/gemini-4-hydrogen"),
    (error: { status?: number }) => error.status === 400,
  );
  assert.throws(
    () => encodeInteractionsBody({ ...withThinking, reasoning: { mode: "level", level: "minimal" } }, "models/gemini-4-hydrogen"),
    (error: { status?: number }) => error.status === 400,
  );
  const ultraHydrogenMax = encodeInteractionsBody({ ...withThinking, reasoning: { mode: "level", level: "max" }, reasoningDisplay: "omitted" }, "models/gemini-4-hydrogen");
  assert.equal((ultraHydrogenMax.generation_config as Record<string, unknown>).thinking_level, "xhigh");
  assert.equal((ultraHydrogenMax.generation_config as Record<string, unknown>).thinking_summaries, "none");

  // Gemini 4 Carbon rejects xhigh and maps max -> high.
  assert.throws(
    () => encodeInteractionsBody({ ...withThinking, reasoning: { mode: "level", level: "xhigh" } }, "models/gemini-4-carbon"),
    (error: { status?: number }) => error.status === 400,
  );
  const ultraCarbonMax = encodeInteractionsBody({ ...withThinking, reasoning: { mode: "level", level: "max" } }, "models/gemini-4-carbon");
  assert.equal((ultraCarbonMax.generation_config as Record<string, unknown>).thinking_level, "high");

  // Gemini 3.5 Flash Lite supports minimal for mode: "none".
  const ultraLiteNone = encodeInteractionsBody({ ...withThinking, reasoning: { mode: "none" } }, "models/gemini-3.5-flash-lite");
  assert.equal((ultraLiteNone.generation_config as Record<string, unknown>).thinking_level, "minimal");
  assert.equal((ultraLiteNone.generation_config as Record<string, unknown>).thinking_summaries, "none");

  const ultraBudget = encodeInteractionsBody({ ...withThinking, reasoning: { mode: "budget", budgetTokens: 2048 } }, "models/gemini-4-hydrogen");
  assert.equal((ultraBudget.generation_config as Record<string, unknown>).thinking_level, "low");
  assert.equal((ultraBudget.generation_config as Record<string, unknown>).thinking_summaries, "auto");

  const ultraAuto = encodeInteractionsBody({ ...withThinking, reasoning: { mode: "auto" } }, "models/gemini-4-hydrogen");
  assert.equal((ultraAuto.generation_config as Record<string, unknown>).thinking_level, undefined);
  assert.equal((ultraAuto.generation_config as Record<string, unknown>).thinking_summaries, "auto");

  // Gemini 2.5 Flash-Lite / Flash / Pro budget bounds clamp levels and reject out-of-range explicit budgets.
  const cfg = (body: Record<string, unknown>) => (body.request as { generationConfig: { thinkingConfig: Record<string, unknown> } }).generationConfig.thinkingConfig;
  assert.equal(cfg(encodeCloudCodeBody({ ...withThinking, reasoning: { mode: "level", level: "xhigh" } }, "gemini-2.5-flash-lite", { projectId: "proj-1", antigravity: false })).thinkingBudget, 24576);
  assert.equal(cfg(encodeCloudCodeBody({ ...withThinking, reasoning: { mode: "budget", budgetTokens: 512 } }, "gemini-2.5-flash-lite", { projectId: "proj-1", antigravity: false })).thinkingBudget, 512);
  assert.equal(cfg(encodeCloudCodeBody({ ...withThinking, reasoning: { mode: "auto" } }, "gemini-2.5-flash-lite", { projectId: "proj-1", antigravity: false })).thinkingBudget, -1);
  for (const badBudget of [256, 32768]) {
    assert.throws(
      () => encodeCloudCodeBody({ ...withThinking, reasoning: { mode: "budget", budgetTokens: badBudget } }, "gemini-2.5-flash-lite", { projectId: "proj-1", antigravity: false }),
      (error: { status?: number }) => error.status === 400,
    );
  }
  assert.equal(cfg(encodeCloudCodeBody({ ...withThinking, reasoning: { mode: "level", level: "xhigh" } }, "gemini-2.5-flash", { projectId: "proj-1", antigravity: false })).thinkingBudget, 24576);
  assert.throws(
    () => encodeCloudCodeBody({ ...withThinking, reasoning: { mode: "budget", budgetTokens: 32768 } }, "gemini-2.5-flash", { projectId: "proj-1", antigravity: false }),
    (error: { status?: number }) => error.status === 400,
  );
  assert.equal(cfg(encodeCloudCodeBody({ ...withThinking, reasoning: { mode: "level", level: "xhigh" } }, "gemini-2.5-pro", { projectId: "proj-1", antigravity: false })).thinkingBudget, 32768);
  for (const badBudget of [64, 40000]) {
    assert.throws(
      () => encodeCloudCodeBody({ ...withThinking, reasoning: { mode: "budget", budgetTokens: badBudget } }, "gemini-2.5-pro", { projectId: "proj-1", antigravity: false }),
      (error: { status?: number }) => error.status === 400,
    );
  }

  // Gemini Helium supports all 5 levels including minimal and xhigh.
  assert.deepEqual(cfg(encodeCloudCodeBody({ ...withThinking, reasoning: { mode: "level", level: "xhigh" } }, "gemini-helium", { projectId: "proj-1", antigravity: false })), { thinkingLevel: "XHIGH", includeThoughts: true });
  assert.equal((encodeInteractionsBody({ ...withThinking, reasoning: { mode: "level", level: "xhigh" } }, "models/gemini-helium").generation_config as Record<string, unknown>).thinking_level, "xhigh");
  assert.equal((encodeInteractionsBody({ ...withThinking, reasoning: { mode: "level", level: "minimal" } }, "models/gemini-helium").generation_config as Record<string, unknown>).thinking_level, "minimal");
  assert.equal((encodeInteractionsBody({ ...withThinking, reasoning: { mode: "none" } }, "models/gemini-helium").generation_config as Record<string, unknown>).thinking_level, "minimal");

  // Gemini 3.0 Pro (preview) supports only low and high; rejects medium. Gemini 3.1 Pro supports medium.
  assert.equal((encodeInteractionsBody({ ...withThinking, reasoning: { mode: "level", level: "low" } }, "models/gemini-3-pro-preview").generation_config as Record<string, unknown>).thinking_level, "low");
  assert.equal((encodeInteractionsBody({ ...withThinking, reasoning: { mode: "level", level: "high" } }, "models/gemini-3-pro-preview").generation_config as Record<string, unknown>).thinking_level, "high");
  assert.throws(
    () => encodeInteractionsBody({ ...withThinking, reasoning: { mode: "level", level: "medium" } }, "models/gemini-3-pro-preview"),
    (error: { status?: number }) => error.status === 400,
  );
  assert.throws(
    () => encodeInteractionsBody({ ...withThinking, reasoning: { mode: "budget", budgetTokens: 8192 } }, "models/gemini-3-pro-preview"),
    (error: { status?: number }) => error.status === 400,
  );
  assert.equal((encodeInteractionsBody({ ...withThinking, reasoning: { mode: "level", level: "medium" } }, "models/gemini-3.1-pro-preview").generation_config as Record<string, unknown>).thinking_level, "medium");

  // reasoningDisplay alone sets summary visibility without forcing thinkingLevel or thinkingBudget.
  const displayOnlyInteractions = encodeInteractionsBody({ ...sampleRequest, reasoningDisplay: "omitted" }, "models/gemini-4-hydrogen").generation_config as Record<string, unknown>;
  assert.equal(displayOnlyInteractions.thinking_level, undefined);
  assert.equal(displayOnlyInteractions.thinking_summaries, "none");
  const displayOnlyCloud = cfg(encodeCloudCodeBody({ ...sampleRequest, reasoningDisplay: "omitted" }, "gemini-2.5-flash-lite", { projectId: "proj-1", antigravity: false }));
  assert.deepEqual(displayOnlyCloud, { includeThoughts: false });
});

test("Google Interactions decoder and collectInteractionsResult handle thought_summary, lazy deltas, and thought_signature", async () => {
  const sseChunks = [
    { event_type: "step.delta", index: 0, delta: { type: "thought_summary", content: { type: "text", text: "Plan " } } },
    { event_type: "content.delta", index: 0, delta: { type: "thought_summary", content: { type: "text", text: "step." } } },
    { event_type: "step.delta", index: 0, delta: { type: "thought_signature", signature: "sig-opaque" } },
    { event_type: "step.stop", index: 0 },
    { event_type: "step.start", index: 1, step: { type: "model_output" } },
    { event_type: "step.delta", index: 1, delta: { type: "text", text: "Result." } },
    { event_type: "step.stop", index: 1 },
    {
      event_type: "interaction.completed",
      interaction: { status: "completed", usage: { total_input_tokens: 12, total_output_tokens: 8, total_thought_tokens: 4 } },
    },
  ];
  const decoder = new InteractionsEventDecoder();
  const decoded = sseChunks.flatMap((chunk) => decoder.step({ event: null, data: "" }, chunk));
  assert.deepEqual(decoded, [
    { type: "thinking", text: "Plan " },
    { type: "thinking", text: "step." },
    { type: "text", text: "Result." },
    { type: "finish", finish: "stop", usage: { input: 12, output: 8, reasoning: 4 }, truncated: false },
  ]);

  const sseBody = sseChunks.map((chunk) => `event: ${chunk.event_type}\ndata: ${JSON.stringify(chunk)}\n\n`).join("");
  const state = new StreamState(DEFAULT_LIMITS, new WorkBudget(DEFAULT_LIMITS.maxWorkBytes));
  const body = Object.assign(Readable.from([Buffer.from(sseBody)]), { dump: async () => undefined });
  const collected = await collectInteractionsResult(
    { statusCode: 200, headers: { "content-type": "text/event-stream" }, body } as never,
    state,
  );
  state.release();
  assert.deepEqual(collected, {
    blocks: [
      { type: "thinking", text: "Plan step." },
      { type: "text", text: "Result." },
    ],
    finish: "stop",
    truncated: false,
    usage: { input: 12, output: 8, reasoning: 4 },
  });
});
