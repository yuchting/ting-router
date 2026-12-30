// The form of the requests that the unmodified Claude Code 2.1.358 has sent to a local fixture, recorded with
// tests/harness/real-clients.ts. Texts, paths and IDs are synthetic, and the schema of the tool is shortened.
type Json = Record<string, any>;

const MARKER = { cache_control: { type: "ephemeral" } };
const SESSION = "22222222-2222-4222-8222-111111111111";
export const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGM4IScnJ3eCAUIBABx+BBGnsrl2AAAAAElFTkSuQmCC";

/** What only a Messages provider understands: neither these names nor these values may reach another one. */
export const SOURCE_ONLY = /cache_control|metadata|user_id|device_id|context_management|clear_thinking|output_config|"thinking"|display|updates|signature|x-anthropic-billing-header|cc_version|is_error|anthropic|claude-code|beta/i;

export const CLAUDE_HEADERS = {
  "anthropic-beta": "claude-code-20250219,interleaved-thinking-2025-05-14,context-management-2025-06-27,thinking-token-count-2026-05-13,effort-2025-11-24,thinking-display-updates-2026-08-18",
  "user-agent": "claude-cli/2.1.358 (external, sdk-cli)", "x-claude-code-session-id": SESSION,
};
/** Goes with the headers. */
export const CLAUDE_QUERY = "?beta=true";

export const READ_TOOL = {
  name: "Read", description: "read files, images, PDFs, notebooks",
  input_schema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { file_path: { description: "The absolute path to the file to read", type: "string" }, limit: { type: "integer", exclusiveMinimum: 0, maximum: 9007199254740991 } }, required: ["file_path"], additionalProperties: false },
};
export const INSTRUCTIONS = ["You are a synthetic agent.", "CWD: /work\nDate: 2026-12-30"];

/** The defaults of the client. */
export function claudeRequest(messages: Json[]): Json {
  return {
    model: "best", messages,
    system: [{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1.358.b9d; cc_entrypoint=sdk-cli;" }, ...INSTRUCTIONS.map((text) => ({ type: "text", text, ...MARKER }))],
    tools: [READ_TOOL],
    metadata: { user_id: JSON.stringify({ device_id: "0".repeat(64), account_uuid: "", session_id: SESSION, cc_entrypoint: "sdk-cli" }) },
    max_tokens: 32000, thinking: { type: "adaptive", display: "updates" }, context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] }, output_config: { effort: "high" }, stream: true,
  };
}

/** A prompt with an image, an answer with signed thinking and a call, and its result, which is an error. */
export const CLAUDE_TOOL_TURN: Json[] = [
  { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: PIXEL } }, { type: "text", text: "Read the file." }] },
  { role: "assistant", content: [{ type: "thinking", thinking: "about one", signature: "synthetic-signature-one" }, { type: "text", text: "Reading." }, { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/work/missing.txt" } }] },
  { role: "user", content: [{ type: "tool_result", content: "File does not exist.", is_error: true, tool_use_id: "toolu_1", ...MARKER }] },
];
