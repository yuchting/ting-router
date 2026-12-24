import http from "node:http";
import type { Protocol } from "../../shared/provider-types.ts";
import { listenLoopback, type Listening } from "./proxy.ts";

export interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  text: string;
  body: any;
}

type Reply = (res: http.ServerResponse, request: RecordedRequest) => unknown;

export interface FakeUpstream extends Listening {
  requests: RecordedRequest[];
  /** Responses the peer closed before they were finished. */
  canceled: number;
  reply: Reply;
}

/** A provider stand-in whose answer each test chooses. */
export async function startUpstream(): Promise<FakeUpstream> {
  const upstream = { requests: [] as RecordedRequest[], canceled: 0, reply: ((res) => res.writeHead(500).end()) as Reply };
  const server = http.createServer((req, res) => {
    let text = "";
    res.on("close", () => {
      if (!res.writableFinished) upstream.canceled += 1;
    });
    req.setEncoding("utf8").on("data", (chunk) => (text += chunk)).on("end", () => {
      const request = { method: req.method!, url: req.url!, headers: req.headers, text, body: text ? JSON.parse(text) : null };
      upstream.requests.push(request);
      void upstream.reply(res, request);
    });
  });
  return Object.assign(upstream, await listenLoopback(server));
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Reply {
  return (res) => res.writeHead(status, { "content-type": "application/json", ...headers }).end(typeof body === "string" ? body : JSON.stringify(body));
}

export function sse(chunks: string[], { end = true } = {}): Reply {
  return (res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const chunk of chunks) res.write(chunk);
    if (end) res.end();
  };
}

export const data = (value: unknown) => `data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`;
export const named = (value: { type: string }) => `event: ${value.type}\n${data(value)}`;

export const chatChunk = (delta: object, finish: string | null = null, extra: object = {}) =>
  data({ id: "chatcmpl-up", object: "chat.completion.chunk", created: 1, model: "real-model", choices: [{ index: 0, delta, finish_reason: finish }], ...extra });

const ARGS = '{"city":"Rome"}';

/** One answer, "Looking up." plus one tool call, in every provider format. */
export const TOOL_ANSWER: Record<Protocol, { body: object; events: string[] }> = {
  "openai-chat": {
    body: {
      id: "chatcmpl-up", object: "chat.completion", created: 1, model: "real-model",
      choices: [{
        index: 0, logprobs: null, finish_reason: "tool_calls",
        message: { role: "assistant", content: "Looking up.", refusal: null, tool_calls: [{ id: "call_2", type: "function", function: { name: "get_weather", arguments: ARGS } }] },
      }],
      usage: { prompt_tokens: 20, completion_tokens: 7, total_tokens: 27, prompt_tokens_details: { cached_tokens: 5 } },
    },
    events: [
      chatChunk({ role: "assistant", content: "" }),
      chatChunk({ content: "Looking " }),
      chatChunk({ content: "up." }),
      chatChunk({ tool_calls: [{ index: 0, id: "call_2", type: "function", function: { name: "get_weather", arguments: "" } }] }),
      chatChunk({ tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] }),
      chatChunk({ tool_calls: [{ index: 0, function: { arguments: '"Rome"}' } }] }),
      chatChunk({}, "tool_calls"),
      data({ id: "chatcmpl-up", object: "chat.completion.chunk", created: 1, model: "real-model", choices: [], usage: { prompt_tokens: 20, completion_tokens: 7, total_tokens: 27, prompt_tokens_details: { cached_tokens: 5 } } }),
      data("[DONE]"),
    ],
  },
  "anthropic-messages": {
    body: {
      id: "msg_up", type: "message", role: "assistant", model: "real-model", stop_reason: "tool_use", stop_sequence: null,
      content: [{ type: "text", text: "Looking up.", citations: null }, { type: "tool_use", id: "call_2", name: "get_weather", input: { city: "Rome" }, caller: { type: "direct" } }],
      usage: { input_tokens: 15, cache_read_input_tokens: 5, cache_creation_input_tokens: 0, output_tokens: 7 },
    },
    events: [
      named({ type: "message_start", message: { id: "msg_up", type: "message", role: "assistant", model: "real-model", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 15, cache_read_input_tokens: 5, cache_creation_input_tokens: 0, output_tokens: 1 } } } as never),
      named({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } as never),
      named({ type: "ping" }),
      named({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Looking " } } as never),
      named({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "up." } } as never),
      named({ type: "content_block_stop", index: 0 } as never),
      named({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "call_2", name: "get_weather", input: {} } } as never),
      named({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"city":' } } as never),
      named({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"Rome"}' } } as never),
      named({ type: "content_block_stop", index: 1 } as never),
      named({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 7 } } as never),
      named({ type: "message_stop" }),
    ],
  },
  "openai-responses": (() => {
    const message = { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Looking up.", annotations: [] }] };
    const call = { id: "fc_1", type: "function_call", call_id: "call_2", name: "get_weather", arguments: ARGS, status: "completed" };
    const response = (status: string, output: object[], usage: object | null) => ({
      id: "resp_up", object: "response", created_at: 1, status, model: "real-model", output, error: null, incomplete_details: null, instructions: null, metadata: {},
      parallel_tool_calls: true, temperature: 1, tool_choice: "auto", tools: [], top_p: 1, usage,
    });
    const usage = { input_tokens: 20, input_tokens_details: { cached_tokens: 5 }, output_tokens: 7, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 27 };
    const reasoning = { id: "rs_1", type: "reasoning", summary: [] };
    const events = [
      { type: "response.created", response: response("in_progress", [], null) },
      { type: "response.in_progress", response: response("in_progress", [], null) },
      { type: "response.output_item.added", output_index: 0, item: reasoning },
      { type: "response.output_item.done", output_index: 0, item: reasoning },
      { type: "response.output_item.added", output_index: 1, item: { ...message, status: "in_progress", content: [] } },
      { type: "response.content_part.added", output_index: 1, content_index: 0, item_id: "msg_1", part: { type: "output_text", text: "", annotations: [] } },
      { type: "response.output_text.delta", output_index: 1, content_index: 0, item_id: "msg_1", delta: "Looking ", logprobs: [] },
      { type: "response.output_text.delta", output_index: 1, content_index: 0, item_id: "msg_1", delta: "up.", logprobs: [] },
      { type: "response.output_text.done", output_index: 1, content_index: 0, item_id: "msg_1", text: "Looking up.", logprobs: [] },
      { type: "response.content_part.done", output_index: 1, content_index: 0, item_id: "msg_1", part: message.content[0] },
      { type: "response.output_item.done", output_index: 1, item: message },
      { type: "response.output_item.added", output_index: 2, item: { ...call, arguments: "", status: "in_progress" } },
      { type: "response.function_call_arguments.delta", output_index: 2, item_id: "fc_1", delta: '{"city":' },
      { type: "response.function_call_arguments.delta", output_index: 2, item_id: "fc_1", delta: '"Rome"}' },
      { type: "response.function_call_arguments.done", output_index: 2, item_id: "fc_1", arguments: ARGS },
      { type: "response.output_item.done", output_index: 2, item: call },
      { type: "response.completed", response: response("completed", [reasoning, message, call], usage) },
    ];
    return { body: response("completed", [reasoning, message, call], usage), events: events.map((event, index) => named({ ...event, sequence_number: index } as never)) };
  })(),
};
