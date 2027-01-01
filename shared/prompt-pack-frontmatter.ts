const MAX_FRONTMATTER_BYTES = 8 * 1024;
const MAX_FRONTMATTER_LINES = 256;
const MAX_INPUT_CHARS = 32 * 1024;

export class FrontmatterError extends Error {
  override name = "FrontmatterError";

  constructor(message: string) {
    super(message);
  }
}

export interface ParsedFrontmatter {
  hasFrontmatter: boolean;
  name: string | null;
  description: string | null;
  body: string;
}

/**
 * Matches opening or closing `<ting-router-...` and `<skill...>` tags (with
 * optional whitespace after `<`/`/`). Used both for save-time refusal and for
 * neutralizing legacy rows at render time.
 */
export const FORBIDDEN_INJECTION_TAG = /<\/?\s*(?:ting-router-|skill(?=$|[\s>/]))/gi;
const FORBIDDEN_INJECTION_TAG_TEST = /<\/?\s*(?:ting-router-|skill(?=$|[\s>/]))/i;

export function hasForbiddenInjectionTag(text: string): boolean {
  return FORBIDDEN_INJECTION_TAG_TEST.test(text);
}

/** Neutralizes any forbidden container/skill tag by escaping its leading `<`. */
export function sanitizeInjectionText(text: string): string {
  return text.replace(FORBIDDEN_INJECTION_TAG, (match) => `&lt;${match.slice(1)}`);
}

/**
 * Strictly parses a small subset of YAML frontmatter (`name`, `description`)
 * without external dependencies. Supports plain, single-quoted, double-quoted,
 * folded (`>`), and literal (`|`) scalars. Unknown keys and their indented
 * continuations are skipped.
 */
export function parseSkillFrontmatter(text: string): ParsedFrontmatter {
  if (typeof text !== "string" || text.length > MAX_INPUT_CHARS || !text.isWellFormed()) {
    throw new FrontmatterError("Skill content exceeds bounds or is not valid UTF-16 text.");
  }
  const open = /^---[ \t]*(?:\n|$)/.exec(text);
  if (!open) {
    return { hasFrontmatter: false, name: null, description: null, body: text };
  }

  let cursor = open[0].length;
  const lines: string[] = [];
  let closingEnd = -1;
  while (cursor < text.length) {
    const nl = text.indexOf("\n", cursor);
    const lineEnd = nl === -1 ? text.length : nl;
    const line = text.slice(cursor, lineEnd);
    const nextCursor = nl === -1 ? text.length : nl + 1;
    if (/^---[ \t]*$/.test(line)) {
      closingEnd = nextCursor;
      break;
    }
    lines.push(line);
    if (lines.length > MAX_FRONTMATTER_LINES) {
      throw new FrontmatterError("Frontmatter has too many lines.");
    }
    cursor = nextCursor;
  }
  if (closingEnd === -1) {
    throw new FrontmatterError("Frontmatter is not closed with '---'.");
  }
  const blockText = lines.join("\n");
  if (new TextEncoder().encode(blockText).length > MAX_FRONTMATTER_BYTES) {
    throw new FrontmatterError("Frontmatter exceeds maximum size.");
  }

  const parsed: Record<string, string | null> = { name: null, description: null };
  const seen = new Set<string>();
  let index = 0;

  while (index < lines.length) {
    const line = lines[index]!;
    if (/^[ \t]*(?:#.*)?$/.test(line)) {
      index += 1;
      continue;
    }
    if (/[^\P{Cc}\t]/u.test(line)) {
      throw new FrontmatterError("Frontmatter contains a control character.");
    }
    const kv = /^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/.exec(line);
    if (!kv) {
      throw new FrontmatterError("Invalid frontmatter line.");
    }
    const key = kv[1]!;
    const rawValue = kv[2]!;
    index += 1;

    if (key !== "name" && key !== "description") {
      // Skip indented continuation lines belonging to an unknown key.
      while (index < lines.length && (/^[ \t]*$/.test(lines[index]!) || /^[ \t]+/.test(lines[index]!))) {
        index += 1;
      }
      continue;
    }
    if (seen.has(key)) {
      throw new FrontmatterError(`Duplicate frontmatter key "${key}".`);
    }
    seen.add(key);

    const { value, nextIndex } = readScalarValue(rawValue, lines, index);
    index = nextIndex;
    parsed[key] = normalizeScalar(value);
  }

  const body = text.slice(closingEnd).replace(/^\n+/, "");
  return { hasFrontmatter: true, name: parsed.name ?? null, description: parsed.description ?? null, body };
}

/**
 * Read-time fallback for existing immutable rows: returns unparsed content if
 * frontmatter is missing, malformed, or out of bounds.
 */
export function readSkillFrontmatter(text: string): ParsedFrontmatter {
  try {
    return parseSkillFrontmatter(text);
  } catch (error) {
    if (error instanceof FrontmatterError) {
      return { hasFrontmatter: false, name: null, description: null, body: text };
    }
    throw error;
  }
}

function readScalarValue(raw: string, lines: readonly string[], startIndex: number): { value: string; nextIndex: number } {
  const blockHeader = /^([>|])(?:([1-9])?([+-])?|([+-])?([1-9])?)[ \t]*(?:#.*)?$/.exec(raw);
  if (blockHeader) {
    const style = blockHeader[1]!;
    const explicitIndent = Number(blockHeader[2] ?? blockHeader[5] ?? 0);
    return readBlockScalar(style, explicitIndent, lines, startIndex);
  }
  if (raw.startsWith('"')) {
    return { value: parseDoubleQuoted(raw), nextIndex: startIndex };
  }
  if (raw.startsWith("'")) {
    return { value: parseSingleQuoted(raw), nextIndex: startIndex };
  }
  const stripped = stripInlineComment(raw).trimEnd();
  if (/^[&*![{]/.test(stripped)) {
    throw new FrontmatterError("Unsupported YAML scalar syntax in frontmatter.");
  }
  const parts: string[] = [];
  if (stripped.length > 0) parts.push(stripped);
  let index = startIndex;
  while (index < lines.length) {
    const next = lines[index]!;
    if (/^[ \t]*$/.test(next)) {
      index += 1;
      break;
    }
    if (!/^[ ]+/.test(next)) {
      break;
    }
    if (/[^\P{Cc}\t]/u.test(next)) {
      throw new FrontmatterError("Frontmatter contains a control character.");
    }
    const piece = stripInlineComment(next.trim()).trimEnd();
    if (piece.length > 0) parts.push(piece);
    index += 1;
  }
  return { value: parts.join(" "), nextIndex: index };
}

function readBlockScalar(style: string, explicitIndent: number, lines: readonly string[], startIndex: number): { value: string; nextIndex: number } {
  const rawBlock: string[] = [];
  let indent = explicitIndent;
  let index = startIndex;

  while (index < lines.length) {
    const line = lines[index]!;
    if (/^[ \t]*$/.test(line)) {
      rawBlock.push("");
      index += 1;
      continue;
    }
    if (/^\t/.test(line)) {
      throw new FrontmatterError("Tabs are not allowed for block scalar indentation.");
    }
    const leadingSpaces = /^ */.exec(line)![0].length;
    if (leadingSpaces === 0) break;
    if (indent === 0) indent = leadingSpaces;
    if (leadingSpaces < indent) break;
    if (/[^\P{Cc}\t]/u.test(line)) {
      throw new FrontmatterError("Frontmatter contains a control character.");
    }
    rawBlock.push(line.slice(indent));
    index += 1;
  }

  while (rawBlock.length > 0 && rawBlock[0] === "") rawBlock.shift();
  while (rawBlock.length > 0 && rawBlock.at(-1) === "") rawBlock.pop();

  if (style === "|") {
    return { value: rawBlock.join("\n"), nextIndex: index };
  }
  const paragraphs: string[] = [];
  let current: string[] = [];
  for (const entry of rawBlock) {
    if (entry === "") {
      if (current.length > 0) {
        paragraphs.push(current.join(" "));
        current = [];
      }
    } else {
      current.push(entry.trim());
    }
  }
  if (current.length > 0) paragraphs.push(current.join(" "));
  return { value: paragraphs.join("\n\n"), nextIndex: index };
}

function parseDoubleQuoted(raw: string): string {
  let out = "";
  let i = 1;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === '"') {
      const rest = raw.slice(i + 1);
      if (!/^[ \t]*(?:#.*)?$/.test(rest)) {
        throw new FrontmatterError("Unexpected trailing characters after double-quoted scalar.");
      }
      return out;
    }
    if (ch === "\\") {
      i += 1;
      if (i >= raw.length) throw new FrontmatterError("Unterminated escape sequence in frontmatter.");
      const esc = raw[i]!;
      switch (esc) {
        case '"': out += '"'; break;
        case "\\": out += "\\"; break;
        case "/": out += "/"; break;
        case "b": out += "\b"; break;
        case "f": out += "\f"; break;
        case "n": out += "\n"; break;
        case "r": out += "\r"; break;
        case "t": out += "\t"; break;
        case "u": {
          const hex = raw.slice(i + 1, i + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            throw new FrontmatterError("Invalid unicode escape in frontmatter.");
          }
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
          break;
        }
        default:
          throw new FrontmatterError("Unsupported escape sequence in frontmatter.");
      }
    } else {
      if (/[^\P{Cc}\t]/u.test(ch)) {
        throw new FrontmatterError("Frontmatter contains a control character.");
      }
      out += ch;
    }
    i += 1;
  }
  throw new FrontmatterError("Unterminated double-quoted scalar in frontmatter.");
}

function parseSingleQuoted(raw: string): string {
  let out = "";
  let i = 1;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === "'") {
      if (raw[i + 1] === "'") {
        out += "'";
        i += 2;
        continue;
      }
      const rest = raw.slice(i + 1);
      if (!/^[ \t]*(?:#.*)?$/.test(rest)) {
        throw new FrontmatterError("Unexpected trailing characters after single-quoted scalar.");
      }
      return out;
    }
    if (/[^\P{Cc}\t]/u.test(ch)) {
      throw new FrontmatterError("Frontmatter contains a control character.");
    }
    out += ch;
    i += 1;
  }
  throw new FrontmatterError("Unterminated single-quoted scalar in frontmatter.");
}

function stripInlineComment(value: string): string {
  const hash = value.search(/[ \t]#/);
  return hash === -1 ? value : value.slice(0, hash);
}

function normalizeScalar(value: string): string | null {
  const collapsed = value.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
  return collapsed.length === 0 ? null : collapsed;
}
