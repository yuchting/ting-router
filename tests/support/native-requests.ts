import type { Protocol } from "../../shared/provider-types.ts";

type Json = Record<string, unknown>;

/** Lists whose entries, and whose content parts, belong to the protocol. Everything below them is data of the client. */
const LISTS = new Set(["messages", "input", "system", "tools", "content"]);

/** The same JSON value with every key of the protocol's own objects in reverse order. Client data keeps its order. */
export function reversed(value: Json): Json {
  const entries = Object.entries(value).map(([name, member]): [string, unknown] => [name, LISTS.has(name) && Array.isArray(member) ? member.map((entry) => (typeof entry === "object" && entry !== null ? reversed(entry as Json) : entry)) : member]);
  return Object.fromEntries(entries.reverse());
}

/** The order of its properties decides the order of a structured answer, so it must survive. */
const SCHEMA = { type: "object", properties: { zebra: { type: "string" }, apple: { type: "string" } }, required: ["zebra", "apple"], additionalProperties: false };
const EPHEMERAL = { type: "ephemeral" };
const HOUR = { type: "ephemeral", ttl: "1h" };

/** What only a provider of the same protocol understands, without anything that belongs to one account. */
export const NATIVE: Record<Protocol, Json> = {
  "openai-chat": {
    messages: [
      { role: "developer", content: [{ type: "text", text: "Be brief." }], name: "dev" },
      { role: "user", content: [{ type: "text", text: "See" }, { type: "image_url", image_url: { url: "data:image/png;base64,AA==", detail: "low" } }, { type: "input_audio", input_audio: { data: "AA==", format: "wav" } }, { type: "file", file: { filename: "a.pdf", file_data: "AA==" } }, { type: "text", text: "" }] },
      { role: "assistant", content: null, reasoning_content: "thought", tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{ \"b\":1, \"a\":2 }" } }, { id: "c2", type: "custom", custom: { name: "g", input: "raw" } }] },
      { role: "tool", tool_call_id: "c1", content: [{ type: "text", text: "ok", vendor_part: 1 }] },
      { role: "tool", tool_call_id: "c2", content: "ok" },
      { role: "system", content: "late" },
      { role: "assistant", content: "done", reasoning: "alias", annotations: [{ type: "url_citation", url_citation: { url: "https://x.example", title: "x", start_index: 0, end_index: 1 } }] },
      { role: "user", content: "next", vendor_message: null },
    ],
    tools: [{ type: "function", function: { name: "f", parameters: SCHEMA, strict: true } }, { type: "custom", custom: { name: "g" } }],
    response_format: { type: "json_schema", json_schema: { name: "r", strict: true, schema: SCHEMA } },
    logprobs: true, top_logprobs: 2, seed: 7, frequency_penalty: 0.5, presence_penalty: -0.5, prompt_cache_key: "k", n: 2, stop: "END", temperature: 1.5, max_completion_tokens: 50, vendor_field: { b: null, a: [] }, user: null,
  },
  "openai-responses": {
    instructions: "Be brief.",
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "See" }, { type: "input_image", image_url: "data:image/png;base64,AA==", detail: "low" }, { type: "input_file", filename: "a.pdf", file_data: "AA==" }] },
      { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "thought" }], encrypted_content: null },
      { type: "message", id: "msg_1", role: "assistant", status: "completed", phase: "commentary", content: [{ type: "output_text", text: "x", annotations: [{ type: "url_citation", url: "https://x.example", title: "x", start_index: 0, end_index: 1 }], logprobs: [{ token: "x", logprob: -0.1, bytes: [120], top_logprobs: [] }] }] },
      { type: "function_call", id: "fc_1", call_id: "c1", name: "f", arguments: "{ \"b\":1 }", status: "incomplete" },
      { type: "function_call_output", call_id: "c1", output: [{ type: "input_text", text: "ok" }, { type: "input_image", image_url: "data:image/png;base64,AA==" }] },
      { type: "custom_tool_call", call_id: "c2", name: "g", input: "raw" }, { type: "custom_tool_call_output", call_id: "c2", output: "ok" },
      { type: "local_shell_call", id: "ls_1", call_id: "c3", status: "completed", action: { type: "exec", command: ["ls"], env: {} } }, { type: "local_shell_call_output", id: "ls_2", output: "{}" },
      { type: "apply_patch_call", call_id: "c4", status: "completed", operation: { type: "delete_file", path: "a" } }, { type: "apply_patch_call_output", call_id: "c4", status: "completed", output: "" },
      { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "q" } }, { type: "vendor_item", x: { b: 1, a: 2 } },
      { role: "user", content: "next", internal_chat_message_metadata_passthrough: { turn_id: "t" } },
    ],
    tools: [{ type: "function", name: "f", parameters: SCHEMA, strict: null }, { type: "custom", name: "g", format: { type: "text" } }, { type: "local_shell" }, { type: "apply_patch" }, { type: "web_search", search_context_size: "low" }],
    include: ["reasoning.encrypted_content"], store: true, prompt_cache_key: "k", prompt_cache_retention: "24h", reasoning: { effort: "low", summary: null }, client_metadata: { b: "1", a: "2" }, truncation: "auto", metadata: { a: "b" },
    text: { format: { type: "json_schema", name: "r", schema: SCHEMA, strict: true }, verbosity: "low" }, top_logprobs: 2, vendor_field: { b: null, a: [] },
  },
  "anthropic-messages": {
    max_tokens: 4096,
    system: [{ type: "text", text: "Rules", cache_control: HOUR }, { type: "text", text: "More" }],
    messages: [
      { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } }, { type: "document", source: { type: "base64", media_type: "application/pdf", data: "AA==" }, citations: { enabled: true }, title: null }, { type: "audio", source: { type: "base64", media_type: "audio/wav", data: "AA==" } }, { type: "text", text: "See", cache_control: EPHEMERAL }] },
      { role: "assistant", content: [{ type: "text", text: "x", citations: [{ type: "char_location", cited_text: "x", document_index: 0, document_title: null, start_char_index: 0, end_char_index: 1 }] }, { type: "server_tool_use", id: "s1", name: "web_search", input: { query: "q" } }, { type: "tool_use", id: "t1", name: "f", input: { zebra: "1", apple: "2" }, caller: { type: "code_execution_20260120", tool_id: "s1" } }, { type: "text", text: "after" }, { type: "tool_use", id: "t2", name: "f", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: [{ type: "text", text: "bad" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } }] }, { type: "tool_result", tool_use_id: "t2", content: "ok", cache_control: EPHEMERAL }, { type: "text", text: "next" }, { type: "vendor_block", x: { b: 1, a: 2 } }] },
      { role: "system", content: "late" },
    ],
    tools: [{ name: "f", input_schema: SCHEMA, cache_control: HOUR }, { name: "later", input_schema: SCHEMA, defer_loading: true }, { type: "bash_20250124", name: "bash" }, { type: "web_search_20250305", name: "web_search", max_uses: 2 }],
    thinking: { type: "adaptive", display: "summarized", block_binding: { prefix_mismatch_behavior: "error" } }, output_config: { effort: "high", format: { type: "json_schema", schema: SCHEMA } }, context_management: { edits: [{ type: "clear_tool_uses_20250919" }] }, metadata: { user_id: "u" },
    top_k: 5, stop_sequences: [], service_tier: "auto", vendor_field: { b: null, a: [] },
  },
};
