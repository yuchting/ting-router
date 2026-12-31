import assert from "node:assert/strict";
import { test } from "node:test";
import { assessReplay, ReasoningWitness } from "./reasoning.ts";
import { StreamWitness } from "./stream-witness.ts";

const event = (json: unknown) => `data: ${JSON.stringify(json)}\n\n`;

const observe = (...args: ConstructorParameters<typeof ReasoningWitness>) => {
  const reasoning = new ReasoningWitness(...args);
  const stream = new StreamWitness((frame) => reasoning.observe(frame));
  const inspect = (body: object, id: string | null) => reasoning.inspect(body, id, stream.failed);
  return { feed: (text: string) => stream.feed(Buffer.from(text)), stream, inspect, result: (body: object, id: string) => inspect(body, id).replay };
};

test("Messages requires the ordered thinking content and signature before the matching tool use", () => {
  const proof = observe("anthropic-messages");
  const bytes = Buffer.from([
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "résumé" } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "synthetic" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_a" } },
  ].map(event).join(""));
  for (const byte of bytes) proof.stream.feed(Buffer.from([byte]));
  const thinking = { type: "thinking", thinking: "résumé", signature: "synthetic" };
  const call = { type: "tool_use", id: "toolu_a" };
  const check = (...content: unknown[]) => proof.result({ messages: [{ role: "assistant", content }] }, "toolu_a");
  assert.equal(check(thinking, call), "verified");
  assert.equal(check(call), "not_replayed");
  assert.equal(check({ ...thinking, signature: "different" }, call), "not_replayed");
  assert.equal(check({ ...thinking, thinking: "different" }, call), "not_replayed");
  assert.equal(check(call, thinking), "not_replayed");
});

test("Responses compares ordered reasoning items including encrypted content and summary", () => {
  const proof = observe("openai-responses");
  const open = { type: "reasoning", id: "rs_a", summary: [], encrypted_content: "synthetic" };
  const reasoning = { ...open, summary: [{ type: "summary_text", text: "summary" }] };
  const call = { type: "function_call", call_id: "call_a" };
  for (const item of [open, reasoning, call]) proof.feed(event({ type: item === open ? "response.output_item.added" : "response.output_item.done", item }));
  assert.equal(proof.result({ input: [reasoning, call] }, "call_a"), "verified");
  assert.equal(proof.result({ input: [call] }, "call_a"), "not_replayed");
  assert.equal(proof.result({ input: [{ ...reasoning, encrypted_content: "different" }, call] }, "call_a"), "not_replayed");
  assert.equal(proof.result({ input: [{ ...reasoning, summary: [] }, call] }, "call_a"), "not_replayed");
});

test("Chat accepts the documented plaintext alias but detects lost plaintext or trace details", () => {
  const proof = observe("openai-chat");
  const call = [{ id: "call_a" }];
  const check = (details: object) => proof.result({ messages: [{ role: "assistant", tool_calls: call, ...details }] }, "call_a");
  const feed = (delta: unknown) => proof.feed(event({ choices: [{ index: 0, delta }] }));
  feed({ reasoning: "first " });
  feed({ reasoning: "second" });
  feed({ tool_calls: call });
  assert.equal(check({ reasoning_content: "first second" }), "verified");
  assert.equal(check({ reasoning: "second" }), "not_replayed");
  const detail = { type: "reasoning.encrypted", data: "synthetic", id: "trace", index: 0 };
  feed({ reasoning_details: [detail] });
  assert.equal(check({ reasoning_details: [detail] }), "verified");
  assert.equal(check({ reasoning: "first second" }), "not_replayed");
  assert.equal(check({ reasoning_details: [{ ...detail, data: "different" }] }), "not_replayed");
});

test("observed tool turns without reasoning are not verified on any protocol", () => {
  const id = "call_a";
  for (const [protocol, frame, request] of [
    ["anthropic-messages", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id } }, { messages: [{ role: "assistant", content: [{ type: "tool_use", id }] }] }],
    ["openai-responses", { type: "response.output_item.done", item: { type: "function_call", call_id: id } }, { input: [{ type: "reasoning", id: "extra" }, { type: "function_call", call_id: id }] }],
    ["openai-chat", { choices: [{ index: 0, delta: { tool_calls: [{ id }] } }] }, { messages: [{ role: "assistant", tool_calls: [{ id }] }] }],
  ] as const) {
    const proof = observe(protocol);
    assert.equal(proof.result(request, id), "not_observed");
    proof.feed(event(frame));
    assert.equal(proof.result(request, id), "not_produced");
  }
});

test("reasoning outside the expected position or in an incomplete item is not silently counted absent", () => {
  const proof = observe("openai-responses");
  const id = "call_a";
  const call = { type: "function_call", call_id: id };
  const reasoning = { type: "reasoning", id: "rs_a", summary: [], encrypted_content: "synthetic" };
  proof.feed(event({ type: "response.output_item.done", item: call }));
  proof.feed(event({ type: "response.output_item.added", item: { type: reasoning.type, id: reasoning.id } }));
  assert.equal(proof.result({ input: [call] }, id), "observation_failed");
  proof.feed(event({ type: "response.output_item.done", item: reasoning }));
  assert.equal(proof.result({ input: [call] }, id), "not_replayed");
  assert.equal(proof.result({ input: [reasoning, call] }, id), "not_replayed");
  assert.equal(proof.result({ input: [call, reasoning] }, id), "verified");
});

test("Chat trace details streamed in pieces may be replayed in pieces or joined, but not with a piece missing", () => {
  const proof = observe("openai-chat");
  const call = [{ id: "call_a" }];
  const check = (reasoning_details: unknown) => proof.result({ messages: [{ role: "assistant", tool_calls: call, reasoning_details }] }, "call_a");
  const pieces = [
    { type: "reasoning.summary", summary: "first ", id: "rs_a", index: 0 },
    { type: "reasoning.summary", summary: "second", id: "rs_a", index: 0 },
    { type: "reasoning.text", text: "text", signature: null, id: "rt_a", index: 1 },
    { type: "reasoning.text", text: "", signature: "signed", id: "rt_a", index: 1 },
    { type: "reasoning.encrypted", data: "synthetic", id: "rs_a", index: 2 },
  ];
  for (const piece of pieces) proof.feed(event({ choices: [{ index: 0, delta: { reasoning_details: [piece] } }] }));
  proof.feed(event({ choices: [{ index: 0, delta: { tool_calls: call } }] }));
  const joined = [
    { type: "reasoning.summary", summary: "first second", id: "rs_a", index: 0 },
    { type: "reasoning.text", text: "text", signature: "signed", id: "rt_a", index: 1 },
    { type: "reasoning.encrypted", data: "synthetic", id: "rs_a", index: 2 },
  ];
  assert.equal(check(pieces), "verified");
  assert.equal(check(joined), "verified");
  assert.equal(check(pieces.slice(1)), "not_replayed");
  assert.equal(check(joined.slice(0, 2)), "not_replayed");
  assert.equal(check([joined[1], joined[0], joined[2]]), "not_replayed");
  assert.equal(check([joined[0], { ...joined[1], signature: null }, joined[2]]), "not_replayed");
});

test("Responses accepts either copy that the provider sent, and an empty field is the same as an absent one", () => {
  const call = { type: "function_call", call_id: "call_a" };
  const streamed = { type: "reasoning", id: "rs_a", summary: [], content: [], signature: null, encrypted_content: "streamed" };
  const final = { ...streamed, encrypted_content: "final" };
  const proof = observe("openai-responses");
  for (const item of [streamed, call]) proof.feed(event({ type: "response.output_item.done", item }));
  proof.feed(event({ type: "response.completed", response: { output: [final, call] } }));
  const check = (...input: unknown[]) => proof.result({ input }, "call_a");
  assert.equal(check({ type: "reasoning", id: "rs_a", encrypted_content: "streamed" }, call), "verified");
  assert.equal(check(final, call), "verified");
  assert.equal(check({ ...final, encrypted_content: "other" }, call), "not_replayed");
  assert.equal(check({ ...final, summary: [{ type: "summary_text", text: "added" }] }, call), "not_replayed");
  assert.equal(check(call), "not_replayed");
});

test("Responses reasoning that only the final answer has still has to be replayed", () => {
  const call = { type: "function_call", call_id: "call_a" };
  const reasoning = { type: "reasoning", id: "rs_a", summary: [], encrypted_content: "synthetic" };
  const proof = observe("openai-responses");
  proof.feed(event({ type: "response.output_item.done", item: call }));
  proof.feed(event({ type: "response.completed", response: { output: [reasoning, call] } }));
  assert.equal(proof.result({ input: [call] }, "call_a"), "not_replayed");
  assert.equal(proof.result({ input: [reasoning, call] }, "call_a"), "verified");
});

test("DeepSeek Chat requires all native reasoning_content in the same assistant turn, not the OpenRouter alias", () => {
  const proof = observe("openai-chat", "deepseek");
  const tool_calls = [{ id: "call_a" }];
  const feed = (delta: unknown, index = 0) => proof.feed(event({ choices: [{ index, delta }] }));
  feed({ reasoning_content: "  first\n" });
  feed({ reasoning_content: "second  " });
  feed({ reasoning_content: "another choice" }, 1);
  feed({ tool_calls });
  const check = (fields: object) => proof.result({ messages: [{ role: "assistant", tool_calls, ...fields }] }, "call_a");
  assert.equal(check({ reasoning_content: "  first\nsecond  " }), "verified");
  assert.equal(check({ reasoning_content: "first\nsecond" }), "not_replayed");
  assert.equal(check({ reasoning: "  first\nsecond  " }), "not_replayed");
  assert.equal(check({ reasoning_content: "second  ", reasoning: "  first\nsecond  " }), "not_replayed");
  assert.equal(proof.result({ messages: [{ role: "assistant", reasoning_content: "  first\nsecond  " }, { role: "assistant", tool_calls }] }, "call_a"), "not_replayed");
});

test("DeepSeek Messages compares ordered plaintext even without a signature and preserves any signature received", () => {
  const call = { type: "tool_use", id: "call_a" };
  const block = { type: "thinking", thinking: "plain thought" };
  for (const signature of [undefined, "", "received"]) {
    const proof = observe("anthropic-messages", "deepseek");
    proof.feed(event({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }));
    proof.feed(event({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: block.thinking } }));
    if (signature) proof.feed(event({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature } }));
    proof.feed(event({ type: "content_block_stop", index: 0 }));
    proof.feed(event({ type: "content_block_start", index: 1, content_block: call }));
    const check = (...content: unknown[]) => proof.result({ messages: [{ role: "assistant", content }] }, call.id);
    assert.equal(check({ ...block, signature }, call), "verified");
    assert.equal(check(block, call), signature ? "not_replayed" : "verified");
    assert.equal(check({ ...block, signature: "different" }, call), "not_replayed");
    assert.equal(check({ ...block, thinking: "edited", signature }, call), "not_replayed");
    assert.equal(check(call, { ...block, signature }), "not_replayed");
  }
});

test("DeepSeek Responses requires native reasoning text as content, not an item ID, summary, or encrypted substitute", () => {
  const proof = observe("openai-responses", "deepseek");
  const reasoning = { type: "reasoning", id: "rs_a", content: [{ type: "reasoning_text", text: "native text" }], summary: [] };
  const call = { type: "function_call", call_id: "call_a" };
  proof.feed(event({ type: "response.output_item.added", item: { type: "reasoning", id: reasoning.id } }));
  proof.feed(event({ type: "response.reasoning_text.delta", item_id: reasoning.id, delta: "native " }));
  proof.feed(event({ type: "response.reasoning_text.done", item_id: reasoning.id, text: "native text" }));
  for (const item of [reasoning, call]) proof.feed(event({ type: "response.output_item.done", item }));
  const check = (item: object) => proof.result({ input: [item, call] }, call.call_id);
  assert.equal(check(reasoning), "verified");
  assert.equal(check({ type: "reasoning", id: "rs_a" }), "not_replayed");
  assert.equal(check({ type: "reasoning", id: "rs_a", summary: [{ type: "summary_text", text: "native text" }] }), "not_replayed");
  assert.equal(check({ ...reasoning, content: [{ type: "reasoning_text", text: "edited" }] }), "not_replayed");
  assert.equal(check({ ...reasoning, encrypted_content: "synthetic" }), "not_replayed");
});

test("DeepSeek Responses distinguishes client omission, native replay and gateway-side drop or alteration", () => {
  const proof = observe("openai-responses", "deepseek");
  const item = { type: "reasoning", id: "rs_a", content: [{ type: "reasoning_text", text: "synthetic plaintext" }] };
  const call = { type: "function_call", call_id: "call_a" };
  const result = { type: "function_call_output", call_id: call.call_id, output: "synthetic output" };
  for (const emitted of [item, call]) proof.feed(event({ type: "response.output_item.done", item: emitted }));
  const intact = { input: [item, call, result] };
  const omitted = { input: [call, result] };
  const altered = { input: [{ ...item, content: [{ type: "reasoning_text", text: "edited" }] }, call, result] };
  const empty = { input: [{ type: "reasoning", id: item.id }, call, result] };
  const summaryOnly = { input: [{ type: "reasoning", id: item.id, summary: [{ type: "summary_text", text: "synthetic summary" }] }, call, result] };
  const emptyNative = { input: [{ ...item, content: [{ type: "reasoning_text", text: "" }] }, call, result] };
  const spec = { task: "reasoning", client: "opencode", protocol: "openai-responses" } as const;
  const verdict = (inbound: object | undefined, outbound: object, vendor = "deepseek" as "deepseek" | "openrouter") =>
    assessReplay(vendor, spec, proof.result(outbound, call.call_id), call.call_id, inbound, outbound);
  // Fault: the captured inbound still contains the observed item, the captured outbound does not.
  // Synthetic bodies exercise the same adjudicator without changing what a real client sends.
  assert.deepEqual(verdict(intact, omitted), { boundary: "gateway_changed", category: "reasoning_gateway_changed" });
  assert.deepEqual(verdict(intact, altered), { boundary: "gateway_changed", category: "reasoning_gateway_changed" });
  assert.deepEqual(verdict(empty, omitted), { boundary: "gateway_changed", category: "reasoning_gateway_changed" });
  assert.deepEqual(verdict(altered, altered), { boundary: "unchanged", category: "reasoning_not_replayed" });
  assert.deepEqual(verdict(intact, intact), { boundary: "unchanged", category: null });
  assert.deepEqual(verdict(omitted, omitted), { boundary: "client_missing", category: "known_client_limitation" });
  assert.deepEqual(verdict(summaryOnly, summaryOnly), { boundary: "client_missing", category: "known_client_limitation" });
  assert.deepEqual(verdict(emptyNative, emptyNative), { boundary: "unchanged", category: "reasoning_not_replayed" });
  assert.deepEqual(verdict(undefined, omitted), { boundary: "unobserved", category: "reasoning_not_replayed" });
  assert.deepEqual(verdict({ input: [call] }, omitted), { boundary: "unobserved", category: "reasoning_not_replayed" });
  assert.deepEqual(verdict({ input: [call, { ...result, output: "changed" }] }, omitted), { boundary: "unobserved", category: "reasoning_not_replayed" });
  assert.deepEqual(verdict(omitted, omitted, "openrouter"), { boundary: null, category: "reasoning_not_replayed" });
  assert.deepEqual(assessReplay("deepseek", { ...spec, client: "claude" }, "not_replayed", call.call_id, omitted, omitted), { boundary: null, category: "reasoning_not_replayed" });
  assert.deepEqual(assessReplay("deepseek", { ...spec, protocol: "openai-chat" }, "not_replayed", call.call_id, omitted, omitted), { boundary: null, category: "reasoning_not_replayed" });
});

test("an empty Responses item is not reasoning; unsupported encrypted history is an observation failure", () => {
  const call = { type: "function_call", call_id: "call_a" };
  for (const proof of [observe("openai-responses", "deepseek"), observe("openai-responses")]) {
    const item = { type: "reasoning", id: "rs_a", content: [], summary: [] };
    for (const body of [item, call]) proof.feed(event({ type: "response.output_item.done", item: body }));
    assert.equal(proof.result({ input: [item, call] }, call.call_id), "not_produced");
  }
  const proof = observe("openai-responses", "deepseek");
  const item = { type: "reasoning", id: "rs_a", encrypted_content: "synthetic" };
  for (const body of [item, call]) proof.feed(event({ type: "response.output_item.done", item: body }));
  assert.deepEqual(proof.inspect({ input: [item, call] }, call.call_id), {
    replay: "observation_failed", issue: "unsupported_trace", shape: { blocks: 1, withText: 0, withSignature: 1 },
  });
});

test("a native Responses text delta without a completed reasoning item is not silently counted absent", () => {
  const proof = observe("openai-responses", "deepseek");
  const call = { type: "function_call", call_id: "call_a" };
  proof.feed(event({ type: "response.reasoning_text.delta", item_id: "rs_a", delta: "partial" }));
  proof.feed(event({ type: "response.output_item.done", item: call }));
  assert.equal(proof.result({ input: [call] }, call.call_id), "observation_failed");
});

test("empty Messages blocks are not produced; signature-only and redacted blocks must replay", () => {
  const call = { type: "tool_use", id: "call_a" };
  const empty = { type: "thinking", thinking: "", signature: "" };
  const withSignature = { ...empty, signature: "synthetic" };
  const redacted = { type: "redacted_thinking", data: "synthetic" };
  for (const vendor of ["deepseek", "openrouter"] as const) {
    for (const [block, absent] of [[empty, true], [withSignature, false], [redacted, false]] as const) {
      const proof = observe("anthropic-messages", vendor);
      for (const [index, content_block] of [block, call].entries()) {
        proof.feed(event({ type: "content_block_start", index, content_block }));
        proof.feed(event({ type: "content_block_stop", index }));
      }
      const check = (...content: unknown[]) => proof.result({ messages: [{ role: "assistant", content }] }, call.id);
      assert.equal(check(call), absent ? "not_produced" : "not_replayed");
      assert.equal(check(block, call), absent ? "not_produced" : "verified");
      assert.equal(check(empty, call), absent ? "not_produced" : "not_replayed");
    }
  }
});

test("empty Chat detail metadata is not produced but signature-only details must replay", () => {
  const calls = [{ id: "call_a" }];
  const empty = { type: "reasoning.text", id: "rs_a", index: 0, text: "", signature: null };
  for (const signature of [null, "synthetic"]) {
    const proof = observe("openai-chat");
    const detail = { ...empty, signature };
    for (const delta of [{ reasoning: "", reasoning_details: [detail] }, { tool_calls: calls }]) proof.feed(event({ choices: [{ index: 0, delta }] }));
    const check = (reasoning_details: unknown[]) => proof.result({ messages: [{ role: "assistant", tool_calls: calls, reasoning_details }] }, "call_a");
    assert.equal(check([]), signature ? "not_replayed" : "not_produced");
    assert.equal(check([detail]), signature ? "verified" : "not_produced");
  }
});

test("Messages diagnostics distinguish incomplete, unsigned and unseen tool turns", () => {
  const proof = observe("anthropic-messages");
  const id = "call_a";
  const thinking = { type: "thinking", thinking: "synthetic" };
  const shape = { blocks: 1, withText: 1, withSignature: 0 };
  proof.feed(event({ type: "content_block_start", index: 0, content_block: thinking }));
  assert.deepEqual(proof.inspect({}, id), { replay: "observation_failed", issue: "incomplete_block", shape });
  proof.feed(event({ type: "content_block_stop", index: 0 }));
  assert.deepEqual(proof.inspect({}, id), { replay: "observation_failed", issue: "call_not_observed", shape });
  proof.feed(event({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id } }));
  assert.deepEqual(proof.inspect({}, id), { replay: "observation_failed", issue: "block_without_trace", shape });
  assert.deepEqual(proof.inspect({}, null), { replay: "not_observed", issue: "client_call_missing", shape });
});

test("malformed JSON, invalid UTF-8 and the witness size limit never count as no reasoning", () => {
  const call = { type: "function_call", call_id: "call_a" };
  for (const broken of [Buffer.from("data: {oops}\n\n"), Buffer.from([0xff]), Buffer.alloc(2 * 1024 * 1024 + 1)]) {
    const proof = observe("openai-responses");
    proof.feed(event({ type: "response.output_item.done", item: call }));
    proof.stream.feed(broken);
    assert.deepEqual(proof.inspect({ input: [call] }, call.call_id), {
      replay: "observation_failed", issue: "invalid_stream", shape: { blocks: 0, withText: 0, withSignature: 0 },
    });
  }
});
