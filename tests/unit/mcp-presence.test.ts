import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { detectMcpTools, hasDeclaredTools, matchesMcpToolName, requiredMcpTools } from "../../server/mcp/presence.ts";
import type { JsonObject } from "../../server/inference/json.ts";

const loadFixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`../fixtures/mcp-clients/${name}`, import.meta.url), "utf8")) as { request: JsonObject };

test("requiredMcpTools derives exact tool requirements from revision rules", () => {
  assert.deepEqual(requiredMcpTools([]), []);
  assert.deepEqual(
    requiredMcpTools([{ type: "prompt-pack", version: 1, options: { pack: "caveman", version: 1, sha256: "a".repeat(64) } }]),
    [],
  );
  assert.deepEqual(
    requiredMcpTools([{ type: "prompt-pack", version: 1, options: { pack: "caveman", version: 1, sha256: "a".repeat(64), mode: "inline" } }]),
    [],
  );
  assert.deepEqual(
    requiredMcpTools([{ type: "prompt-pack", version: 1, options: { pack: "caveman", version: 1, sha256: "a".repeat(64), mode: "recallable" } }]),
    ["ting_router_read_skill"],
  );
  // Duplicate slug: first wins (inline overrides later recallable).
  assert.deepEqual(
    requiredMcpTools([
      { type: "prompt-pack", version: 1, options: { pack: "caveman", version: 1, sha256: "a".repeat(64), mode: "inline" } },
      { type: "prompt-pack", version: 1, options: { pack: "caveman", version: 2, sha256: "b".repeat(64), mode: "recallable" } },
    ]),
    [],
  );
  // headroom-compress detector: EVERY mode (ccr, lossless, lossy_inline, or omitted) requires ting_router_retrieve_context.
  assert.deepEqual(
    requiredMcpTools([{ type: "headroom-compress", version: 1, options: {} }]),
    ["ting_router_retrieve_context"],
  );
  for (const mode of ["ccr", "lossless", "lossy_inline"]) {
    assert.deepEqual(
      requiredMcpTools([{ type: "headroom-compress", version: 1, options: { mode } }]),
      ["ting_router_retrieve_context"],
      mode,
    );
  }
  assert.deepEqual(
    requiredMcpTools([
      { type: "prompt-pack", version: 1, options: { pack: "caveman", version: 1, sha256: "a".repeat(64), mode: "recallable" } },
      { type: "headroom-compress", version: 1, options: { mode: "ccr" } },
    ]),
    ["ting_router_read_skill", "ting_router_retrieve_context"],
  );
});

test("matchesMcpToolName matches exact boundaries only and rejects substrings", () => {
  for (const name of [
    "ting_router_read_skill",
    "mcp__ting__ting_router_read_skill",
    "mcp__ting-router__ting_router_read_skill",
    "mcp__ting_router__ting_router_read_skill",
    "mcp__my_mcp__ting_router_read_skill",
    "mcp__my-server.1__ting_router_read_skill",
    "mcp__my_server.1__ting_router_read_skill",
    "ting_ting_router_read_skill",
    "ting-router_ting_router_read_skill",
    "ting_router_ting_router_read_skill",
    "my_docs_ting_router_read_skill",
    "my_docs_1_ting_router_read_skill",
    "My_Server_2_ting_router_read_skill",
  ]) {
    assert.equal(matchesMcpToolName(name, "ting_router_read_skill"), true, name);
    assert.equal(matchesMcpToolName(name, "ting_router_retrieve_context"), false, name);
  }

  for (const bad of [
    "xting_router_read_skill",
    "ting_router_read_skill_extra",
    "foo_ting_router_read_skill_bar",
    "_ting_router_read_skill",
    "mcp____ting_router_read_skill",
    "mcp__a__b__ting_router_read_skill",
    "mcp__a__b_ting_router_read_skill",
    "mcp__a___ting_router_read_skill",
    "a__b_ting_router_read_skill",
    "my__srv_ting_router_read_skill",
    "ting_router_read_skill2",
    "my server_ting_router_read_skill",
    "",
  ]) {
    assert.equal(matchesMcpToolName(bad, "ting_router_read_skill"), false, bad);
  }
});

test("detectMcpTools handles Anthropic defer_loading, mcp_toolset, and ToolSearch deferred text safely", () => {
  // Standard and defer_loading declarations
  assert.deepEqual(
    detectMcpTools(
      "anthropic-messages",
      {
        tools: [
          { name: "mcp__custom__ting_router_read_skill", defer_loading: true },
          { name: "mcp__custom__ting_router_retrieve_context" },
        ],
      },
      ["ting_router_read_skill", "ting_router_retrieve_context"],
    ),
    { found: ["ting_router_read_skill", "ting_router_retrieve_context"], missing: [] },
  );

  // Anthropic mcp_toolset: matches explicit enabled configs only; rejects disabled or bare toolsets.
  assert.deepEqual(
    detectMcpTools(
      "anthropic-messages",
      {
        tools: [
          {
            type: "mcp_toolset",
            mcp_server_name: "ting-router",
            configs: {
              ting_router_read_skill: { enabled: true },
              ting_router_retrieve_context: { enabled: false },
            },
          },
        ],
      },
      ["ting_router_read_skill", "ting_router_retrieve_context"],
    ),
    { found: ["ting_router_read_skill"], missing: ["ting_router_retrieve_context"] },
  );
  assert.deepEqual(
    detectMcpTools(
      "anthropic-messages",
      { tools: [{ type: "mcp_toolset", mcp_server_name: "ting-router" }] },
      ["ting_router_read_skill"],
    ),
    { found: [], missing: ["ting_router_read_skill"] },
  );

  // XML deferred-tool listings require ToolSearch in tools[].
  const xmlBody: JsonObject = {
    tools: [{ name: "ToolSearch" }],
    messages: [
      {
        role: "user",
        content: "<available-deferred-tools>\n- mcp__tr__ting_router_read_skill\n</available-deferred-tools>",
      },
    ],
  };
  assert.deepEqual(detectMcpTools("anthropic-messages", xmlBody, ["ting_router_read_skill"]), {
    found: ["ting_router_read_skill"],
    missing: [],
  });
  assert.deepEqual(
    detectMcpTools("anthropic-messages", { ...xmlBody, tools: [{ name: "Read" }] }, ["ting_router_read_skill"]),
    { found: [], missing: ["ting_router_read_skill"] },
    "must not scan text without ToolSearch",
  );

  // Prose mentioning tool name inside system-reminder or user prompt must not match.
  assert.deepEqual(
    detectMcpTools(
      "anthropic-messages",
      {
        tools: [{ name: "ToolSearch" }],
        messages: [
          {
            role: "user",
            content: "<system-reminder>Please call ting_router_read_skill when needed.</system-reminder>",
          },
        ],
      },
      ["ting_router_read_skill"],
    ),
    { found: [], missing: ["ting_router_read_skill"] },
  );

  // Tool-less request reports all required tools missing.
  assert.deepEqual(
    detectMcpTools("openai-chat", { messages: [{ role: "user", content: "ting_router_read_skill" }] }, ["ting_router_read_skill"]),
    { found: [], missing: ["ting_router_read_skill"] },
  );

  // Classic OpenAI Chat <alias>_<tool> declaration matches.
  assert.deepEqual(
    detectMcpTools(
      "openai-chat",
      { tools: [{ type: "function", function: { name: "ting-router_ting_router_read_skill" } }] },
      ["ting_router_read_skill"],
    ),
    { found: ["ting_router_read_skill"], missing: [] },
  );
});

test("detectMcpTools matches captured real-client fixtures accurately", () => {
  const both = ["ting_router_read_skill", "ting_router_retrieve_context"] as const;

  const claudeEager = loadFixture("claude-eager.json");
  assert.deepEqual(detectMcpTools("anthropic-messages", claudeEager.request, both), { found: [...both], missing: [] });

  const claudeDeferred = loadFixture("claude-deferred.json");
  assert.deepEqual(detectMcpTools("anthropic-messages", claudeDeferred.request, both), { found: [...both], missing: [] });
  const withoutToolSearch: JsonObject = {
    ...claudeDeferred.request,
    tools: (claudeDeferred.request.tools as Array<{ name?: string }>).filter((t) => t.name !== "ToolSearch"),
  };
  assert.deepEqual(detectMcpTools("anthropic-messages", withoutToolSearch, both), { found: [], missing: [...both] });

  const codex = loadFixture("codex.json");
  assert.deepEqual(detectMcpTools("openai-responses", codex.request, both), { found: [...both], missing: [] });

  const codex2026 = loadFixture("codex-2026.json");
  assert.deepEqual(detectMcpTools("openai-responses", codex2026.request, both), { found: [...both], missing: [] });

  // OpenCode v2.7.0 Code Mode (default) lists only server alias `- ting-router` without tool names -> strict check reports missing.
  const opencode = loadFixture("opencode.json");
  assert.deepEqual(detectMcpTools("openai-chat", opencode.request, both), { found: [], missing: [...both] });

  // OpenCode v2.7.0 with `"codemode": false` declares direct `<normalized-server>_<tool>` functions -> strict check passes.
  const opencodeDirect = loadFixture("opencode-direct.json");
  assert.deepEqual(detectMcpTools("openai-chat", opencodeDirect.request, both), { found: [...both], missing: [] });
});

test("hasDeclaredTools checks protocol-specific tool declarations including built-ins and input items", () => {
  // OpenAI Chat
  assert.equal(hasDeclaredTools("openai-chat", { messages: [{ role: "user", content: "hi" }] }), false);
  assert.equal(hasDeclaredTools("openai-chat", { messages: [], tools: [] }), false);
  assert.equal(hasDeclaredTools("openai-chat", { messages: [], tools: [{ type: "function", function: { name: "f" } }] }), true);
  assert.equal(hasDeclaredTools("openai-chat", { messages: [], tools: [{ type: "function", function: { name: "f" } }], tool_choice: "none" }), true);
  assert.equal(hasDeclaredTools("openai-chat", { messages: [], functions: [{ name: "legacy" }] }), true);
  assert.equal(hasDeclaredTools("openai-chat", { messages: [], functions: [] }), false);
  assert.equal(hasDeclaredTools("openai-chat", { messages: [], web_search_options: {} }), true);
  assert.equal(hasDeclaredTools("openai-chat", { messages: [], web_search_options: null }), false);
  // Tool history without declared tools -> false
  assert.equal(
    hasDeclaredTools("openai-chat", {
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: "ok" },
      ],
    }),
    false,
  );
  // Cross-protocol fields do not count on Chat
  assert.equal(hasDeclaredTools("openai-chat", { messages: [], mcp_servers: [{ type: "url", name: "m", url: "https://example.com" }] }), false);

  // Anthropic Messages
  assert.equal(hasDeclaredTools("anthropic-messages", { max_tokens: 64, messages: [{ role: "user", content: "hi" }] }), false);
  assert.equal(hasDeclaredTools("anthropic-messages", { max_tokens: 64, messages: [], tools: [] }), false);
  assert.equal(hasDeclaredTools("anthropic-messages", { max_tokens: 64, messages: [], tools: [{ name: "Bash", input_schema: { type: "object" } }] }), true);
  assert.equal(hasDeclaredTools("anthropic-messages", { max_tokens: 64, messages: [], tools: [{ type: "web_search_20250305", name: "web_search" }] }), true);
  assert.equal(hasDeclaredTools("anthropic-messages", { max_tokens: 64, messages: [], tools: [{ type: "mcp_toolset", mcp_server_name: "s" }] }), true);
  assert.equal(hasDeclaredTools("anthropic-messages", { max_tokens: 64, messages: [], tools: [{ name: "deferred", defer_loading: true }] }), true);
  assert.equal(hasDeclaredTools("anthropic-messages", { max_tokens: 64, messages: [], tools: [{ name: "f" }], tool_choice: { type: "none" } }), true);
  assert.equal(hasDeclaredTools("anthropic-messages", { max_tokens: 64, messages: [], mcp_servers: [{ type: "url", name: "m", url: "https://example.com" }] }), true);
  assert.equal(hasDeclaredTools("anthropic-messages", { max_tokens: 64, messages: [], mcp_servers: [] }), false);
  assert.equal(
    hasDeclaredTools("anthropic-messages", {
      max_tokens: 64,
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "f", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
      ],
    }),
    false,
  );

  // OpenAI Responses
  assert.equal(hasDeclaredTools("openai-responses", { input: [{ role: "user", content: "hi" }] }), false);
  assert.equal(hasDeclaredTools("openai-responses", { input: [], tools: [] }), false);
  assert.equal(hasDeclaredTools("openai-responses", { input: [], tools: [{ type: "function", name: "f" }] }), true);
  assert.equal(hasDeclaredTools("openai-responses", { input: [], tools: [{ type: "web_search" }] }), true);
  assert.equal(hasDeclaredTools("openai-responses", { input: [], tools: [{ type: "local_shell" }] }), true);
  assert.equal(hasDeclaredTools("openai-responses", { input: [], tools: [{ type: "namespace", name: "ns", tools: [] }] }), true);
  assert.equal(hasDeclaredTools("openai-responses", { input: [], tools: [{ type: "mcp", server_label: "s", server_url: "https://example.com" }] }), true);
  assert.equal(hasDeclaredTools("openai-responses", { input: [], tools: [{ type: "function", name: "f" }], tool_choice: "none" }), true);
  assert.equal(hasDeclaredTools("openai-responses", { input: [{ type: "additional_tools", role: "developer", tools: [{ type: "function", name: "f" }] }] }), true);
  assert.equal(hasDeclaredTools("openai-responses", { input: [{ type: "additional_tools", role: "developer", tools: [] }] }), false);
  assert.equal(hasDeclaredTools("openai-responses", { input: [{ type: "configuration_update", tools: { add: [{ definition: { type: "function", name: "f" } }] } }] }), true);
  assert.equal(hasDeclaredTools("openai-responses", { input: [{ type: "configuration_update", tools: { replace: [{ definition: { type: "function", name: "f" } }] } }] }), true);
  assert.equal(hasDeclaredTools("openai-responses", { input: [{ type: "configuration_update", tools: { replace: [] } }] }), false);
  assert.equal(hasDeclaredTools("openai-responses", { input: [{ type: "configuration_update", tools: { remove: [{ name: "f" }] } }] }), false);
  assert.equal(
    hasDeclaredTools("openai-responses", {
      input: [
        { type: "function_call", call_id: "c1", name: "f", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: "ok" },
      ],
    }),
    false,
  );
  // Cross-protocol fields do not count on Responses
  assert.equal(hasDeclaredTools("openai-responses", { input: [], web_search_options: {} }), false);
  assert.equal(hasDeclaredTools("openai-responses", { input: [], functions: [{ name: "f" }] }), false);
});
