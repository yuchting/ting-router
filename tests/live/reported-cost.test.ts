import assert from "node:assert/strict";
import test from "node:test";
import { OpenRouterCostObserver } from "./reported-cost.ts";

const chat = (usage: unknown) => ({
  object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "" }, finish_reason: "stop" }], usage,
});

test("Chat reads the cost of the usage chunk, not upstream cost details", () => {
  const observer = new OpenRouterCostObserver("openai-chat");
  observer.observe({ object: "chat.completion.chunk", choices: [{ delta: { content: "text" } }] });
  observer.observe(chat({ cost_details: { upstream_inference_cost: 0.2 } }));
  observer.observe({ object: "chat.completion", usage: { cost: 0.1 } });
  assert.equal(observer.amount, null);
  observer.observe(chat({ cost: 0.000021, cost_details: { upstream_inference_cost: 0.2 } }));
  observer.observe(chat({ cost: 0.000021 }));
  observer.observe("[DONE]");
  assert.equal(observer.amount, 0.000021);
  assert.equal(JSON.stringify(observer), "{}");
});

test("Responses reads only nested usage from completed and incomplete events", () => {
  for (const status of ["completed", "incomplete"]) {
    const observer = new OpenRouterCostObserver("openai-responses");
    observer.observe({ type: "response.created", response: { usage: { cost: 0.1 } } });
    observer.observe({ type: "response.failed", response: { usage: { cost: 0.2 } } });
    observer.observe({ type: `response.${status}`, usage: { cost: 0.3 } });
    assert.equal(observer.amount, null);
    observer.observe({ type: `response.${status}`, response: { usage: { cost: 0.000003 } } });
    assert.equal(observer.amount, 0.000003);
  }
});

test("Messages takes only explicit numeric cost on message_delta; token usage alone is not a charge", () => {
  const observer = new OpenRouterCostObserver("anthropic-messages");
  observer.observe({ type: "message_start", message: { usage: { cost: 0 } } });
  observer.observe({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 15 } });
  observer.observe({ type: "message_stop", usage: { cost: 0.2 } });
  assert.equal(observer.amount, null);
  observer.observe({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { cost: 0.00004 } });
  assert.equal(observer.amount, 0.00004);
  observer.observe({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { cost: 0.00005 } });
  assert.equal(observer.amount, 0.00005);
});

test("malformed or absent data is unknown, but explicit zero is known", () => {
  const observer = new OpenRouterCostObserver("openai-chat");
  for (const event of [null, false, 42, [], {}, chat(null), chat({ cost: "0" }), chat({ cost: -1 }), chat({ cost: NaN }), chat({ cost: Infinity }), chat({ cost: null })]) {
    observer.observe(event);
    assert.equal(observer.amount, null);
  }
  observer.observe(chat({ cost: 0 }));
  assert.equal(observer.amount, 0);
});
