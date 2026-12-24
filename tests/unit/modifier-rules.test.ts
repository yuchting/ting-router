import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkBudget } from "../../server/inference/budget.ts";
import { DEFAULT_LIMITS } from "../../server/inference/gateway.ts";
import { runRules, type ModifierRule } from "../../server/modifier-rules.ts";

test("each copy is reserved before a rule makes it, together with the one it is made from", () => {
  const text = JSON.stringify({ model: "m", messages: [], pad: "x".repeat(1_000) });
  const seen: number[] = [];
  const run = (limit: number, failAt = 0) => {
    seen.length = 0;
    const work = new WorkBudget(limit);
    const memory = work.reservation();
    // A test-only pipeline: each step replaces the text by another one of the same size.
    const step: ModifierRule = {
      type: "step", version: 1, description: "", validate: (options) => options, limit: (size) => size,
      transform: ({ body }) => {
        seen.push(work.reserved);
        if (seen.length === failAt) throw new Error("x");
        return { ...body, pad: String(seen.length).repeat(1_000) };
      },
    };
    const rules = [1, 2].map(() => ({ type: "step", version: 1, options: {} }));
    return { work, memory, run: () => runRules(rules, [step], { protocol: "openai-chat", body: JSON.parse(text) as Record<string, unknown> }, text, memory, DEFAULT_LIMITS) };
  };
  const large = run(1_000_000);
  const { body } = large.run();
  assert.equal((body.pad as string)[0], "2");
  const [one, two] = seen as [number, number];
  assert.ok(one >= 8 * text.length, "room for the first copy");
  assert.equal(two, 2 * one, "the first copy and room for the second");
  assert.equal(large.work.reserved, one, "only the last copy is left");
  large.memory.release();
  assert.equal(large.work.reserved, 0);

  // Enough for one copy, but not for two at the same time: the second rule does not even start.
  const small = run(2 * one - 1);
  assert.throws(small.run, { code: "server_busy" });
  assert.equal(seen.length, 1);
  small.memory.release();
  assert.equal(small.work.reserved, 0);
  assert.doesNotThrow(run(2 * one).run, "with this much it works");
  const failing = run(1_000_000, 2);
  assert.throws(failing.run, { code: "context_modifier_failed" });
  failing.memory.release();
  assert.equal(failing.work.reserved, 0);
});
