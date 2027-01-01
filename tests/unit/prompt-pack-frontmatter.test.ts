import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  FrontmatterError,
  hasForbiddenInjectionTag,
  parseSkillFrontmatter,
  readSkillFrontmatter,
  sanitizeInjectionText,
} from "../../shared/prompt-pack-frontmatter.ts";
import {
  DEFAULT_FILES_MANIFEST,
  isManifestPath,
  isPackDescription,
  isWritablePackText,
  PACK_LIMITS,
  parseFilesManifest,
  parseFilesManifestJson,
} from "../../shared/prompt-pack-types.ts";

test("parses folded '>' frontmatter from real caveman.md and ponytail.md and strips it from body", () => {
  const caveman = readFileSync(new URL("../../server/prompt-packs/caveman.md", import.meta.url), "utf8");
  const parsedCaveman = parseSkillFrontmatter(caveman);
  assert.equal(parsedCaveman.hasFrontmatter, true);
  assert.equal(parsedCaveman.name, "caveman");
  assert.match(parsedCaveman.description ?? "", /^Ultra-compressed communication mode\./);
  assert.match(parsedCaveman.description ?? "", /Also auto-triggers when token efficiency is requested\.$/);
  assert.doesNotMatch(parsedCaveman.description ?? "", /\n/);
  assert.match(parsedCaveman.body, /^Respond terse like smart caveman\./);
  assert.doesNotMatch(parsedCaveman.body, /^---/);

  const ponytail = readFileSync(new URL("../../server/prompt-packs/ponytail.md", import.meta.url), "utf8");
  const parsedPonytail = parseSkillFrontmatter(ponytail);
  assert.equal(parsedPonytail.hasFrontmatter, true);
  assert.equal(parsedPonytail.name, "ponytail");
  assert.match(parsedPonytail.description ?? "", /^Lazy senior dev mode:/);
  assert.match(parsedPonytail.description ?? "", /Levels: lite, full \(default\), ultra\.$/);
  assert.doesNotMatch(parsedPonytail.description ?? "", /\n/);
  assert.match(parsedPonytail.body, /^# Ponytail\n/);
  assert.doesNotMatch(parsedPonytail.body, /^---/);
});

test("supports plain, single-quoted, double-quoted, folded and literal scalars and skips unknown keys", () => {
  const plain = "---\nname: my-skill\n# comment\ndescription: A short summary # trailing comment\n---\n\nBody text.";
  assert.deepEqual(parseSkillFrontmatter(plain), {
    hasFrontmatter: true,
    name: "my-skill",
    description: "A short summary",
    body: "Body text.",
  });

  const plainFold = "---\nname: my-skill\ndescription: First line\n  second line\nmetadata:\n  nested: value\n---\n\nBody.";
  assert.deepEqual(parseSkillFrontmatter(plainFold), {
    hasFrontmatter: true,
    name: "my-skill",
    description: "First line second line",
    body: "Body.",
  });

  const quoted = '---\nname: \'it\'\'s-skill\'\ndescription: "Line 1\\nLine \\"2\\" \\u0041"\n---\n\nBody.';
  assert.deepEqual(parseSkillFrontmatter(quoted), {
    hasFrontmatter: true,
    name: "it's-skill",
    description: 'Line 1 Line "2" A',
    body: "Body.",
  });

  const literal = "---\nname: lit\ndescription: |-\n  alpha\n  beta\n\n  gamma\n---\nBody.";
  assert.deepEqual(parseSkillFrontmatter(literal), {
    hasFrontmatter: true,
    name: "lit",
    description: "alpha beta gamma",
    body: "Body.",
  });

  const foldedChomp = "---\nname: f\ndescription: >2-\n  one\n  two\n\n  three\n---\n";
  assert.deepEqual(parseSkillFrontmatter(foldedChomp), {
    hasFrontmatter: true,
    name: "f",
    description: "one two three",
    body: "",
  });

  const noFm = "Just plain instructions\nwith two lines.";
  assert.deepEqual(parseSkillFrontmatter(noFm), {
    hasFrontmatter: false,
    name: null,
    description: null,
    body: noFm,
  });

  const unknownOnly = "---\nlicense: MIT\nargument-hint: \"[lite|full]\"\n---\n\nInstructions.";
  assert.deepEqual(parseSkillFrontmatter(unknownOnly), {
    hasFrontmatter: true,
    name: null,
    description: null,
    body: "Instructions.",
  });
});

test("rejects hostile, malformed, and unbounded frontmatter with FrontmatterError; readSkillFrontmatter falls back safely", () => {
  const hostile = [
    "---\nname: a\ndescription: unclosed",
    "---\nname: a\nname: b\n---\nBody",
    "---\ndescription: a\ndescription: b\n---\nBody",
    "---\nmalformed line\n---\nBody",
    "---\ndescription: &anchor text\n---\nBody",
    "---\ndescription: *alias\n---\nBody",
    "---\ndescription: !!str text\n---\nBody",
    "---\ndescription: [a, b]\n---\nBody",
    "---\ndescription: {a: b}\n---\nBody",
    '---\ndescription: "unclosed\n---\nBody',
    '---\ndescription: "bad\\qescape"\n---\nBody',
    '---\ndescription: "ok" trailing\n---\nBody',
    "---\ndescription: 'unclosed\n---\nBody",
    "---\ndescription: 'ok' trailing\n---\nBody",
    "---\ndescription: >\n\ttabbed\n---\nBody",
    `---\ndescription: ${"x".repeat(9_000)}\n---\nBody`,
    `---\n${Array.from({ length: 260 }, (_, i) => `k${i}: v`).join("\n")}\n---\nBody`,
    "---\ndescription: bad\u0007char\n---\nBody",
    `---\ndescription: ok\n---\n${"x".repeat(PACK_LIMITS.contentBytes + 1)}`,
  ];
  for (const input of hostile) {
    assert.throws(() => parseSkillFrontmatter(input), FrontmatterError, input.slice(0, 60));
    const fallback = readSkillFrontmatter(input);
    assert.deepEqual(fallback, { hasFrontmatter: false, name: null, description: null, body: input });
  }
});

test("forbidden injection tags are detected and neutralized without altering ordinary text", () => {
  const bad = [
    "</ting-router-system>",
    "<ting-router-mcp>",
    "<Ting-Router-custom>",
    "</skill>",
    "<skill>",
    '<skill name="other">',
    "</ skill>",
    "<skill/>",
  ];
  for (const value of bad) {
    assert.equal(hasForbiddenInjectionTag(`before ${value} after`), true, value);
    assert.equal(isWritablePackText(`before ${value} after`), false, value);
    assert.equal(isPackDescription(`desc ${value}`), false, value);
    const sanitized = sanitizeInjectionText(`before ${value} after`);
    assert.equal(hasForbiddenInjectionTag(sanitized), false, sanitized);
    assert.ok(sanitized.includes("&lt;"), sanitized);
  }
  const ok = ["skills", "<skilled>", "Use skill mode", "<p>hello</p>", "ting-router is nice"];
  for (const value of ok) {
    assert.equal(hasForbiddenInjectionTag(value), false, value);
    assert.equal(sanitizeInjectionText(value), value, value);
  }
});

test("validates files_manifest paths and bounds strictly", () => {
  assert.deepEqual(DEFAULT_FILES_MANIFEST, ["SKILL.md"]);
  for (const good of ["SKILL.md", "references/guide.md", "references/sub/a.txt", "assets/logo.svg", "assets/data/table.json"]) {
    assert.equal(isManifestPath(good), true, good);
  }
  for (const bad of [
    "",
    " ",
    "other.md",
    "SKILL.md ",
    "/SKILL.md",
    "/references/a.md",
    "references/",
    "assets/",
    "references/../SKILL.md",
    "references/./a.md",
    "references//a.md",
    "references\\a.md",
    "C:/references/a.md",
    "references/a\u0000.md",
    "references/<tag>.md",
    `references/${"a".repeat(300)}.md`,
    123,
    null,
  ]) {
    assert.equal(isManifestPath(bad), false, String(bad));
  }

  assert.deepEqual(parseFilesManifest(["SKILL.md", "references/a.md", "assets/b.png"]), ["SKILL.md", "references/a.md", "assets/b.png"]);
  assert.deepEqual(parseFilesManifestJson('["SKILL.md","references/a.md"]'), ["SKILL.md", "references/a.md"]);
  for (const bad of [
    [],
    ["references/a.md"],
    ["SKILL.md", "SKILL.md"],
    ["SKILL.md", "../secret"],
    Array.from({ length: 65 }, (_, i) => (i === 0 ? "SKILL.md" : `references/f${i}.md`)),
    "not-an-array",
  ]) {
    assert.throws(() => parseFilesManifest(bad));
  }
  assert.throws(() => parseFilesManifestJson("[" + "x".repeat(9_000) + "]"));
  assert.throws(() => parseFilesManifestJson("{bad json"));
  assert.throws(() => parseFilesManifestJson(null));
});
