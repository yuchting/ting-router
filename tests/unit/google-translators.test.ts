import assert from "node:assert/strict";
import { test } from "node:test";
import { CloudCodeEventDecoder, decodeCloudCodeResult, encodeCloudCodeBody } from "../../server/inference/google-cloudcode.ts";
import { encodeInteractionsBody, InteractionsEventDecoder } from "../../server/inference/google-interactions.ts";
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
