// What a Combo refuses before it pins a session or contacts anybody.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import type { ModifierRule } from "../../server/modifier-rules.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { keyOf, markRule, startCombo, type ComboSetup } from "../support/combo.ts";
import { json, TOOL_ANSWER } from "../support/fake-upstream.ts";
import { minimal, PROTOCOLS } from "../support/inference.ts";

let setup: ComboSetup;
afterEach(() => setup?.stop());

const [CHAT, RESPONSES, MESSAGES] = PROTOCOLS as [Protocol, Protocol, Protocol];
const SESSION = { "x-ting-session-id": "s" };
const bindings = () => Number(setup.ting.db.prepare("SELECT count(*) n FROM session_bindings").get()?.n);
const answerAll = () => {
  for (const name of ["a", "b", "c"]) setup.replies[name] = (res, request) => json(TOOL_ANSWER[request.url.endsWith("/messages") ? MESSAGES : request.url.endsWith("/responses") ? RESPONSES : CHAT].body)(res, request);
};
const problem = async (response: Response) => {
  const { error } = (await response.json()) as any;
  return { status: response.status, code: error.code ?? error.type, param: error.param, message: String(error.message) };
};

const input = (...items: object[]) => ({ input: [{ role: "user", content: "hi" }, ...items] });
const chat = (...messages: object[]) => ({ messages: [{ role: "user", content: "hi" }, ...messages] });
const blocks = (role: string, ...content: object[]) => ({ messages: [{ role: "user", content: "hi" }, { role, content }] });
const tools = (...list: object[]) => ({ tools: list });

/** Positions as the pinned SDK types define them, with the field that is reported. */
const ACCOUNT_BOUND: [Protocol, object, string][] = [
  [RESPONSES, input({ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque", content: [{ type: "input_file", file_id: "file_1" }] }), "input[1].content[0].file_id"],
  [RESPONSES, input({ type: "reasoning", id: "rs_1", summary: [] }), "input[1].id"],
  [RESPONSES, input({ type: "compaction", encrypted_content: "opaque" }), "input[1].encrypted_content"],
  [RESPONSES, input({ type: "vendor_item", encrypted_content: "opaque" }), "input[1].encrypted_content"],
  [RESPONSES, input({ type: "mcp_approval_request", id: "mcpr_1", name: "f", arguments: "{}", server_label: "s" }), "input[1].id"],
  [RESPONSES, input({ type: "mcp_approval_response", approval_request_id: "mcpr_1", approve: true }), "input[1].approval_request_id"],
  [RESPONSES, input({ type: "mcp_call", id: "mcp_1", name: "f", arguments: "{}", server_label: "s", approval_request_id: "mcpr_1" }), "input[1].approval_request_id"],
  [RESPONSES, input({ type: "program", id: "p", call_id: "c", code: "x", fingerprint: "opaque" }), "input[1].fingerprint"],
  [RESPONSES, input({ id: "msg_1" }), "input[1].id"],
  [RESPONSES, input({ type: "image_generation_call", id: "ig_1" }), "input[1].id"],
  [RESPONSES, input({ role: "user", content: [{ type: "input_file", file_id: "file_1" }] }), "input[1].content[0].file_id"],
  [RESPONSES, input({ role: "user", content: [{ type: "input_audio", file_id: "file_1" }] }), "input[1].content[0].file_id"],
  [RESPONSES, input({ type: "message", role: "assistant", content: [{ type: "output_text", text: "x", annotations: [{ type: "container_file_citation", container_id: "cntr_1", file_id: "cfile_1" }] }] }), "input[1].content[0].annotations[0].file_id"],
  [RESPONSES, input({ type: "computer_call_output", call_id: "c", output: { type: "computer_screenshot", file_id: "file_1" } }), "input[1].output.file_id"],
  [RESPONSES, input({ type: "computer_call_output", call_id: "c", output: { type: "computer_screenshot", image_url: "data:x" }, acknowledged_safety_checks: [{ id: "cu_sc_1" }] }), "input[1].acknowledged_safety_checks[0].id"],
  [RESPONSES, input({ type: "function_call_output", call_id: "c", output: [{ type: "input_text", text: "x" }, { type: "input_image", file_id: "file_1" }] }), "input[1].output[1].file_id"],
  [RESPONSES, input({ type: "custom_tool_call_output", call_id: "c", output: [{ type: "input_audio", file_id: "file_1" }] }), "input[1].output[0].file_id"],
  [RESPONSES, input({ type: "file_search_call", id: "fs", queries: [], status: "completed", results: [{ file_id: "file_1" }] }), "input[1].results[0].file_id"],
  [RESPONSES, input({ type: "code_interpreter_call", id: "ci", container_id: "cntr_1", code: "", outputs: [], status: "completed" }), "input[1].container_id"],
  [RESPONSES, input({ type: "shell_call", call_id: "c", environment: { type: "container_reference", container_id: "cntr_1" } }), "input[1].environment.container_id"],
  [RESPONSES, input({ type: "video_read_call", id: "v", call_id: "c", file_id: "file_1" }), "input[1].file_id"],
  [RESPONSES, input({ type: "additional_tools", role: "developer", tools: [{ type: "file_search", vector_store_ids: ["vs_1"] }] }), "input[1].tools[0].vector_store_ids"],
  [RESPONSES, input({ type: "configuration_update", tools: { add: [{ definition: { type: "code_interpreter", container: "cntr_1" } }] } }), "input[1].tools.add[0].definition.container"],
  [RESPONSES, tools({ type: "file_search", vector_store_ids: ["vs_1"] }), "tools[0].vector_store_ids"],
  [RESPONSES, tools({ type: "code_interpreter", container: "cntr_1" }), "tools[0].container"],
  [RESPONSES, tools({ type: "code_interpreter", container: { type: "auto", file_ids: ["file_1"] } }), "tools[0].container.file_ids"],
  [RESPONSES, tools({ type: "shell", environment: { type: "container_auto", skills: [{ type: "skill_reference", skill_id: "sk_1" }] } }), "tools[0].environment.skills[0].skill_id"],
  [RESPONSES, tools({ type: "image_generation", input_image_mask: { file_id: "file_1" } }), "tools[0].input_image_mask.file_id"],
  [RESPONSES, tools({ type: "mcp", server_label: "s", tunnel_id: "t_1" }), "tools[0].tunnel_id"],
  [RESPONSES, { prompt_cache_options: { comparison_response_id: "resp_1" } }, "prompt_cache_options.comparison_response_id"],
  [CHAT, chat({ role: "user", content: [{ type: "file", file: { file_id: "file_1" } }] }), "messages[1].content[0].file.file_id"],
  [CHAT, chat({ role: "assistant", audio: { id: "audio_1" } }), "messages[1].audio.id"],
  [CHAT, { modalities: ["text", "audio"], audio: { format: "wav", voice: { id: "voice_1" } } }, "audio.voice.id"],
  // Thinking is decided about for each provider, but only in a turn of the assistant, and only its own field.
  [MESSAGES, blocks("user", { type: "thinking", thinking: "", signature: "opaque" }), "messages[1].content[0].signature"],
  [MESSAGES, blocks("user", { type: "redacted_thinking", data: "opaque" }), "messages[1].content[0].data"],
  [MESSAGES, blocks("assistant", { type: "thinking", thinking: "", signature: "opaque", file_id: "file_1" }), "messages[1].content[0].file_id"],
  [MESSAGES, blocks("assistant", { type: "redacted_thinking", data: "opaque", encrypted_content: "opaque" }), "messages[1].content[0].encrypted_content"],
  [MESSAGES, blocks("assistant", { type: "vendor_result", content: [{ type: "thinking", thinking: "", signature: "opaque" }] }), "messages[1].content[0].content[0].signature"],
  [MESSAGES, blocks("assistant", { type: "compaction", content: "x", signature: "opaque" }), "messages[1].content[0].signature"],
  [MESSAGES, blocks("assistant", { type: "text", text: "x", citations: [{ type: "web_search_result_location", encrypted_index: "opaque" }] }), "messages[1].content[0].citations[0].encrypted_index"],
  [MESSAGES, blocks("assistant", { type: "web_search_tool_result", tool_use_id: "t", content: [{ type: "web_search_result", encrypted_content: "opaque" }] }), "messages[1].content[0].content[0].encrypted_content"],
  [MESSAGES, blocks("assistant", { type: "code_execution_tool_result", tool_use_id: "t", content: { type: "code_execution_result", content: [{ type: "code_execution_output", file_id: "file_1" }] } }), "messages[1].content[0].content.content[0].file_id"],
  [MESSAGES, blocks("user", { type: "document", source: { type: "file", file_id: "file_1" } }), "messages[1].content[0].source.file_id"],
  [MESSAGES, blocks("user", { type: "document", source: { type: "content", content: [{ type: "image", source: { type: "file", file_id: "file_1" } }] } }), "messages[1].content[0].source.content[0].source.file_id"],
  [MESSAGES, blocks("user", { type: "tool_result", tool_use_id: "t", content: [{ type: "image", source: { type: "file", file_id: "file_1" } }] }), "messages[1].content[0].content[0].source.file_id"],
  [MESSAGES, blocks("user", { type: "container_upload", file_id: "file_1" }), "messages[1].content[0].file_id"],
  [MESSAGES, { container: "container_1" }, "container"],
  [MESSAGES, { container: { id: "container_1" } }, "container.id"],
  [MESSAGES, { container: { skills: [{ type: "anthropic", skill_id: "pdf" }, { type: "custom", skill_id: "skill_1" }] } }, "container.skills[1].skill_id"],
  [MESSAGES, { thread: { type: "continue", previous_message_id: "msg_1" } }, "thread.previous_message_id"],
  [MESSAGES, { diagnostics: { previous_message_id: "msg_1" } }, "diagnostics.previous_message_id"],
];

test("state of a provider account is refused by every Combo, even with one provider, before a session or a call", async () => {
  for (const providers of [1, 2]) {
    for (const protocol of PROTOCOLS) {
      setup = await startCombo(Array.from({ length: providers }, () => protocol));
      answerAll();
      for (const [client, extra, param] of ACCOUNT_BOUND.filter(([client]) => client === protocol)) {
        const error = await problem(await setup.ask(client, extra, { headers: SESSION }));
        assert.equal(error.status, 400, param);
        assert.match(error.message, new RegExp(`"${param.replace(/[.[\]]/g, "\\$&")}".*direct model`), param);
        if (client !== MESSAGES) assert.deepEqual([error.code, error.param], ["account_bound_input", param]);
      }
      assert.deepEqual([setup.tried(), bindings()], [[], 0]);
      await setup.stop();
    }
  }
  setup = undefined as never;
});

test("tool arguments, schemas, prose and self-contained media are never taken for account state", async () => {
  const ids = { file_id: "file_1", encrypted_content: "x", signature: "x", container: "c", vector_store_ids: ["v"], approval_request_id: "a", container_id: "c" };
  const text = JSON.stringify(ids);
  const schema = { type: "object", properties: ids, ...ids };
  const accepted: Record<string, object[]> = {
    [CHAT]: [
      { ...chat({ role: "assistant", content: text, tool_calls: [{ id: "c", type: "function", function: { name: "f", arguments: text } }] }, { role: "tool", tool_call_id: "c", content: text }), tools: [{ type: "function", function: { name: "f", parameters: schema } }] },
      { audio: { format: "wav", voice: "alloy" }, vendor: ids },
    ],
    [RESPONSES]: [
      { ...input({ type: "function_call", id: "fc_1", call_id: "c", name: "f", arguments: text }, { type: "function_call_output", call_id: "c", output: text }, { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] }), tools: [{ type: "function", name: "f", parameters: schema }] },
      input({ type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "readable" }] }, { type: "image_generation_call", id: "ig", result: "AA==", status: "completed" }),
      input({ type: "computer_call_output", call_id: "c", output: { type: "computer_screenshot", image_url: "data:image/png;base64,AA==" } }),
      { include: ["reasoning.encrypted_content"], tools: [{ type: "code_interpreter", container: { type: "auto" } }], metadata: { file_id: "x" } },
    ],
    [MESSAGES]: [
      { ...blocks("assistant", { type: "text", text }, { type: "tool_use", id: "t", name: "f", input: { ...ids, content: [ids], source: ids } }), tools: [{ name: "f", input_schema: schema }] },
      blocks("user", { type: "tool_result", tool_use_id: "t", content: text }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } }),
      { ...blocks("assistant", { type: "text", text }), container: { skills: [{ type: "anthropic", skill_id: "pdf" }] }, diagnostics: { previous_message_id: null }, metadata: { user_id: "u" } },
    ],
  };
  for (const protocol of PROTOCOLS) {
    setup = await startCombo([protocol, protocol]);
    answerAll();
    for (const extra of accepted[protocol]!) {
      const response = await setup.ask(protocol, extra);
      assert.equal(response.status, 200, await response.clone().text());
      assert.deepEqual(setup.upstream.requests.at(-1)!.body, { ...minimal(protocol), ...extra, model: "real-a" }, "native content arrives unchanged");
    }
    await setup.stop();
  }
  setup = undefined as never;
});

test("without a session the opaque part of an answer never returns, whatever changed at the provider, while readable history does", async () => {
  setup = await startCombo([MESSAGES, MESSAGES, CHAT]);
  const signed = { type: "thinking", thinking: "", signature: "opaque-of-b" };
  setup.replies.a = json({ error: { type: "overloaded_error", message: "x" } }, 529);
  setup.replies.b = json({ ...TOOL_ANSWER[MESSAGES].body, content: [signed, { type: "text", text: "Hello" }], stop_reason: "end_turn" });
  setup.replies.moved = setup.replies.b;
  const anthropic = new Anthropic({ apiKey: setup.secret, baseURL: setup.ting.origin, maxRetries: 0 });
  const user = (content: string) => ({ role: "user" as const, content });
  const first = await anthropic.messages.create({ model: "best", max_tokens: 9, messages: [user("hi")] });
  assert.equal((first.content[0] as any).signature, "opaque-of-b");
  const follow = (content: any) => anthropic.messages.create({ model: "best", max_tokens: 9, messages: [user("hi"), { role: "assistant", content }, user("more")] });
  const id = setup.providerId("b");
  const changes = [
    () => undefined,
    () => setup.providers.update(id, { apiKey: "sk-synthetic-replacement-key" }),
    () => setup.providers.update(id, { headers: [{ name: "x-feature", mode: "override", value: "1" }] }),
    () => setup.providers.update(id, { baseUrl: `${setup.upstream.origin}/moved` }),
    () => setup.combos.update(setup.combo.id, { candidates: [setup.modelId("b")] }),
  ];
  for (const change of changes) {
    change();
    setup.reset();
    await follow(first.content);
    assert.ok(setup.tried().length > 0);
    for (const { body } of setup.upstream.requests) assert.deepEqual(body.messages[1].content, [{ type: "text", text: "Hello" }]);
  }
  // The direct model keeps its contract: the block goes to the provider unchanged.
  setup.providers.update(id, { baseUrl: `${setup.upstream.origin}/b` });
  await anthropic.messages.create({ model: "direct-b", max_tokens: 9, messages: [user("hi"), { role: "assistant", content: first.content }, user("more")] });
  assert.deepEqual(setup.upstream.requests.at(-1)!.body.messages[1].content[0], signed);
  // Without it, the same conversation continues, native and translated.
  setup.combos.update(setup.combo.id, { candidates: ["a", "c"].map(setup.modelId) });
  setup.replies.c = json(TOOL_ANSWER[CHAT].body);
  setup.reset();
  await follow(first.content.filter(({ type }) => type === "text"));
  assert.deepEqual(setup.tried(), ["a", "c"]);
  assert.equal(JSON.stringify(setup.upstream.requests[1]).includes(keyOf("a")), false);
});

test("after a cross-protocol fallback emits unsigned thinking, a recovered native Anthropic candidate receives history without it", async () => {
  setup = await startCombo([MESSAGES, CHAT]);
  const anthropic = new Anthropic({ apiKey: setup.secret, baseURL: setup.ting.origin, maxRetries: 0 });
  const user = (content: string) => ({ role: "user" as const, content });

  // Turn 1: Anthropic candidate A returns 503 -> falls back to OpenAI Chat candidate B with reasoning_content.
  setup.replies.a = json({ error: { type: "overloaded_error", message: "down" } }, 503);
  setup.replies.b = json({
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 1,
    model: "real-b",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", reasoning_content: "step 1", content: "Hello from B" } }],
    usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 },
  });
  const first = await anthropic.messages.create({ model: "best", max_tokens: 64, messages: [user("hi")] });
  assert.deepEqual(first.content[0], { type: "thinking", thinking: "step 1", signature: "" });

  // Turn 2: Anthropic candidate A recovers and rejects empty-signature thinking blocks with 400 if forwarded.
  setup.reset();
  setup.replies.a = (res, req) => {
    const assistant = (req.body.messages as { role: string; content: { type: string; signature?: string }[] }[])[1]!;
    if (assistant.content.some((block) => block.type === "thinking" && !block.signature)) {
      return json({ type: "error", error: { type: "invalid_request_error", message: "unsigned thinking rejected" } }, 400)(res, req);
    }
    return json({ ...TOOL_ANSWER[MESSAGES].body, content: [{ type: "text", text: "Recovered on A" }], stop_reason: "end_turn" })(res, req);
  };
  const second = await anthropic.messages.create({
    model: "best",
    max_tokens: 64,
    messages: [user("hi"), { role: "assistant", content: first.content }, user("follow up")],
  });
  assert.equal((second.content[0] as { text: string }).text, "Recovered on A");
  assert.deepEqual(setup.tried(), ["a"]);
  assert.deepEqual(setup.upstream.requests[0]!.body.messages[1].content, [{ type: "text", text: "Hello from B", citations: null }]);

  // An assistant turn containing only unsigned thinking skips native Anthropic cleanly and falls back to B.
  setup.reset();
  setup.replies.b = json(TOOL_ANSWER[CHAT].body);
  const third = await anthropic.messages.create({
    model: "best",
    max_tokens: 64,
    messages: [user("hi"), { role: "assistant", content: [{ type: "thinking", thinking: "only thought", signature: "" }] }, user("again")],
  });
  assert.equal(third.stop_reason, "tool_use");
  assert.deepEqual(setup.tried(), ["b"]);
});

test("manual-thinking tool continuation skips native Anthropic when unsigned fallback thinking was stripped", async () => {
  setup = await startCombo([MESSAGES, CHAT]);
  const anthropic = new Anthropic({ apiKey: setup.secret, baseURL: setup.ting.origin, maxRetries: 0 });
  const tools = [{ name: "get_weather", input_schema: { type: "object" as const, properties: { city: { type: "string" } } } }];
  const user = (content: string) => ({ role: "user" as const, content });

  // Turn 1: A is down (503); B returns reasoning_content + tool_calls -> client gets unsigned thinking + tool_use.
  setup.replies.a = json({ error: { type: "overloaded_error", message: "down" } }, 503);
  setup.replies.b = json(TOOL_ANSWER[CHAT].body);
  const first = await anthropic.messages.create({
    model: "best",
    max_tokens: 4096,
    tools,
    thinking: { type: "enabled", budget_tokens: 2048 },
    messages: [user("Weather in Rome?")],
  });
  const toolUse = first.content.find((block) => block.type === "tool_use")!;
  assert.ok(toolUse);

  // Turn 2: A recovers, but manual thinking requires a signed thinking block on the active tool-use assistant turn.
  // Combo must skip A pre-outbound and continue on B instead of sending a 400-inducing turn to A.
  setup.reset();
  setup.replies.a = json({ ...TOOL_ANSWER[MESSAGES].body, content: [{ type: "text", text: "Should not be called" }], stop_reason: "end_turn" });
  setup.replies.b = json({
    id: "chatcmpl-2",
    object: "chat.completion",
    created: 2,
    model: "real-b",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", reasoning_content: "done", content: "Sunny in Rome" } }],
    usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
  });
  const second = await anthropic.messages.create({
    model: "best",
    max_tokens: 4096,
    tools,
    thinking: { type: "enabled", budget_tokens: 2048 },
    messages: [
      user("Weather in Rome?"),
      { role: "assistant", content: [{ type: "thinking", thinking: "fallback thought", signature: "" }, toolUse] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: toolUse.id, content: "Sunny" }] },
    ],
  });
  assert.deepEqual(setup.tried(), ["b"]);
  assert.equal(second.content.some((block) => block.type === "text" && block.text === "Sunny in Rome"), true);

  // Without manual thinking (e.g. adaptive), A recovers cleanly after stripping unsigned thinking.
  setup.reset();
  setup.replies.a = json({ ...TOOL_ANSWER[MESSAGES].body, content: [{ type: "text", text: "Recovered adaptive" }], stop_reason: "end_turn" });
  const third = await anthropic.messages.create({
    model: "best",
    max_tokens: 4096,
    tools,
    thinking: { type: "adaptive" },
    messages: [
      user("Weather in Rome?"),
      { role: "assistant", content: [{ type: "thinking", thinking: "fallback thought", signature: "" }, toolUse] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: toolUse.id, content: "Sunny" }] },
    ],
  });
  assert.deepEqual(setup.tried(), ["a"]);
  assert.equal((third.content[0] as { text: string }).text, "Recovered adaptive");

  // Merged consecutive user messages (tool_result followed by extra user text) still count as an active tool loop.
  setup.reset();
  setup.replies.a = json({ ...TOOL_ANSWER[MESSAGES].body, content: [{ type: "text", text: "Should not be called" }], stop_reason: "end_turn" });
  setup.replies.b = json({
    id: "chatcmpl-3",
    object: "chat.completion",
    created: 3,
    model: "real-b",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", reasoning_content: "merged done", content: "Still on B" } }],
    usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
  });
  const mergedOneTurn = await anthropic.messages.create({
    model: "best",
    max_tokens: 4096,
    tools,
    thinking: { type: "enabled", budget_tokens: 2048 },
    messages: [
      user("Weather in Rome?"),
      { role: "assistant", content: [{ type: "thinking", thinking: "fallback thought", signature: "" }, toolUse] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: toolUse.id, content: "Sunny" }] },
      user("extra note"),
    ],
  });
  assert.deepEqual(setup.tried(), ["b"]);
  assert.equal(mergedOneTurn.content.some((block) => block.type === "text" && block.text === "Still on B"), true);

  // Two-turn active tool loop ending with tool_result + extra user text also skips A pre-outbound.
  setup.reset();
  const mergedTwoTurn = await anthropic.messages.create({
    model: "best",
    max_tokens: 4096,
    tools,
    thinking: { type: "enabled", budget_tokens: 2048 },
    messages: [
      user("Weather in Rome and Paris?"),
      { role: "assistant", content: [{ type: "thinking", thinking: "turn 1 thought", signature: "" }, { ...toolUse, id: "toolu_1" }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "Sunny" }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "turn 2 thought", signature: "" }, { ...toolUse, id: "toolu_2" }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_2", content: "Cloudy" }] },
      user("extra note"),
    ],
  });
  assert.deepEqual(setup.tried(), ["b"]);
  assert.equal(mergedTwoTurn.content.some((block) => block.type === "text" && block.text === "Still on B"), true);

  // Under adaptive thinking, merged tool_result + extra user text recovers on A after stripping unsigned thinking.
  setup.reset();
  setup.replies.a = json({ ...TOOL_ANSWER[MESSAGES].body, content: [{ type: "text", text: "Merged adaptive ok" }], stop_reason: "end_turn" });
  const mergedAdaptive = await anthropic.messages.create({
    model: "best",
    max_tokens: 4096,
    tools,
    thinking: { type: "adaptive" },
    messages: [
      user("Weather in Rome?"),
      { role: "assistant", content: [{ type: "thinking", thinking: "fallback thought", signature: "" }, toolUse] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: toolUse.id, content: "Sunny" }] },
      user("extra note"),
    ],
  });
  assert.deepEqual(setup.tried(), ["a"]);
  assert.equal((mergedAdaptive.content[0] as { text: string }).text, "Merged adaptive ok");
});

test("native OpenAI Chat Combo enforces thinkingCompat pre-outbound and falls back when reasoning_content is missing", async () => {
  setup = await startCombo([CHAT, CHAT]);
  setup.providers.update(setup.providerId("a"), { thinkingCompat: true });
  const chatTools = [{ type: "function", function: { name: "get_weather", parameters: { type: "object", properties: { city: { type: "string" } } } } }];
  const toolCallTurn = { id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } };

  // Turn 1: A is down -> falls back to B, which returns tool_calls without reasoning_content.
  setup.replies.a = json({ error: { message: "down", type: "server_error" } }, 503);
  setup.replies.b = json({
    id: "chatcmpl-b1",
    object: "chat.completion",
    created: 1,
    model: "real-b",
    choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [toolCallTurn] } }],
    usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
  });
  const first = await setup.ask(CHAT, { tools: chatTools });
  assert.equal(first.status, 200);
  assert.deepEqual(setup.tried(), ["a", "b"]);

  // Turn 2: A recovers, but missing reasoning_content skips A pre-outbound and succeeds on B.
  setup.reset();
  setup.replies.a = json({ ...TOOL_ANSWER[CHAT].body, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "From A" } }] });
  setup.replies.b = json({ ...TOOL_ANSWER[CHAT].body, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "From B" } }] });
  const missingHistory = await setup.ask(CHAT, {
    tools: chatTools,
    messages: [
      { role: "user", content: "Weather?" },
      { role: "assistant", content: null, tool_calls: [toolCallTurn] },
      { role: "tool", tool_call_id: "call_1", content: "Sunny" },
    ],
  });
  assert.equal(missingHistory.status, 200);
  assert.deepEqual(setup.tried(), ["b"]);
  assert.equal(((await missingHistory.json()) as { choices: { message: { content: string } }[] }).choices[0]!.message.content, "From B");

  // Turn 2 with real reasoning_content succeeds on A.
  setup.reset();
  const withHistory = await setup.ask(CHAT, {
    tools: chatTools,
    messages: [
      { role: "user", content: "Weather?" },
      { role: "assistant", reasoning_content: "need weather", content: null, tool_calls: [toolCallTurn] },
      { role: "tool", tool_call_id: "call_1", content: "Sunny" },
    ],
  });
  assert.equal(withHistory.status, 200);
  assert.deepEqual(setup.tried(), ["a"]);

  // Turn 2 without reasoning_content succeeds on A when thinking is explicitly disabled.
  for (const disable of [{ reasoning_effort: "none" }, { thinking: { type: "disabled" } }, { enable_thinking: false }, { chat_template_kwargs: { enable_thinking: false } }]) {
    setup.reset();
    const disabledRes = await setup.ask(CHAT, {
      tools: chatTools,
      ...disable,
      messages: [
        { role: "user", content: "Weather?" },
        { role: "assistant", content: null, tool_calls: [toolCallTurn] },
        { role: "tool", tool_call_id: "call_1", content: "Sunny" },
      ],
    });
    assert.equal(disabledRes.status, 200, JSON.stringify(disable));
    assert.deepEqual(setup.tried(), ["a"], JSON.stringify(disable));
  }

  // Generic thinkingCompat never ORs conflicting enable/disable switches.
  const noReasoningMessages = [
    { role: "user", content: "Weather?" },
    { role: "assistant", content: null, tool_calls: [toolCallTurn] },
    { role: "tool", tool_call_id: "call_1", content: "Sunny" },
  ];
  for (const conflicting of [
    { thinking: { type: "enabled" }, reasoning_effort: "none" },
    { thinking: { type: "disabled" }, reasoning_effort: "high" },
  ]) {
    setup.reset();
    const conflictRes = await setup.ask(CHAT, { tools: chatTools, ...conflicting, messages: noReasoningMessages });
    assert.equal(conflictRes.status, 200, `generic ${JSON.stringify(conflicting)}`);
    assert.deepEqual(setup.tried(), ["b"], `generic ${JSON.stringify(conflicting)}`);
  }

  // DeepSeek thinkingCompat enforces thinking.type precedence over reasoning_effort and ignores enable_thinking.
  setup.providers.setModels(setup.providerId("a"), [{ upstreamModel: "deepseek-chat", alias: "direct-a" }]);
  setup.combos.update(setup.combo.id, { candidates: [setup.modelId("a"), setup.modelId("b")] });
  for (const [extra, expected] of [
    [{ thinking: { type: "enabled" }, reasoning_effort: "none" }, ["b"]],
    [{ thinking: { type: "disabled" }, reasoning_effort: "high" }, ["a"]],
    [{ thinking: null, reasoning_effort: "none" }, ["a"]],
    [{ enable_thinking: false }, ["b"]],
    [{ chat_template_kwargs: { enable_thinking: false } }, ["b"]],
  ] as const) {
    setup.reset();
    const dsRes = await setup.ask(CHAT, { tools: chatTools, ...extra, messages: noReasoningMessages });
    assert.equal(dsRes.status, 200, `deepseek ${JSON.stringify(extra)}`);
    assert.deepEqual(setup.tried(), [...expected], `deepseek ${JSON.stringify(extra)}`);
  }
});

const MALFORMED: [Protocol, object][] = [
  ...PROTOCOLS.flatMap((protocol): [Protocol, object][] => [
    [protocol, { temperature: "hot" }], [protocol, { temperature: 99 }], [protocol, { top_p: -1 }], [protocol, { top_p: [1] }], [protocol, { tools: {} }], [protocol, { tools: ["f"] }], [protocol, { tool_choice: 5 }], [protocol, { stream: "yes" }],
  ]),
  ...[{ messages: undefined }, { messages: [] }, { messages: "hi" }, { messages: ["hi"] }, { messages: [{ content: "hi" }] }, { messages: [{ role: "user" }] }, { messages: [{ role: "user", content: 5 }] }, { messages: [{ role: "user", content: ["hi"] }] }].flatMap((extra): [Protocol, object][] => [[CHAT, extra], [MESSAGES, extra]]),
  [CHAT, { messages: [{ role: "user", content: [{ type: "text" }] }] }], [CHAT, chat({ role: "tool", content: "x" })], [CHAT, chat({ role: "assistant", tool_calls: [{ id: "c", type: "function", function: { name: "f", arguments: {} } }] })],
  [CHAT, { max_tokens: "many" }], [CHAT, { max_completion_tokens: 1.5 }], [CHAT, { stop: 5 }], [CHAT, { stream_options: true }], [CHAT, { stream: true, stream_options: { include_usage: "yes" } }], [CHAT, { parallel_tool_calls: "no" }], [CHAT, { n: 0 }],
  [CHAT, { tools: [{ type: "function", function: { parameters: {} } }] }], [CHAT, { tools: [{ type: "function", function: { name: "f", parameters: "x" } }] }], [CHAT, { presence_penalty: "x" }], [CHAT, { response_format: "json" }],
  [RESPONSES, { input: undefined }], [RESPONSES, { input: 5 }], [RESPONSES, { input: [] }], [RESPONSES, { input: ["hi"] }], [RESPONSES, { input: [{ role: "user" }] }], [RESPONSES, { input: [{ content: "hi" }] }], [RESPONSES, input({ type: 5 })],
  [RESPONSES, input({ type: "function_call", call_id: "c", name: "f", arguments: {} })], [RESPONSES, input({ type: "function_call_output", call_id: "c" })], [RESPONSES, { instructions: 5 }], [RESPONSES, { max_output_tokens: 0 }],
  [RESPONSES, { tools: [{ type: "function", parameters: {} }] }], [RESPONSES, { tools: [{}] }], [RESPONSES, { text: "x" }], [RESPONSES, { reasoning: "high" }],
  [MESSAGES, { max_tokens: undefined }], [MESSAGES, { max_tokens: "16" }], [MESSAGES, { system: 5 }], [MESSAGES, { system: [{ type: "text" }] }], [MESSAGES, { stop_sequences: "x" }], [MESSAGES, { stop_sequences: [5] }], [MESSAGES, { tools: [{ name: "f" }] }],
  [MESSAGES, { tool_choice: "auto" }], [MESSAGES, { tool_choice: { type: "tool" } }], [MESSAGES, { thinking: true }], [MESSAGES, blocks("user", { type: "tool_result", content: "x" })], [MESSAGES, blocks("assistant", { type: "tool_use", id: "t", name: "f", input: "x" })],
];

test("malformed common input neither pins a session nor contacts the first candidate, which speaks the same protocol", async () => {
  for (const protocol of PROTOCOLS) {
    setup = await startCombo([protocol, protocol]);
    answerAll();
    for (const [client, extra] of MALFORMED.filter(([client]) => client === protocol)) {
      const error = await problem(await setup.ask(client, extra, { headers: SESSION }));
      assert.deepEqual([error.status, error.code], [400, client === MESSAGES ? "invalid_request_error" : "invalid_parameter"], `${client} ${JSON.stringify(extra)}`);
    }
    assert.deepEqual([setup.tried(), bindings()], [[], 0]);
    await setup.stop();
  }
  setup = undefined as never;
});

test("a session whose first turn was malformed starts with the revision of its first valid turn", async () => {
  setup = await startCombo([CHAT], { rules: [markRule] });
  answerAll();
  const rules = (text: string) => [{ type: "test-mark", version: 1, options: { text } }];
  const profile = setup.modifiers.create({ name: "P", rules: rules("one") });
  setup.combos.update(setup.combo.id, { profileId: profile.id });
  for (const extra of [{ temperature: "hot" }, { messages: [{ role: "user" }] }, chat({ role: "assistant", audio: { id: "audio_1" } })]) assert.equal((await setup.ask(CHAT, extra, { headers: SESSION })).status, 400);
  assert.deepEqual([setup.tried(), bindings()], [[], 0]);
  setup.modifiers.update(profile.id, { rules: rules("two") });
  const tools = [{ type: "function", function: { name: "ping", parameters: { type: "object", properties: {} } } }];
  assert.equal((await setup.ask(CHAT, { tools }, { headers: SESSION })).status, 200);
  assert.equal(setup.upstream.requests[0]!.body.messages.at(-1).content, "two");
  assert.equal(bindings(), 1);
});

test("native extensions pass the check of common fields, and what only a translation cannot express skips that candidate", async () => {
  const native: Record<string, object[]> = {
    [CHAT]: [
      { temperature: null, tools: null, stop: null, max_tokens: null, seed: 9, vendor: { a: [1] }, tool_choice: "any", tools_extra: 1 }, { tools: [{ google_search: {} }, { type: "web_search", web_search: {} }] },
      chat({ role: "assistant", content: null, tool_calls: [{ id: "c", type: "custom", custom: { name: "f", input: "x" } }] }, { role: "function", name: "f", content: "x" }), chat({ role: "user", content: [{ type: "vendor_part", data: 1 }] }), { messages: [{ role: "user", content: "" }] },
    ],
    [RESPONSES]: [{ tools: [{ type: "vendor_tool", x: 1 }], max_output_tokens: null, truncation: "auto", reasoning: { effort: "low" } }, input({ type: "vendor_item", anything: 1 }), input({ type: "web_search_call", id: "ws", status: "completed" })],
    [MESSAGES]: [{ max_tokens: 0 }, { tools: [{ type: "web_search_20250305", name: "web_search" }], top_k: 5, thinking: { type: "adaptive" }, cache_control: { type: "ephemeral" } }, blocks("user", { type: "vendor_block", x: 1 }), { messages: [{ role: "system", content: "x" }, { role: "user", content: "hi" }] }],
  };
  for (const protocol of PROTOCOLS) {
    setup = await startCombo([protocol, protocol]);
    answerAll();
    for (const extra of native[protocol]!) {
      const response = await setup.ask(protocol, extra);
      assert.equal(response.status, 200, `${JSON.stringify(extra)} ${await response.clone().text()}`);
    }
    await setup.stop();
  }
  // An empty text is valid for a provider of the same protocol, but there is nothing to translate.
  setup = await startCombo([MESSAGES, CHAT]);
  answerAll();
  assert.equal((await setup.ask(CHAT, { messages: [{ role: "user", content: "" }] })).status, 200);
  assert.deepEqual(setup.tried(), ["b"]);
});

test("every attempt, the first included, needs a key, Combo and model that are still valid", async () => {
  // The rule stands for an admin in another process who acts after the route was read.
  let act = () => {};
  const acting: ModifierRule = { ...markRule, transform: (input) => (act(), input.body) };
  setup = await startCombo([CHAT, CHAT], { rules: [acting] });
  answerAll();
  const { combos, combo, providers, keys } = setup;
  combos.update(combo.id, { profileId: setup.modifiers.create({ name: "P", rules: [{ type: "test-mark", version: 1, options: { text: "x" } }] }).id });
  const tools = [{ type: "function", function: { name: "ping", parameters: { type: "object", properties: {} } } }];
  const run = async (change: () => void, headers: Record<string, string>, secret = setup.secret) => {
    setup.reset();
    act = change;
    const { status } = await setup.ask(CHAT, { tools }, { headers: { ...headers, authorization: `Bearer ${secret}` } });
    act = () => {};
    return [status, setup.tried().join("")];
  };
  // Without an ID, the modifier rule is skipped; with a new one or a pinned one, the rule runs.
  assert.deepEqual(await run(() => {}, SESSION), [200, "a"]);
  assert.deepEqual(await run(() => providers.update(setup.providerId("a"), { enabled: false }), {}), [200, "a"]);
  providers.update(setup.providerId("a"), { enabled: true });
  for (const headers of [{ "x-ting-session-id": "new" }, SESSION] as Record<string, string>[]) {
    assert.deepEqual(await run(() => providers.update(setup.providerId("a"), { enabled: false }), headers), [200, "b"]);
    providers.update(setup.providerId("a"), { enabled: true });
    assert.deepEqual(await run(() => combos.update(combo.id, { enabled: false }), headers), [404, ""]);
    combos.update(combo.id, { enabled: true });
    const second = keys.create("short-lived");
    assert.deepEqual(await run(() => keys.revoke(second.key.id), headers, second.secret), [401, ""]);
  }
  // An attempt that was already admitted may finish.
  setup.reset();
  setup.replies.a = (res, request) => (combos.update(combo.id, { enabled: false }), json(TOOL_ANSWER[CHAT].body)(res, request));
  assert.equal((await setup.ask(CHAT)).status, 200);
});
