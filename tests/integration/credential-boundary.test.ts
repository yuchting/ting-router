import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Protocol } from "../../shared/provider-types.ts";
import { chatChunk, data, json, named, sse, TOOL_ANSWER } from "../support/fake-upstream.ts";
import { minimal, PROTOCOLS, PROVIDER_KEY, startInference, type InferenceSetup } from "../support/inference.ts";

const HEADER_SECRET = "synthetic-header-secret-9";
let setup: InferenceSetup;
afterEach(() => setup.stop());

const provider = (format: Protocol) => setup.providers.list().find((entry) => entry.format === format)!.id;
const configure = (apiKey: string, value = HEADER_SECRET) => {
  for (const format of PROTOCOLS) setup.providers.update(provider(format), { apiKey, headers: [{ name: "x-upstream-token", mode: "override", value }] });
};
/** Status, headers and body as one text, the way a client could search them. */
const everything = async (response: Response) => `${response.status} ${JSON.stringify([...response.headers])} ${await response.text()}`;
const codeOf = async (response: Response) => ((await response.json()) as { error: { code?: string; message: string } }).error;

/** A text answer in each format whose text is the given pieces. */
const textBody = (format: Protocol, text: string): object => {
  if (format === "openai-chat") return { ...TOOL_ANSWER[format].body, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: text } }] };
  if (format === "anthropic-messages") return { ...TOOL_ANSWER[format].body, content: [{ type: "text", text }], stop_reason: "end_turn" };
  return { ...TOOL_ANSWER[format].body, output: [{ id: "m", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] }] };
};
const textEvents = (format: Protocol, pieces: string[]): string[] => {
  if (format === "openai-chat") return [...pieces.map((content) => chatChunk({ content })), chatChunk({}, "stop"), data("[DONE]")];
  if (format === "anthropic-messages") {
    return [
      TOOL_ANSWER[format].events[0]!, named({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } as never),
      ...pieces.map((text) => named({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } as never)), named({ type: "content_block_stop", index: 0 } as never),
      named({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 7 } } as never), named({ type: "message_stop" }),
    ];
  }
  const at = { output_index: 0, content_index: 0, item_id: "m" };
  return [
    TOOL_ANSWER[format].events[0]!, named({ type: "response.output_item.added", output_index: 0, item: { id: "m", type: "message", role: "assistant", status: "in_progress", content: [] } } as never),
    ...pieces.map((delta) => named({ type: "response.output_text.delta", ...at, delta } as never)), named({ type: "response.completed", response: { ...textBody(format, pieces.join("")), status: "completed" } } as never),
  ];
};

test("provider errors keep a fixed set of fields and never the provider's own field names", async () => {
  setup = await startInference();
  configure(PROVIDER_KEY);
  const failure = {
    message: `Refused ${PROVIDER_KEY} and ${HEADER_SECRET}`, type: "invalid_request_error", code: "bad", param: "model",
    [PROVIDER_KEY]: "x", debug: { [HEADER_SECRET]: 1 }, details: { error_code: "known_code", [PROVIDER_KEY]: { deep: HEADER_SECRET }, note: "private" },
  };
  for (const client of PROTOCOLS) {
    for (const format of PROTOCOLS) {
      setup.upstream.reply = json({ error: failure }, 400, { "x-request-id": `req-${HEADER_SECRET}`, "retry-after": "3" });
      for (const stream of [false, true]) {
        const response = await setup.post(client, minimal(client, format, { stream }));
        assert.equal(response.headers.get("retry-after"), "3");
        assert.equal(response.headers.get("x-request-id"), null);
        const text = await response.text();
        assert.doesNotMatch(text, /synthetic|private|debug/);
        const { error } = JSON.parse(text);
        assert.equal(error.message, "Refused [hidden] and [hidden]");
        assert.deepEqual(Object.keys(error).sort(), client === "anthropic-messages" ? ["details", "message", "type"] : ["code", "message", "param", "type"]);
        if (client === "anthropic-messages") assert.deepEqual(error.details, { error_code: "known_code" });
      }
    }
  }
});

test("short credentials are hidden where they stand alone, without garbling other words", async () => {
  setup = await startInference();
  for (const [apiKey, message, shown] of [
    ["k7", "Key k7 is bad (k7), see k71 or ok7.", "Key [hidden] is bad ([hidden]), see k71 or ok7."],
    ["x", "extra x in text", "extra [hidden] in text"],
    ["pass", "bypass=pass", "by[hidden]=[hidden]"],
  ] as const) {
    configure(apiKey);
    setup.upstream.reply = json({ error: { message, code: apiKey, param: apiKey } }, 400, { "x-request-id": apiKey });
    const response = await setup.post("openai-chat", minimal("openai-chat"));
    assert.equal(response.headers.get("x-request-id"), null);
    assert.deepEqual((await response.json() as any).error, { message: shown, type: "invalid_request_error", param: null, code: "provider_error" });
    // The same short word in an ordinary answer is no echo.
    for (const stream of [false, true]) {
      setup.upstream.reply = stream ? sse(textEvents("openai-chat", [message])) : json(textBody("openai-chat", message));
      const answer = await setup.post("openai-chat", minimal("openai-chat", "openai-chat", { stream }));
      assert.equal(answer.status, 200);
      assert.ok((await answer.text()).includes(message), "answers are never rewritten");
    }
  }
});

test("the token inside a header value is hidden like the whole value", async () => {
  setup = await startInference();
  const token = "synthetic-upstream-tok-0123456789";
  setup.providers.update(provider("openai-chat"), { headers: [{ name: "x-upstream-authorization", mode: "override", value: `Bearer ${token}` }] });
  setup.upstream.reply = json({ error: { message: `Invalid token ${token}` } }, 400, { "x-request-id": `r-${token}` });
  const failed = await setup.post("openai-chat", minimal("openai-chat"));
  assert.equal(failed.headers.get("x-request-id"), null);
  assert.equal((await codeOf(failed)).message, "Invalid token [hidden]");
  setup.upstream.reply = json(textBody("openai-chat", token));
  assert.equal((await codeOf(await setup.post("openai-chat", minimal("openai-chat")))).code, "provider_credential_echo");
});

test("public words configured as a key or header do not cost the client its answer", async () => {
  setup = await startInference();
  const beta = "context-1m-2025-08-07";
  const id = provider("anthropic-messages");
  setup.providers.update(id, { apiKey: "lm-studio", headers: [{ name: "anthropic-beta", mode: "default", value: beta }, { name: "x-model", mode: "default", value: "real-model-4-20250514" }, { name: "x-tier", mode: "default", value: "1" }] });
  const words = `Install lm-studio, then use ${beta} with real-model-4-20250514.`;
  for (const client of PROTOCOLS) {
    for (const stream of [false, true]) {
      setup.upstream.reply = stream ? sse(textEvents("anthropic-messages", [words])) : json({ ...textBody("anthropic-messages", words), model: "real-model-4-20250514" });
      const response = await setup.post(client, minimal(client, "anthropic-messages", { stream }));
      assert.equal(response.status, 200);
      const text = await response.text();
      assert.ok(text.includes(words) && !text.includes("repeated a credential"), client);
    }
  }
  setup.upstream.reply = json({ error: { message: "slow" } }, 429, { "retry-after": "1" });
  assert.equal((await setup.post("anthropic-messages", minimal("anthropic-messages"))).headers.get("retry-after"), "1");
});

test("messages about the client's own request are not changed by provider values", async () => {
  setup = await startInference();
  configure("messages", "1");
  const error = await codeOf(await setup.post("openai-chat", minimal("openai-chat", "anthropic-messages", { messages: [{ role: "user", content: "a" }, { role: "system", content: "b" }] })));
  assert.match(error.message, /"messages\[1\]\.role"/);
});

test("an answer that repeats a credential is withheld in every pair of protocols", async () => {
  setup = await startInference();
  configure(PROVIDER_KEY);
  for (const secret of [PROVIDER_KEY, HEADER_SECRET]) {
    for (const client of PROTOCOLS) {
      for (const format of PROTOCOLS) {
        const label = `${client} via ${format}`;
        for (const body of [textBody(format, `It is ${secret}.`), { ...textBody(format, "ok"), vendor: { trace: [secret] } }, { ...textBody(format, "ok"), [secret]: 1 }]) {
          setup.upstream.reply = json(body);
          const response = await setup.post(client, minimal(client, format));
          assert.equal(response.status, 502, label);
          assert.equal(response.headers.get("x-should-retry"), "false");
          assert.equal((await everything(response)).includes(secret), false, label);
        }
        // Whole, in two halves, and in single characters.
        for (const pieces of [["It is ", secret, "."], ["It is ", secret.slice(0, 13), secret.slice(13), "."], ["It is ", ...secret, "."]]) {
          setup.upstream.reply = sse(textEvents(format, pieces));
          const response = await setup.post(client, minimal(client, format, { stream: true }));
          const text = await response.text();
          assert.doesNotMatch(text, /\[DONE\]|message_stop|response\.completed/, label);
          assert.match(text, /repeated a credential/, label);
          const sent = [...text.matchAll(/"(?:content|text|delta)":"([^"]*)"/g)].map((match) => match[1]).join("");
          assert.equal(sent.includes(secret.slice(0, 8)), false, `${label}: ${sent}`);
        }
      }
    }
  }
});

test("a credential in tool arguments, names and raw duplicate fields is withheld", async () => {
  setup = await startInference();
  const quoted = 'sk-"quoted\\key"-0123456789';
  configure(quoted);
  const call = (args: string) => chatChunk({ tool_calls: [{ index: 0, id: "a", type: "function", function: { name: "f", arguments: args } }] });
  const args = JSON.stringify({ key: quoted });
  for (const events of [
    [chatChunk({ content: "a" }), call(args.slice(0, 20)), chatChunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(20) } }] })],
    [chatChunk({ content: "a" }), chatChunk({ tool_calls: [{ index: 0, id: quoted, type: "function", function: { name: "f", arguments: "{}" } }] })],
  ]) {
    for (const client of PROTOCOLS) {
      setup.upstream.reply = sse([...events, chatChunk({}, "tool_calls"), data("[DONE]")]);
      const text = await (await setup.post(client, minimal(client, "openai-chat", { stream: true }))).text();
      assert.match(text, /repeated a credential/, client);
      assert.doesNotMatch(text, /0123456789/, client);
    }
  }
  configure(PROVIDER_KEY);
  setup.upstream.reply = sse([chatChunk({ content: "a" }), `data: {"choices":[],"x":"${PROVIDER_KEY}","x":"y"}\n\n`, chatChunk({}, "stop"), data("[DONE]")]);
  assert.equal((await everything(await setup.post("openai-chat", minimal("openai-chat", "openai-chat", { stream: true })))).includes(PROVIDER_KEY), false);
});

test("text that only resembles a credential arrives unchanged and in order", async () => {
  setup = await startInference();
  configure(PROVIDER_KEY);
  // The first eight characters match, then the text goes on differently, or ends.
  for (const pieces of [["Use sk-synth", "wave now", "."], ["ends with sk-synth"], ["sk-", "sk-synt", "sk-syntax"], ["production ", "x-upstream-token"]]) {
    for (const client of PROTOCOLS) {
      for (const format of PROTOCOLS) {
        setup.upstream.reply = sse(textEvents(format, pieces));
        const text = await (await setup.post(client, minimal(client, format, { stream: true }))).text();
        if (client === format) assert.equal(text, textEvents(format, pieces).join("").replaceAll('"model":"real-model"', `"model":"via-${format}"`));
        const sent = text.split("\n").filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(6)))
          .map((event) => event.choices?.[0]?.delta?.content ?? (event.type === "response.output_text.delta" ? event.delta : event.delta?.text) ?? "").join("");
        assert.equal(sent, pieces.join(""), `${client} via ${format}`);
      }
    }
  }
});

test("a held event is released when the stream goes on without completing a credential", async () => {
  setup = await startInference();
  const other = Array.from({ length: 80 }, () => chatChunk({ role: "assistant" }));
  setup.upstream.reply = sse([chatChunk({ content: "sk-synth" }), ...other], { end: false });
  const controller = new AbortController();
  const response = await setup.post("openai-chat", minimal("openai-chat", "openai-chat", { stream: true }), { signal: controller.signal });
  const { value } = await response.body!.getReader().read();
  assert.match(new TextDecoder().decode(value), /sk-synth/);
  controller.abort();
});

test("a stream that ends inside a credential does not deliver its larger part", async () => {
  setup = await startInference();
  setup.upstream.reply = sse(textEvents("openai-chat", ["It is ", PROVIDER_KEY.slice(0, -1)]));
  const text = await (await setup.post("openai-chat", minimal("openai-chat", "openai-chat", { stream: true }))).text();
  assert.doesNotMatch(text, /synthetic|\[DONE\]/);
  assert.match(text, /repeated a credential/);
});

test("errors inside a native Responses stream have the same fixed shape", async () => {
  setup = await startInference();
  const error = { code: "server_error", message: `down ${PROVIDER_KEY}`, [PROVIDER_KEY]: 1, internal: { host: "private" } };
  setup.upstream.reply = sse([TOOL_ANSWER["openai-responses"].events[0]!, named({ type: "response.failed", response: { id: "r", status: "failed", error } } as never)]);
  const text = await (await setup.post("openai-responses", minimal("openai-responses", "openai-responses", { stream: true }))).text();
  assert.deepEqual(JSON.parse(text.trim().split("\ndata: ").at(-1)!).response.error, { code: "server_error", message: "down [hidden]" });
});
