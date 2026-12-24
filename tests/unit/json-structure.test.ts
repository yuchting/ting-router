import assert from "node:assert/strict";
import { test } from "node:test";
import { JsonWork, WorkBudget } from "../../server/inference/budget.ts";
import { countValues, JSON_LIMITS } from "../../server/inference/json.ts";

/** Lists, objects, elements and members that a parser really builds. */
const built = (value: unknown): number => (typeof value !== "object" || value === null ? 0 : Object.values(value).reduce<number>((sum, item) => sum + 1 + built(item), 0));

test("structure is counted outside strings only, and never below what a parser builds", () => {
  const texts: [string, number][] = [
    ["1", 0], ["[]", 1], ["{}", 2], ["[1,2,3]", 3], ['{"a":1,"b":[{},{}]}', 9], [' [ "x" , [ ] ] ', 3],
    [JSON.stringify(["[{,"]), 1], [JSON.stringify(['"[{,', '\\"[{,', "\\", '\\\\"]}', "\u2028\n[,"]), 5], ['{"[,\\"{":"\\\\","\\u0022,[":1}', 3],
  ];
  for (const [text, expected] of texts) {
    assert.equal(countValues(text, JSON_LIMITS), expected, text);
    assert.ok(expected >= built(JSON.parse(text)), text);
  }
});

test("the limits are exact, and malformed text cannot hide structure in front of its error", () => {
  const limits = { maxJsonValues: 4, maxJsonDepth: 2 };
  assert.equal(countValues("[1,2,3,4]", limits), 4);
  assert.equal(countValues("[1,2,3,4,5]", limits), null);
  assert.equal(countValues("[[],[]]", limits), 4);
  assert.equal(countValues("[[[]]]", limits), null);
  for (const text of ["[1,2,3,4,5}", "[1,2,3,4,5", '[1,2,3,4,5,"', '["\\",",1,2,3,4,5']) assert.equal(countValues(text, limits), null, text);
  assert.equal(countValues('["[[[[,,,,', limits), 1, "an open string hides the rest from a parser, too");
});

test("parsing reserves first, adds up while forms are kept, and gives everything back", () => {
  const work = new WorkBudget(2_000);
  const json = new JsonWork(JSON_LIMITS, work, "request");
  assert.deepEqual(json.parse('{"a":[]}'), { a: [] });
  assert.equal(work.reserved, 8 * 2 + 3 * 192);
  assert.equal(json.accepts('{"b":1}'), true);
  assert.equal(json.accepts("[1]"), false);
  assert.equal(json.accepts("{"), false);
  assert.equal(work.reserved, 592, "a check keeps nothing");
  assert.throws(() => json.parse("[1,2,3,4,5,6,7,8]"), { code: "server_busy" });
  assert.equal(work.reserved, 592, "a refusal changes nothing");
  assert.equal(json.parse("{"), null);
  for (let i = 0; i < 2; i++) json.release();
  assert.equal(work.reserved, 0);
  assert.throws(() => json.parse("[".repeat(257)), { code: "request_too_complex", status: 413 });
  assert.throws(() => new JsonWork(JSON_LIMITS, work, "answer").parse("[".repeat(257)), { code: "provider_response_too_large", status: 502 });
  assert.equal(work.reserved, 0);
});
