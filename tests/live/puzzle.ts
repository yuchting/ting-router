import { randomInt } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

const LABELS = ["A", "B", "C", "D"] as const;
const HEAD = "ROUTE PUZZLE v1 (label: start, change, multiplier)";
const END = "END ROUTE PUZZLE";
const INSTRUCTION = "Solve the route puzzle in the file. For each row, add start and change to get its score. Sort the rows from highest score to lowest, breaking ties by alphabetical label. Start with a balance of zero and visit the rows in that order. At each row, replace the balance with (current balance times that row's multiplier) plus that row's score. Reply with only the four labels in visit order, a hyphen, and the final balance in decimal, without spaces or explanation. Use no other tool.";

type Row = { label: (typeof LABELS)[number]; start: number; change: number; multiplier: number };

function answerOf(rows: Row[]): string {
  const score = ({ start, change }: Row) => start + change;
  const ordered = rows.toSorted((a, b) => score(b) - score(a) || a.label.charCodeAt(0) - b.label.charCodeAt(0));
  const balance = ordered.reduce((own, row) => own * row.multiplier + score(row), 0);
  return `${ordered.map(({ label }) => label).join("")}-${balance}`;
}

function dataOf(text: string): Row[] | null {
  // The fixture sees a JSON serialization of the tool result. Read can also number each line.
  const lines = text.replace(/\r\n|\\+r\\+n|\\+n/g, "\n").replace(/\\+t/g, "\t").split("\n");
  const clean = (line: string) => line.trimStart().replace(/^\d+(?::[ \t]*|\t[ \t]*)/, "").trimEnd();
  const head = lines.findIndex((line) => line.endsWith(HEAD));
  if (head < 0 || lines.slice(head + 1).some((line) => line.endsWith(HEAD))) return null;
  const end = lines[head + LABELS.length + 1];
  if (end === undefined || !/^(?:"|\\|$)/.test(clean(end).slice(END.length)) || !clean(end).startsWith(END)) return null;
  const rows: Row[] = [];
  for (const [index, line] of lines.slice(head + 1, head + LABELS.length + 1).entries()) {
    const row = /^([A-D]): (\d{2}), (-?\d), ([2-5])$/.exec(clean(line));
    if (!row || row[1] !== LABELS[index]) return null;
    const start = Number(row[2]);
    if (start < 11 || start > 49) return null;
    rows.push({ label: LABELS[index]!, start, change: Number(row[3]), multiplier: Number(row[4]) });
  }
  return rows;
}

/** Solve a Read result without access to the generated answer or workspace. */
export function solvePuzzle(text: string): string | null {
  const rows = dataOf(text);
  return rows === null ? null : answerOf(rows);
}

/** Check the actual file values, not just the answer (different puzzles can have the same answer). */
export function matchesPuzzle(text: string, note: string): boolean {
  const rows = dataOf(note);
  return rows !== null && isDeepStrictEqual(dataOf(text), rows);
}

export function newPuzzle(): { note: string; answer: string; instruction: string } {
  const rows = LABELS.map((label) => ({ label, start: randomInt(11, 50), change: randomInt(-9, 10), multiplier: randomInt(2, 6) }));
  const note = [HEAD, ...rows.map(({ label, start, change, multiplier }) => `${label}: ${start}, ${change}, ${multiplier}`), END, ""].join("\n");
  return { note, answer: answerOf(rows), instruction: INSTRUCTION };
}
