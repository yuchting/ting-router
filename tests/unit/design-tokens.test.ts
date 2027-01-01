import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

const ROOT = process.cwd();

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectSourceFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}

function read(relPath: string): string {
  return readFileSync(join(ROOT, relPath), "utf8");
}

function extractCssVarBlock(css: string, headerPattern: RegExp, label: string): Map<string, string> {
  const tokens = new Map<string, string>();
  const match = css.match(headerPattern);
  assert.ok(match, `app/globals.css must declare ${label}`);
  const body = match[1]!;
  for (const entry of body.matchAll(/^\s*(--[a-z0-9-]+)\s*:\s*([^;]+);/gm)) {
    const [, name, rawValue] = entry;
    if (!name || !rawValue || name.endsWith("-*")) continue;
    const value = rawValue.trim();
    if (value === "initial") continue;
    tokens.set(name, value);
  }
  return tokens;
}

function extractCssThemeTokens(css: string): Map<string, string> {
  return extractCssVarBlock(css, /@theme\s*\{([\s\S]*?)\n\}/, "an @theme { ... } block");
}

test("DESIGN.md and frontend-design skill document ADS, dual theme, IA patterns, and visual inspection", () => {
  assert.equal(existsSync(join(ROOT, "DESIGN.md")), true, "DESIGN.md must exist at repo root");
  const design = read("DESIGN.md");
  assert.match(design, /Atlassian Design System/i);
  assert.match(design, /Style A/i);
  assert.match(design, /Style C/i);
  assert.match(design, /Inter Variable/);
  assert.match(design, /JetBrains Mono Variable/);
  assert.match(design, /lucide-react/);
  assert.match(design, /data-theme/);
  assert.match(design, /console-surface/);
  assert.match(design, /PageHeader/);
  assert.match(design, /SegmentedNav/);
  assert.match(design, /EmptyState/);
  assert.match(design, /CopyButton/);
  assert.match(design, /space\.0/);
  assert.match(design, /space\.1000/);
  assert.match(design, /1296px/);
  assert.match(design, /864px/);
  assert.match(design, /1024/);
  assert.match(design, /visual-check\.ts/);

  const skillPath = ".agents/skills/frontend-design/SKILL.md";
  assert.equal(existsSync(join(ROOT, skillPath)), true, `${skillPath} must exist`);
  const skill = read(skillPath);
  assert.match(skill, /^---\n[\s\S]*?name:\s*frontend-design[\s\S]*?\n---/);
  assert.match(skill, /DESIGN\.md/);
  assert.match(skill, /Light and Dark/i);
  assert.match(skill, /visual-check\.ts/);
  assert.match(skill, /visual-checklist\.md/);
});

test("app/globals.css locks Tailwind v4 theme defaults and mirrors shared/design-tokens.ts", async () => {
  const css = read("app/globals.css");
  const requiredResets = [
    "--color-*: initial;",
    "--spacing: initial;",
    "--radius-*: initial;",
    "--text-*: initial;",
    "--container-*: initial;",
    "--breakpoint-*: initial;",
    "--shadow-*: initial;",
  ];
  for (const reset of requiredResets) {
    assert.ok(css.includes(reset), `app/globals.css must reset unconstrained Tailwind default: ${reset}`);
  }

  const tokensModuleUrl = new URL("../../shared/design-tokens.ts", import.meta.url).href;
  const mod = (await import(tokensModuleUrl)) as {
    DESIGN_TOKENS?: {
      colors: Record<string, string>;
      darkColors: Record<string, string>;
      spacing: Record<string, string>;
      radius: Record<string, string>;
      typography: Record<string, { size: string; lineHeight: string }>;
      containers: Record<string, string>;
      widths: Record<string, string>;
      heights: Record<string, string>;
      breakpoints: Record<string, string>;
      shadows: Record<string, string>;
      darkShadows: Record<string, string>;
      zIndex: Record<string, string>;
    };
    STANDALONE_PAGE_CSS?: string;
  };
  assert.ok(mod.DESIGN_TOKENS, "shared/design-tokens.ts must export DESIGN_TOKENS");
  assert.ok(mod.STANDALONE_PAGE_CSS, "shared/design-tokens.ts must export STANDALONE_PAGE_CSS");

  const t = mod.DESIGN_TOKENS;
  const cssTokens = extractCssThemeTokens(css);
  const darkAttrTokens = extractCssVarBlock(css, /:root\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/, ':root[data-theme="dark"]');
  const darkMediaTokens = extractCssVarBlock(
    css,
    /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s*\{([\s\S]*?)\n\s*\}\s*\n\}/,
    '@media (prefers-color-scheme: dark) :root:not([data-theme="light"])',
  );

  const checkGroup = (tokens: Map<string, string>, label: string, prefix: string, map: Record<string, string>) => {
    for (const [key, value] of Object.entries(map)) {
      const varName = `--${prefix}-${key}`;
      assert.equal(tokens.get(varName), value, `${label} token ${varName} must match DESIGN_TOKENS.${prefix}.${key}`);
    }
  };

  checkGroup(cssTokens, "@theme", "color", t.colors);
  checkGroup(cssTokens, "@theme", "spacing", t.spacing);
  checkGroup(cssTokens, "@theme", "radius", t.radius);
  checkGroup(cssTokens, "@theme", "container", t.containers);
  checkGroup(cssTokens, "@theme", "width", t.widths);
  checkGroup(cssTokens, "@theme", "height", t.heights);
  checkGroup(cssTokens, "@theme", "breakpoint", t.breakpoints);
  checkGroup(cssTokens, "@theme", "shadow", t.shadows);

  checkGroup(darkAttrTokens, ':root[data-theme="dark"]', "color", t.darkColors);
  checkGroup(darkAttrTokens, ':root[data-theme="dark"]', "shadow", t.darkShadows);
  checkGroup(darkMediaTokens, "prefers-color-scheme dark", "color", t.darkColors);
  checkGroup(darkMediaTokens, "prefers-color-scheme dark", "shadow", t.darkShadows);

  assert.match(mod.STANDALONE_PAGE_CSS, /prefers-color-scheme:\s*dark/, "STANDALONE_PAGE_CSS must include dark-mode overrides");

  for (const [key, spec] of Object.entries(t.typography)) {
    assert.equal(cssTokens.get(`--text-${key}`), spec.size, `CSS token --text-${key} must match size`);
    assert.equal(cssTokens.get(`--text-${key}--line-height`), spec.lineHeight, `CSS token --text-${key}--line-height must match lineHeight`);
  }

  for (const [key, value] of Object.entries(t.zIndex)) {
    assert.match(css, new RegExp(`--z-${key}\\s*:\\s*${value}\\s*;|z-index\\s*:\\s*${value}\\s*;`), `app/globals.css must declare z-${key}=${value}`);
  }
});

test("app/ and components/ contain no inline styles, arbitrary brackets, off-scale utilities, or raw palettes", () => {
  const files = [...collectSourceFiles(join(ROOT, "app")), ...collectSourceFiles(join(ROOT, "components"))];
  const violations: string[] = [];

  const forbiddenInlineStyle = /\bstyle\s*=\s*\{/;
  // Matches arbitrary Tailwind bracket syntax such as p-[13px], w-[200px], grid-cols-[10rem_1fr], [overflow-anchor:none]
  // while permitting aria-[current=page]: style attribute variants.
  const forbiddenArbitrary = /(?:^|[\s"'`])(?!aria-\[)(?:[a-z0-9:-]+:)?(?:-?[a-z0-9-]+-\[[^\]]+\]|\[[a-z-]+:[^\]]+\])/g;
  const forbiddenSpacing = /\b(?:p|px|py|pt|pr|pb|pl|m|mx|my|mt|mr|mb|ml|gap|gap-x|gap-y|space-x|space-y)-(?:0\.5|1\.5|2\.5|3\.5|[1-9]|1[0-6]|20|24|32)\b/g;
  const forbiddenBareRounded = /\brounded(?:-(?:t|r|b|l|tl|tr|bl|br))?(?![-\w])/g;
  const forbiddenOffScaleRounded = /\brounded-(?:2xl|3xl)\b/g;
  const forbiddenLegacyTextSize = /\btext-(?:xs|sm|base|lg|xl|2xl|3xl|4xl)\b/g;
  const forbiddenLegacyMaxWidth = /\bmax-w-(?:xs|sm|md|lg|xl|2xl|3xl|4xl|5xl|6xl|7xl)\b/g;
  const forbiddenPalette = /\b(?:bg|text|border|ring|fill|stroke|outline|from|via|to|backdrop:bg)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)(?:-\d{2,3})?\b|\b(?:bg|text|border)-(?:white|black)\b/g;

  const extractClassChunks = (source: string): string[] => {
    const chunks: string[] = [];
    for (const match of source.matchAll(/className\s*=\s*(?:"([^"]*)"|'([^']*)'|\{(`[\s\S]*?`|"[^"]*"|'[^']*')\})/g)) {
      chunks.push(match[1] ?? match[2] ?? match[3] ?? "");
    }
    for (const match of source.matchAll(/export const (?:LINK|TABLE_ROW|TABLE_CELL(?:_COMPACT)?)\s*=\s*"([^"]*)"/g)) {
      chunks.push(match[1] ?? "");
    }
    for (const match of source.matchAll(/const (?:color|tone|sizeClass)\s*=\s*[^;]+;/g)) {
      chunks.push(match[0]);
    }
    return chunks;
  };

  for (const file of files) {
    const rel = relative(ROOT, file);
    const source = readFileSync(file, "utf8");
    if (forbiddenInlineStyle.test(source)) {
      violations.push(`${rel}: inline style= attribute is forbidden`);
    }
    for (const chunk of extractClassChunks(source)) {
      // Strip template expression interpolations cleanly while keeping string literals inside them.
      const sanitized = chunk.replace(/\$\{[^}]*\}/g, " ");
      for (const m of sanitized.matchAll(forbiddenArbitrary)) {
        violations.push(`${rel}: arbitrary Tailwind token "${m[0].trim()}"`);
      }
      for (const m of sanitized.matchAll(forbiddenSpacing)) {
        violations.push(`${rel}: legacy/off-scale spacing "${m[0]}"`);
      }
      for (const m of sanitized.matchAll(forbiddenBareRounded)) {
        violations.push(`${rel}: bare "${m[0]}" radius (use rounded-xs/sm/md/lg/xl/full)`);
      }
      for (const m of sanitized.matchAll(forbiddenOffScaleRounded)) {
        violations.push(`${rel}: off-scale radius "${m[0]}"`);
      }
      for (const m of sanitized.matchAll(forbiddenLegacyTextSize)) {
        violations.push(`${rel}: legacy text size "${m[0]}"`);
      }
      for (const m of sanitized.matchAll(forbiddenLegacyMaxWidth)) {
        violations.push(`${rel}: legacy max-width "${m[0]}"`);
      }
      for (const m of sanitized.matchAll(forbiddenPalette)) {
        violations.push(`${rel}: raw Tailwind palette "${m[0]}"`);
      }
    }
  }

  assert.deepEqual(violations, [], `Design token violations found:\n${violations.slice(0, 40).join("\n")}`);
});

test("always-dark console blocks use console* tokens instead of light-mode nav-hover", () => {
  for (const file of ["components/console-panel.tsx", "components/endpoint-urls.tsx", "components/modifier-preview.tsx"]) {
    const source = read(file);
    assert.match(source, /console-line/, `${file} must use console-line inside bg-console`);
    assert.doesNotMatch(source, /\bnav-hover\b/, `${file} must not mix nav-hover into always-dark console containers`);
  }
});

test("standalone server HTML pages reuse STANDALONE_PAGE_CSS without legacy magic numbers", () => {
  const pages = [
    "server/recovery-page.ts",
    "server/accounts/callback-page.ts",
    "server/accounts/loopback-listener.ts",
  ];
  for (const file of pages) {
    const source = read(file);
    assert.match(source, /STANDALONE_PAGE_CSS/, `${file} must import and use STANDALONE_PAGE_CSS`);
    assert.doesNotMatch(source, /1\.4rem|\.55rem|\.3rem|font:\s*16px\/1\.5/, `${file} must not hardcode legacy CSS values`);
  }
});
