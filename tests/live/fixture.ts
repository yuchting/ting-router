// A stand-in for the providers on loopback. It reads its answers from the requests alone, as a model would, and can misbehave on demand.
import type { ServerResponse } from "node:http";
import type { Protocol } from "../../shared/provider-types.ts";
import { chatChunk, data, json, named, sse, startUpstream, type FakeUpstream, type RecordedRequest } from "../support/fake-upstream.ts";
import type { Json } from "./plan.ts";

/**
 * - loop: asks for the tool again and again.
 * - hang: never answers.
 * - cut: breaks the answer off in the middle, after all of its text.
 * - endless: ends for lack of output tokens, after all of its text.
 * - wrong: answers with another text.
 * - no-tool: claims to have read the file, without having called the tool.
 * - echo-error, echo-answer: repeats the credential.
 */
export type Fault = "loop" | "hang" | "cut" | "endless" | "wrong" | "no-tool" | "echo-error" | "echo-answer" | { status: number };

export interface Fixture extends Pick<FakeUpstream, "origin" | "requests" | "close"> {
  fault: Fault | null;
}

type Step = { text: string } | { call: { name: string; input: Json } };

const protocolOf = (url: string): Protocol | null => (/\/chat\/completions$/.test(url) ? "openai-chat" : /\/responses$/.test(url) ? "openai-responses" : /\/v1\/messages(?:\?beta=true)?$/.test(url) ? "anthropic-messages" : null);

/** What the request asks for, by its last entry only. */
function nextStep(protocol: Protocol, body: Json, fault: Fault | null): Step {
  if (fault === "wrong") return { text: "Something else." };
  const last = ((body.messages ?? body.input) as Json[]).at(-1)!;
  const text = JSON.stringify(last).replaceAll('\\"', '"');
  const isResult = last.role === "tool" || last.type === "function_call_output" || text.includes('"tool_result"');
  const tool = (body.tools as Json[] | undefined)?.[0];
  const path = isResult ? undefined : /read the file (\/\S+?)\. /.exec(text)?.[1];
  if (tool && fault !== "no-tool" && (path !== undefined || fault === "loop")) {
    const { name, parameters, input_schema: schema } = (protocol === "openai-chat" ? tool.function : tool) as Json;
    const [field] = (schema ?? parameters).required as string[];
    return { call: { name, input: { [field!]: path ?? "note.txt" } } };
  }
  const parts = /"([0-9A-F]+)" and "([0-9A-F]+)"/.exec(text);
  return { text: parts ? `${parts[1]}-${parts[2]}` : (/[0-9A-F]{6,}-[0-9A-F]{6,}/.exec(text)?.[0] ?? "I have read it.") };
}

let calls = 0;

function events(protocol: Protocol, model: string, step: Step, isShort: boolean): string[] {
  const id = `call_${(calls += 1)}`;
  const call = "call" in step ? { id, name: step.call.name, input: step.call.input, text: JSON.stringify(step.call.input) } : null;
  const text = "text" in step ? step.text : "";
  if (protocol === "openai-chat") {
    const delta = call ? { role: "assistant", content: null, tool_calls: [{ index: 0, id, type: "function", function: { name: call.name, arguments: call.text } }] } : { role: "assistant", content: text };
    return [chatChunk(delta, null, { model }), chatChunk({}, isShort ? "length" : call ? "tool_calls" : "stop", { model, usage: { prompt_tokens: 50, completion_tokens: 9, total_tokens: 59 } }), data("[DONE]")];
  }
  if (protocol === "anthropic-messages") {
    const block = call ? { type: "tool_use", id, name: call.name, input: {} } : { type: "text", text: "" };
    const delta = call ? { type: "input_json_delta", partial_json: call.text } : { type: "text_delta", text };
    return [
      { type: "message_start", message: { id: `msg_${id}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 50, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: block },
      { type: "content_block_delta", index: 0, delta },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: isShort ? "max_tokens" : call ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 9 } },
      { type: "message_stop" },
    ].map((event) => named(event as never));
  }
  const status = isShort ? "incomplete" : "completed";
  const item = call ? { id: `fc_${id}`, type: "function_call", call_id: id, name: call.name, arguments: call.text, status } : { id: `msg_${id}`, type: "message", role: "assistant", status, content: [{ type: "output_text", text, annotations: [] }] };
  const response = (state: string, output: Json[]) => ({
    id: `resp_${id}`, object: "response", created_at: 1, status: state, model, output, error: null, incomplete_details: state === "incomplete" ? { reason: "max_output_tokens" } : null, usage: output.length > 0 ? { input_tokens: 50, output_tokens: 9, total_tokens: 59 } : null,
  });
  const at = { output_index: 0, item_id: item.id };
  return [
    { type: "response.created", response: response("in_progress", []) },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", ...(call ? { arguments: "" } : { content: [] }) } },
    ...(call
      ? [{ type: "response.function_call_arguments.delta", ...at, delta: call.text }, { type: "response.function_call_arguments.done", ...at, arguments: call.text }]
      : [{ type: "response.content_part.added", ...at, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }, { type: "response.output_text.delta", ...at, content_index: 0, delta: text }, { type: "response.output_text.done", ...at, content_index: 0, text }]),
    { type: "response.output_item.done", output_index: 0, item },
    { type: `response.${status}`, response: response(status, [item]) },
  ].map((event, index) => named({ ...event, sequence_number: index } as never));
}

function answer(res: ServerResponse, request: RecordedRequest, fault: Fault | null): unknown {
  const protocol = protocolOf(request.url);
  if (!protocol) return res.writeHead(404).end();
  if (fault === "hang") return undefined;
  const credential = String(request.headers["x-api-key"] ?? request.headers.authorization).replace(/^Bearer /, "");
  if (fault === "echo-error") return json({ error: { type: "invalid_request_error", message: `Your key ${credential} is not welcome.` } }, 400)(res, request);
  if (typeof fault === "object" && fault !== null) return json({ error: { type: "synthetic", message: "Synthetic failure." } }, fault.status)(res, request);
  const body = request.body as Json;
  const step = fault === "echo-answer" ? { text: `Your key is ${credential}, is it not?` } : nextStep(protocol, body, fault);
  const all = events(protocol, body.model as string, step, fault === "endless");
  // Comments are allowed at any place, and real providers send them while they wait.
  return sse([": waiting\n\n", ...(fault === "cut" ? all.slice(0, -2) : all)])(res, request);
}

export async function startFixture(): Promise<Fixture> {
  const upstream = await startUpstream();
  const fixture: Fixture = { origin: upstream.origin, requests: upstream.requests, close: upstream.close, fault: null };
  upstream.reply = (res, request) => answer(res, request, fixture.fault);
  return fixture;
}
