import assert from "node:assert/strict";
import test from "node:test";
import { OpaqueTurnWitness, witnessCrossDrops, witnessFailover, type OpaqueProtocol } from "./combo-witness.ts";
import type { Json } from "./plan.ts";

const signed = { type: "thinking", thinking: "synthetic thought", signature: "synthetic-signature" };
const redacted = { type: "redacted_thinking", data: "synthetic-redacted" };
const foreign = { type: "thinking", thinking: "other thought", signature: "other-signature" };
const text = { type: "text", text: "calling the tool" };
const call = (id: string): Json => ({ type: "tool_use", id, name: "Read", input: {} });
const messages = (...history: Json[]): Json => ({ messages: [{ role: "user", content: "start" }, ...history] });
const assistant = (...content: Json[]): Json => ({ role: "assistant", content });
const result = (tool_use_id: string): Json => ({ role: "user", content: [{ type: "tool_result", tool_use_id, content: "synthetic result" }] });

function observe(protocol: OpaqueProtocol, frames: Json[]): OpaqueTurnWitness {
  const witness = new OpaqueTurnWitness(protocol);
  for (const frame of frames) witness.observe(frame);
  return witness;
}

function messageFrames(items: Json[]): Json[] {
  return [{ type: "message_start", message: { role: "assistant", content: [] } }, ...items.flatMap((block, index) => [
    { type: "content_block_start", index, content_block: block.type === "thinking" ? { type: "thinking", thinking: "", signature: "" } : block },
    ...(block.type === "thinking" ? [
      { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: block.thinking.slice(0, 4) } },
      { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: block.thinking.slice(4) } },
      { type: "content_block_delta", index, delta: { type: "signature_delta", signature: block.signature.slice(0, 3) } },
      { type: "content_block_delta", index, delta: { type: "signature_delta", signature: block.signature.slice(3) } },
    ] : []),
    { type: "content_block_stop", index },
  ]), { type: "message_delta", delta: { stop_reason: "tool_use" } }, { type: "message_stop" }];
}

function messagesCase(aParts = [signed, text, redacted, call("a")], bParts = [foreign, call("b")]) {
  const protocol = "anthropic-messages";
  const a = observe(protocol, messageFrames(aParts));
  const b = observe(protocol, messageFrames(bParts));
  const aVisible = aParts.filter((part) => part.type !== "thinking" && part.type !== "redacted_thinking");
  const bVisible = bParts.filter((part) => part.type !== "thinking" && part.type !== "redacted_thinking");
  const second = messages(assistant(...aVisible), result("a"));
  const third = (aPartsOverride: Json[], bPartsOverride = bVisible) => messages(assistant(...aPartsOverride), result("a"), assistant(...bPartsOverride), result("b"));
  return { protocol, a, b, second, third, aParts, aVisible, bParts, check: (bBody = second, aBody = third(aParts), inbound = third(aParts, bParts)) => witnessFailover(protocol, [a, b], [messages(), bBody, aBody], inbound) } as const;
}

test("Messages compares complete signed and redacted parts at exact positions without exposing content", () => {
  const own = messagesCase();
  assert.deepEqual(own.check(), { outcome: "verified", a: "produced", b: "produced", replay: "client_retained" });
  assert.equal(own.check(own.second, own.third([text, signed, redacted, call("a")])).outcome, "recovery_failed");
  assert.equal(own.check(own.second, own.third([{ ...signed, thinking: "different" }, text, redacted, call("a")])).outcome, "recovery_failed");
  assert.equal(own.check(own.second, own.third([signed, text, { ...redacted, data: "different" }, call("a")])).outcome, "recovery_failed");
  assert.equal(own.check(own.second, own.third([...own.aParts, redacted])).outcome, "recovery_failed");
});

test("Messages distinguishes A leaking to B, B leaking to A, and failure to recover A", () => {
  const own = messagesCase();
  const leakToB = messages(assistant(...own.aParts), result("a"));
  assert.equal(own.check(leakToB).outcome, "isolation_failed");
  assert.equal(own.check(own.second, own.third(own.aParts, own.bParts)).outcome, "isolation_failed");
  assert.equal(own.check(own.second, own.third([foreign, text, redacted, call("a")])).outcome, "isolation_failed");
  assert.equal(own.check(own.second, own.third(own.aVisible)).outcome, "recovery_failed");
  assert.equal(own.check(own.second, own.third(own.aVisible, [signed, call("b")])).outcome, "recovery_failed");
});

test("a complete B part in A's turn is isolation failure even if the signature bytes coincide", () => {
  const shared = { ...foreign, signature: signed.signature };
  const own = messagesCase(undefined, [shared, call("b")]);
  assert.equal(own.check(own.second, own.third([shared, text, redacted, call("a")])).outcome, "isolation_failed");
  assert.equal(own.check().outcome, "verified");
});

test("third inbound distinguishes retained, disk-restored and ambiguous A replay", () => {
  const own = messagesCase();
  assert.equal(own.check(own.second, own.third(own.aParts), own.third(own.aVisible, own.bParts)).replay, "disk_restore");
  assert.equal(own.check(own.second, own.third(own.aParts), own.third([signed, text, call("a")], own.bParts)).replay, "unverified");
  assert.equal(own.check(own.second, own.third(own.aParts), own.third([text, signed, redacted, call("a")], own.bParts)).replay, "unverified");
});

test("two issuers reusing the same tool ID are still distinguishable by their turns", () => {
  const protocol = "anthropic-messages";
  const id = "reused";
  const a = observe(protocol, messageFrames([signed, call(id)]));
  const b = observe(protocol, messageFrames([foreign, call(id)]));
  const second = messages(assistant(call(id)), result(id));
  const third = messages(assistant(signed, call(id)), result(id), assistant(call(id)), result(id));
  assert.deepEqual(witnessFailover(protocol, [a, b], [messages(), second, third], third), { outcome: "verified", a: "produced", b: "produced", replay: "client_retained" });
});

test("no opaque production is distinct from missing or incomplete observations", () => {
  const own = messagesCase([text, call("a")], [call("b")]);
  assert.deepEqual(own.check(), { outcome: "not_produced", a: "none", b: "none", replay: "unverified" });
  const incomplete = observe(own.protocol, messageFrames([signed, call("a")]).slice(0, -1));
  const bodies = [messages(), own.second, own.third(own.aParts)];
  assert.deepEqual(witnessFailover(own.protocol, [incomplete, own.b], bodies, own.third(own.aParts)), { outcome: "observation_failed", a: "unknown", b: "none", replay: "unverified" });
  assert.equal(witnessFailover(own.protocol, [own.a, undefined], bodies, own.third(own.aParts)).outcome, "observation_failed");
  assert.equal(witnessFailover(own.protocol, [own.a, own.b], bodies, undefined).outcome, "observation_failed");
});

const encrypted = { type: "reasoning", id: "rs_a", summary: [{ type: "summary_text", text: "synthetic summary" }], encrypted_content: "synthetic encrypted", status: "completed" };
const encryptedB = { ...encrypted, id: "rs_b", encrypted_content: "other encrypted" };
const functionCall = (id: string) => ({ type: "function_call", call_id: id, id: `fc_${id}`, name: "Read", arguments: "{}" });
const functionResult = (id: string) => ({ type: "function_call_output", call_id: id, output: "synthetic result" });
const input = (...history: Json[]) => ({ input: [{ role: "user", content: "start" }, ...history] });

function responseFrames(items: Json[], output = items): Json[] {
  return [{ type: "response.created" }, ...items.flatMap((item, output_index) => [
    { type: "response.output_item.added", output_index, item: { id: item.id, type: item.type, ...(item.call_id ? { call_id: item.call_id } : {}), status: "in_progress" } },
    { type: "response.output_item.done", output_index, item },
  ]), { type: "response.completed", response: { status: "completed", output } }];
}

function responsesCase() {
  const protocol = "openai-responses";
  const a = observe(protocol, responseFrames([encrypted, functionCall("a")]));
  const b = observe(protocol, responseFrames([encryptedB, functionCall("b")]));
  const bBody = input(functionCall("a"), functionResult("a"));
  const third = (...beforeCall: Json[]) => input(...beforeCall, functionCall("a"), functionResult("a"), functionCall("b"), functionResult("b"));
  const original = third(encrypted);
  return { protocol, a, b, bBody, third, original, check: (final: Json, inbound: Json = original, first: Json = input(), bWire: Json = bBody) => witnessFailover(protocol, [a, b], [first, bWire, final], inbound) } as const;
}

test("Responses compares the complete reasoning item except for optional wire status", () => {
  const own = responsesCase();
  const { status, ...withoutStatus } = encrypted;
  assert.equal(status, "completed");
  assert.deepEqual(own.check(own.third(withoutStatus)), { outcome: "verified", a: "produced", b: "produced", replay: "client_retained" });
  for (const altered of [{ ...encrypted, id: "rs_other" }, { ...encrypted, summary: [] }, { ...encrypted, encrypted_content: "different" }, { ...encrypted, content: [] }]) {
    assert.equal(own.check(own.third(altered)).outcome, "recovery_failed");
  }
  assert.equal(own.check(input(functionCall("a"), encrypted, functionResult("a"), functionCall("b"), functionResult("b"))).outcome, "recovery_failed");
  assert.equal(own.check(input(encrypted, functionCall("a"), functionResult("a"), encryptedB, functionCall("b"), functionResult("b"))).outcome, "isolation_failed");
});

test("Responses disk restore cannot be credited for store:false", () => {
  const own = responsesCase();
  assert.equal(own.check(own.original, own.third()).replay, "disk_restore");
  const volatile = (body: Json): Json => ({ ...body, store: false });
  assert.equal(own.check(volatile(own.original), volatile(own.original), volatile(input()), volatile(own.bBody)).replay, "client_retained");
  assert.deepEqual(own.check(volatile(own.original), volatile(own.third()), volatile(input()), volatile(own.bBody)), { outcome: "recovery_failed", a: "produced", b: "produced", replay: "unverified" });
});

test("Responses in clear text is not opaque production", () => {
  const own = responsesCase();
  const visibleReasoning = { type: "reasoning", id: "rs_a", content: [{ type: "reasoning_text", text: "synthetic thought" }], summary: [] };
  const a = observe(own.protocol, responseFrames([visibleReasoning, functionCall("a")]));
  assert.deepEqual(witnessFailover(own.protocol, [a, own.b], [input(), own.bBody, own.third(visibleReasoning)], own.third(visibleReasoning)), { outcome: "not_produced", a: "none", b: "produced", replay: "unverified" });
});

test("Responses rejects inconsistent SSE snapshots instead of treating them as missing reasoning", () => {
  const own = responsesCase();
  const conflict = observe(own.protocol, responseFrames([encrypted, functionCall("a")], [{ ...encrypted, id: "changed" }, functionCall("a")]));
  assert.deepEqual(witnessFailover(own.protocol, [conflict, own.b], [input(), own.bBody, own.original], own.original), { outcome: "observation_failed", a: "unknown", b: "produced", replay: "unverified" });
});

test("cross drop summary uses paired observations and only names allowlisted wire features", () => {
  const billing = "x-anthropic-billing-header: cc_version=synthetic;";
  const cache_control = { type: "ephemeral" };
  const first = { ...messages(), metadata: { user_id: "synthetic user id" }, system: [{ type: "text", text: billing }, { type: "text", text: "private prompt", cache_control }], private_field: true };
  const second = messages(assistant({ ...call("a"), input: { cache_control, metadata: { user_id: "inside tool input" } } }));
  assert.deepEqual(witnessCrossDrops("anthropic-messages", "openai-chat", [first, second], [{ messages: [{ role: "system", content: "private prompt" }] }, {}]), ["cache_control", "metadata", "x-anthropic-billing-header"]);
  assert.deepEqual(witnessCrossDrops("anthropic-messages", "openai-chat", [first, second], [{ ...first, messages: [{ role: "system", content: `${billing}\nprivate prompt` }] }, {}]), []);
  assert.deepEqual(witnessCrossDrops("anthropic-messages", "openai-chat", [second], [{}]), []);
});

test("cross drops reports wire options only when observed absent on their paired outbound request", () => {
  const responses = { input: [], include: ["reasoning.encrypted_content"], store: false, prompt_cache_key: "private value", unknown: true };
  assert.deepEqual(witnessCrossDrops("openai-responses", "anthropic-messages", [responses], [{ messages: [] }]), ["include", "store", "prompt_cache_key"]);
  assert.deepEqual(witnessCrossDrops("openai-responses", "openai-chat", [responses], [{ messages: [], store: false }]), ["include", "prompt_cache_key"]);
  assert.deepEqual(witnessCrossDrops("openai-chat", "openai-responses", [{ messages: [], stream_options: { include_usage: true } }], [{ input: [], store: false }]), ["stream_options"]);
  assert.deepEqual(witnessCrossDrops("openai-responses", "anthropic-messages", [responses], []), []);
  assert.deepEqual(witnessCrossDrops("openai-responses", "openai-responses", [responses], [{}]), []);
});
