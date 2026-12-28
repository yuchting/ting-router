import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import type { Protocol } from "../../shared/provider-types.ts";
import { anthropicMessages } from "../../server/inference/anthropic-messages.ts";
import { encodeCloudCodeBody } from "../../server/inference/google-cloudcode.ts";
import { encodeInteractionsBody } from "../../server/inference/google-interactions.ts";
import { openaiResponses } from "../../server/inference/openai-responses.ts";
import { JsonWork, WorkBudget } from "../../server/inference/budget.ts";
import { DEFAULT_LIMITS } from "../../server/inference/gateway.ts";
import { providerBase, PROVIDER_KEY } from "../support/inference.ts";
import { chatChunk, data, json, named, sse, TOOL_ANSWER } from "../support/fake-upstream.ts";
import { minimal, PROTOCOLS, startInference, type InferenceSetup } from "../support/inference.ts";

let setup: InferenceSetup;
let openai: OpenAI;
let anthropic: Anthropic;
before(async () => {
  setup = await startInference();
  openai = new OpenAI({ apiKey: setup.secret, baseURL: `${setup.ting.origin}/v1`, maxRetries: 0 });
  anthropic = new Anthropic({ apiKey: setup.secret, baseURL: setup.ting.origin, maxRetries: 0 });
});
after(() => setup.stop());

const SCHEMA = { type: "object" as const, properties: { city: { type: "string" } }, required: ["city"] };
const ARGS = '{"city":"Paris"}';
const DESCRIPTION = "Current weather";

/** The same conversation in every client protocol: system, user, assistant with a tool call, tool result, user. */
const chatRequest = {
  messages: [
    { role: "system", content: "Be brief." }, { role: "user", content: "Weather in Paris?" },
    { role: "assistant", content: "Checking.", tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: ARGS } }] },
    { role: "tool", tool_call_id: "call_1", content: "18C" }, { role: "user", content: "And Rome?" },
  ] as OpenAI.ChatCompletionMessageParam[],
  tools: [{ type: "function", function: { name: "get_weather", description: DESCRIPTION, parameters: SCHEMA } }] as OpenAI.ChatCompletionTool[],
  tool_choice: "required" as const, parallel_tool_calls: false, max_tokens: 64, temperature: 0.5, top_p: 0.9,
};
const responsesRequest = {
  instructions: "Be brief.",
  input: [
    { role: "user", content: "Weather in Paris?" }, { role: "assistant", content: "Checking." },
    { type: "function_call", call_id: "call_1", name: "get_weather", arguments: ARGS }, { type: "function_call_output", call_id: "call_1", output: "18C" }, { role: "user", content: [{ type: "input_text", text: "And Rome?" }] },
  ] as OpenAI.Responses.ResponseInput,
  tools: [{ type: "function", name: "get_weather", description: DESCRIPTION, parameters: SCHEMA, strict: false }] as OpenAI.Responses.Tool[],
  tool_choice: "required" as const, parallel_tool_calls: false, max_output_tokens: 64, temperature: 0.5, top_p: 0.9,
};
const messagesRequest = {
  system: "Be brief.",
  messages: [
    { role: "user", content: "Weather in Paris?" }, { role: "assistant", content: [{ type: "text", text: "Checking." }, { type: "tool_use", id: "call_1", name: "get_weather", input: { city: "Paris" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "18C" }, { type: "text", text: "And Rome?" }] },
  ] as Anthropic.MessageParam[],
  tools: [{ name: "get_weather", description: DESCRIPTION, input_schema: SCHEMA }] as Anthropic.Tool[],
  tool_choice: { type: "any" as const, disable_parallel_tool_use: true }, max_tokens: 64,
};

interface Answer {
  text: string;
  tools: { id: string; name: string; args: unknown }[];
  finish: string | null | undefined;
  usage: unknown;
}

async function viaChat(model: string, stream: boolean): Promise<Answer> {
  const completion = stream
    ? await openai.chat.completions.stream({ ...chatRequest, model, stream_options: { include_usage: true } }).finalChatCompletion()
    : await openai.chat.completions.create({ ...chatRequest, model });
  assert.equal(completion.model, model);
  const { message, finish_reason } = completion.choices[0]!;
  return {
    text: message.content ?? "",
    tools: (message.tool_calls ?? []).map((call) => (call.type === "function" ? { id: call.id, name: call.function.name, args: JSON.parse(call.function.arguments) } : assert.fail())),
    finish: finish_reason,
    usage: [completion.usage?.prompt_tokens, completion.usage?.prompt_tokens_details?.cached_tokens, completion.usage?.completion_tokens, completion.usage?.total_tokens],
  };
}

async function viaResponses(model: string, stream: boolean): Promise<Answer> {
  const response = stream ? await openai.responses.stream({ ...responsesRequest, model }).finalResponse() : await openai.responses.create({ ...responsesRequest, model });
  assert.equal(response.model, model);
  return {
    text: response.output_text,
    tools: response.output.flatMap((item) => (item.type === "function_call" ? [{ id: item.call_id, name: item.name, args: JSON.parse(item.arguments) }] : [])),
    finish: response.status,
    usage: [response.usage?.input_tokens, response.usage?.input_tokens_details.cached_tokens, response.usage?.output_tokens, response.usage?.total_tokens],
  };
}

async function viaMessages(model: string, stream: boolean): Promise<Answer> {
  const message = stream ? await anthropic.messages.stream({ ...messagesRequest, model }).finalMessage() : await anthropic.messages.create({ ...messagesRequest, model });
  assert.equal(message.model, model);
  return {
    text: message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""),
    tools: message.content.flatMap((block) => (block.type === "tool_use" ? [{ id: block.id, name: block.name, args: block.input }] : [])),
    finish: message.stop_reason,
    usage: [message.usage.input_tokens, message.usage.cache_read_input_tokens, message.usage.output_tokens],
  };
}

const CLIENTS: Record<Protocol, { run: (model: string, stream: boolean) => Promise<Answer>; finish: string; usage: number[]; request: object }> = {
  "openai-chat": { run: viaChat, finish: "tool_calls", usage: [20, 5, 7, 27], request: chatRequest },
  "openai-responses": { run: viaResponses, finish: "completed", usage: [20, 5, 7, 27], request: responsesRequest },
  "anthropic-messages": { run: viaMessages, finish: "tool_use", usage: [15, 5, 7], request: messagesRequest },
};

/** What a provider must receive when the client used another protocol. */
const TRANSLATED: Record<Protocol, object> = {
  "openai-chat": {
    ...chatRequest, model: "real-model",
  },
  "anthropic-messages": {
    ...messagesRequest, model: "real-model", temperature: 0.5, top_p: 0.9, system: [{ type: "text", text: "Be brief.", cache_control: { type: "ephemeral" } }],
    messages: [
      { role: "user", content: [{ type: "text", text: "Weather in Paris?" }] },
      { role: "assistant", content: [{ type: "text", text: "Checking." }, { type: "tool_use", id: "call_1", name: "get_weather", input: { city: "Paris" }, cache_control: { type: "ephemeral" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "18C" }, { type: "text", text: "And Rome?" }] },
    ],
    tools: [{ name: "get_weather", description: DESCRIPTION, input_schema: SCHEMA, cache_control: { type: "ephemeral" } }],
  },
  "openai-responses": {
    model: "real-model", store: false,
    input: [
      { type: "message", role: "system", content: "Be brief." }, { type: "message", role: "user", content: "Weather in Paris?" }, { type: "message", role: "assistant", content: "Checking." },
      { type: "function_call", call_id: "call_1", name: "get_weather", arguments: ARGS }, { type: "function_call_output", call_id: "call_1", output: "18C" }, { type: "message", role: "user", content: "And Rome?" },
    ],
    tools: [{ type: "function", name: "get_weather", description: DESCRIPTION, parameters: SCHEMA, strict: false }],
    tool_choice: "required", parallel_tool_calls: false, max_output_tokens: 64, temperature: 0.5, top_p: 0.9,
  },
};

for (const client of PROTOCOLS) {
  for (const format of PROTOCOLS) {
    for (const stream of [false, true]) {
      test(`${client} client, ${format} provider, ${stream ? "stream" : "single response"}: text, tools, finish and usage`, async () => {
        const { run, finish, usage, request } = CLIENTS[client];
        setup.upstream.reply = stream ? sse(TOOL_ANSWER[format].events) : json(TOOL_ANSWER[format].body);
        assert.deepEqual(await run(`via-${format}`, stream), { text: "Looking up.", tools: [{ id: "call_2", name: "get_weather", args: { city: "Rome" } }], finish, usage });
        const { stream: sentStream, stream_options: streamOptions, ...sent } = setup.upstream.requests.at(-1)!.body;
        assert.equal(sentStream ?? false, stream);
        if (stream && format === "openai-chat") assert.deepEqual(streamOptions, { include_usage: true });
        if (client === format) {
          assert.deepEqual(sent, { ...request, model: "real-model" });
        } else {
          // Strictness is only stated where the client stated it.
          if (client === "openai-responses" && format !== "openai-chat") sent.tools.forEach((tool: any) => format === "anthropic-messages" && delete tool.strict);
          if (client === "openai-responses" && format === "openai-chat") sent.tools.forEach((tool: any) => delete tool.function.strict);
          // The current Anthropic SDK has no sampling parameters.
          const sampling = client === "anthropic-messages" ? { temperature: undefined, top_p: undefined } : {};
          assert.deepEqual(sent, JSON.parse(JSON.stringify({ ...TRANSLATED[format], ...sampling })));
        }
      });
    }
  }
}

const CROSS = PROTOCOLS.flatMap((client) => PROTOCOLS.filter((format) => format !== client).map((format) => [client, format] as const));
const refusal = async (response: Response) => {
  const { error } = (await response.json()) as { error: { message: string; code?: string; param?: string } };
  return { status: response.status, ...error };
};

test("features without an exact equivalent are refused by name in every cross-protocol pair", async () => {
  const chat = (message: object) => ({ messages: [message] });
  const unsupported: Record<Protocol, [string, object][]> = {
    "openai-chat": [
      ["n", { n: 2 }], ["seed", { seed: 1 }], ["response_format", { response_format: { type: "json_object" } }], ["logprobs", { logprobs: true }],
      ["store", { store: true }], ["metadata", { metadata: { a: "b" } }], ["user", { user: "u" }], ["frequency_penalty", { frequency_penalty: 1 }], ["web_search_options", { web_search_options: {} }], ["vendor_option", { vendor_option: 1 }],
      ["messages[0].content[0].type", chat({ role: "user", content: [{ type: "image_url", image_url: { url: "https://x" } }] })], ["messages[0].role", chat({ role: "function", name: "f", content: "x" })],
      ["messages[1].role", { messages: [{ role: "user", content: "a" }, { role: "system", content: "late" }] }], ["messages[0].name", chat({ role: "user", name: "n", content: "a" })],
      ["messages[0].audio", chat({ role: "assistant", content: "a", audio: { id: "aud_1" } })], ["tools[0].type", { tools: [{ type: "custom", custom: { name: "x" } }] }],
    ],
    "anthropic-messages": [
      ["top_k", { top_k: 5 }], ["metadata", { metadata: { user_id: "u" } }], ["output_config.format", { output_config: { format: { type: "json_schema" } } }], ["container", { container: "c" }],
      ["system[0].cache_control", { system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }] }], ["tools[0].type", { tools: [{ type: "web_search_20250305", name: "web_search" }] }],
      ["messages[0].content[0].type", chat({ role: "user", content: [{ type: "image", source: { type: "url", url: "https://x" } }] })],
      ["messages[0].content[0].is_error", chat({ role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "x", is_error: true }] })],
      ["messages[0].content[0].type", chat({ role: "user", content: [{ type: "thinking", thinking: "t", signature: "s" }] })],
      ["messages[0].content[1]", chat({ role: "user", content: [{ type: "text", text: "a" }, { type: "tool_result", tool_use_id: "a", content: "x" }] })],
    ],
    "openai-responses": [
      ["include", { include: ["reasoning.encrypted_content"] }], ["text.format.type", { text: { format: { type: "json_object" } } }], ["store", { store: true }], ["truncation", { truncation: "auto" }],
      ["previous_response_id", { previous_response_id: "r" }], ["tools[0].type", { tools: [{ type: "web_search" }] }], ["input[0].encrypted_content", { input: [{ type: "reasoning", id: "r", summary: [], encrypted_content: "opaque" }] }],
      ["input[0].content[0].type", { input: [{ role: "user", content: [{ type: "input_image", image_url: "https://x" }] }] }], ["max_tool_calls", { max_tool_calls: 1 }], ["metadata", { metadata: { a: "b" } }],
    ],
  };
  const before = setup.upstream.requests.length;
  for (const [client, format] of CROSS) {
    for (const [param, extra] of unsupported[client]) {
      const error = await refusal(await setup.post(client, minimal(client, format, extra)));
      const label = `${client} to ${format}: ${param}`;
      assert.equal(error.status, 400, label);
      assert.ok(error.message.includes(`"${param}"`), `${label}: ${error.message}`);
      if (client !== "anthropic-messages") assert.equal(error.param, param, label);
    }
  }
  assert.equal((await setup.post("anthropic-messages", minimal("anthropic-messages", "openai-chat"), { headers: { "anthropic-beta": "x" } })).status, 400);
  assert.equal((await setup.post("anthropic-messages", minimal("anthropic-messages", "openai-chat"), { search: "?beta=true" })).status, 400);
  assert.equal(setup.upstream.requests.length, before);
});

test("limits of one target protocol are reported for that target only", async () => {
  const status = async (client: Protocol, format: Protocol, extra: object) => {
    setup.upstream.reply = json(TOOL_ANSWER[format].body);
    return (await setup.post(client, minimal(client, format, extra))).status;
  };
  assert.equal(await status("openai-chat", "anthropic-messages", { temperature: 1.5 }), 400);
  assert.equal(await status("openai-chat", "openai-responses", { temperature: 1.5 }), 200);
  assert.equal(await status("openai-chat", "openai-responses", { stop: "END" }), 400);
  assert.equal(await status("openai-chat", "anthropic-messages", { stop: "END" }), 200);
  assert.deepEqual(setup.upstream.requests.at(-1)!.body.stop_sequences, ["END"]);
  assert.equal(setup.upstream.requests.at(-1)!.body.max_tokens, 8_192, "Anthropic requires a limit, so a documented default is sent");
  const call = (id: string, args: string) => ({ messages: [{ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "f", arguments: args } }] }] });
  assert.equal(await status("openai-chat", "anthropic-messages", call("a:b", "{}")), 400);
  assert.equal(await status("openai-chat", "anthropic-messages", call("a", "{broken")), 400);
  assert.equal(await status("openai-chat", "anthropic-messages", call("a", "[1]")), 400);
  assert.equal(await status("openai-chat", "anthropic-messages", call("a", "")), 200);
  assert.deepEqual(setup.upstream.requests.at(-1)!.body.messages[0].content[0].input, {});
});

test("older Anthropic clients can still send sampling parameters", async () => {
  setup.upstream.reply = json(TOOL_ANSWER["openai-chat"].body);
  assert.equal((await setup.post("anthropic-messages", minimal("anthropic-messages", "openai-chat", { temperature: 0.2, top_p: 0.7 }))).status, 200);
  const { temperature, top_p: topP } = setup.upstream.requests.at(-1)!.body;
  assert.deepEqual([temperature, topP], [0.2, 0.7]);
});

test("hidden thinking and unknown events of current providers do not break translation", async () => {
  const thinking = { type: "thinking", thinking: "", signature: "sig" };
  const body = TOOL_ANSWER["anthropic-messages"].body as { content: object[] };
  setup.upstream.reply = json({ ...body, content: [thinking, { type: "redacted_thinking", data: "x" }, ...body.content] });
  assert.equal((await viaChat("via-anthropic-messages", false)).text, "Looking up.");
  const [start, ...events] = TOOL_ANSWER["anthropic-messages"].events;
  setup.upstream.reply = sse([
    start!, named({ type: "vendor_notice" }), named({ type: "content_block_start", index: 9, content_block: thinking } as never),
    named({ type: "content_block_delta", index: 9, delta: { type: "thinking_delta", thinking: "" } } as never),
    named({ type: "content_block_delta", index: 9, delta: { type: "signature_delta", signature: "sig" } } as never), named({ type: "content_block_stop", index: 9 } as never), ...events,
  ]);
  assert.equal((await viaChat("via-anthropic-messages", true)).text, "Looking up.");
  const responses = TOOL_ANSWER["openai-responses"].events;
  setup.upstream.reply = sse([responses[0]!, named({ type: "response.vendor_notice" }), ...responses.slice(1)]);
  assert.equal((await viaMessages("via-openai-responses", true)).text, "Looking up.");
});

test("neutral values that SDKs echo back are accepted", async () => {
  setup.upstream.reply = json(TOOL_ANSWER["anthropic-messages"].body);
  const messages = [{ role: "user", content: "hi" }, { role: "assistant", content: "yo", refusal: null, annotations: [], tool_calls: undefined, audio: null }, { role: "user", content: "again" }];
  const extra = { n: 1, frequency_penalty: 0, presence_penalty: 0, logprobs: false, store: false, response_format: { type: "text" }, user: null, stop: null, tools: [] };
  assert.equal((await setup.post("openai-chat", minimal("openai-chat", "anthropic-messages", { ...extra, messages }))).status, 200);
});

test("finish reasons map in both directions", async () => {
  const chatBody = (finish: string) => ({ ...TOOL_ANSWER["openai-chat"].body, choices: [{ index: 0, finish_reason: finish, message: { role: "assistant", content: "x" } }] });
  const messageBody = (stop: string) => ({ ...TOOL_ANSWER["anthropic-messages"].body, content: [{ type: "text", text: "x" }], stop_reason: stop });
  const responseBody = (status: string, reason: string | null) => ({
    ...TOOL_ANSWER["openai-responses"].body, status, incomplete_details: reason && { reason },
    output: [{ id: "m", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "x", annotations: [] }] }],
  });
  const ask = async (client: Protocol, format: Protocol, body: object) => {
    setup.upstream.reply = json(body);
    const result = (await (await setup.post(client, minimal(client, format))).json()) as any;
    return result.choices?.[0].finish_reason ?? result.stop_reason ?? result.incomplete_details?.reason ?? result.status ?? result.error?.code;
  };
  for (const [finish, stop, response] of [["stop", "end_turn", "completed"], ["length", "max_tokens", "max_output_tokens"], ["content_filter", "refusal", "content_filter"]] as const) {
    assert.equal(await ask("anthropic-messages", "openai-chat", chatBody(finish)), stop);
    assert.equal(await ask("openai-responses", "openai-chat", chatBody(finish)), response);
    assert.equal(await ask("openai-chat", "anthropic-messages", messageBody(stop)), finish);
    assert.equal(await ask("openai-responses", "anthropic-messages", messageBody(stop)), response);
    const upstream = response === "completed" ? responseBody("completed", null) : responseBody("incomplete", response);
    assert.equal(await ask("openai-chat", "openai-responses", upstream), finish);
    assert.equal(await ask("anthropic-messages", "openai-responses", upstream), stop);
  }
  assert.equal(await ask("openai-chat", "anthropic-messages", messageBody("stop_sequence")), "stop");
  assert.equal(await ask("openai-chat", "anthropic-messages", messageBody("pause_turn")), "unsupported_provider_output");
  assert.equal(await ask("openai-chat", "openai-responses", { ...responseBody("failed", null), error: { code: "server_error", message: "x" } }), "server_error");
});

test("provider output that the client protocol cannot carry is an error, not a gap", async () => {
  const cases: [Protocol, object, string[]][] = [
    ["openai-chat", { ...TOOL_ANSWER["openai-chat"].body, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "x", audio: { id: "aud_1" } } }] }, [chatChunk({ audio: { id: "aud_1" } })]],
    ["openai-chat", { ...TOOL_ANSWER["openai-chat"].body, choices: [] }, [chatChunk({}, null, { choices: [{ index: 1, delta: { content: "x" }, finish_reason: null }] })]],
    ["anthropic-messages", { ...TOOL_ANSWER["anthropic-messages"].body, content: [{ type: "server_tool_use", id: "s", name: "web_search", input: {} }] }, [named({ type: "content_block_start", index: 0, content_block: { type: "server_tool_use", id: "s", name: "web_search", input: {} } } as never)]],
    ["openai-responses", { ...TOOL_ANSWER["openai-responses"].body, output: [{ type: "web_search_call", id: "w", status: "completed" }] }, [named({ type: "response.output_item.added", output_index: 0, item: { type: "web_search_call", id: "w" } } as never)]],
  ];
  for (const [format, body, events] of cases) {
    for (const client of PROTOCOLS.filter((protocol) => protocol !== format)) {
      setup.upstream.reply = json(body);
      const single = await refusal(await setup.post(client, minimal(client, format)));
      assert.equal(single.status, 502, `${client} via ${format}`);
      assert.match(single.message, /cannot be expressed/);
      setup.upstream.reply = sse(events);
      const streamed = await refusal(await setup.post(client, minimal(client, format, { stream: true })));
      assert.equal(streamed.status, 502, `${client} via ${format} stream`);
      assert.match(streamed.message, /cannot be expressed/);
    }
  }
});

test("readable thinking and reasoning translate bidirectionally across all cross-protocol pairs", async () => {
  const upstreamBody: Record<Protocol, object> = {
    "anthropic-messages": {
      id: "msg_think", type: "message", role: "assistant", model: "deepseek-flash",
      content: [{ type: "thinking", thinking: "step 1", signature: "sig_1" }, { type: "text", text: "Hello!" }],
      stop_reason: "end_turn", stop_sequence: null,
      usage: { input_tokens: 31, output_tokens: 39, output_tokens_details: { thinking_tokens: 18 } },
    },
    "openai-chat": {
      id: "chatcmpl_think", object: "chat.completion", created: 1, model: "deepseek-flash",
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", reasoning_content: "step 1", content: "Hello!" } }],
      usage: { prompt_tokens: 31, completion_tokens: 39, total_tokens: 70, completion_tokens_details: { reasoning_tokens: 18 } },
    },
    "openai-responses": {
      id: "resp_think", object: "response", created_at: 1, model: "deepseek-flash", status: "completed", incomplete_details: null, error: null,
      output: [
        { id: "rs_1", type: "reasoning", status: "completed", summary: [{ type: "summary_text", text: "step 1" }] },
        { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello!", annotations: [] }] },
      ],
      usage: { input_tokens: 31, output_tokens: 39, total_tokens: 70, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 18 } },
    },
  };
  const upstreamEvents: Record<Protocol, string[]> = {
    "anthropic-messages": [
      named({ type: "message_start", message: { id: "msg_t", type: "message", role: "assistant", model: "deepseek-flash", content: [], stop_reason: null, usage: { input_tokens: 31, output_tokens: 0 } } } as never),
      named({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } } as never),
      named({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "step " } } as never),
      named({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "1" } } as never),
      named({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig_1" } } as never),
      named({ type: "content_block_stop", index: 0 } as never),
      named({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } as never),
      named({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hello!" } } as never),
      named({ type: "content_block_stop", index: 1 } as never),
      named({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 31, output_tokens: 39, output_tokens_details: { thinking_tokens: 18 } } } as never),
      named({ type: "message_stop" } as never),
    ],
    "openai-chat": [
      chatChunk({ role: "assistant", reasoning_content: "step " }),
      chatChunk({ reasoning: "1" }),
      chatChunk({ content: "Hello!" }),
      chatChunk({}, "stop", { usage: { prompt_tokens: 31, completion_tokens: 39, total_tokens: 70, completion_tokens_details: { reasoning_tokens: 18 } } }),
      data("[DONE]"),
    ],
    "openai-responses": [
      named({ type: "response.created", response: { id: "resp_t", status: "in_progress", output: [] } } as never),
      named({ type: "response.output_item.added", output_index: 0, item: { id: "rs_1", type: "reasoning", status: "in_progress", summary: [] } } as never),
      named({ type: "response.reasoning_summary_part.added", output_index: 0, summary_index: 0, part: { type: "summary_text", text: "" } } as never),
      named({ type: "response.reasoning_summary_text.delta", output_index: 0, summary_index: 0, delta: "step " } as never),
      named({ type: "response.reasoning_text.delta", output_index: 0, content_index: 0, delta: "1" } as never),
      named({ type: "response.output_item.done", output_index: 0, item: { id: "rs_1", type: "reasoning", status: "completed", summary: [{ type: "summary_text", text: "step " }], content: [{ type: "reasoning_text", text: "1" }] } } as never),
      named({ type: "response.output_item.added", output_index: 1, item: { id: "msg_1", type: "message", role: "assistant", status: "in_progress", content: [] } } as never),
      named({ type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "Hello!", logprobs: [] } as never),
      named({ type: "response.output_item.done", output_index: 1, item: { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello!", annotations: [] }] } } as never),
      named({ type: "response.completed", response: { id: "resp_t", status: "completed", output: [], usage: { input_tokens: 31, output_tokens: 39, total_tokens: 70, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 18 } } } } as never),
    ],
  };

  for (const [client, format] of CROSS) {
    for (const stream of [false, true]) {
      setup.upstream.reply = stream ? sse(upstreamEvents[format]) : json(upstreamBody[format]);
      const label = `${client} via ${format} (${stream ? "stream" : "single"})`;
      if (client === "openai-chat") {
        if (!stream) {
          const body = (await (await setup.post(client, minimal(client, format))).json()) as any;
          assert.equal(body.choices[0].message.reasoning_content, "step 1", label);
          assert.equal(body.choices[0].message.content, "Hello!", label);
          assert.equal(body.usage.completion_tokens_details.reasoning_tokens, 18, label);
        } else {
          const completion = await openai.chat.completions.stream({ model: `via-${format}`, messages: [{ role: "user", content: "hi" }], stream_options: { include_usage: true } }).finalChatCompletion();
          const raw = await (await setup.post(client, minimal(client, format, { stream: true, stream_options: { include_usage: true } }))).text();
          assert.equal(completion.choices[0]!.message.content, "Hello!", label);
          assert.match(raw, /"reasoning_content":"step "/, label);
          assert.match(raw, /"reasoning_tokens":18/, label);
        }
      } else if (client === "anthropic-messages") {
        const message = stream
          ? await anthropic.messages.stream({ model: `via-${format}`, max_tokens: 64, messages: [{ role: "user", content: "hi" }] }).finalMessage()
          : await anthropic.messages.create({ model: `via-${format}`, max_tokens: 64, messages: [{ role: "user", content: "hi" }] });
        const thinking = message.content.flatMap((block) => (block.type === "thinking" ? [block.thinking] : [])).join("");
        const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
        assert.equal(thinking, "step 1", label);
        assert.equal(text, "Hello!", label);
      } else {
        const reasoning = format === "anthropic-messages" ? { effort: "low" as const, summary: "auto" as const } : { summary: "auto" as const };
        const response = stream
          ? await openai.responses.stream({ model: `via-${format}`, input: "hi", reasoning }).finalResponse()
          : await openai.responses.create({ model: `via-${format}`, input: "hi", reasoning });
        const thinking = response.output.flatMap((item) => (item.type === "reasoning" ? item.summary.map((s) => s.text) : [])).join("");
        assert.equal(thinking, "step 1", label);
        assert.equal(response.output_text, "Hello!", label);
        assert.equal(response.usage?.output_tokens_details.reasoning_tokens, 18, label);
      }
    }
  }
});

test("reasoning configuration and multi-turn thinking history translate safely across protocols", async () => {
  setup.upstream.reply = json(TOOL_ANSWER["anthropic-messages"].body);
  // Explicit max_tokens too small for extended thinking (<= 1024) is refused instead of inflated.
  assert.equal((await setup.post("openai-chat", minimal("openai-chat", "anthropic-messages", { reasoning_effort: "low", max_tokens: 512 }))).status, 400);

  // Explicit max_tokens > 1024 is preserved verbatim; level budget shrinks to max_tokens - 1.
  assert.equal((await setup.post("openai-chat", minimal("openai-chat", "anthropic-messages", { reasoning_effort: "low", max_tokens: 1536 }))).status, 200);
  assert.deepEqual(setup.upstream.requests.at(-1)!.body.thinking, { type: "enabled", budget_tokens: 1535 });
  assert.equal(setup.upstream.requests.at(-1)!.body.max_tokens, 1536, "explicit max_tokens is never inflated");

  // Omitted max_tokens uses the default output limit, raised above budget_tokens when needed.
  assert.equal((await setup.post("openai-chat", minimal("openai-chat", "anthropic-messages", { reasoning_effort: "low" }))).status, 200);
  assert.deepEqual(setup.upstream.requests.at(-1)!.body.thinking, { type: "enabled", budget_tokens: 2048 });
  assert.equal(setup.upstream.requests.at(-1)!.body.max_tokens, 8192);

  assert.equal((await setup.post("openai-chat", minimal("openai-chat", "anthropic-messages", { reasoning_effort: "none" }))).status, 200);
  assert.deepEqual(setup.upstream.requests.at(-1)!.body.thinking, { type: "disabled" });

  assert.equal((await setup.post("openai-responses", minimal("openai-responses", "anthropic-messages", { reasoning: { effort: "low", summary: "auto" } }))).status, 200);
  assert.deepEqual(setup.upstream.requests.at(-1)!.body.thinking, { type: "enabled", budget_tokens: 2048, display: "summarized" });

  setup.upstream.reply = json(TOOL_ANSWER["openai-chat"].body);
  assert.equal((await setup.post("anthropic-messages", minimal("anthropic-messages", "openai-chat", { thinking: { type: "enabled", budget_tokens: 2048 } }))).status, 200);
  assert.equal(setup.upstream.requests.at(-1)!.body.reasoning_effort, "low");

  assert.equal((await setup.post("anthropic-messages", minimal("anthropic-messages", "openai-chat", { thinking: { type: "disabled" } }))).status, 200);
  assert.equal(setup.upstream.requests.at(-1)!.body.reasoning_effort, "none");

  assert.equal((await setup.post("anthropic-messages", minimal("anthropic-messages", "openai-chat", { thinking: { type: "adaptive" }, output_config: { effort: "high" } }))).status, 200);
  assert.equal(setup.upstream.requests.at(-1)!.body.reasoning_effort, "high");

  setup.upstream.reply = json(TOOL_ANSWER["openai-responses"].body);
  assert.equal((await setup.post("anthropic-messages", minimal("anthropic-messages", "openai-responses", { thinking: { type: "enabled", budget_tokens: 2048 } }))).status, 200);
  assert.deepEqual(setup.upstream.requests.at(-1)!.body.reasoning, { effort: "low", summary: "auto" });

  // Cross-provider thinking history is accepted and omitted outbound so unsigned foreign blocks never trigger 400.
  setup.upstream.reply = json(TOOL_ANSWER["anthropic-messages"].body);
  assert.equal((await setup.post("openai-chat", minimal("openai-chat", "anthropic-messages", {
    messages: [{ role: "user", content: "q1" }, { role: "assistant", reasoning_content: "old thought", content: "a1" }, { role: "user", content: "q2" }],
  }))).status, 200);
  assert.deepEqual(setup.upstream.requests.at(-1)!.body.messages, [
    { role: "user", content: [{ type: "text", text: "q1" }] },
    { role: "assistant", content: [{ type: "text", text: "a1", cache_control: { type: "ephemeral" } }] },
    { role: "user", content: [{ type: "text", text: "q2" }] },
  ]);

  setup.upstream.reply = json(TOOL_ANSWER["openai-chat"].body);
  assert.equal((await setup.post("anthropic-messages", minimal("anthropic-messages", "openai-chat", {
    messages: [{ role: "user", content: "q1" }, { role: "assistant", content: [{ type: "thinking", thinking: "old thought", signature: "sig" }, { type: "text", text: "a1" }] }, { role: "user", content: "q2" }],
  }))).status, 200);
  assert.deepEqual(setup.upstream.requests.at(-1)!.body.messages, [
    { role: "user", content: "q1" },
    { role: "assistant", content: "a1" },
    { role: "user", content: "q2" },
  ]);

  setup.upstream.reply = json(TOOL_ANSWER["openai-chat"].body);
  assert.equal((await setup.post("openai-responses", minimal("openai-responses", "openai-chat", {
    input: [{ role: "user", content: "q1" }, { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "old thought" }] }, { role: "assistant", content: "a1" }, { role: "user", content: "q2" }],
  }))).status, 200);
  assert.deepEqual(setup.upstream.requests.at(-1)!.body.messages, [
    { role: "user", content: "q1" },
    { role: "assistant", content: "a1" },
    { role: "user", content: "q2" },
  ]);
});

test("thinking display omitted is honored in JSON, SSE, and outbound Responses requests", async () => {
  setup.upstream.reply = json({
    id: "chatcmpl-omit",
    object: "chat.completion",
    created: 1,
    model: "real-model",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", reasoning_content: "secret thought", content: "Visible." } }],
    usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 },
  });
  for (const thinking of [
    { type: "enabled", budget_tokens: 2048, display: "omitted" },
    { type: "adaptive", display: "omitted" },
  ]) {
    const res = await setup.post("anthropic-messages", minimal("anthropic-messages", "openai-chat", { thinking }));
    assert.equal(res.status, 200);
    const body = (await res.json()) as { content: { type: string; text?: string }[] };
    assert.deepEqual(body.content.map((b) => b.type), ["text"]);
    assert.equal(body.content[0]!.text, "Visible.");
  }

  setup.upstream.reply = sse([
    chatChunk({ reasoning_content: "hidden stream thought" }),
    chatChunk({ content: "Streamed." }),
    chatChunk({}, "stop"),
    data("[DONE]"),
  ]);
  const streamText = await (await setup.post("anthropic-messages", minimal("anthropic-messages", "openai-chat", {
    stream: true,
    thinking: { type: "enabled", budget_tokens: 2048, display: "omitted" },
  }))).text();
  assert.doesNotMatch(streamText, /thinking_delta|hidden stream thought/);
  assert.match(streamText, /Streamed\./);

  setup.upstream.reply = json(TOOL_ANSWER["openai-responses"].body);
  assert.equal((await setup.post("anthropic-messages", minimal("anthropic-messages", "openai-responses", {
    thinking: { type: "adaptive", display: "omitted" },
    output_config: { effort: "high" },
  }))).status, 200);
  const omittedResponsesReq = setup.upstream.requests.at(-1)!.body.reasoning as Record<string, unknown>;
  assert.deepEqual(omittedResponsesReq, { effort: "high" });
  assert.equal("summary" in omittedResponsesReq, false, "Responses API does not accept summary: none");

  // Responses input refuses invalid summary: "none", while summary: null omits downstream reasoning.
  assert.equal((await setup.post("openai-responses", minimal("openai-responses", "openai-chat", {
    reasoning: { effort: "low", summary: "none" },
  }))).status, 400);
  setup.upstream.reply = json({
    id: "chatcmpl-omit-resp",
    object: "chat.completion",
    created: 1,
    model: "real-model",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", reasoning_content: "secret", content: "Answer." } }],
    usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 },
  });
  const nullSummaryRes = await setup.post("openai-responses", minimal("openai-responses", "openai-chat", {
    reasoning: { effort: "low", summary: null },
  }));
  assert.equal(nullSummaryRes.status, 200);
  const nullSummaryBody = (await nullSummaryRes.json()) as { output: { type: string }[] };
  assert.deepEqual(nullSummaryBody.output.map((item) => item.type), ["message"]);
});

test("Responses reasoning summaries are opt-in and summary: null preserves display omitted independently of effort", async () => {
  setup.upstream.reply = json({
    id: "chatcmpl-optin",
    object: "chat.completion",
    created: 1,
    model: "real-model",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", reasoning_content: "internal chain", content: "Answer." } }],
    usage: { prompt_tokens: 4, completion_tokens: 10, total_tokens: 14, completion_tokens_details: { reasoning_tokens: 6 } },
  });
  for (const extra of [{}, { reasoning: { effort: "low" } }]) {
    const res = await setup.post("openai-responses", minimal("openai-responses", "openai-chat", extra));
    assert.equal(res.status, 200);
    const body = (await res.json()) as { output: { type: string }[]; usage: { output_tokens_details: { reasoning_tokens: number } } };
    assert.deepEqual(body.output.map((item) => item.type), ["message"]);
    assert.equal(body.usage.output_tokens_details.reasoning_tokens, 6);
  }

  setup.upstream.reply = sse([
    chatChunk({ reasoning_content: "internal chain" }),
    chatChunk({ content: "Streamed answer." }),
    chatChunk({}, "stop", { usage: { prompt_tokens: 4, completion_tokens: 10, total_tokens: 14, completion_tokens_details: { reasoning_tokens: 6 } } }),
    data("[DONE]"),
  ]);
  for (const extra of [{ stream: true }, { stream: true, reasoning: { effort: "low" } }]) {
    const text = await (await setup.post("openai-responses", minimal("openai-responses", "openai-chat", extra))).text();
    assert.doesNotMatch(text, /reasoning_summary|internal chain/);
    assert.match(text, /Streamed answer\./);
    assert.match(text, /"reasoning_tokens":6/);
  }

  setup.upstream.reply = sse([
    chatChunk({ reasoning_content: "visible summary" }),
    chatChunk({ content: "Streamed answer." }),
    chatChunk({}, "stop", { usage: { prompt_tokens: 4, completion_tokens: 10, total_tokens: 14, completion_tokens_details: { reasoning_tokens: 6 } } }),
    data("[DONE]"),
  ]);
  const summaryText = await (await setup.post("openai-responses", minimal("openai-responses", "openai-chat", { stream: true, reasoning: { effort: "low", summary: "auto" } }))).text();
  assert.match(summaryText, /response\.reasoning_summary_text\.delta/);
  assert.match(summaryText, /visible summary/);

  // Explicit summary: null without effort keeps reasoning undefined and forwards display omitted to Google encoders.
  const decodedNullOnly = openaiResponses.decodeRequest({ input: "hi", reasoning: { summary: null } });
  assert.equal(decodedNullOnly.reasoning, undefined);
  assert.equal(decodedNullOnly.reasoningDisplay, "omitted");
  assert.deepEqual(encodeInteractionsBody(decodedNullOnly, "models/gemini-4-hydrogen").generation_config, { thinking_summaries: "none" });
  assert.deepEqual(
    (encodeCloudCodeBody(decodedNullOnly, "gemini-2.5-flash-lite", { projectId: "p", antigravity: false }).request as { generationConfig?: object }).generationConfig,
    { thinkingConfig: { includeThoughts: false } },
  );

  // Effort without summary sets reasoningDisplay: "omitted" so downstream thinking summaries stay off.
  const decodedEffortOnly = openaiResponses.decodeRequest({ input: "hi", reasoning: { effort: "low" } });
  assert.deepEqual(decodedEffortOnly.reasoning, { mode: "level", level: "low" });
  assert.equal(decodedEffortOnly.reasoningDisplay, "omitted");
  assert.deepEqual(encodeInteractionsBody(decodedEffortOnly, "models/gemini-4-hydrogen").generation_config, {
    thinking_level: "low",
    thinking_summaries: "none",
  });
  assert.deepEqual(
    (encodeCloudCodeBody(decodedEffortOnly, "gemini-3-flash-preview", { projectId: "p", antigravity: false }).request as { generationConfig?: object }).generationConfig,
    { thinkingConfig: { thinkingLevel: "LOW", includeThoughts: false } },
  );

  // Summary without effort sets reasoningDisplay: "summarized" without forcing thinking_level.
  const decodedSummaryOnly = openaiResponses.decodeRequest({ input: "hi", reasoning: { summary: "auto" } });
  assert.equal(decodedSummaryOnly.reasoning, undefined);
  assert.equal(decodedSummaryOnly.reasoningDisplay, "summarized");
  assert.deepEqual(encodeInteractionsBody(decodedSummaryOnly, "models/gemini-4-hydrogen").generation_config, { thinking_summaries: "auto" });
});

test("Responses SSE content_part.added and content_part.done with non-empty reasoning_text decode once", async () => {
  const reasoningAdded = named({ type: "response.output_item.added", output_index: 0, item: { id: "rs_1", type: "reasoning", status: "in_progress", summary: [], content: [] } } as never);
  const partAdded = named({ type: "response.content_part.added", output_index: 0, content_index: 0, part: { type: "reasoning_text", text: "step " } } as never);
  const partDelta = named({ type: "response.reasoning_text.delta", output_index: 0, content_index: 0, delta: "step 1" } as never);
  const textDone = named({ type: "response.reasoning_text.done", output_index: 0, content_index: 0, text: "step 1" } as never);
  const partDone = named({ type: "response.content_part.done", output_index: 0, content_index: 0, part: { type: "reasoning_text", text: "step 1" } } as never);
  const msgDone = named({ type: "response.output_item.done", output_index: 1, item: { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Answer.", annotations: [] }] } } as never);
  const completed = named({
    type: "response.completed",
    response: {
      status: "completed",
      output: [
        { id: "rs_1", type: "reasoning", status: "completed", summary: [], content: [{ type: "reasoning_text", text: "step 1" }] },
        { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Answer.", annotations: [] }] },
      ],
      usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
    },
  } as never);

  // Delta + reasoning_text.done + content_part.done emits reasoning_content exactly once.
  setup.upstream.reply = sse([reasoningAdded, partAdded, partDelta, textDone, partDone, msgDone, completed]);
  const completion1 = await openai.chat.completions.stream({ model: "via-openai-responses", messages: [{ role: "user", content: "hi" }] }).finalChatCompletion();
  assert.equal((completion1.choices[0]!.message as { reasoning_content?: string }).reasoning_content, "step 1");
  assert.equal(completion1.choices[0]!.message.content, "Answer.");

  // content_part.done-only snapshot (no deltas) emits reasoning_content once.
  setup.upstream.reply = sse([reasoningAdded, partDone, msgDone, completed]);
  const completion2 = await openai.chat.completions.stream({ model: "via-openai-responses", messages: [{ role: "user", content: "hi" }] }).finalChatCompletion();
  assert.equal((completion2.choices[0]!.message as { reasoning_content?: string }).reasoning_content, "step 1");

  // Contradicting content_part.done fails the stream cleanly.
  const badPartDone = named({ type: "response.content_part.done", output_index: 0, content_index: 0, part: { type: "reasoning_text", text: "different" } } as never);
  setup.upstream.reply = sse([reasoningAdded, partDelta, badPartDone, msgDone, completed]);
  const badText = await (await setup.post("openai-chat", minimal("openai-chat", "openai-responses", { stream: true }))).text();
  assert.match(badText, /"error"/);
});

test("Anthropic outbound thinking adapts for Claude 4.7+ and DeepSeek Messages", async () => {
  const created = setup.providers.create({
    name: "anthropic-model-variants",
    format: "anthropic-messages",
    baseUrl: providerBase(setup.upstream.origin, "anthropic-messages"),
    apiKey: PROVIDER_KEY,
  });
  try {
    setup.providers.setModels(created.id, [
      { upstreamModel: "claude-opus-4-7", alias: "opus-47" },
      { upstreamModel: "claude-fable-5-2", alias: "fable-52" },
      { upstreamModel: "deepseek-flash", alias: "ds-msg" },
    ]);
    setup.upstream.reply = json(TOOL_ANSWER["anthropic-messages"].body);

    // Claude 4.7+ uses adaptive + output_config.effort (preserving xhigh) and keeps explicit max_tokens.
    assert.equal((await setup.post("openai-chat", { model: "opus-47", max_completion_tokens: 512, reasoning_effort: "high", messages: [{ role: "user", content: "hi" }] })).status, 200);
    assert.equal(setup.upstream.requests.at(-1)!.body.max_tokens, 512);
    assert.deepEqual(setup.upstream.requests.at(-1)!.body.thinking, { type: "adaptive" });
    assert.deepEqual(setup.upstream.requests.at(-1)!.body.output_config, { effort: "high" });

    assert.equal((await setup.post("openai-chat", { model: "opus-47", max_completion_tokens: 512, reasoning_effort: "xhigh", messages: [{ role: "user", content: "hi" }] })).status, 200);
    assert.deepEqual(setup.upstream.requests.at(-1)!.body.output_config, { effort: "xhigh" });

    // Claude Fable 5.2 is adaptive-only and cannot disable thinking.
    assert.equal((await setup.post("openai-chat", { model: "fable-52", max_completion_tokens: 512, reasoning_effort: "high", messages: [{ role: "user", content: "hi" }] })).status, 200);
    assert.deepEqual(setup.upstream.requests.at(-1)!.body.thinking, { type: "adaptive" });
    assert.deepEqual(setup.upstream.requests.at(-1)!.body.output_config, { effort: "high" });
    assert.equal((await setup.post("openai-chat", { model: "fable-52", reasoning_effort: "none", messages: [{ role: "user", content: "hi" }] })).status, 400);

    // Fixed budget_tokens is rejected pre-outbound for adaptive-only Claude 4.7+ and Fable 5.2.
    const jsonWork = new JsonWork(DEFAULT_LIMITS, new WorkBudget(DEFAULT_LIMITS.maxWorkBytes), "request");
    for (const modelName of ["claude-opus-4-7", "claude-fable-5-2"]) {
      assert.throws(
        () => anthropicMessages.encodeRequest({ stream: false, system: [], turns: [{ role: "user", blocks: [{ type: "text", text: "hi" }] }], tools: [], reasoning: { mode: "budget", budgetTokens: 2048 } }, modelName, jsonWork),
        (error: { status?: number; message?: string }) => error.status === 400 && /budget_tokens/.test(error.message ?? ""),
      );
    }
    jsonWork.release();

    // DeepSeek Messages uses enabled + output_config.effort without budget_tokens and keeps explicit max_tokens.
    assert.equal((await setup.post("openai-chat", { model: "ds-msg", max_completion_tokens: 512, reasoning_effort: "low", messages: [{ role: "user", content: "hi" }] })).status, 200);
    assert.equal(setup.upstream.requests.at(-1)!.body.max_tokens, 512);
    assert.deepEqual(setup.upstream.requests.at(-1)!.body.thinking, { type: "enabled" });
    assert.deepEqual(setup.upstream.requests.at(-1)!.body.output_config, { effort: "low" });

    // Responses display-only summary without effort forwards display only on always-on adaptive Claude models.
    const fableSummaryRes = await setup.post("openai-responses", { model: "fable-52", input: "hi", reasoning: { summary: "auto" } });
    assert.equal(fableSummaryRes.status, 200);
    assert.deepEqual(setup.upstream.requests.at(-1)!.body.thinking, { type: "adaptive", display: "summarized" });
    assert.equal(setup.upstream.requests.at(-1)!.body.output_config, undefined);

    const fableNullRes = await setup.post("openai-responses", { model: "fable-52", input: "hi", reasoning: { summary: null } });
    assert.equal(fableNullRes.status, 200);
    assert.deepEqual(setup.upstream.requests.at(-1)!.body.thinking, { type: "adaptive", display: "omitted" });
    assert.equal(setup.upstream.requests.at(-1)!.body.output_config, undefined);

    // Off-by-default Claude, budget Claude, and DeepSeek Messages refuse display-only summary requests without effort,
    // and leave thinking unset for summary: null while downstream Responses suppresses summaries.
    for (const modelAlias of ["opus-47", "via-anthropic-messages", "ds-msg"]) {
      const summaryOnlyRes = await setup.post("openai-responses", { model: modelAlias, input: "hi", reasoning: { summary: "auto" } });
      assert.equal(summaryOnlyRes.status, 400, modelAlias);
      const summaryOnlyBody = (await summaryOnlyRes.json()) as { error: { param?: string } };
      assert.equal(summaryOnlyBody.error.param, "reasoning.summary", modelAlias);

      setup.upstream.reply = json({
        ...TOOL_ANSWER["anthropic-messages"].body,
        content: [{ type: "thinking", thinking: "hidden", signature: "sig" }, { type: "text", text: "Plain." }],
        stop_reason: "end_turn",
      });
      const nullOnlyRes = await setup.post("openai-responses", { model: modelAlias, input: "hi", reasoning: { summary: null } });
      assert.equal(nullOnlyRes.status, 200, modelAlias);
      assert.equal(setup.upstream.requests.at(-1)!.body.thinking, undefined, modelAlias);
      const nullOnlyBody = (await nullOnlyRes.json()) as { output: { type: string }[] };
      assert.deepEqual(nullOnlyBody.output.map((item) => item.type), ["message"], modelAlias);
    }
  } finally {
    setup.providers.remove(created.id);
  }
});

test("OpenAI Chat thinkingCompat echoes real reasoning_content and refuses missing history on tool turns without placeholders", async () => {
  const compatProvider = setup.providers.create({
    name: "deepseek-chat-compat",
    format: "openai-chat",
    baseUrl: providerBase(setup.upstream.origin, "openai-chat"),
    apiKey: PROVIDER_KEY,
    thinkingCompat: true,
  });
  try {
    setup.providers.setModels(compatProvider.id, [{ upstreamModel: "deepseek-flash", alias: "ds-chat" }]);
    setup.upstream.reply = json(TOOL_ANSWER["openai-chat"].body);

    const tools = [{ name: "get_weather", input_schema: SCHEMA }];
    const toolHistory = [
      { role: "user", content: "Check weather" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "calling tool", signature: "sig-ignored" },
          { type: "tool_use", id: "call_1", name: "get_weather", input: { city: "Paris" } },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "18C" }] },
    ];

    // Default (thinkingCompat: false) omits reasoning_content.
    assert.equal((await setup.post("anthropic-messages", { model: "via-openai-chat", max_tokens: 64, tools, thinking: { type: "enabled", budget_tokens: 2048 }, messages: toolHistory })).status, 200);
    assert.equal(setup.upstream.requests.at(-1)!.body.messages[1].reasoning_content, undefined);

    // Enabled (thinkingCompat: true) echoes real thinking text both when thinking is explicit and omitted (default-on mode).
    assert.equal((await setup.post("anthropic-messages", { model: "ds-chat", max_tokens: 64, tools, thinking: { type: "enabled", budget_tokens: 2048 }, messages: toolHistory })).status, 200);
    assert.equal(setup.upstream.requests.at(-1)!.body.messages[1].reasoning_content, "calling tool");

    assert.equal((await setup.post("anthropic-messages", { model: "ds-chat", max_tokens: 64, tools, messages: toolHistory })).status, 200);
    assert.equal(setup.upstream.requests.at(-1)!.body.messages[1].reasoning_content, "calling tool");

    // Non-tool assistant turn with real thinking in a tool-bearing request also echoes reasoning_content.
    const textWithThinking = [
      { role: "user", content: "Hi" },
      { role: "assistant", content: [{ type: "thinking", thinking: "plain reply thought", signature: "s" }, { type: "text", text: "Hello" }] },
      { role: "user", content: "More" },
    ];
    assert.equal((await setup.post("anthropic-messages", { model: "ds-chat", max_tokens: 64, tools, messages: textWithThinking })).status, 200);
    assert.equal(setup.upstream.requests.at(-1)!.body.messages[1].reasoning_content, "plain reply thought");

    // Missing thinking on tool_calls turn OR plain-text assistant turn when tools are present is refused (no fabricated " ").
    const toolWithoutThinking = [
      { role: "user", content: "Check weather" },
      { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "get_weather", input: { city: "Paris" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "18C" }] },
    ];
    const textOnlyHistory = [
      { role: "user", content: "Hi" },
      { role: "assistant", content: [{ type: "text", text: "Hello" }] },
      { role: "user", content: "More" },
    ];
    assert.equal((await setup.post("anthropic-messages", { model: "ds-chat", max_tokens: 64, tools, thinking: { type: "enabled", budget_tokens: 2048 }, messages: toolWithoutThinking })).status, 400);
    assert.equal((await setup.post("anthropic-messages", { model: "ds-chat", max_tokens: 64, tools, messages: toolWithoutThinking })).status, 400);
    assert.equal((await setup.post("anthropic-messages", { model: "ds-chat", max_tokens: 64, tools, messages: textOnlyHistory })).status, 400);

    // Explicitly disabled thinking with tools and missing history succeeds without reasoning_content.
    assert.equal((await setup.post("anthropic-messages", { model: "ds-chat", max_tokens: 64, tools, thinking: { type: "disabled" }, messages: toolWithoutThinking })).status, 200);
    assert.equal(setup.upstream.requests.at(-1)!.body.messages[1].reasoning_content, undefined);

    // Plain chat without tools and missing history succeeds without reasoning_content.
    assert.equal((await setup.post("anthropic-messages", { model: "ds-chat", max_tokens: 64, messages: textOnlyHistory })).status, 200);
    assert.equal(setup.upstream.requests.at(-1)!.body.messages[1].reasoning_content, undefined);
  } finally {
    setup.providers.remove(compatProvider.id);
  }
});

test("cross-protocol OpenAI to Anthropic attaches deterministic 5m cache_control while same-protocol and Custom Providers stay clean", async () => {
  setup.upstream.reply = json(TOOL_ANSWER["anthropic-messages"].body);
  const turn1 = {
    tools: [{ type: "function", function: { name: "f", parameters: SCHEMA } }],
    messages: [{ role: "system", content: "Sys." }, { role: "user", content: "u1" }],
  };
  const turn2 = {
    tools: turn1.tools,
    messages: [...turn1.messages, { role: "assistant", content: "a1" }, { role: "user", content: "u2" }],
  };
  assert.equal((await setup.post("openai-chat", minimal("openai-chat", "anthropic-messages", turn1))).status, 200);
  const req1 = setup.upstream.requests.at(-1)!;
  assert.deepEqual(req1.body.system, [{ type: "text", text: "Sys.", cache_control: { type: "ephemeral" } }]);
  assert.deepEqual(req1.body.tools[0].cache_control, { type: "ephemeral" });
  assert.equal(req1.body.messages[0].content[0].cache_control, undefined);
  assert.equal(req1.body.metadata, undefined);
  assert.equal(req1.headers["x-claude-code-session-id"], undefined);
  assert.equal(req1.headers["session_id"], undefined);

  assert.equal((await setup.post("openai-chat", minimal("openai-chat", "anthropic-messages", turn2))).status, 200);
  const req2 = setup.upstream.requests.at(-1)!;
  assert.deepEqual(req2.body.system, req1.body.system);
  assert.deepEqual(req2.body.tools, req1.body.tools);
  assert.deepEqual(req2.body.messages[0], req1.body.messages[0]);
  assert.deepEqual(req2.body.messages[1].content[0].cache_control, { type: "ephemeral" });
  assert.equal(req2.body.messages[2].content[0].cache_control, undefined);

  // Same-protocol Anthropic preserves client cache_control verbatim.
  const nativeBody = {
    system: [{ type: "text", text: "Sys.", cache_control: { type: "ephemeral", ttl: "1h" } }],
    messages: [{ role: "user", content: [{ type: "text", text: "u1" }] }],
  };
  assert.equal((await setup.post("anthropic-messages", minimal("anthropic-messages", "anthropic-messages", nativeBody))).status, 200);
  assert.deepEqual(setup.upstream.requests.at(-1)!.body.system, nativeBody.system);
  assert.equal(setup.upstream.requests.at(-1)!.body.metadata, undefined);
  assert.equal(setup.upstream.requests.at(-1)!.headers["x-claude-code-session-id"], undefined);
});

test("parallel tool calls, repeated tool metadata and late usage are assembled", async () => {
  const call = (index: number, id: string, args: string) => chatChunk({ tool_calls: [{ index, id, type: "function", function: { name: `tool_${index}`, arguments: args } }] });
  setup.upstream.reply = sse([
    call(0, "a", '{"x"'), call(0, "a", ":1}"), call(1, "b", ""), chatChunk({}, "stop", { usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } }), data("[DONE]"),
  ]);
  const message = await anthropic.messages.stream({ model: "via-openai-chat", max_tokens: 9, messages: [{ role: "user", content: "x" }] }).finalMessage();
  assert.deepEqual(message.content.map((block) => (block.type === "tool_use" ? [block.id, block.name, block.input] : null)), [["a", "tool_0", { x: 1 }], ["b", "tool_1", {}]]);
  assert.deepEqual([message.stop_reason, message.usage.input_tokens, message.usage.output_tokens], ["tool_use", 3, 4]);

  setup.upstream.reply = sse([call(0, "a", "{"), call(1, "b", "{}"), call(0, "a", "}")]);
  const text = await (await setup.post("anthropic-messages", minimal("anthropic-messages", "openai-chat", { stream: true }))).text();
  assert.match(text, /event: error/, "interleaved arguments cannot be expressed as ordered blocks");
});

test("arguments that a Responses provider sends only once are not lost", async () => {
  const item = { type: "function_call", id: "fc", call_id: "c", name: "f", arguments: '{"a":1}', status: "completed" };
  setup.upstream.reply = sse([
    named({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } } as never), named({ type: "response.output_item.done", output_index: 0, item } as never),
    named({ type: "response.completed", response: { status: "completed", output: [item], usage: null } } as never),
  ]);
  const completion = await openai.chat.completions.stream({ model: "via-openai-responses", messages: [{ role: "user", content: "x" }] }).finalChatCompletion();
  const [call] = completion.choices[0]!.message.tool_calls!;
  assert.equal(call!.type === "function" && call!.function.arguments, '{"a":1}');
  assert.equal(completion.usage ?? null, null, "unknown usage is not invented");
});

test("text that a Responses provider sends only once is not lost", async () => {
  const item = { type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "whole", annotations: [] }] };
  const added = named({ type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } } as never);
  const textDone = named({ type: "response.output_text.done", output_index: 0, content_index: 0, text: "whole" } as never);
  const itemDone = named({ type: "response.output_item.done", output_index: 0, item } as never);
  const end = named({ type: "response.completed", response: { status: "completed", output: [item], usage: null } } as never);
  for (const events of [[added, textDone, itemDone, end], [added, itemDone, end]]) {
    setup.upstream.reply = sse(events);
    const completion = await openai.chat.completions.stream({ model: "via-openai-responses", messages: [{ role: "user", content: "x" }] }).finalChatCompletion();
    assert.equal(completion.choices[0]!.message.content, "whole");
  }
});

test("a tool call cut off by the output limit is reported as the limit", async () => {
  const message = { role: "assistant", content: "Part.", tool_calls: [{ id: "a", type: "function", function: { name: "f", arguments: '{"x":' } }] };
  setup.upstream.reply = json({ ...TOOL_ANSWER["openai-chat"].body, choices: [{ index: 0, finish_reason: "length", message }] });
  const answer = await anthropic.messages.create({ model: "via-openai-chat", max_tokens: 9, messages: [{ role: "user", content: "x" }] });
  assert.deepEqual([answer.stop_reason, answer.content.map((block) => block.type), answer.usage.output_tokens], ["max_tokens", ["text"], 7]);
});

test("a permanent translation failure is not repeated by the SDK", async () => {
  setup.upstream.reply = json({ ...TOOL_ANSWER["openai-chat"].body, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "x", audio: { id: "aud_1" } } }] });
  const before = setup.upstream.requests.length;
  const retrying = new Anthropic({ apiKey: setup.secret, baseURL: setup.ting.origin });
  await assert.rejects(retrying.messages.create({ model: "via-openai-chat", max_tokens: 9, messages: [{ role: "user", content: "x" }] }), Anthropic.InternalServerError);
  assert.equal(setup.upstream.requests.length, before + 1, "each repetition would be billed");
});

test("ordinary double values are accepted as numbers", async () => {
  setup.upstream.reply = json(TOOL_ANSWER["anthropic-messages"].body);
  assert.equal((await setup.post("openai-chat", minimal("openai-chat", "anthropic-messages", { temperature: 0.1 + 0.2, top_p: 0.7000000000000001 }))).status, 200);
  assert.equal(setup.upstream.requests.at(-1)!.body.temperature, 0.1 + 0.2);
});

test("unknown usage stays unknown in every client protocol", async () => {
  setup.upstream.reply = json({ ...TOOL_ANSWER["openai-chat"].body, usage: undefined });
  const message = (await (await setup.post("anthropic-messages", minimal("anthropic-messages", "openai-chat"))).json()) as any;
  assert.deepEqual([message.usage.input_tokens, message.usage.output_tokens], [null, null]);
  const response = (await (await setup.post("openai-responses", minimal("openai-responses", "openai-chat"))).json()) as any;
  assert.equal(response.usage, null);
});

test("SDK clients see typed errors before and during a stream", async () => {
  setup.upstream.reply = json({ error: { message: "slow", type: "rate_limit_error" } }, 429);
  await assert.rejects(anthropic.messages.create({ model: "via-openai-chat", max_tokens: 1, messages: [{ role: "user", content: "x" }] }), Anthropic.RateLimitError);
  await assert.rejects(openai.chat.completions.create({ model: "via-anthropic-messages", messages: [{ role: "user", content: "x" }] }), OpenAI.RateLimitError);
  await assert.rejects(openai.chat.completions.create({ model: "missing", messages: [] }), OpenAI.NotFoundError);
  await assert.rejects(new Anthropic({ apiKey: "tr_wrong", baseURL: setup.ting.origin, maxRetries: 0 }).models.list(), Anthropic.AuthenticationError);
  for (const [format, events] of [["openai-chat", [chatChunk({ content: "a" })] as string[]], ["anthropic-messages", TOOL_ANSWER["anthropic-messages"].events.slice(0, 5)]] as const) {
    setup.upstream.reply = sse(events);
    await assert.rejects(openai.chat.completions.stream({ model: `via-${format}`, messages: [{ role: "user", content: "x" }] }).finalChatCompletion(), OpenAI.APIError);
    await assert.rejects(openai.responses.stream({ model: `via-${format}`, input: "x" }).finalResponse(), OpenAI.APIError);
    await assert.rejects(anthropic.messages.stream({ model: `via-${format}`, max_tokens: 1, messages: [{ role: "user", content: "x" }] }).finalMessage(), Anthropic.APIError);
  }
  const ids = [];
  for await (const model of await anthropic.models.list({ limit: 1 })) ids.push(model.id);
  assert.equal(ids.length, 3);
  assert.equal((await openai.models.list()).data.length, 3);
});
