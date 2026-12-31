import assert from "node:assert/strict";
import { test } from "node:test";
import { FixtureCache } from "./cache-fixture.ts";
import { cacheCategory, cacheChecks, cachePrefix } from "./cache.ts";
import type { Json } from "./plan.ts";

const nonce = "0123456789abcdef01234567";
const anotherNonce = "0123456789abcdef01234568";
const prefix = () => cachePrefix(nonce);
const marker = { type: "ephemeral" };
const messages = (): Json[] => {
  const first = { role: "user", content: [{ type: "text", text: prefix(), cache_control: marker }] };
  const second = { role: "assistant", content: [{ type: "text", text: "First answer" }] };
  return [
    { tools: [{ name: "Read", input_schema: { properties: { cache_control: { type: "boolean" } } } }], system: [{ type: "text", text: "A system prompt" }], messages: [first] },
    { tools: [{ name: "Read", input_schema: { properties: { cache_control: { type: "boolean" } } } }], system: [{ type: "text", text: "A system prompt" }], messages: [{ ...first, content: [{ type: "text", text: prefix() }] }, second, { role: "user", content: [{ type: "text", text: "Second prompt", cache_control: marker }] }] },
    { tools: [{ name: "Read", input_schema: { properties: { cache_control: { type: "boolean" } } } }], system: [{ type: "text", text: "A system prompt" }], messages: [{ ...first, content: [{ type: "text", text: prefix() }] }, second, { role: "user", content: [{ type: "text", text: "Second prompt" }] }, { role: "assistant", content: [{ type: "text", text: "Second answer" }] }, { role: "user", content: [{ type: "text", text: "Third prompt", cache_control: marker }] }] },
  ];
};
const counters = [{ input: 10_000, cacheRead: 0 }, { input: 11_000, cacheRead: 8_000 }, { input: 12_000, cacheRead: 8_800 }];
const judge = (inbound: Json[], outbound = inbound, usage = counters) => cacheChecks("anthropic-messages", true, prefix(), inbound, outbound, usage);
const categories = (inbound: Json[], outbound = inbound) => judge(inbound, outbound).map(({ prefix }) => prefix);

test("cache prefix starts with the nonce and uses deterministic synthetic words", () => {
  const text = prefix();
  assert.ok(text.startsWith(`LIVE_SMOKE_CACHE ${nonce}\n`));
  assert.ok(text.endsWith("\nEND_LIVE_SMOKE_CACHE\n"));
  assert.equal(text.split("\n")[1]?.split(" ").length, 8_000);
  assert.equal(text, prefix());
  assert.notEqual(cachePrefix(anotherNonce).slice(60), text.slice(60));
});

test("cache witness accepts exactly 80% of the preceding input, independently on both continuations", () => {
  const inbound = messages();
  const rows = judge(inbound);
  assert.deepEqual(rows.map(({ prefix, upstream, previousInputHitRatio, clientMarkers }) => [prefix, upstream, previousInputHitRatio, clientMarkers]), [["preserved", "hit", 0.8, true], ["preserved", "hit", 0.8, true]]);
  const other = judge(inbound, inbound, [...counters.slice(0, 2), { input: 12_000, cacheRead: 8_799 }]);
  assert.deepEqual(other.map(({ upstream }) => upstream), ["hit", "upstream_cache_miss"]);
});

test("moving an Anthropic marker can restore the string shorthand without changing the text", () => {
  const inbound = messages();
  for (const body of inbound.slice(1)) body.messages[0].content = prefix();
  assert.deepEqual(categories(inbound), ["preserved", "preserved"]);
  const outbound = structuredClone(inbound);
  outbound[1]!.messages[0].content += " changed";
  assert.deepEqual(categories(inbound, outbound), ["gateway_changed_prefix", "gateway_changed_prefix"]);
});

test("cache witness distinguishes absent usage, absent Anthropic markers, and too-small first input", () => {
  const bodies = messages();
  delete bodies[0]!.messages[0].content[0].cache_control;
  const rows = cacheChecks("anthropic-messages", true, prefix(), bodies, bodies, [{ input: 7_999, cacheRead: 0 }, { input: 10_000, cacheRead: null }, { input: 11_000, cacheRead: 9_000 }]);
  assert.deepEqual(rows.map(({ prefix, clientMarkers, upstream }) => [prefix, clientMarkers, upstream]), [["preserved", false, "cache_unverified"], ["preserved", true, "cache_unverified"]]);
  assert.equal(cacheCategory(rows), "client_cache_markers_missing");
  const automatic = cacheChecks("anthropic-messages", false, prefix(), bodies, bodies, counters);
  assert.deepEqual(automatic.map(({ clientMarkers, upstream }) => [clientMarkers, upstream]), [[null, "hit"], [null, "hit"]]);
});

test("cache witness attributes changes to the right hop and does not ignore tool schema fields", () => {
  const inbound = messages();
  const changed = structuredClone(inbound);
  changed[1]!.tools[0].input_schema.properties.cache_control.type = "string";
  assert.deepEqual(categories(changed), ["client_changed_prefix", "client_changed_prefix"]);
  assert.deepEqual(categories(inbound, changed), ["gateway_changed_prefix", "gateway_changed_prefix"]);
  const changedSystem = structuredClone(inbound);
  changedSystem[0]!.system[0].text += "!";
  assert.deepEqual(categories(inbound, changedSystem), ["gateway_changed_prefix", "preserved"]);
  const changedHistory = structuredClone(inbound);
  changedHistory[2]!.messages[1] = { role: "assistant", content: [{ type: "text", text: "Changed answer" }] };
  assert.deepEqual(categories(changedHistory), ["preserved", "client_changed_prefix"]);
  const droppedMarker = structuredClone(inbound);
  delete droppedMarker[1]!.messages[2].content[0].cache_control;
  assert.deepEqual(categories(inbound, droppedMarker), ["gateway_changed_prefix", "gateway_changed_prefix"]);
  assert.deepEqual(judge(inbound, changed).map(({ upstream }) => upstream), ["hit", "hit"]);
  assert.equal(cacheCategory(judge(inbound, changed)), "gateway_changed_prefix");
  assert.equal(cacheCategory(judge(changedHistory)), "client_changed_prefix");
});

test("Responses instructions, Chat system history and the witnessed synthetic prefix are not optional", () => {
  const inbound = [{ instructions: "System", input: [{ role: "user", content: prefix() }] }];
  const outbound = [{ instructions: "Changed", input: inbound[0]!.input }];
  assert.equal(cacheChecks("openai-responses", false, prefix(), [inbound[0]!, inbound[0]!], [outbound[0]!, outbound[0]!], counters)[0]?.prefix, "gateway_changed_prefix");
  const chat = { messages: [{ role: "system", content: "System" }, { role: "user", content: "No synthetic prefix" }] };
  assert.equal(cacheChecks("openai-chat", false, prefix(), [chat, chat], [chat, chat], counters)[0]?.prefix, "client_changed_prefix");
  assert.equal(judge(inbound, [])[0]?.prefix, "cache_observation_failed");
});

test("fixture reuse is bounded by repeated prompt bytes and never crosses a fresh nonce", () => {
  const cache = new FixtureCache();
  const body = (text: string) => ({ model: "fixture", messages: [{ role: "user", content: text }] });
  const initial = prefix();
  const cold = cache.measure("openai-chat", body(initial), true, null)!;
  assert.equal(cold.read, 0);
  assert.equal(cold.write, cold.input);
  const repeated = cache.measure("openai-chat", body(initial), true, null)!;
  assert.equal(repeated.read, cold.input);
  assert.equal(repeated.write, 0);
  const [header, words, end] = initial.split("\n");
  const altered = words!.split(" ");
  altered[4_000] = "changed";
  const changed = cache.measure("openai-chat", body(`${header}\n${altered.join(" ")}\n${end}\n`), true, null)!;
  assert.ok(changed.read >= 4_000 && changed.read < 0.8 * cold.input);
  assert.equal(cache.measure("openai-chat", body(cachePrefix(anotherNonce)), true, null)?.read, 0);
});

test("fixture respects Anthropic marker eligibility instead of granting hits on any repeated bytes", () => {
  const cache = new FixtureCache();
  const body = (where: "none" | "system" | "prompt") => ({ model: "fixture", system: [{ type: "text", text: "system ".repeat(400), ...(where === "system" ? { cache_control: marker } : {}) }], messages: [{ role: "user", content: [{ type: "text", text: prefix(), ...(where === "prompt" ? { cache_control: marker } : {}) }] }] });
  const send = (where: Parameters<typeof body>[0]) => cache.measure("anthropic-messages", body(where), true, null)!;
  assert.deepEqual([send("none").write, send("none").read], [0, 0]);
  const early = send("system");
  assert.equal(early.read, 0);
  assert.ok(early.write >= 512 && early.write < 8_000);
  assert.equal(send("prompt").read, early.write);
  assert.ok(send("prompt").read >= 8_000);
});
