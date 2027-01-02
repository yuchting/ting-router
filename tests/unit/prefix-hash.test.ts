import assert from "node:assert/strict";
import { test } from "node:test";
import { parseJson, type JsonObject } from "../../server/inference/json.ts";
import { canonicalItemLine, computeCacheAffinityHash, hashPrefixItems } from "../../server/prefix-ledger.ts";
import type { Protocol } from "../../shared/provider-types.ts";

const MESSAGES: Protocol = "anthropic-messages";
const CHAT: Protocol = "openai-chat";
const RESPONSES: Protocol = "openai-responses";

const marker = { cache_control: { type: "ephemeral" } };
const marker1h = { cache_control: { type: "ephemeral", ttl: "1h" } };

test("anthropic-messages: ignores key order, moved cache_control, and string-vs-single-text sugar", () => {
  const base = {
    role: "user",
    content: [{ type: "text", text: "hi" }],
  };
  assert.equal(canonicalItemLine(MESSAGES, { content: [{ text: "hi", type: "text" }], role: "user" }), canonicalItemLine(MESSAGES, base));
  assert.equal(canonicalItemLine(MESSAGES, { role: "user", content: "hi" }), canonicalItemLine(MESSAGES, base));
  assert.equal(canonicalItemLine(MESSAGES, { role: "user", content: [{ type: "text", text: "hi", ...marker }] }), canonicalItemLine(MESSAGES, base));
  assert.equal(canonicalItemLine(MESSAGES, { role: "user", content: [{ type: "text", text: "hi", ...marker1h }] }), canonicalItemLine(MESSAGES, base));

  const toolResultBase = {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "ok" }] }],
  };
  assert.equal(canonicalItemLine(MESSAGES, {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }],
  }), canonicalItemLine(MESSAGES, toolResultBase));
  assert.equal(canonicalItemLine(MESSAGES, {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "t1", ...marker, content: [{ type: "text", text: "ok", ...marker1h }] }],
  }), canonicalItemLine(MESSAGES, toolResultBase));

  const toolUseBase = {
    role: "assistant",
    content: [{ type: "tool_use", id: "t1", name: "read", input: { path: "a.ts", cache_control: "data" } }],
  };
  assert.equal(canonicalItemLine(MESSAGES, {
    role: "assistant",
    content: [{ type: "tool_use", id: "t1", name: "read", ...marker, input: { cache_control: "data", path: "a.ts" } }],
  }), canonicalItemLine(MESSAGES, toolUseBase));
});

test("anthropic-messages: preserves tool inputs, IDs, thinking, signature, redacted_thinking, opaque parts, and non-sugar differences", () => {
  const base = canonicalItemLine(MESSAGES, { role: "user", content: "hi" });
  const distinct = [
    { role: "user", content: "Hi" },
    { role: "user", content: "" },
    { role: "user", content: [] },
    { role: "user", content: null },
    { role: "user", content: [{ type: "text", text: "hi", citations: null }] },
    { role: "user", content: [{ type: "text", text: "hi", extra: 1 }] },
    { role: "user", content: [{ type: "text", text: "h" }, { type: "text", text: "i" }] },
    { role: "assistant", content: "hi" },
    { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }] },
    { role: "user", content: [{ type: "document", source: { type: "text", media_type: "text/plain", data: "doc" } }] },
  ];
  for (const item of distinct) assert.notEqual(canonicalItemLine(MESSAGES, item), base, JSON.stringify(item));

  // tool_use.input.cache_control is client data, not a wire cache marker.
  const u1 = canonicalItemLine(MESSAGES, { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "f", input: { cache_control: "x" } }] });
  const u2 = canonicalItemLine(MESSAGES, { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "f", input: { cache_control: "y" } }] });
  const u3 = canonicalItemLine(MESSAGES, { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "f", input: {} }] });
  const u4 = canonicalItemLine(MESSAGES, { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "f", input: { cache_control: "x" } }] });
  const u5 = canonicalItemLine(MESSAGES, { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "g", input: { cache_control: "x" } }] });
  assert.equal(new Set([u1, u2, u3, u4, u5]).size, 5);

  // tool_result id and is_error matter.
  const r1 = canonicalItemLine(MESSAGES, { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] });
  const r2 = canonicalItemLine(MESSAGES, { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "ok" }] });
  const r3 = canonicalItemLine(MESSAGES, { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok", is_error: true }] });
  const r4 = canonicalItemLine(MESSAGES, { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok", is_error: false }] });
  assert.equal(new Set([r1, r2, r3, r4]).size, 4);

  // thinking, signature, redacted_thinking verbatim.
  const t1 = canonicalItemLine(MESSAGES, { role: "assistant", content: [{ type: "thinking", thinking: "a", signature: "s1" }] });
  const t2 = canonicalItemLine(MESSAGES, { role: "assistant", content: [{ type: "thinking", thinking: "b", signature: "s1" }] });
  const t3 = canonicalItemLine(MESSAGES, { role: "assistant", content: [{ type: "thinking", thinking: "a", signature: "s2" }] });
  const t4 = canonicalItemLine(MESSAGES, { role: "assistant", content: [{ type: "redacted_thinking", data: "d1" }] });
  const t5 = canonicalItemLine(MESSAGES, { role: "assistant", content: [{ type: "redacted_thinking", data: "d2" }] });
  assert.equal(new Set([t1, t2, t3, t4, t5]).size, 5);
});

test("openai-chat: ignores key order, cache_control on content parts, and string-vs-single-text sugar", () => {
  for (const role of ["system", "user", "assistant", "tool"]) {
    const base = canonicalItemLine(CHAT, { role, content: [{ type: "text", text: "hello" }] });
    assert.equal(canonicalItemLine(CHAT, { content: "hello", role }), base, role);
    assert.equal(canonicalItemLine(CHAT, { role, content: [{ text: "hello", type: "text", ...marker }] }), base, role);
  }

  const base = canonicalItemLine(CHAT, { role: "user", content: "hello" });
  const distinct = [
    { role: "user", content: "" },
    { role: "user", content: [] },
    { role: "user", content: null },
    { role: "user", content: [{ type: "text", text: "hello", extra: 1 }] },
    { role: "user", content: [{ type: "text", text: "hel" }, { type: "text", text: "lo" }] },
    { role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] },
    { role: "assistant", content: "hello", reasoning_content: "think 1" },
    { role: "assistant", content: "hello", reasoning_content: "think 2" },
    { role: "assistant", content: "hello", reasoning: "think 1" },
    { role: "tool", content: "hello", tool_call_id: "c1" },
    { role: "tool", content: "hello", tool_call_id: "c2" },
  ];
  assert.equal(new Set([base, ...distinct.map((item) => canonicalItemLine(CHAT, item))]).size, distinct.length + 1);

  // tool_calls keep id, name, and raw arguments verbatim (including whitespace and cache_control key).
  const c1 = canonicalItemLine(CHAT, { role: "assistant", content: null, tool_calls: [{ id: "1", type: "function", function: { name: "f", arguments: '{"a":1}' } }] });
  const c2 = canonicalItemLine(CHAT, { role: "assistant", content: null, tool_calls: [{ id: "1", type: "function", function: { name: "f", arguments: '{ "a": 1 }' } }] });
  const c3 = canonicalItemLine(CHAT, { role: "assistant", content: null, tool_calls: [{ id: "1", type: "function", function: { name: "f", arguments: '{"cache_control":"x"}' } }] });
  const c4 = canonicalItemLine(CHAT, { role: "assistant", content: null, tool_calls: [{ id: "2", type: "function", function: { name: "f", arguments: '{"a":1}' } }] });
  const c5 = canonicalItemLine(CHAT, { role: "assistant", content: null, tool_calls: [{ id: "1", type: "function", function: { name: "g", arguments: '{"a":1}' } }] });
  assert.equal(new Set([c1, c2, c3, c4, c5]).size, 5);
});

test("openai-responses: ignores key order, assistant status=completed, and string-vs-single-text sugar while keeping all opaque/semantic fields", () => {
  // User/system/developer input_text sugar.
  for (const role of ["user", "system", "developer"]) {
    assert.equal(
      canonicalItemLine(RESPONSES, { type: "message", role, content: "hi" }),
      canonicalItemLine(RESPONSES, { content: [{ text: "hi", type: "input_text" }], role, type: "message" }),
      role,
    );
  }
  // Assistant output_text sugar + optional status: "completed".
  const assistantBase = canonicalItemLine(RESPONSES, { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] });
  assert.equal(canonicalItemLine(RESPONSES, { type: "message", role: "assistant", content: "ok" }), assistantBase);
  assert.equal(canonicalItemLine(RESPONSES, { type: "message", role: "assistant", status: "completed", content: "ok" }), assistantBase);

  // function_call_output string vs single input_text part.
  assert.equal(
    canonicalItemLine(RESPONSES, { type: "function_call_output", call_id: "c1", output: "done" }),
    canonicalItemLine(RESPONSES, { type: "function_call_output", call_id: "c1", output: [{ type: "input_text", text: "done" }] }),
  );

  // Reasoning item with optional status: "completed".
  assert.equal(
    canonicalItemLine(RESPONSES, { type: "reasoning", id: "rs_1", encrypted_content: "enc1", summary: [] }),
    canonicalItemLine(RESPONSES, { type: "reasoning", id: "rs_1", encrypted_content: "enc1", status: "completed", summary: [] }),
  );
  // function_call with optional status: "completed".
  assert.equal(
    canonicalItemLine(RESPONSES, { type: "function_call", call_id: "c1", name: "f", arguments: "{}" }),
    canonicalItemLine(RESPONSES, { type: "function_call", call_id: "c1", name: "f", arguments: "{}", status: "completed" }),
  );

  // Distinct cases.
  const distinct = [
    { type: "message", role: "assistant", status: "incomplete", content: "ok" },
    { type: "message", role: "user", content: "ok" },
    { type: "message", role: "user", status: "completed", content: "ok" },
    { role: "user", content: "ok" },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok", annotations: [] }] },
    { type: "function_call_output", call_id: "c1", output: "done" },
    { type: "function_call_output", call_id: "c1", status: "completed", output: "done" },
    { type: "reasoning", id: "rs_1", encrypted_content: "enc1", summary: [] },
    { type: "reasoning", id: "rs_1", encrypted_content: "enc2", summary: [] },
    { type: "reasoning", id: "rs_2", encrypted_content: "enc1", summary: [] },
    { type: "compaction", id: "cmp_1", encrypted_content: "c1" },
    { type: "compaction", id: "cmp_1", encrypted_content: "c2" },
    { type: "function_call", call_id: "c1", name: "f", arguments: '{"a":1}' },
    { type: "function_call", call_id: "c2", name: "f", arguments: '{"a":1}' },
    { type: "function_call", call_id: "c1", name: "f", arguments: '{ "a": 1 }' },
    { type: "input_image", image_url: "https://example.com/a.png" },
    { value: parseJson("9007199254740993") },
    { value: parseJson("9007199254740992") },
    { text: "\ud800" },
    { text: "\ufffd" },
  ];
  assert.equal(new Set(distinct.map((item) => canonicalItemLine(RESPONSES, item))).size, distinct.length);
});

test("hashPrefixItems is index-free, prefix-monotonic, and protocol-scoped", () => {
  const a = { role: "user", content: "alpha" };
  const b = { role: "assistant", content: "beta" };
  const c = { role: "user", content: "gamma" };
  const ab = hashPrefixItems(MESSAGES, [a, b]);
  const abc = hashPrefixItems(MESSAGES, [a, b, c]);
  assert.equal(ab.length, 2);
  assert.equal(abc.length, 3);
  assert.deepEqual(abc.slice(0, 2), ab);
  assert.notEqual(abc[0], abc[1]);
  assert.notEqual(hashPrefixItems(MESSAGES, [a, b])[1], hashPrefixItems(CHAT, [a, b])[1]);
  assert.notEqual(hashPrefixItems(MESSAGES, [a, b])[1], hashPrefixItems(RESPONSES, [a, b])[1]);
  assert.deepEqual(hashPrefixItems(MESSAGES, []), []);
  // Identical item produces identical canonical line regardless of array position.
  assert.equal(canonicalItemLine(MESSAGES, a), canonicalItemLine(MESSAGES, structuredClone(a)));
});

test("computeCacheAffinityHash covers protocol, thinking/reasoning config, non-deferred tools shape, and client cache TTL posture only", () => {
  const base: JsonObject = {
    model: "claude-sonnet",
    stream: true,
    max_tokens: 1024,
    system: [{ type: "text", text: "sys", ...marker }],
    tools: [
      { name: "f", input_schema: { type: "object" } },
      { name: "deferred_tool", defer_loading: true, input_schema: { type: "object", properties: { a: { type: "string" } } } },
    ],
    thinking: { type: "adaptive" },
    output_config: { effort: "high", format: { type: "json_schema" } },
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
  };
  const same = computeCacheAffinityHash(MESSAGES, base);
  // Changing non-affinity fields (including system/billing line, tool_choice, context_management, output_config.format, and deferred tools) keeps the same hash.
  const unchanged: [string, JsonObject][] = [
    ["model/stream/max_tokens/messages", { ...base, model: "claude-haiku", stream: false, max_tokens: 4096, messages: [{ role: "user", content: "other" }] }],
    ["system text change (e.g., billing line)", { ...base, system: [{ type: "text", text: "billing: turn=2 cch=abc123", ...marker }] }],
    ["moved 5m marker to tools", { ...base, system: [{ type: "text", text: "sys" }], tools: [{ name: "f", input_schema: { type: "object" }, ...marker }] }],
    ["moved 5m marker to messages", { ...base, system: [{ type: "text", text: "sys" }], messages: [{ role: "user", content: [{ type: "text", text: "hello", ...marker }] }] }],
    ["tool_choice", { ...base, tool_choice: { type: "any" } }],
    ["context_management", { ...base, context_management: { edits: [] } }],
    ["output_config.format", { ...base, output_config: { effort: "high", format: { type: "text" } } }],
    ["deferred tool removed", { ...base, tools: [{ name: "f", input_schema: { type: "object" } }] }],
    ["deferred tool added", { ...base, tools: [...(base.tools as JsonObject[]), { name: "extra_deferred", defer_loading: true, input_schema: {} }] }],
    ["deferred tool modified", { ...base, tools: [{ name: "f", input_schema: { type: "object" } }, { name: "deferred_tool", defer_loading: true, input_schema: { type: "object", properties: { b: { type: "number" } } } }] }],
  ];
  for (const [label, body] of unchanged) {
    assert.equal(computeCacheAffinityHash(MESSAGES, body), same, label);
  }

  const changed: [string, JsonObject][] = [
    ["non-deferred tools shape", { ...base, tools: [{ name: "g", input_schema: { type: "object" } }] }],
    ["thinking", { ...base, thinking: { type: "disabled" } }],
    ["output_config.effort", { ...base, output_config: { effort: "low", format: { type: "json_schema" } } }],
    ["cache ttl 1h in system", { ...base, system: [{ type: "text", text: "sys", ...marker1h }] }],
    ["cache ttl 1h top-level", { ...base, system: [{ type: "text", text: "sys" }], cache_control: { type: "ephemeral", ttl: "1h" } }],
    ["cache ttl 1h in message block", { ...base, system: [{ type: "text", text: "sys" }], messages: [{ role: "user", content: [{ type: "text", text: "hello", ...marker1h }] }] }],
    ["no cache marker", { ...base, system: [{ type: "text", text: "sys" }] }],
  ];
  for (const [label, body] of changed) {
    assert.notEqual(computeCacheAffinityHash(MESSAGES, body), same, label);
  }
  assert.notEqual(computeCacheAffinityHash(CHAT, base), same);
  assert.notEqual(computeCacheAffinityHash(RESPONSES, base), same);

  // Responses tracks protocol, reasoning, non-deferred tools, and prompt_cache_retention only (not instructions/tool_choice/text/include).
  const respBase: JsonObject = {
    model: "gpt-5",
    instructions: "sys",
    tools: [{ type: "function", name: "f" }, { type: "function", name: "def", defer_loading: true }],
    tool_choice: "auto",
    reasoning: { effort: "medium" },
    prompt_cache_retention: "in_memory",
    text: { format: { type: "text" } },
    include: ["reasoning.encrypted_content"],
    input: "hi",
  };
  const respHash = computeCacheAffinityHash(RESPONSES, respBase);
  assert.equal(computeCacheAffinityHash(RESPONSES, { ...respBase, model: "gpt-5-mini", stream: true, max_output_tokens: 99, input: "other" }), respHash);
  assert.equal(computeCacheAffinityHash(RESPONSES, { ...respBase, instructions: "changed instructions" }), respHash);
  assert.equal(computeCacheAffinityHash(RESPONSES, { ...respBase, tool_choice: "required" }), respHash);
  assert.equal(computeCacheAffinityHash(RESPONSES, { ...respBase, text: { format: { type: "json_object" } } }), respHash);
  assert.equal(computeCacheAffinityHash(RESPONSES, { ...respBase, include: [] }), respHash);
  assert.equal(computeCacheAffinityHash(RESPONSES, { ...respBase, tools: [{ type: "function", name: "f" }] }), respHash);
  assert.notEqual(computeCacheAffinityHash(RESPONSES, { ...respBase, reasoning: { effort: "high" } }), respHash);
  assert.notEqual(computeCacheAffinityHash(RESPONSES, { ...respBase, prompt_cache_retention: "24h" }), respHash);
  assert.notEqual(computeCacheAffinityHash(RESPONSES, { ...respBase, tools: [{ type: "function", name: "g" }] }), respHash);

  // Chat tracks protocol, thinking/reasoning config, non-deferred tools, and cache TTL posture only (not tool_choice/response_format).
  const chatBase: JsonObject = {
    model: "gpt-5",
    tools: [{ type: "function", function: { name: "f" } }, { type: "function", function: { name: "def" }, defer_loading: true }],
    tool_choice: "auto",
    reasoning_effort: "medium",
    response_format: { type: "text" },
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  };
  const chatHash = computeCacheAffinityHash(CHAT, chatBase);
  assert.equal(computeCacheAffinityHash(CHAT, { ...chatBase, tool_choice: "none", response_format: { type: "json_object" } }), chatHash);
  assert.equal(computeCacheAffinityHash(CHAT, { ...chatBase, tools: [{ type: "function", function: { name: "f" } }] }), chatHash);
  assert.equal(computeCacheAffinityHash(CHAT, { ...chatBase, messages: [{ role: "user", content: [{ type: "text", text: "completely different text" }] }] }), chatHash);
  assert.notEqual(computeCacheAffinityHash(CHAT, { ...chatBase, reasoning_effort: "high" }), chatHash);
  assert.notEqual(computeCacheAffinityHash(CHAT, { ...chatBase, prompt_cache_retention: "24h" }), chatHash);
  assert.notEqual(computeCacheAffinityHash(CHAT, { ...chatBase, messages: [{ role: "user", content: [{ type: "text", text: "hi", ...marker1h }] }] }), chatHash);
  assert.notEqual(computeCacheAffinityHash(CHAT, { ...chatBase, tools: [{ type: "function", function: { name: "g" } }] }), chatHash);
});
