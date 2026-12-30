// The translation that only a Combo uses. The same through a server is in tests/integration/combo-translation.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Protocol } from "../../shared/provider-types.ts";
import { bestEffort, TARGETS } from "../../server/inference/best-effort.ts";
import { JsonWork, WorkBudget } from "../../server/inference/budget.ts";
import { DEFAULT_LIMITS, DIALECTS } from "../../server/inference/gateway.ts";
import { encodeCloudCodeBody } from "../../server/inference/google-cloudcode.ts";
import { encodeInteractionsBody } from "../../server/inference/google-interactions.ts";
import { NATIVE } from "../support/native-requests.ts";

type Json = Record<string, any>;
type Target = keyof typeof TARGETS;
const [CHAT, RESPONSES, MESSAGES] = ["openai-chat", "openai-responses", "anthropic-messages"] as const satisfies Protocol[];
const json = () => new JsonWork(DEFAULT_LIMITS, new WorkBudget(DEFAULT_LIMITS.maxWorkBytes), "request");
const decode = (protocol: Protocol, body: Json) => DIALECTS[protocol].decodeRequest({ model: "m", ...structuredClone(body) });
const read = (protocol: Protocol, body: Json, target: Target) => bestEffort(decode(protocol, body), TARGETS[target], json());
const encode = (protocol: Protocol, body: Json, target: Protocol) => DIALECTS[target].encodeRequest(read(protocol, body, target), "up", json()) as Json;
const user = (...content: Json[]) => ({ role: "user", content });
const PNG = { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } };

test("one canonical form serves every target, unchanged, and nothing of the client's protocol is left in a result", () => {
  for (const protocol of [CHAT, RESPONSES, MESSAGES]) {
    const body = protocol === MESSAGES ? { ...NATIVE[MESSAGES], messages: [...(NATIVE[MESSAGES].messages as Json[]), { role: "user", content: "last" }] } : NATIVE[protocol];
    const core = decode(protocol, body);
    const before = JSON.stringify(core);
    for (const target of Object.keys(TARGETS) as Target[]) {
      const results = [0, 1].map(() => JSON.stringify(bestEffort(core, TARGETS[target], json())));
      assert.equal(results[0], results[1]);
      assert.doesNotMatch(results[0]!, /opaque|"native"|refusal|vendor|cache_control/, `${protocol} to ${target}`);
    }
    assert.equal(JSON.stringify(core), before);
  }
});

test("the Interactions API of Google gets media, the mark of a failed result and a schema", () => {
  const schema = { type: "object", properties: {} };
  const body = {
    max_tokens: 9, output_config: { format: { type: "json_schema", schema } },
    messages: [user(PNG, { type: "text", text: "a" }), { role: "assistant", content: [{ type: "tool_use", id: "t", name: "f", input: {} }, { type: "tool_use", id: "u", name: "f", input: {} }] }, user({ type: "tool_result", tool_use_id: "t", is_error: true, content: [PNG, { type: "text", text: "bad" }] }, { type: "tool_result", tool_use_id: "u", content: "ok" })],
  };
  const { input, response_format: format } = encodeInteractionsBody(read(MESSAGES, body, "google-interactions"), "gemini-4-hydrogen") as Json;
  const image = { type: "image", data: "AA==", mime_type: "image/png" };
  assert.deepEqual(input[0].content, [image, { type: "text", text: "a" }]);
  assert.deepEqual(input.slice(3), [{ type: "function_result", call_id: "t", result: [image, { type: "text", text: "bad" }], is_error: true }, { type: "function_result", call_id: "u", result: "ok", is_error: false }]);
  assert.deepEqual(format, { type: "text", mime_type: "application/json", schema });
  // How Cloud Code takes media is not documented, so only the texts go there, and a prompt of nothing else does not.
  const { request } = encodeCloudCodeBody(read(MESSAGES, body, "google-cloudcode"), "gemini-3-flash", { antigravity: false }) as Json;
  assert.deepEqual(request.contents[0].parts, [{ text: "a" }]);
  assert.throws(() => read(MESSAGES, { max_tokens: 9, messages: [user(PNG)] }, "google-cloudcode"), { status: 400, kind: "candidate", param: "messages" });
});

test("calls and results stay together when a provider numbers its calls anew, or a call cannot be read", () => {
  const call = (id: string, args = "{}") => ({ id, type: "function", function: { name: "f", arguments: args } });
  const round = (...calls: Json[]) => [{ role: "assistant", content: null, tool_calls: calls }, ...calls.map(({ id }) => ({ role: "tool", tool_call_id: id, content: "r" })), { role: "user", content: "next" }];
  const messages = [{ role: "user", content: "a" }, ...round(call("0", "{broken"), { id: "1", type: "vendor_call" }), ...round(call("0"), call("1"))];
  const ids = (encode(CHAT, { messages }, MESSAGES).messages as Json[]).flatMap(({ content }) => content as Json[]).flatMap((block) => block.id ?? block.tool_use_id ?? []);
  assert.deepEqual(ids, ["0", "1", "0", "1"], "only those of the second round");
  // Reasoning in a form of its own does not cost the answer around it.
  const odd = { role: "assistant", reasoning: { text: "x" }, content: "said", tool_calls: [call("0")] };
  assert.deepEqual((encode(CHAT, { messages: [{ role: "user", content: "a" }, odd, { role: "tool", tool_call_id: "0", content: "r" }] }, MESSAGES).messages as Json[])[1]!.content.map(({ type }: Json) => type), ["text", "tool_use"]);
});

test("texts keep their place whatever is written next to them", () => {
  const messages = [
    user({ type: "search_result", title: "t", source: "s", content: [{ type: "text", text: "found" }] }, { type: "document", source: { type: "content", content: [{ type: "text", text: "inside" }, PNG] } }),
    { role: "assistant", content: [{ type: "compaction", content: "summary" }, { type: "text", text: "b", citations: [{ type: "char_location", cited_text: "x" }] }] },
    { role: "user", content: "c" },
  ];
  assert.deepEqual(encode(MESSAGES, { max_tokens: 9, messages }, CHAT).messages, [
    { role: "user", content: [{ type: "text", text: "found" }, { type: "text", text: "inside" }, { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] },
    { role: "assistant", content: [{ type: "text", text: "summary" }, { type: "text", text: "b" }] }, { role: "user", content: "c" },
  ]);
  const refused = [{ role: "user", content: "a" }, { role: "assistant", content: null, refusal: "No." }, { role: "user", content: "b" }];
  assert.deepEqual((encode(CHAT, { messages: refused }, RESPONSES).input as Json[]).map(({ content }) => content), ["a", "No.", "b"]);
});

test("a tool that was taken away in the course of the conversation is not offered", () => {
  const change = (type: string, name: string) => ({ role: "system", content: [{ type, tool: { type: "tool_reference", name } }] });
  const tools = ["f", "g", "h"].map((name) => ({ name, input_schema: { type: "object" } }));
  const messages = [{ role: "user", content: "a" }, change("tool_removal", "f"), change("tool_removal", "g"), { role: "assistant", content: "b" }, { role: "user", content: "c" }, change("tool_addition", "g")];
  const { tools: offered, messages: sent } = encode(MESSAGES, { max_tokens: 9, tools, messages }, CHAT);
  assert.deepEqual(offered.map((tool: Json) => tool.function.name), ["g", "h"]);
  assert.deepEqual(sent.map(({ role }: Json) => role), ["user", "assistant", "user"]);
});

test("a credential for another service is found wherever tools can be, and never named", () => {
  const mcp = { type: "mcp", server_label: "s", server_url: "https://mcp.example", authorization: "synthetic-token" };
  const input = (...items: Json[]) => ({ input: [{ role: "user", content: "a" }, ...items, { role: "user", content: "b" }] });
  const cases: [Json, string][] = [
    [{ ...input(), tools: [mcp] }, "tools"], [input({ type: "additional_tools", role: "developer", tools: [mcp] }), "input"],
    [input({ type: "configuration_update", tools: { add: [{ definition: mcp }] } }), "input"], [{ ...input(), tools: [{ type: "code_interpreter", container: { type: "auto", network_policy: { type: "allowlist", domain_secrets: [{ value: "synthetic-token" }] } } }] }, "tools"],
  ];
  for (const [body, param] of cases) assert.throws(() => read(RESPONSES, body, CHAT), (error: any) => error.param === param && error.kind === "candidate" && error.status === 400 && !error.message.includes("synthetic"));
  // Without one, the tools of the server are only left out.
  assert.deepEqual(read(RESPONSES, { ...input(), tools: [{ ...mcp, authorization: null, headers: {} }] }, CHAT).tools, []);
});
