import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { bodyCost, WorkBudget } from "../../server/inference/budget.ts";
import { DEFAULT_LIMITS, DIALECTS } from "../../server/inference/gateway.ts";
import type { JsonObject } from "../../server/inference/json.ts";
import { runRules, Sidecars, type ModifierRule, type Rule, type RuleAudit, type RuleEnvironment } from "../../server/modifier-rules.ts";
import { promptPack } from "../../server/prompt-pack-rule.ts";
import { RuleFailure, type PackSource } from "../../server/rule-contract.ts";

const CHAT = "openai-chat";
const NO_PACKS: PackSource = { size: () => null, snapshot: () => null };

/** Runs rules of these types, in this order, on a small request. */
function setup(available: Rule[], { body = { model: "m", messages: [{ role: "user", content: "private words" }] } as JsonObject, limit = 1_000_000, slots = 2, signal = new AbortController().signal, packs = NO_PACKS } = {}) {
  const work = new WorkBudget(limit);
  const memory = work.reservation();
  const decoded = work.reservation();
  const audit: RuleAudit[] = [];
  let decodes = 0;
  const environment: RuleEnvironment = {
    memory, limits: DEFAULT_LIMITS, signal, packs, sidecars: new Sidecars(work, slots), audit,
    form: (current, own = decoded) => {
      let core: ReturnType<(typeof DIALECTS)[typeof CHAT]["decodeRequest"]> | undefined;
      return () => (core ??= (decodes++, own.release(), DIALECTS[CHAT].decodeRequest(current, own)));
    },
  };
  const release = () => (memory.release(), decoded.release());
  return { work, audit, environment, release, decodes: () => decodes, run: (rules = available.map(({ type, version }) => ({ type, version, options: {} }))) => runRules(rules, available, { protocol: CHAT, body }, environment) };
}
const base = { version: 1, description: "", validate: (options: JsonObject) => options, limit: ({ bytes, values }: { bytes: number; values: number }) => ({ bytes: bytes + 100, values: values + 10 }) };
const silence = (t: TestContext) => {
  const lines: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => void lines.push(args.join(" ")));
  return lines;
};

test("each copy is reserved before a rule makes it, together with the one it is made from", async (t) => {
  silence(t);
  const text = JSON.stringify({ model: "m", messages: [], pad: "x".repeat(1_000) });
  const seen: number[] = [];
  const start = (limit: number, failAt = 0) => {
    seen.length = 0;
    // A test-only pipeline: each step replaces the text by another one of the same size.
    const step: ModifierRule = {
      ...base, type: "step", limit: (size) => size,
      transform: ({ body }) => {
        seen.push(started.work.reserved);
        if (seen.length === failAt) throw new Error("x");
        return { ...body, pad: String(seen.length).repeat(1_000) };
      },
    };
    const started = setup([step], { body: JSON.parse(text) as JsonObject, limit });
    return { ...started, run: () => started.run([1, 2].map(() => ({ type: "step", version: 1, options: {} }))) };
  };
  const large = start(1_000_000);
  const { body } = await large.run();
  assert.equal((body.pad as string)[0], "2");
  const [one, two] = seen as [number, number];
  assert.ok(one >= 8 * text.length, "room for the first copy");
  assert.equal(two, 2 * one, "the first copy and room for the second");
  assert.equal(large.work.reserved, one, "only the last copy is left");
  large.release();
  assert.equal(large.work.reserved, 0);

  // Enough for one copy, but not for two at the same time: the second rule does not even start.
  const small = start(2 * one - 1);
  await assert.rejects(small.run, { code: "server_busy" });
  assert.equal(seen.length, 1);
  small.release();
  assert.equal(small.work.reserved, 0);
  await assert.doesNotReject(start(2 * one).run, "with this much it works");
  const failing = start(1_000_000, 2);
  await assert.rejects(failing.run, { code: "context_modifier_failed" });
  failing.release();
  assert.equal(failing.work.reserved, 0);
});

test("a rule reads the frozen canonical form with its opaque slots, and the next one that of the changed request", async () => {
  const seen: unknown[] = [];
  const look: ModifierRule = {
    ...base, type: "look",
    transform: ({ body, request }) => {
      seen.push([request.system, request.opaque?.map(({ tag, raw }) => [tag, raw]), Object.isFrozen(request) && Object.isFrozen(request.turns[0]) && Object.isFrozen(body.messages)]);
      return seen.length === 1 ? { ...body, messages: [{ role: "system", content: "added" }, ...(body.messages as object[])] } : body;
    },
  };
  const started = setup([look], { body: { model: "m", seed: 7, messages: [{ role: "user", content: "hi" }] } });
  const { core } = await started.run([1, 2].map(() => ({ type: "look", version: 1, options: {} })));
  assert.deepEqual(seen, [[[], [["seed", 7]], true], [["added"], [["seed", 7]], true]]);
  assert.deepEqual([core().system, started.decodes()], [["added"], 2], "the last form is made once and used again");
  started.release();
  assert.equal(started.work.reserved, 0);

  const plain = setup([{ ...base, type: "plain", transform: ({ body }) => ({ ...body, seed: 1 }) }]);
  await plain.run();
  assert.equal(plain.decodes(), 0, "nobody has asked for it");
  const frozen: boolean[] = [];
  const nested = setup([{ ...base, type: "nested", transform: ({ body }) => (frozen.push(Object.isFrozen(body) && Object.isFrozen(body.x ?? body.messages)), { ...body, x: [1] }) }]);
  await nested.run([1, 2].map(() => ({ type: "nested", version: 1, options: {} })));
  assert.deepEqual(frozen, [true, true], "a changed request is frozen before anybody else sees it");
});

test("without memory for the canonical form the request is told to come back, and the rule is not blamed", async () => {
  const look: ModifierRule = { ...base, type: "look", transform: ({ body, request }) => (request.system.length, body) };
  const messages = Array.from({ length: 400 }, () => ({ role: "user", content: "x" }));
  const { run, audit } = setup([look], { body: { model: "m", messages }, limit: 420_000 });
  await assert.rejects(run, { code: "server_busy" });
  assert.deepEqual(audit, []);
});

test("a failure names the rule, its version and one reason of a fixed set, and never any content", async (t) => {
  const lines = silence(t);
  const cases: [string, Partial<ModifierRule>][] = [
    ["failed", { transform: ({ body }) => { throw new Error(JSON.stringify(body)); } }],
    ["failed", { limit: () => { throw new TypeError("private words"); } }],
    ["snapshot_unavailable", { bind: () => { throw new RuleFailure("snapshot_unavailable"); } }],
    ["invalid_result", { transform: ({ body }) => ({ ...body, model: "x" }) }],
    // A rule that calls itself synchronous must not hide work behind a promise.
    ["invalid_result", { transform: (({ body }: { body: JsonObject }) => Promise.resolve(body)) as never }],
    ["invalid_result", { limit: () => ({ bytes: -1, values: 0 }) }],
    ["limit_exceeded", { transform: ({ body }) => ({ ...body, pad: "x".repeat(1_000) }) }],
  ];
  for (const [failure, change] of cases) {
    lines.length = 0;
    const fine: ModifierRule = { ...base, type: "fine", transform: ({ body }) => ({ ...body, a: 1 }) };
    const broken = { ...base, type: "broken", version: 3, transform: ({ body }: { body: JsonObject }) => body, ...change } as ModifierRule;
    const { run, audit, release, work } = setup([fine, broken]);
    await assert.rejects(run, { status: 503, code: "context_modifier_failed", headers: { "x-should-retry": "false" } }, failure);
    const last = audit.at(-1)!;
    assert.deepEqual([last.type, last.version, last.changed, last.failure, last.bytesBefore === last.bytesAfter], ["broken", 3, false, failure, true]);
    assert.match(lines.join("\n"), new RegExp(`broken@3 failed: ${failure}`));
    assert.doesNotMatch(JSON.stringify(audit) + lines.join("\n"), /private words/);
    release();
    assert.equal(work.reserved, 0);
  }
  const { run, audit } = setup([]);
  await assert.rejects(() => run([{ type: "gone", version: 2, options: {} }]), { code: "context_modifier_failed" });
  assert.deepEqual(audit.map(({ type, version, failure }) => [type, version, failure]), [["gone", 2, "unavailable"]]);
});

test("everything that rules refer to is there before the first one runs", async (t) => {
  silence(t);
  let runs = 0;
  const first: ModifierRule = { ...base, type: "first", transform: ({ body }) => (runs++, body) };
  const second: ModifierRule = { ...base, type: "second", bind: () => { throw new RuleFailure("snapshot_unavailable"); }, transform: ({ body }) => body };
  await assert.rejects(setup([first, second]).run, { code: "context_modifier_failed" });
  assert.equal(runs, 0);
});

test("a client that has left gets no further rule", async () => {
  const leaving = new AbortController();
  let runs = 0;
  const leave: ModifierRule = { ...base, type: "leave", transform: ({ body }) => (runs++, leaving.abort(), body) };
  const { run, audit } = setup([leave], { signal: leaving.signal });
  await assert.rejects(() => run([1, 2].map(() => ({ type: "leave", version: 1, options: {} }))), { name: "AbortError" });
  assert.deepEqual([runs, audit.length], [1, 1], "that is no failure of a rule");
});

test("a sidecar rule is awaited with a signal, a time limit and a reservation of its own", async (t) => {
  silence(t);
  let reserved = 0;
  const slow = (work: () => WorkBudget, transform: (signal: AbortSignal, body: JsonObject) => Promise<JsonObject>, timeoutMs = 5_000): Rule => ({
    ...base, type: "slow", execution: "async-sidecar", timeoutMs: () => timeoutMs,
    transform: ({ body }, _options, signal) => (reserved = work().reserved, transform(signal, body)),
  });
  const good = setup([slow(() => good.work, async (_signal, body) => (await delay(5), { ...body, a: 1 }))]);
  assert.equal((await good.run()).body.a, 1);
  await delay(0);
  assert.ok(reserved > good.work.reserved && good.work.reserved > 0);
  good.release();
  assert.equal(good.work.reserved, 0);

  // It hears of the time limit, and the request does not wait for its answer to that.
  let heard = false;
  const { promise: stuck, resolve: end } = Promise.withResolvers<JsonObject>();
  const late = setup([slow(() => late.work, (signal) => (signal.addEventListener("abort", () => (heard = true)), stuck), 20)], { slots: 1 });
  await assert.rejects(late.run, { code: "context_modifier_failed" });
  assert.deepEqual([heard, late.audit[0]!.failure], [true, "timed_out"]);
  late.release();
  assert.ok(late.work.reserved > 0, "whoever still works on the request still holds its memory");
  await assert.rejects(late.run, { code: "server_busy" });
  end({});
  await delay(0);
  late.release();
  assert.equal(late.work.reserved, 0);

  const leaving = new AbortController();
  const left = setup([slow(() => left.work, (signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")))))], { signal: leaving.signal });
  const pending = left.run();
  const since = performance.now();
  leaving.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.ok(performance.now() - since < 2_000, "at once, and not with the time limit");
  assert.deepEqual(left.audit, []);
  const failing = setup([slow(() => failing.work, async () => { throw new Error("private words"); })]);
  await assert.rejects(failing.run, { code: "context_modifier_failed" });
  assert.equal(failing.audit[0]!.failure, "failed");
});

const LONG = "\"".repeat(32 * 1024);
/** 32 prompt packs with the longest text, whose reads are counted. */
function manyPacks() {
  const reads: string[] = [];
  const sha256 = "a".repeat(64);
  const packs: PackSource = {
    size: () => LONG.length,
    snapshot: (slug, version = 1) => (reads.push(slug), { slug, version, sha256, text: LONG, description: "desc", filesManifest: ["SKILL.md"] }),
  };
  const rules = Array.from({ length: 32 }, (_, index) => ({ type: "prompt-pack", version: 1, options: { pack: `p${index}`, version: 1, sha256 } }));
  return { packs, reads, rules };
}

test("the texts of all prompt packs have their memory before the first one is read", async () => {
  const { packs, reads, rules } = manyPacks();
  const { run, audit, release, work } = setup([promptPack], { packs, limit: 4_000_000 });
  await assert.rejects(() => run(rules), { status: 503, code: "server_busy" });
  assert.deepEqual([reads, audit], [[], []], "nothing was read, and no rule has run");
  release();
  assert.equal(work.reserved, 0);
});

test("what was bound stays reserved until the last rule has run, and only the changed copy after that", async () => {
  const { packs, reads, rules } = manyPacks();
  const seen: number[] = [];
  const probe: ModifierRule = { ...base, type: "probe", limit: () => ({ bytes: 0, values: 0 }), transform: ({ body }) => (seen.push(started.work.reserved), body) };
  const started = setup([promptPack, probe], { packs, limit: 200_000_000 });
  const probing = { type: "probe", version: 1, options: {} };
  const { body } = await started.run([probing, ...rules, probing]);
  const json = JSON.stringify(body);
  const [first, last] = seen as [number, number];
  const copy = bodyCost(Buffer.byteLength(json), 0);
  assert.equal(reads.length, 32);
  assert.ok(first >= 2 * 32 * LONG.length, `the texts, before any of them is used: ${first}`);
  assert.ok(last >= copy + 2 * 32 * LONG.length, `the texts next to the copy: ${last}`);
  assert.ok(started.work.reserved >= copy && started.work.reserved < copy + 100_000, "only the copy is left");
  started.release();
  assert.equal(started.work.reserved, 0);
});

test("binding keeps to what the rule has announced, and none runs when one of them cannot be bound", async (t) => {
  silence(t);
  const cases: [string, Partial<ModifierRule>][] = [
    ["limit_exceeded", { bindLimit: () => ({ bytes: 20, values: 2 }), bind: () => ({ text: "x".repeat(50) }) }],
    ["limit_exceeded", { bindLimit: () => ({ bytes: 100, values: 2 }), bind: () => ({ list: [1, 2, 3] }) }],
    ["limit_exceeded", { bind: () => ({ text: "nothing was announced" }) }],
    ["invalid_result", { bindLimit: () => ({ bytes: -1, values: 0 }), bind: () => ({}) }],
    ["invalid_result", { bindLimit: () => ({ bytes: 100, values: 9 }), bind: () => [] as never }],
    ["snapshot_unavailable", { bindLimit: () => { throw new RuleFailure("snapshot_unavailable"); }, bind: () => assert.fail() }],
  ];
  for (const [failure, change] of cases) {
    let runs = 0;
    const first: ModifierRule = { ...base, type: "first", transform: ({ body }) => (runs++, body) };
    const { run, audit, release, work } = setup([first, { ...base, type: "second", transform: ({ body }) => body, ...change }]);
    await assert.rejects(run, { code: "context_modifier_failed" });
    assert.deepEqual([runs, audit.map(({ type, failure: reason }) => [type, reason])], [0, [["second", failure]]]);
    release();
    assert.equal(work.reserved, 0);
  }
  const left = AbortSignal.abort();
  const never = setup([{ ...base, type: "never", bindLimit: () => assert.fail(), bind: () => assert.fail(), transform: ({ body }) => body }], { signal: left });
  await assert.rejects(never.run, { name: "AbortError" });
});

test("a sidecar that outlives its request holds what it was bound to, and the canonical form that it reads", async () => {
  const text = "x".repeat(1_000_000);
  const messages = Array.from({ length: 200 }, () => ({ role: "user", content: "x" }));
  for (const early of [true, false]) {
    const leaving = new AbortController();
    const { promise: startedRule, resolve: markStarted } = Promise.withResolvers<void>();
    const { promise: go, resolve: proceed } = Promise.withResolvers<void>();
    const { promise: gone, resolve: finished } = Promise.withResolvers<void>();
    let input: { request: unknown } | null = null;
    const rule: Rule = {
      ...base, type: "slow", execution: "async-sidecar", timeoutMs: () => 5_000, bindLimit: () => ({ bytes: 1_000_100, values: 2 }), bind: () => ({ text }),
      transform: async (given, options) => {
        input = given;
        if (early) assert.ok(given.request);
        markStarted();
        await go;
        // It does not listen to the signal.
        assert.ok(given.request && options.text === text);
        finished();
        return given.body;
      },
    };
    const started = setup([rule], { body: { model: "m", messages }, signal: leaving.signal, limit: 100_000_000 });
    const pending = started.run();
    await startedRule;
    leaving.abort();
    await assert.rejects(pending, { name: "AbortError" });
    started.release();
    const waiting = started.work.reserved;
    assert.ok(waiting >= 2 * text.length + (early ? 200 * 256 : 0), `early: ${early}, ${waiting}`);
    proceed();
    await gone;
    await delay(0);
    assert.equal(started.work.reserved, 0, `early: ${early}`);
    assert.throws(() => input!.request, "nobody would give its memory back any more");
    assert.equal(started.work.reserved, 0);
  }
});

test("parseRules refuses duplicate prompt-pack slugs while runRules aggregates stored duplicates deterministically", async () => {
  const { parseRules } = await import("../../server/modifier-rules.ts");
  const sha256 = "a".repeat(64);
  const source: PackSource = {
    size: () => 10,
    snapshot: (slug, version = 1) => ({ slug, version, sha256, text: `${slug} v${version}`, description: `${slug} desc`, filesManifest: ["SKILL.md"] }),
  };
  assert.throws(
    () => parseRules([
      { type: "prompt-pack", version: 1, options: { pack: "dup" } },
      { type: "prompt-pack", version: 1, options: { pack: "dup", mode: "recallable" } },
    ], [promptPack], source),
    { code: "invalid_rules" },
  );

  // Already-stored duplicate slugs render deterministically (first wins) in one container with a single truthful audit.
  const initialBody = { model: "m", messages: [{ role: "user", content: "private words" }] } as JsonObject;
  const started = setup([promptPack], { body: initialBody, packs: source });
  const beforeBytes = Buffer.byteLength(JSON.stringify(initialBody));
  const { body } = await started.run([
    { type: "prompt-pack", version: 1, options: { pack: "alpha", version: 1, sha256 } },
    { type: "prompt-pack", version: 1, options: { pack: "beta", version: 1, sha256, mode: "recallable" } },
    { type: "prompt-pack", version: 1, options: { pack: "alpha", version: 2, sha256 } },
  ]);
  const afterBytes = Buffer.byteLength(JSON.stringify(body));
  const messages = body.messages as { role: string; content: string }[];
  assert.equal(messages.length, 3);
  assert.equal(messages[0]!.content, '<ting-router-system>\n<skill name="alpha">\nalpha v1\n</skill>\n</ting-router-system>');
  assert.match(messages[1]!.content, /^<ting-router-mcp>\n/);
  assert.match(messages[1]!.content, /- beta \(version 1\): beta desc/);
  assert.deepEqual(started.audit, [
    { type: "prompt-pack", version: 1, changed: true, bytesBefore: beforeBytes, bytesAfter: afterBytes, packCount: 2 },
  ]);
  started.release();
  assert.equal(started.work.reserved, 0);
});

test("mixed prompt-pack and custom rules apply unified containers once at the last pack rule with truthful audits", async (t) => {
  silence(t);
  const sha256 = "a".repeat(64);
  const source: PackSource = {
    size: () => 5,
    snapshot: (slug, version = 1) => ({ slug, version, sha256, text: slug, description: `${slug} d`, filesManifest: ["SKILL.md"] }),
  };
  const tag: ModifierRule = {
    ...base,
    type: "tag",
    transform: ({ body }) => ({ ...body, messages: [{ role: "system", content: "from-tag" }, ...(body.messages as object[])] }),
  };
  const initialBody = { model: "m", messages: [{ role: "user", content: "private words" }] } as JsonObject;
  const started = setup([promptPack, tag], { body: initialBody, packs: source });
  const beforeAll = Buffer.byteLength(JSON.stringify(initialBody));
  const { body } = await started.run([
    { type: "prompt-pack", version: 1, options: { pack: "one", version: 1, sha256 } },
    { type: "tag", version: 1, options: {} },
    { type: "prompt-pack", version: 1, options: { pack: "two", version: 1, sha256 } },
  ]);
  const messages = body.messages as { role: string; content: string }[];
  assert.deepEqual(messages.map((m) => m.content), [
    "from-tag",
    '<ting-router-system>\n<skill name="one">\none\n</skill>\n\n<skill name="two">\ntwo\n</skill>\n</ting-router-system>',
    "private words",
  ]);
  const afterTag = Buffer.byteLength(JSON.stringify({ model: "m", messages: [{ role: "system", content: "from-tag" }, { role: "user", content: "private words" }] }));
  const afterAll = Buffer.byteLength(JSON.stringify(body));
  assert.deepEqual(started.audit, [
    { type: "tag", version: 1, changed: true, bytesBefore: beforeAll, bytesAfter: afterTag },
    { type: "prompt-pack", version: 1, changed: true, bytesBefore: afterTag, bytesAfter: afterAll, packCount: 2 },
  ]);
  started.release();
  assert.equal(started.work.reserved, 0);

  // If the intervening rule fails, no untrue earlier prompt-pack audit entry is emitted.
  const failingTag: ModifierRule = { ...base, type: "tag", transform: () => { throw new Error("boom"); } };
  const failing = setup([promptPack, failingTag], { body: initialBody, packs: source });
  await assert.rejects(() => failing.run([
    { type: "prompt-pack", version: 1, options: { pack: "one", version: 1, sha256 } },
    { type: "tag", version: 1, options: {} },
    { type: "prompt-pack", version: 1, options: { pack: "two", version: 1, sha256 } },
  ]), { code: "context_modifier_failed" });
  assert.deepEqual(failing.audit.map((a) => [a.type, a.failure]), [["tag", "failed"]]);
  failing.release();
  assert.equal(failing.work.reserved, 0);
});

test("recallable prompt packs reserve full snapshot bytes before reading, and WorkBudget refuses before rendering for single and multiple packs", async () => {
  const { packs, reads, rules } = manyPacks();
  const recallRules = rules.map((rule) => ({ ...rule, options: { ...rule.options, mode: "recallable" } }));
  const recallStarted = setup([promptPack], { packs, limit: 4_000_000 });
  await assert.rejects(() => recallStarted.run(recallRules), { status: 503, code: "server_busy" });
  assert.deepEqual([reads, recallStarted.audit], [[], []], "nothing was read when budget cannot hold full recallable snapshots");
  recallStarted.release();
  assert.equal(recallStarted.work.reserved, 0);

  // Pre-render refusal for both 1 pack and 2 packs: budget fits bound data, but not the estimated output copy.
  const sha256 = "a".repeat(64);
  const big = "x".repeat(20_000);
  const bigSource: PackSource = {
    size: () => big.length,
    snapshot: (slug, version = 1) => ({ slug, version, sha256, text: big, description: "desc", filesManifest: ["SKILL.md"] }),
  };
  for (const ruleList of [
    [{ type: "prompt-pack", version: 1, options: { pack: "one", version: 1, sha256 } }],
    [
      { type: "prompt-pack", version: 1, options: { pack: "one", version: 1, sha256 } },
      { type: "prompt-pack", version: 1, options: { pack: "two", version: 1, sha256 } },
    ],
  ]) {
    // Bound cost is ~2 * N * 20_000; estimated output copy adds ~2 * N * 20_000 (bodyCost scales bytes by 8).
    const probe = setup([promptPack], { packs: bigSource, limit: 50_000_000 });
    await probe.run(ruleList);
    const needed = probe.work.reserved;
    probe.release();
    // Limit large enough for bound data, smaller than bound + estimated output.
    const tightLimit = Math.max(1, needed + ruleList.length * 20_000 * 4);
    const tight = setup([promptPack], { packs: bigSource, limit: tightLimit });
    await assert.rejects(() => tight.run(ruleList), { status: 503, code: "server_busy" });
    tight.release();
    assert.equal(tight.work.reserved, 0);
  }
});

test("an error can carry the request in any of its members, and none of them is recorded", async (t) => {
  const lines = silence(t);
  const marker = "PRIVATE-MARKER";
  const thrown = () => {
    const error = Object.assign(new Error(marker, { cause: marker }), { code: marker, details: marker });
    error.name = marker;
    return error;
  };
  const hostile = (): never => { throw thrown(); };
  let reads = 0;
  const cases: [string, Partial<ModifierRule>][] = [
    ["failed", { bindLimit: hostile, bind: () => ({}) }], ["failed", { bindLimit: () => ({ bytes: 9, values: 9 }), bind: hostile }], ["failed", { limit: hostile }], ["failed", { transform: hostile }],
    ["failed", { transform: () => { throw Object.assign(new RuleFailure("failed"), { reason: marker, name: marker }); } }], ["failed", { transform: () => { throw marker; } }],
    ["failed", { execution: "async-sidecar", timeoutMs: () => 100, transform: async () => hostile() } as never], ["failed", { execution: "async-sidecar", timeoutMs: hostile } as never],
    ["invalid_result", { transform: ({ body }) => ({ ...body, model: marker }) }], ["invalid_result", { transform: ({ body }) => ({ ...body, toJSON: hostile }) }],
    // Readable once, for the check, and not again.
    ["failed", { transform: ({ body }) => Object.defineProperty({ ...body }, "late", { enumerable: true, get: () => (reads++ === 0 ? 1 : hostile()) }) }],
  ];
  for (const [index, [failure, change]] of cases.entries()) {
    lines.length = 0;
    reads = 0;
    const rule = { ...base, type: "broken", transform: ({ body }: { body: JsonObject }) => body, ...change } as Rule;
    const { run, audit, release, work } = setup([rule]);
    const error = await run().then(() => assert.fail(), (reason: Error & { headers: object }) => reason);
    assert.deepEqual([error.name, (error as unknown as { code: string }).code], ["GatewayError", "context_modifier_failed"], `case ${index}`);
    assert.doesNotMatch(JSON.stringify([error.message, error.stack, error.cause, { ...error }, audit]) + lines.join("\n"), /PRIVATE/, `case ${index}`);
    assert.deepEqual([lines, audit.map((entry) => entry.failure)], [[`context modifier rule broken@1 failed: ${failure}`], [failure]], `case ${index}`);
    release();
    assert.equal(work.reserved, 0);
  }
});
