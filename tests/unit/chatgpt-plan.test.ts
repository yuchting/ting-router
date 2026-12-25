import assert from "node:assert/strict";
import { test } from "node:test";
import { planBody, planModels } from "../../server/inference/chatgpt-plan.ts";

const user = { type: "message", role: "user", content: "hi" };
const param = (expected: string) => (error: unknown) => (error as { param?: string; status?: number }).param === expected && (error as { status?: number }).status === 400;

test("a request gets the form that a plan accepts, and its content stays", () => {
  assert.deepEqual(planBody({ model: "m", input: "hi" }), { model: "m", input: [{ type: "message", role: "user", content: "hi" }], store: false, stream: true });
  const web = { type: "web_search" };
  const group = { type: "namespace", name: "crm", description: "d", tools: [] };
  const lookup = { type: "function", name: "lookup", parameters: {}, strict: false };
  const patch = { type: "custom", name: "patch" };
  const system = { role: "system", content: "Be brief." };
  const input = { model: "m", instructions: "i", input: [system, user, { type: "function_call_output", call_id: "c", output: "o" }], tools: [web, lookup, group, patch], tool_choice: "auto", reasoning: { effort: "low" }, include: ["reasoning.encrypted_content"], stream: false, store: false };
  const before = structuredClone(input);
  assert.deepEqual(planBody(input), {
    model: "m", instructions: "i", tool_choice: "auto", reasoning: { effort: "low" }, include: ["reasoning.encrypted_content"], stream: true, store: false, tools: [web, group],
    input: [{ type: "additional_tools", role: "developer", tools: [lookup, patch] }, { role: "developer", content: "Be brief." }, user, { type: "function_call_output", call_id: "c", output: "o" }],
  });
  assert.deepEqual(input, before, "the client's request is used again for other candidates");
});

test("fields that a plan refuses are refused here, unless their value says nothing", () => {
  const refused: Record<string, unknown> = {
    background: true, conversation: "c", max_output_tokens: 5, max_tool_calls: 1, metadata: { a: "b" }, moderation: {}, multi_agent: {}, previous_response_id: "r", prompt: {}, prompt_cache_retention: "24h", safety_identifier: "s", store: true, temperature: 0.5, top_logprobs: 2, top_p: 0.1,
    truncation: "auto", user: "u",
  };
  for (const [name, value] of Object.entries(refused)) {
    assert.throws(() => planBody({ input: "hi", [name]: value }), param(name), name);
    assert.equal(name === "store" || !(name in planBody({ input: "hi", [name]: null })), true);
  }
  const neutral = { background: false, metadata: {}, temperature: 1, top_p: 1, top_logprobs: 0, truncation: "disabled" };
  assert.deepEqual(Object.keys(planBody({ input: "hi", ...neutral })).sort(), ["input", "store", "stream"]);
  for (const type of ["file_search", "code_interpreter", "image_generation", "computer_use_preview", "mcp", "tool_search", "programmatic_tool_calling", "local_shell", "something_new"]) {
    assert.throws(() => planBody({ input: "hi", tools: [{ type: "function" }, { type }] }), param("tools[1].type"), type);
  }
});

test("an output limit is refused for every client, never left out in silence", () => {
  assert.throws(() => planBody({ input: "hi", max_output_tokens: 5 }), param("max_output_tokens"));
});

test("only tools of the client and web search are passed on, wherever they are listed", () => {
  const own = [{ type: "function", name: "f" }, { type: "custom", name: "c" }];
  const listed = { type: "additional_tools", role: "developer", tools: own };
  assert.deepEqual(planBody({ input: [listed, user], tool_choice: { type: "function", name: "f" } }).input, [listed, user]);
  for (const tool of [{ type: "namespace", name: "n", tools: [...own, { type: "mcp" }] }, { type: "namespace", name: "n" }, { type: "web_search_other" }]) assert.throws(() => planBody({ input: "hi", tools: [tool] }), param("tools[0].type"));
  for (const tools of [undefined, [{ type: "file_search" }]]) assert.throws(() => planBody({ input: [user, { type: "additional_tools", tools }] }), param("input[1].tools"));
  assert.throws(() => planBody({ input: "hi", tool_choice: { type: "image_generation" } }), param("tool_choice"));
});

test("the model list of a plan contains what is meant to be chosen", () => {
  assert.deepEqual(planModels({ models: [{ slug: "a", visibility: "list" }, { slug: "b", visibility: "hide" }, { slug: "c" }, "odd"] }), [{ id: "a" }, { id: "c" }, { id: null }]);
  for (const body of [null, {}, { data: [] }, { models: {} }]) assert.equal(planModels(body), null);
});
