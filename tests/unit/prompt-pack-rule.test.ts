import assert from "node:assert/strict";
import { test } from "node:test";
import { planBody } from "../../server/inference/chatgpt-plan.ts";
import { claudeOAuthBody } from "../../server/inference/claude-oauth.ts";
import { deepFreeze, parseJsonObject, type JsonObject } from "../../server/inference/json.ts";
import { codexBody, xaiGrokBody } from "../../server/inference/vendor-routes.ts";
import { promptPack } from "../../server/prompt-pack-rule.ts";
import { isPackRef, PACK_PRESETS, rawFileUrl } from "../../server/prompt-pack-presets.ts";
import { requestTarget } from "../../server/upstream-url.ts";
import type { Protocol } from "../../shared/provider-types.ts";

type Json = Record<string, any>;
const SHA = "a".repeat(64);
const packs = { size: () => 6, snapshot: (slug: string, version = 2) => (slug === "mine" && version <= 2 ? { slug, version, sha256: SHA, text: `text ${version}`, description: `desc ${version}`, filesManifest: ["SKILL.md"] } : null) };
const options = promptPack.bind!({ pack: "mine", version: 1, sha256: SHA }, packs);
const PACK = '<ting-router-system>\n<skill name="mine">\ntext 1\n</skill>\n</ting-router-system>';
const apply = (protocol: Protocol, body: JsonObject) => promptPack.transform({ protocol, body: deepFreeze(body), request: undefined as never }, options) as Json;

test("options are saved with the version and the digest, optional mode is preserved only when given, and anything else is refused", () => {
  const code = (input: JsonObject) => {
    try {
      return promptPack.validate(input, packs);
    } catch (error) {
      return (error as { code: string }).code;
    }
  };
  assert.deepEqual(code({ pack: "mine" }), { pack: "mine", version: 2, sha256: SHA });
  assert.deepEqual(code({ pack: "mine", version: 1, sha256: SHA }), { pack: "mine", version: 1, sha256: SHA });
  assert.deepEqual(code({ pack: "mine", mode: "recallable" }), { pack: "mine", version: 2, sha256: SHA, mode: "recallable" });
  assert.deepEqual(code({ pack: "mine", mode: "inline" }), { pack: "mine", version: 2, sha256: SHA, mode: "inline" });
  for (const input of [{}, { pack: "../x" }, { pack: "mine", version: 0 }, { pack: "mine", version: "1" }, { pack: "mine", text: "x" }, { pack: "mine", sha256: 5 }, { pack: "mine", mode: "auto" }]) assert.equal(code(input), "invalid_rules", JSON.stringify(input));
  for (const input of [{ pack: "gone" }, { pack: "mine", version: 3 }, { pack: "mine", sha256: "b".repeat(64) }]) assert.equal(code(input), "unknown_pack", JSON.stringify(input));
});

test("the announced size is enough for every form of a request", () => {
  const values = (text: string) => [...text.replace(/"(?:[^"\\]|\\.)*"/g, "")].reduce((sum, char) => sum + (char === "{" ? 2 : char === "[" || char === "," ? 1 : 0), 0);
  const size = (body: object) => ({ bytes: Buffer.byteLength(JSON.stringify(body)), values: values(JSON.stringify(body)) });
  const bodies: [Protocol, JsonObject][] = [
    ["anthropic-messages", {}], ["anthropic-messages", { system: "a" }], ["anthropic-messages", { system: [] }], ["anthropic-messages", { system: [{ type: "text", text: "ü" }] }],
    ["openai-chat", { messages: [] }], ["openai-chat", { messages: [{ role: "user", content: "x" }] }], ["openai-responses", {}], ["openai-responses", { instructions: "a" }], ["openai-responses", { instructions: null }],
  ];
  for (const [protocol, body] of bodies) {
    const [limit, result] = [promptPack.limit(size(body), options), size(apply(protocol, body))];
    assert.ok(result.bytes <= limit.bytes && result.values <= limit.values, `${protocol} ${JSON.stringify(body)}`);
  }
});

test("the announced size of a text is enough, even if JSON has to escape all of it, and a text that is gone has none", () => {
  for (const [slug, text] of [["s".repeat(40), "\"\\\n\t".repeat(8_192)], ["s".repeat(40), "x"], ["a", "\u2028ü😀"]] as const) {
    const source = { size: () => Buffer.byteLength(text), snapshot: () => ({ slug, version: 1, sha256: SHA, text, description: "desc", filesManifest: ["SKILL.md"] }) };
    const reference = { pack: slug, version: 1, sha256: SHA };
    const [limit, json] = [promptPack.bindLimit!(reference, source), JSON.stringify(promptPack.bind!(reference, source))];
    assert.ok(Buffer.byteLength(json) <= limit.bytes, `${Buffer.byteLength(json)} of ${limit.bytes}`);
  }
  // Recallable bindLimit also covers full snapshot content bytes before snapshot() reads the text.
  const recallRef = { pack: "s".repeat(40), version: 1, sha256: SHA, mode: "recallable" as const };
  const recallSource = { size: () => 32_768, snapshot: () => assert.fail("must not read snapshot during bindLimit") };
  assert.ok(promptPack.bindLimit!(recallRef, recallSource).bytes >= 2 * 32_768);
  const replaced = { size: () => 1, snapshot: () => ({ slug: "a", version: 1, sha256: "b".repeat(64), text: "x", description: "desc", filesManifest: ["SKILL.md"] }) };
  assert.throws(() => promptPack.bind!({ pack: "a", version: 1, sha256: SHA }, replaced), { reason: "snapshot_unavailable" }, "replaced between the two reads");
  assert.throws(() => promptPack.bindLimit!({ pack: "gone", version: 1, sha256: SHA }, { size: () => null, snapshot: () => assert.fail() }), { reason: "snapshot_unavailable" });
});

test("limit() bounds recallable and inline output conservatively from raw input lengths", () => {
  const recallOptions = promptPack.bind!({ pack: "mine", version: 1, sha256: SHA, mode: "recallable" }, {
    size: () => 10,
    snapshot: () => ({ slug: "mine", version: 1, sha256: SHA, text: "hidden body", description: "desc \"quoted\"\nline 2", filesManifest: ["SKILL.md", "references/guide.md"] }),
  });
  const base = { model: "m", messages: [{ role: "user", content: "hi" }] };
  const baseSize = { bytes: Buffer.byteLength(JSON.stringify(base)), values: 8 };
  const recallLimit = promptPack.limit(baseSize, recallOptions);
  const recallResult = promptPack.transform({ protocol: "openai-chat", body: deepFreeze(base), request: undefined as never }, recallOptions);
  assert.ok(Buffer.byteLength(JSON.stringify(recallResult)) <= recallLimit.bytes);
});

test("numbers that only this server writes in full do not count against the rule", async () => {
  const { runRules, Sidecars } = await import("../../server/modifier-rules.ts");
  const { WorkBudget } = await import("../../server/inference/budget.ts");
  const { DEFAULT_LIMITS } = await import("../../server/inference/gateway.ts");
  const work = new WorkBudget(10_000_000);
  const body = parseJsonObject(`{"model":"m","messages":[{"role":"user","content":"hi"}],"x":[${Array(200).fill("1e20").join()}]}`)!;
  const run = await runRules([{ type: "prompt-pack", version: 1, options: { pack: "mine", version: 1, sha256: SHA } }], [promptPack], { protocol: "openai-chat", body }, { memory: work.reservation(), limits: DEFAULT_LIMITS, signal: new AbortController().signal, packs, sidecars: new Sidecars(work), form: () => () => assert.fail(), audit: [] });
  assert.equal((run.body.messages as Json[])[0]!.content, PACK);
});

test("the adaptations for accounts stay as they are: the billing block is first and without a marker, the pack is last", () => {
  for (const system of [undefined, "Rules", [{ type: "text", text: "Rules", cache_control: { type: "ephemeral" } }]]) {
    const body = apply("anthropic-messages", { model: "m", messages: [{ role: "user", content: "hi" }], ...(system ? { system } : {}) });
    const sent = JSON.parse(claudeOAuthBody(body, {}, {}).serialized) as Json;
    assert.match(sent.system[0].text, /^x-anthropic-billing-header:/);
    assert.deepEqual([Object.keys(sent.system[0]), sent.system.at(-1), sent.system.length], [["type", "text"], { type: "text", text: PACK }, system ? 3 : 2]);
    assert.deepEqual(sent.system.slice(1), body.system);
  }
  // Claude Code brings the block along.
  const billing = { type: "text", text: "x-anthropic-billing-header: cc_version=1; cch=00000;" };
  assert.equal(JSON.parse(claudeOAuthBody(apply("anthropic-messages", { model: "m", messages: [], system: [billing] }), {}, {}).serialized).system.length, 2);
  for (const adapt of [codexBody, xaiGrokBody, planBody]) {
    const adapted = adapt(apply("openai-responses", { model: "m", input: [{ role: "user", content: "hi" }], instructions: "Rules" })) as Json;
    assert.equal(adapted.instructions, `Rules\n\n${PACK}`, adapt.name);
  }
});

test("only a full commit or a release tag selects a file, and only in the approved repositories", () => {
  for (const ref of ["f".repeat(40), "v1.10.0", "1.2", "v2.0.0-rc.1"]) assert.equal(isPackRef(ref), true, ref);
  for (const ref of ["", "main", "HEAD", "latest", "f".repeat(39), "F".repeat(40), "v1", "v1.0/../..", "../v1.0", "v1.0%2f", "v1.0 ", "v1.0\n", "refs/heads/main", "v1.0-a..b", 5, null, ["v1.0"]]) assert.equal(isPackRef(ref), false, JSON.stringify(ref));
  assert.deepEqual(PACK_PRESETS.map((preset) => requestTarget(rawFileUrl(preset, "v1.2.3"))), [
    { origin: "https://raw.githubusercontent.com", path: "/JuliusBrussee/caveman/v1.2.3/skills/caveman/SKILL.md" },
    { origin: "https://raw.githubusercontent.com", path: "/DietrichGebert/ponytail/v1.2.3/skills/ponytail/SKILL.md" },
  ]);
});
