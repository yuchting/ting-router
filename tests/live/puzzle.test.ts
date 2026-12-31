import assert from "node:assert/strict";
import { test } from "node:test";
import { matchesPuzzle, newPuzzle, solvePuzzle } from "./puzzle.ts";

const note = [
  "ROUTE PUZZLE v1 (label: start, change, multiplier)",
  "A: 24, -4, 3",
  "B: 32, -1, 2",
  "C: 21, -1, 4",
  "D: 30, 1, 2",
  "END ROUTE PUZZLE",
  "",
].join("\n");

// Scores 31, 31, 20, 20 put B before D and A before C. The balances are 31, 93, 299, and 1216.
const answer = "BDAC-1216";
const numbered = (separator: string) => note.trimEnd().split("\n").map((line, index) => `${index + 1}${separator}${line}`).join("\n");

test("solves the ordered calculation on a hand-checked puzzle, including ties and negative changes", () => {
  assert.equal(solvePuzzle(note), answer);
  assert.equal(solvePuzzle(note.replace("B: 32, -1, 2", "B: 32, 0, 2")), "BDAC-1240");
});

test("solves the same file through both Read tools and JSON-escaped tool text", () => {
  const claude = numbered("\t");
  const opencode = `<path>/synthetic/note.txt</path>\n<type>file</type>\n<content>\n${numbered(": ")}\n</content>`;
  for (const text of [claude, opencode, JSON.stringify(claude), JSON.stringify([{ type: "text", text: opencode }]), JSON.stringify(JSON.stringify(opencode)), note.replaceAll("\n", "\r\n")]) {
    assert.equal(solvePuzzle(text), answer);
    assert.equal(matchesPuzzle(text, note), true);
  }
});

test("rejects an incomplete, ambiguous or malformed puzzle, and distinguishes inputs that give the same answer", () => {
  for (const text of [answer, note.replace("END ROUTE PUZZLE", ""), `${note}\n${note}`, note.replace("A: 24, -4, 3", "B: 24, -4, 3"), note.replace("A: 24, -4, 3", "A: 24, -4, 99"), note.replace("A: 24, -4, 3", "A: 24, -4, 3a")]) {
    assert.equal(solvePuzzle(text), null);
    assert.equal(matchesPuzzle(text, note), false);
  }
  // The first multiplier is applied to zero, so changing it changes only the challenge, not the answer.
  const other = note.replace("B: 32, -1, 2", "B: 32, -1, 3");
  assert.equal(solvePuzzle(other), answer);
  assert.equal(matchesPuzzle(other, note), false);
});

test("generates privately randomized input with an exact answer, not shown in the file or instructions", () => {
  const notes = new Set<string>();
  const answers = new Set<string>();
  for (let i = 0; i < 16; i++) {
    const puzzle = newPuzzle();
    assert.equal(solvePuzzle(puzzle.note), puzzle.answer);
    assert.match(puzzle.answer, /^[A-D]{4}-[1-9]\d*$/);
    assert.equal(puzzle.note.includes(puzzle.answer), false);
    assert.equal(puzzle.instruction.includes(puzzle.answer), false);
    notes.add(puzzle.note);
    answers.add(puzzle.answer);
  }
  assert.ok(notes.size > 1 && answers.size > 1);
});
