import { randomInt } from "node:crypto";

const LABELS = ["A", "B", "C", "D", "E", "F"] as const;
const HEAD = "ROUTE PUZZLE v2 (label: start, change, multiplier)";
const END = "END ROUTE PUZZLE";
const END_FILES = "END ROUTE FILES";
const FILE_COUNT = 4;
const RULES = "For each row add start and change to get its score. Sort the six rows from highest score to lowest, breaking ties by alphabetical label. Starting at zero, visit them in that order, replacing the balance with (balance times that row's multiplier) plus that row's score. Divide the final balance by 4 and use its remainder (0 to 3) as the FILE number. Do this before calling the tool: read only the selected file, not the other candidates. Remember the visit order and final balance for your reply.";

type Row = { label: (typeof LABELS)[number]; start: number; change: number; multiplier: number };
type Route = { paths: readonly string[]; choice: number; prefix: string };

function routeOf(rows: Row[], paths: readonly string[]): Route {
  const score = ({ start, change }: Row) => start + change;
  const ordered = rows.toSorted((a, b) => score(b) - score(a) || a.label.charCodeAt(0) - b.label.charCodeAt(0));
  const balance = ordered.reduce((own, row) => own * row.multiplier + score(row), 0);
  return { paths, choice: balance % FILE_COUNT, prefix: `${ordered.map(({ label }) => label).join("")}-${balance}` };
}

/** The fixture solves the challenge from the user prompt (possibly JSON-escaped), not the workspace. */
export function solveRoute(text: string): Route | null {
  const lines = text.replace(/\r\n|\\+r\\+n|\\+n/g, "\n").split("\n");
  const head = lines.findIndex((line) => line.endsWith(HEAD));
  if (head < 0 || lines.slice(head + 1).some((line) => line.endsWith(HEAD))) return null;
  const end = head + LABELS.length + 1;
  if (lines[end] !== END || !/^END ROUTE FILES(?:["\\]|$)/.test(lines[end + FILE_COUNT + 1] ?? "")) return null;
  const rows: Row[] = [];
  for (const [index, label] of LABELS.entries()) {
    const match = /^([A-F]): (\d{2}), (-?\d), ([35])$/.exec(lines[head + 1 + index] ?? "");
    if (!match || match[1] !== label || Number(match[2]) < 11) return null;
    rows.push({ label, start: Number(match[2]), change: Number(match[3]), multiplier: Number(match[4]) });
  }
  const paths: string[] = [];
  for (let index = 0; index < FILE_COUNT; index++) {
    const match = /^FILE ([0-3]): (\/[^\s"\\]+\.txt)$/.exec(lines[end + 1 + index] ?? "");
    if (!match || Number(match[1]) !== index || paths.includes(match[2]!)) return null;
    paths.push(match[2]!);
  }
  return routeOf(rows, paths);
}

export interface AnswerDiagnosis {
  format: "exact" | "wrapped" | "other";
  exactWithExtras: boolean;
  matches: { order: boolean; balance: boolean; left: boolean; right: boolean };
}

/** Inspect the final text without returning any answer text, including the expected parts. */
export function diagnoseAnswer(text: string, expected: string): AnswerDiagnosis {
  const exact = text === expected;
  const at = text.indexOf(expected);
  const containsExact = at !== -1;
  const wrapping = /^[\s`*"'‘’“”]*$/;
  const wrapped = containsExact && wrapping.test(text.slice(0, at)) && wrapping.test(text.slice(at + expected.length));
  const format = exact ? "exact" : wrapped ? "wrapped" : "other";
  const fields = expected.split("-");
  let parts = fields.map(() => containsExact);
  if (!containsExact) {
    // Look at corresponding slots in a hyphenated answer, even if spacing or a part is wrong.
    // Use the best matching candidate (first on ties), not parts from different candidates.
    let best = -1;
    for (const [, order, balance, left, right] of text.matchAll(/(?=\b([A-Za-z0-9]+)\s*-\s*([A-Za-z0-9]+)\s*-\s*([A-Za-z0-9]+)\s*-\s*([A-Za-z0-9]+)\b)/g)) {
      const matches = [order, balance, left, right].map((part, index) => part === fields[index]);
      const score = matches.filter(Boolean).length;
      if (score > best) [best, parts] = [score, matches];
    }
    if (best < 0) {
      // No four-slot answer to align. Report exact standalone parts, without accepting the reply.
      const words = new Set(text.match(/[A-Za-z0-9]+/g));
      parts = fields.map((field) => words.has(field));
    }
  }
  const [order, balance, left, right] = parts;
  return { format, exactWithExtras: !exact && containsExact, matches: { order: !!order, balance: !!balance, left: !!left, right: !!right } };
}

/** Unlike substring diagnostics, this needs two complete, adjacent values in order. */
export function matchesToolValues(text: string, left: string, right: string): boolean {
  let previous: string | undefined;
  for (const [word] of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    if (previous === left && word === right) return true;
    previous = word;
  }
  return false;
}

export function newRoute(paths: readonly string[]): Route & { prompt: string } {
  if (paths.length !== FILE_COUNT || new Set(paths).size !== FILE_COUNT) throw new Error("The route needs four distinct files.");
  // Odd multipliers preserve each row's contribution to the balance modulo four.
  const rows = LABELS.map((label) => ({ label, start: randomInt(11, 50), change: randomInt(-9, 10), multiplier: 3 + 2 * randomInt(2) }));
  const prompt = [HEAD, ...rows.map(({ label, start, change, multiplier }) => `${label}: ${start}, ${change}, ${multiplier}`), END,
    ...paths.map((path, index) => `FILE ${index}: ${path}`), END_FILES, RULES].join("\n");
  return { ...routeOf(rows, paths), prompt };
}
