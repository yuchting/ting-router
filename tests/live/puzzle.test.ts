import assert from "node:assert/strict";
import { test } from "node:test";
import * as puzzle from "./puzzle.ts";

const paths = ["alpha", "bravo", "charlie", "delta"].map((name) => `/synthetic/${name}.txt`);
const prompt = [
  "ROUTE PUZZLE v2 (label: start, change, multiplier)",
  "A: 24, -4, 3",
  "B: 32, -1, 3",
  "C: 21, -1, 3",
  "D: 30, 1, 5",
  "E: 12, -8, 5",
  "F: 12, -9, 3",
  "END ROUTE PUZZLE",
  ...paths.map((path, index) => `FILE ${index}: ${path}`),
  "END ROUTE FILES",
].join("\n");

// Scores 31, 31, 20, 20, 4, 3 put B before D and A before C.
// The balances are 31, 186, 578, 1754, 8774, 26325; 26325 mod 4 = 1.
test("solves a hand-checked route from the prompt before receiving any tool data", () => {
  for (const text of [prompt, JSON.stringify({ content: prompt }), JSON.stringify([{ type: "text", text: prompt }])]) {
    assert.deepEqual(puzzle.solveRoute(text), { paths, choice: 1, prefix: "BDACEF-26325" });
  }
  assert.deepEqual(puzzle.solveRoute(prompt.replace("F: 12, -9, 3", "F: 12, -8, 3")), { paths, choice: 2, prefix: "BDACEF-26326" });
});

test("rejects incomplete, ambiguous or malformed route prompts", () => {
  for (const text of ["BDACEF-26325", prompt.replace("END ROUTE PUZZLE", ""), `${prompt}\n${prompt}`, prompt.replace("A: 24, -4, 3", "B: 24, -4, 3"), prompt.replace("A: 24, -4, 3", "A: 24, -4, 99"), prompt.replace(paths[0]!, paths[1]!)]) {
    assert.equal(puzzle.solveRoute(text), null);
  }
});

test("generates varied routes with four distinct candidate paths and a hidden answer prefix", () => {
  const prefixes = new Set<string>();
  for (let i = 0; i < 16; i++) {
    const route = puzzle.newRoute(paths);
    const solved = puzzle.solveRoute(route.prompt);
    assert.deepEqual(solved, { paths, choice: route.choice, prefix: route.prefix });
    assert.match(route.prefix, /^[A-F]{6}-[1-9]\d*$/);
    assert.equal(route.prompt.includes(route.prefix), false);
    prefixes.add(route.prefix);
  }
  assert.ok(prefixes.size > 1);
});
