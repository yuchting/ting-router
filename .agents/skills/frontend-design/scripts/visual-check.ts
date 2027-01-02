import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import OpenAI from "openai";
import { chromium, type Page } from "playwright-core";
import { Accounts } from "../../../../server/accounts/accounts.ts";
import { OAuthClient } from "../../../../server/accounts/oauth-client.ts";
import { openaiCodex, PRODUCTION_VENDORS } from "../../../../server/accounts/providers.ts";
import { ApiKeys } from "../../../../server/api-keys.ts";
import { PersistentCcrStore } from "../../../../server/ccr-store.ts";
import { Combos } from "../../../../server/combos.ts";
import { ContextStore } from "../../../../server/context-store.ts";
import { Egress } from "../../../../server/egress.ts";
import { Modifiers } from "../../../../server/modifiers.ts";
import { createNextRenderer } from "../../../../server/next-renderer.ts";
import { Pricing } from "../../../../server/pricing.ts";
import { PromptPacks } from "../../../../server/prompt-packs.ts";
import { Providers } from "../../../../server/providers.ts";
import { SecretStore } from "../../../../server/secret-store.ts";
import { PAGES } from "../../../../shared/pages.ts";
import { HEADROOM_MODE_DESCRIPTIONS } from "../../../../shared/sidecar-types.ts";
import { launchOptions } from "../../../../tests/support/browser.ts";
import { configIn } from "../../../../tests/support/context.ts";
import { json, startUpstream } from "../../../../tests/support/fake-upstream.ts";
import { PASSWORD, startTing } from "../../../../tests/support/ting.ts";
import { HEADROOM_FIXTURES, RUNNING_HEADROOM } from "./headroom-fixtures.ts";

const CCR_ROWS = 7;
const HEADROOM_COMBO = "compressed-logs";
const VISIBLE = { timeout: 5_000 };

interface ViewportSpec {
  name: "desktop" | "tablet" | "mobile";
  width: number;
  height: number;
}

const ALL_VIEWPORTS: readonly ViewportSpec[] = [
  { name: "desktop", width: 1280, height: 800 },
  { name: "tablet", width: 768, height: 1024 },
  { name: "mobile", width: 375, height: 812 },
];

type ThemeMode = "light" | "dark";

const ALL_THEMES: readonly ThemeMode[] = ["light", "dark"];

interface CheckResult {
  theme: ThemeMode;
  page: string;
  viewport: string;
  screenshot: string;
  issues: string[];
}

function parseArgs(argv: readonly string[]): {
  outDir: string;
  pageFilter: Set<string> | null;
  viewportFilter: ViewportSpec[] | null;
  themes: ThemeMode[];
} {
  let outDir = join(tmpdir(), `ting-visual-check-${Date.now()}`);
  let pageFilter: Set<string> | null = null;
  let viewportNames: Set<string> | null = null;
  let themeNames: Set<string> | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--out" && next) {
      outDir = resolve(next);
      i += 1;
    } else if (arg === "--pages" && next) {
      pageFilter = next === "all" ? null : new Set(next.split(",").map((p) => p.trim()).filter(Boolean));
      i += 1;
    } else if (arg === "--viewports" && next) {
      viewportNames = new Set(next.split(",").map((v) => v.trim()).filter(Boolean));
      i += 1;
    } else if (arg === "--themes" && next) {
      themeNames = new Set(next.split(",").map((t) => t.trim()).filter(Boolean));
      i += 1;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }

  const viewportFilter = viewportNames ? ALL_VIEWPORTS.filter((vp) => viewportNames.has(vp.name)) : null;
  if (viewportNames && (!viewportFilter || viewportFilter.length === 0)) {
    throw new Error("No valid viewports selected. Use desktop, tablet, mobile.");
  }
  const themes = themeNames ? ALL_THEMES.filter((t) => themeNames.has(t)) : [...ALL_THEMES];
  if (themes.length === 0) throw new Error("No valid themes selected. Use light, dark.");
  return { outDir, pageFilter, viewportFilter, themes };
}

function slug(path: string): string {
  return path.replace(/^\//, "").replace(/[^a-z0-9-]+/gi, "-") || "root";
}

async function waitForPageReady(page: Page): Promise<void> {
  await page.waitForLoadState("networkidle");
  await page.waitForFunction(() => document.querySelector("h1") !== null);
  // Let client-side panel fetches settle before capturing screenshots.
  await page.waitForTimeout(350);
}

async function auditDom(page: Page, vp: ViewportSpec, theme: ThemeMode, path: string, isShellPage: boolean): Promise<string[]> {
  return page.evaluate(
    ({ width, activeTheme, pagePath, shell }) => {
      const issues: string[] = [];
      const doc = document.documentElement;
      if (doc.scrollWidth > window.innerWidth + 1) {
        issues.push(`horizontal overflow: scrollWidth=${doc.scrollWidth} > innerWidth=${window.innerWidth}`);
      }

      const bodyBg = getComputedStyle(document.body).backgroundColor;
      const expectedBg = activeTheme === "dark" ? "rgb(9, 11, 14)" : "rgb(255, 255, 255)";
      if (bodyBg !== expectedBg) {
        issues.push(`unexpected ${activeTheme} body background on ${pagePath}: ${bodyBg} !== ${expectedBg}`);
      }

      if (shell && (localStorage.length > 0 || sessionStorage.length > 0)) {
        issues.push(`passive page load wrote web storage: local=${localStorage.length}, session=${sessionStorage.length}`);
      }

      const h1s = [...document.querySelectorAll("h1")].filter((el) => el.getBoundingClientRect().height > 0);
      if (h1s.length !== 1) {
        issues.push(`expected exactly 1 visible h1, found ${h1s.length}`);
      } else {
        const h1Size = parseFloat(getComputedStyle(h1s[0]!).fontSize);
        const bodySize = parseFloat(getComputedStyle(document.body).fontSize);
        if (!(h1Size > bodySize)) {
          issues.push(`heading hierarchy weak: h1=${h1Size}px <= body=${bodySize}px`);
        }
      }

      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let minFontSeen = Infinity;
      let minFontSample = "";
      let node: Node | null;
      while ((node = walker.nextNode())) {
        if (!node.nodeValue?.trim()) continue;
        const el = node.parentElement;
        if (!el) continue;
        const style = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        if (style.display === "none" || style.visibility === "hidden" || rect.width === 0 || rect.height === 0) continue;
        const size = parseFloat(style.fontSize);
        if (size < minFontSeen) {
          minFontSeen = size;
          minFontSample = `${el.tagName}:${node.nodeValue.trim().slice(0, 24)}`;
        }
      }
      if (minFontSeen < 11.9) {
        issues.push(`text smaller than 12px found: ${minFontSeen}px (${minFontSample})`);
      }

      if (shell) {
        const aside = document.querySelector("aside");
        const main = document.querySelector("main");
        const header = document.querySelector("header");
        if (!aside || !main) {
          issues.push(`missing shell landmarks (aside=${Boolean(aside)}, main=${Boolean(main)})`);
        } else {
          const asideRect = aside.getBoundingClientRect();
          const mainRect = main.getBoundingClientRect();
          if (width >= 1024) {
            if (Math.abs(asideRect.x) > 1) issues.push(`desktop sidebar x=${asideRect.x} !== 0`);
            if (mainRect.x < asideRect.width - 1) issues.push(`desktop main overlaps sidebar: main.x=${mainRect.x} < sidebar.width=${asideRect.width}`);
            if (header && getComputedStyle(header).display !== "none") issues.push("mobile topbar should be hidden on desktop");
          } else {
            if (getComputedStyle(aside).display !== "none") issues.push("mobile sidebar should be hidden by default");
            if (Math.abs(mainRect.x) > 1) issues.push(`mobile main x=${mainRect.x} !== 0`);
            if (Math.abs(mainRect.width - window.innerWidth) > 2) issues.push(`mobile main width=${mainRect.width} !== innerWidth=${window.innerWidth}`);
            if (!header || getComputedStyle(header).display === "none") issues.push("mobile topbar should be visible below 1024px");
          }

          // Shared left-edge axis across h1 (inside PageHeader/PageTitle) and top-level Card sections inside main.
          const container = main.firstElementChild ?? main;
          const alignedBlocks = [container.querySelector("h1"), ...container.querySelectorAll(":scope > section")].filter(
            (el): el is Element => el !== null && el.getBoundingClientRect().width > 0,
          );
          if (alignedBlocks.length >= 2) {
            const firstLeft = alignedBlocks[0]!.getBoundingClientRect().x;
            for (const block of alignedBlocks.slice(1)) {
              const left = block.getBoundingClientRect().x;
              if (Math.abs(left - firstLeft) > 2) {
                issues.push(`left-edge drift on ${pagePath}: ${block.tagName} x=${left.toFixed(1)} vs h1 x=${firstLeft.toFixed(1)}`);
              }
            }
          }
        }
      }

      // Check inline items-end rows for flush bottom alignment when controls share one horizontal line.
      for (const row of document.querySelectorAll(".items-end")) {
        const controls = [...row.querySelectorAll("input:not([type=checkbox]):not([type=hidden]), select, button")]
          .map((el) => ({ el, rect: el.getBoundingClientRect() }))
          .filter(({ rect }) => rect.width > 0 && rect.height > 0);
        if (controls.length < 2) continue;
        // Group controls that vertically overlap into the same rendered row.
        const first = controls[0]!;
        const sameLine = controls.filter(({ rect }) => Math.abs(rect.bottom - first.rect.bottom) < 20);
        if (sameLine.length < 2) continue;
        const maxBottom = Math.max(...sameLine.map(({ rect }) => rect.bottom));
        const minBottom = Math.min(...sameLine.map(({ rect }) => rect.bottom));
        if (maxBottom - minBottom > 2) {
          issues.push(`items-end row bottom misalignment on ${pagePath}: delta=${(maxBottom - minBottom).toFixed(1)}px`);
        }
      }

      return issues;
    },
    { width: vp.width, activeTheme: theme, pagePath: path, shell: isShellPage },
  );
}

/** Views without a page of their own. The dialogs are opened, but nothing in them is sent. "newest" names the table whose newest ID completes the path. */
const STATES: readonly { name: string; page: string; path: string; newest?: "providers" | "combos" | "modifier_profiles" | "prompt_packs"; open?: string }[] = [
  { name: "provider-detail", page: "/providers", path: "/providers?id=", newest: "providers" },
  { name: "vendor-accounts", page: "/providers", path: "/providers?vendor=codex" },
  { name: "vendor-ultra", page: "/providers", path: "/providers?vendor=google-ai-ultra" },
  { name: "dialog-anthropic", page: "/providers", path: "/providers", open: "Add Anthropic Compatible" },
  { name: "dialog-openai", page: "/providers", path: "/providers", open: "Add OpenAI Compatible" },
  { name: "dialog-sign-in", page: "/providers", path: "/providers?vendor=codex", open: "Sign in with Codex CLI" },
  { name: "dialog-create-key", page: "/endpoint", path: "/endpoint", open: "Create key" },
  { name: "dialog-create-combo", page: "/combos", path: "/combos", open: "Create Combo" },
  { name: "dialog-create-profile", page: "/modifiers", path: "/modifiers", open: "Create profile" },
  { name: "dialog-create-pack", page: "/modifiers", path: "/modifiers", open: "Create prompt pack" },
  { name: "dialog-upgrade-pack", page: "/modifiers", path: "/modifiers", open: "Upgrade Caveman" },
  { name: "dialog-clear-context", page: "/modifiers", path: "/modifiers", open: "Clear context store" },
  { name: "profile-detail", page: "/modifiers", path: "/modifiers?id=", newest: "modifier_profiles" },
  { name: "pack-detail", page: "/modifiers", path: "/modifiers?pack=", newest: "prompt_packs" },
  { name: "dialog-read-version", page: "/modifiers", path: "/modifiers?pack=", newest: "prompt_packs", open: "Read version 1" },
  { name: "dialog-add-price", page: "/pricing", path: "/pricing", open: "Add price" },
  { name: "combo-detail", page: "/combos", path: "/combos?id=", newest: "combos" },
];

/** Two accounts of one vendor, as if they had signed in and their models had been refreshed. No vendor is contacted. */
function seedAccounts(ting: Awaited<ReturnType<typeof startTing>>, secrets: SecretStore, providers: Providers): void {
  const vendor = openaiCodex();
  const accounts = new Accounts(ting.db, secrets, providers, new OAuthClient(new Egress(ting.db, secrets, new Set())), new Map([[vendor.info.id, vendor]]));
  for (const [label, subject] of [["Work", "synthetic-user-1"], ["Private", "synthetic-user-2"]] as const) {
    const tokens = { accessToken: `synthetic-access-${subject}`, refreshToken: `synthetic-refresh-${subject}`, expiresAt: Date.now() + 30 * 24 * 3_600_000, scopes: vendor.scope.split(" "), subject, identity: `${label.toLowerCase()}@example.com` };
    const { account } = accounts.store(vendor, { accountId: null, label, clientId: "synthetic-client", redirect: null }, tokens, () => undefined);
    accounts.addModels(account.id, 1, null, ["gpt5-6", "gpt5-6-mini"], () => undefined);
  }
}

async function seedInstance(ting: Awaited<ReturnType<typeof startTing>>, upstream: Awaited<ReturnType<typeof startUpstream>>) {
  const keys = new ApiKeys(ting.db);
  const { key, secret } = keys.create("demo-client");
  const { key: oldKey } = keys.create("ci-runner");
  keys.update(oldKey.id, { enabled: false });

  const secrets = new SecretStore(ting.db, join(ting.dataDir, "provider.key"));
  const providers = new Providers(ting.db, secrets, new Set([upstream.origin]), new Set(PRODUCTION_VENDORS.map(({ info }) => info.id)));
  seedAccounts(ting, secrets, providers);
  const primary = providers.create({
    name: "primary-openai",
    format: "openai-chat",
    baseUrl: `${upstream.origin}/v1`,
    apiKey: "sk-synthetic-primary",
  });
  providers.setModels(primary.id, [
    { upstreamModel: "gpt-synthetic-1", alias: "assistant-fast" },
    { upstreamModel: "gpt-synthetic-2", alias: "assistant-smart" },
  ]);

  const backup = providers.create({
    name: "backup-anthropic",
    format: "anthropic-messages",
    baseUrl: upstream.origin,
    apiKey: "sk-synthetic-backup",
  });
  providers.setModels(backup.id, [{ upstreamModel: "claude-synthetic-1", alias: "claude-fallback" }]);

  const modifiers = new Modifiers(ting.db);
  const profile = modifiers.create({ name: "default-passthrough" });
  // A custom pack whose profile still has an earlier version than the active one.
  const packs = new PromptPacks(ting.db);
  const pack = packs.create({ slug: "house-rules", name: "House rules", content: "Answer in short sentences.\nName the file before you change it.", description: "Short house rules for concise answers." });
  const terse = modifiers.create({ name: "terse-sessions", rules: [{ type: "prompt-pack", version: 1, options: { pack: "caveman" } }] });
  modifiers.update(terse.id, { rules: [{ type: "prompt-pack", version: 1, options: { pack: "caveman" } }, { type: "prompt-pack", version: 1, options: { pack: "house-rules", mode: "recallable" } }] });
  packs.update(pack.id, { content: "Answer in short sentences.\nName the file before you change it.\nRun the tests afterwards.", description: "Short house rules for concise answers." });

  // Synthetic entries of conversations that never took place.
  const combos = new Combos(ting.db, providers);
  const primaryModelIds = combos.selectable().filter((m) => m.provider === "primary-openai").map((m) => m.id);
  combos.create({ alias: "default-combo", candidates: primaryModelIds, profileId: profile.id });
  const headroomProfile = modifiers.create({
    name: "Archived tool output",
    rules: [{ type: "headroom-compress", version: 1, options: { allowFailOpenOnSidecarError: true } }],
  });
  const headroomCombo = combos.create({ alias: HEADROOM_COMBO, candidates: primaryModelIds, profileId: headroomProfile.id });

  const store = new ContextStore(configIn(ting.dataDir), secrets);
  try {
    for (const id of ["one", "two", "three"]) store.put("response_chains", { key_id: "k", route_id: "r", response_id: id }, { parent_response_id: null, turn_count: 1 }, Buffer.alloc(40_000, "synthetic "));
    const ccr = new PersistentCcrStore(store);
    for (let i = 0; i < CCR_ROWS; i += 1) {
      assert(await ccr.put({
        keyId: key.id, comboId: headroomCombo.id, hash: `visualfixture${i}`, toolName: "read_logs",
        payload: Buffer.from(`Synthetic log archive ${i + 1}\n`.repeat(50)),
      }), "expected to seed an encrypted CCR entry");
    }
  } finally {
    store.close();
  }

  const pricing = new Pricing(ting.db);
  pricing.create({
    providerId: primary.id,
    model: "gpt-synthetic-1",
    rates: { input: "1.5", cacheRead: "0.75", cacheWrite: null, cacheWrite5m: null, cacheWrite1h: null, output: "6" },
    assumeUncached: true,
  });

  upstream.reply = json({
    id: "chatcmpl-demo",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: "gpt-synthetic-1",
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
  });

  const client = new OpenAI({ apiKey: secret, baseURL: `${ting.origin}/v1`, maxRetries: 0 });
  await ting.history.ready;
  await client.chat.completions.create({ model: "assistant-fast", messages: [{ role: "user", content: "hello" }] });
  await client.chat.completions.create({ model: "default-combo", messages: [{ role: "user", content: "hi" }] });

  // Use the real inference and opt-in history paths for both examples. There is no sidecar process
  // in the isolated instance; a tool result above the threshold naturally exercises fail-open.
  await ting.history.saveSettings({ detailEnabled: true, detailDays: 7, consoleDays: 7 });
  await client.chat.completions.create({ model: HEADROOM_COMBO, messages: [{ role: "user", content: "Check today's logs." }] });
  await client.chat.completions.create({ model: HEADROOM_COMBO, messages: [{ role: "user", content: "Summarize status." }] }, { headers: { "X-Ting-Session-Id": "visual-check-no-tools" } });
  await client.chat.completions.create({
    model: HEADROOM_COMBO,
    tools: [{ type: "function", function: { name: "ting-router_ting_router_retrieve_context", parameters: { type: "object", properties: {} } } }],
    messages: [
      { role: "user", content: "Check today's logs." },
      { role: "assistant", content: null, tool_calls: [{ id: "call_logs", type: "function", function: { name: "read_logs", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_logs", content: "INFO Synthetic worker completed the batch.\n".repeat(24) },
    ],
  }, { headers: { "X-Ting-Session-Id": "visual-check-session" } });

  // A control call on the writer acts as a barrier before reading back the recorded requests.
  await ting.history.status();
  const { rows } = await ting.history.requests({ from: 0, to: Date.now() + 1, alias: HEADROOM_COMBO }, null, 10);
  const skipped = rows.find((row) => row.modifierSkipReason === "no_session");
  const noTools = rows.find((row) => row.modifierSkipReason === "no_tools");
  const degraded = rows.find((row) => row.modifierPipeline === "applied");
  assert(skipped && noTools && degraded, "expected all three visual usage requests in history");
  const detail = await ting.history.find(degraded.traceId);
  assert.equal(detail?.request.detail, "stored");
  assert.match(JSON.stringify(detail?.detail), /"degradedReason":"sidecar_error"/);
  return { terseProfileId: terse.id, headroomProfileId: headroomProfile.id, skippedTraceId: skipped.traceId, noToolsTraceId: noTools.traceId, degradedTraceId: degraded.traceId };
}

async function main(): Promise<void> {
  if (!existsSync(join(process.cwd(), ".next/BUILD_ID"))) {
    throw new Error("Missing .next/BUILD_ID. Run `npm run build` before visual-check.ts.");
  }

  const { outDir, pageFilter, viewportFilter, themes } = parseArgs(process.argv.slice(2));
  mkdirSync(outDir, { recursive: true });

  const renderer = await createNextRenderer();
  const upstream = await startUpstream();
  const unbootstrapped = await startTing({ renderer, bootstrapped: false });
  const seeded = await startTing({ renderer, privateUpstreams: new Set([upstream.origin]) });
  const browser = await chromium.launch(launchOptions());
  const results: CheckResult[] = [];

  try {
    const fixtureIds = await seedInstance(seeded, upstream);

    const shouldVisit = (path: string) => pageFilter === null || pageFilter.has(path);

    for (const theme of themes) {
      const viewports = viewportFilter ?? (theme === "dark" ? ALL_VIEWPORTS.filter((vp) => vp.name !== "tablet") : ALL_VIEWPORTS);
      for (const vp of viewports) {
        const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, colorScheme: theme });
        const page = await context.newPage();
        const problems: string[] = [];
        let allowedOrigin = "";

        page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
        page.on("console", (message) => {
          if (message.type() === "error" || message.type() === "warning") problems.push(`console.${message.type()}: ${message.text()}`);
        });
        page.on("response", (response) => {
          if (response.status() >= 400) problems.push(`http ${response.status()} ${response.url()}`);
        });
        page.on("request", (request) => {
          const url = request.url();
          if (allowedOrigin && !url.startsWith(`${allowedOrigin}/`) && !url.startsWith("data:")) {
            problems.push(`external request: ${url}`);
          }
          if (request.headers().rsc !== undefined) {
            problems.push(`unexpected RSC request: ${url}`);
          }
        });

        const capture = async (path: string, url: string, shell: boolean, nameOverride?: string, verify?: () => Promise<void>) => {
          problems.length = 0;
          await page.goto(url, { waitUntil: "networkidle" });
          await waitForPageReady(page);
          const fixtureIssues: string[] = [];
          try {
            await verify?.();
          } catch (error) {
            fixtureIssues.push(`fixture ${nameOverride ?? path}: ${error instanceof Error ? error.message : String(error)}`);
          }
          const domIssues = await auditDom(page, vp, theme, path, shell);
          const filename = `${theme}-${vp.name}-${nameOverride ?? slug(path)}.png`;
          const screenshot = join(outDir, filename);
          await page.screenshot({ path: screenshot, fullPage: true });
          results.push({ theme, page: path, viewport: vp.name, screenshot, issues: [...problems, ...domIssues, ...fixtureIssues] });
        };

        // Unauthenticated standalone pages.
        allowedOrigin = unbootstrapped.origin;
        if (shouldVisit("/setup")) await capture("/setup", `${unbootstrapped.origin}/setup`, false);
        if (shouldVisit("/login")) await capture("/login", `${unbootstrapped.origin}/login`, false);

        // Authenticated console pages.
        allowedOrigin = seeded.origin;
        const targetPages = PAGES.filter((entry) => shouldVisit(entry.path));
        if (targetPages.length > 0) {
          await page.goto(`${seeded.origin}/login`, { waitUntil: "networkidle" });
          await page.getByLabel("Password").fill(PASSWORD);
          await page.getByRole("button", { name: "Sign in" }).click();
          await page.waitForURL(`${seeded.origin}/management`);

          let headroom = RUNNING_HEADROOM;
          if (shouldVisit("/modifiers")) {
            await page.route(`${seeded.origin}/api/sidecars/headroom`, (route) => {
              const { sidecar, operation, modes } = headroom;
              return route.fulfill({ json: { sidecar, operation, modes } });
            });
            await page.route(`${seeded.origin}/api/sidecars/headroom/health`, (route) => {
              const { sidecar, operation } = headroom;
              return route.fulfill({ json: { health: sidecar.health, sidecar, operation } });
            });
          }

          for (const entry of targetPages) {
            const verify = entry.path === "/usage" ? async () => {
              const skipped = page.getByRole("row").filter({ has: page.locator(`a[href="./usage?request=${fixtureIds.skippedTraceId}"]`) });
              const badge = skipped.getByText("Modifier skipped", { exact: true });
              await badge.waitFor(VISIBLE);
              if (vp.name === "mobile") {
                const badgeFits = await badge.evaluate((element) => {
                  const { left, right } = element.getBoundingClientRect();
                  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
                    if (getComputedStyle(parent).overflowX === "visible") continue;
                    const bounds = parent.getBoundingClientRect();
                    if (left < bounds.left - 1 || right > bounds.right + 1) return false;
                  }
                  return left >= 0 && right <= window.innerWidth + 1;
                });
                assert(badgeFits, "skip badge is clipped at the initial horizontal scroll position");
              }
              await skipped.getByText(/X-Ting-Session-Id/i).waitFor(VISIBLE);
              const noTools = page.getByRole("row").filter({ has: page.locator(`a[href="./usage?request=${fixtureIds.noToolsTraceId}"]`) });
              await noTools.getByText("Modifier skipped", { exact: true }).waitFor(VISIBLE);
              await noTools.getByText(/No tools were declared/i).waitFor(VISIBLE);
              const applied = page.getByRole("row").filter({ has: page.locator(`a[href="./usage?request=${fixtureIds.degradedTraceId}"]`) });
              await applied.getByText("Modifier applied", { exact: true }).waitFor(VISIBLE);
              await page.locator(`a[href="./usage?request=${fixtureIds.degradedTraceId}"]`).waitFor(VISIBLE);
            } : undefined;
            await capture(entry.path, `${seeded.origin}${entry.path}`, true, undefined, verify);
          }

          if (shouldVisit("/modifiers")) {
            for (const fixture of HEADROOM_FIXTURES) {
              headroom = fixture;
              await capture("/modifiers", `${seeded.origin}/modifiers`, true, `headroom-${fixture.name}`, async () => {
                const card = page.getByRole("heading", { name: "Headroom sidecar" }).locator("xpath=ancestor::section[1]");
                await card.getByText(fixture.label, { exact: true }).first().waitFor(VISIBLE);
                const { pid, pinnedVersion, installedVersion, health } = fixture.sidecar;
                const fact = (name: string) => card.locator("dt").filter({ hasText: name }).locator("xpath=following-sibling::dd[1]");
                assert.equal(await fact("Pinned version").innerText(VISIBLE), pinnedVersion);
                if (installedVersion) assert.equal(await fact("Installed version").innerText(VISIBLE), installedVersion);
                if (pid !== null) assert.equal(await fact("PID").innerText(VISIBLE), String(pid));
                if (health?.healthy) await fact("Health").getByText("Healthy", { exact: true }).waitFor(VISIBLE);
                if (fixture.visibleError) await card.getByText(fixture.visibleError, { exact: false }).first().waitFor(VISIBLE);
                if (installedVersion === pinnedVersion) {
                  const reinstall = card.getByRole("button", { name: "Reinstall", exact: true });
                  await reinstall.waitFor(VISIBLE);
                  assert.equal(await reinstall.evaluate((button) => button.classList.contains("bg-brand")), false);
                  await card.getByText(/already on the pinned version.*downloads the same version again/i).waitFor(VISIBLE);
                } else {
                  await card.getByRole("button", { name: `Upgrade to ${pinnedVersion}`, exact: true }).waitFor(VISIBLE);
                }
                if (fixture.operation?.status === "running") {
                  await card.getByRole("status").filter({ hasText: /in progress/i }).waitFor(VISIBLE);
                  const actions = await card.getByRole("button").all();
                  assert.equal(actions.length, 5);
                  for (const action of actions) assert(await action.isDisabled(), `conflicting action is enabled: ${await action.innerText()}`);
                }
                const ccrCount = page.getByTestId("context-store").locator("dt").filter({ hasText: /CCR entries/i }).locator("xpath=following-sibling::dd[1]");
                await ccrCount.waitFor(VISIBLE);
                assert.equal((await ccrCount.innerText()).trim(), String(CCR_ROWS));
              });
            }
            headroom = RUNNING_HEADROOM;
            const path = `/modifiers?id=${fixtureIds.headroomProfileId}`;
            for (const info of HEADROOM_MODE_DESCRIPTIONS) {
              await capture(path, `${seeded.origin}${path}`, true, `headroom-rule-editor-${info.mode.replaceAll("_", "-")}`, async () => {
                const mode = page.getByLabel("Compression mode");
                await mode.waitFor(VISIBLE);
                assert.equal(await mode.inputValue(), "ccr");
                if (info.mode !== "ccr") await mode.selectOption(info.mode);
                assert.equal(await mode.inputValue(), info.mode);
                await page.getByText(/is the recommended default/).waitFor(VISIBLE);
                for (const line of [info.keeps, info.loses, info.saves]) {
                  await page.getByText(line, { exact: true }).waitFor(VISIBLE);
                }
                const guide = page.getByTestId("preview-mcp");
                const counted = page.getByTestId("preview-tokens").getByRole("row").filter({ hasText: /CCR retrieval guide/i });
                if (info.injectsRetrievalGuide) {
                  await guide.waitFor(VISIBLE);
                  assert.match(await guide.innerText(), /ting_router_retrieve_context/);
                  await counted.waitFor(VISIBLE);
                  const cells = await counted.getByRole("cell").allTextContents();
                  assert(cells.length >= 3 && cells.slice(1, 3).every((value) => /[1-9]/.test(value)), "expected nonzero bytes and OpenAI tokens for the CCR guide");
                } else {
                  await page.getByText("No system instructions injected.").waitFor(VISIBLE);
                  assert.equal(await guide.count(), 0);
                  assert.equal(await counted.count(), 0);
                }
                await page.getByRole("heading", { name: "Connect ting-router MCP" }).waitFor(VISIBLE);
              });
            }
          }

          if (shouldVisit("/usage")) {
            const skipped = `/usage?request=${fixtureIds.skippedTraceId}`;
            await capture(skipped, `${seeded.origin}${skipped}`, true, "usage-modifier-skipped", async () => {
              await page.getByText(/X-Ting-Session-Id/i).first().waitFor(VISIBLE);
            });
            const noTools = `/usage?request=${fixtureIds.noToolsTraceId}`;
            await capture(noTools, `${seeded.origin}${noTools}`, true, "usage-modifier-no-tools", async () => {
              await page.getByText(/No tools were declared/i).first().waitFor(VISIBLE);
            });
            const degraded = `/usage?request=${fixtureIds.degradedTraceId}`;
            await capture(degraded, `${seeded.origin}${degraded}`, true, "usage-headroom-degraded", async () => {
              await page.getByText("Modifier applied", { exact: true }).first().waitFor(VISIBLE);
              await page.getByText("Compression degraded", { exact: true }).waitFor(VISIBLE);
              await page.getByText(/Headroom was unavailable or timed out/i).waitFor(VISIBLE);
            });
          }

          for (const { name, path, newest, open } of STATES.filter(({ page: owner }) => shouldVisit(owner))) {
            const id = newest === "modifier_profiles" ? fixtureIds.terseProfileId
              : newest ? String(seeded.db.prepare(`SELECT id FROM ${newest} ORDER BY created_at DESC, id LIMIT 1`).get()!.id) : "";
            await capture(path, `${seeded.origin}${path}${id}`, true, name);
            if (!open) continue;
            await page.getByRole("button", { name: open }).click();
            await page.getByRole("dialog").waitFor();
            await page.waitForLoadState("networkidle");
            const issues = await page.evaluate(() => {
              const dialog = document.querySelector("dialog")!;
              const box = dialog.getBoundingClientRect();
              const isInside = box.left >= 0 && box.right <= window.innerWidth && box.top >= 0 && box.bottom <= window.innerHeight;
              return [
                ...(isInside ? [] : [`dialog exceeds the viewport: ${JSON.stringify(box)}`]),
                ...(document.documentElement.scrollWidth > window.innerWidth + 1 ? ["horizontal overflow with a dialog open"] : []),
                ...(dialog.scrollWidth > dialog.clientWidth ? ["horizontal overflow inside the dialog"] : []),
              ];
            });
            const last = results.at(-1)!;
            await page.screenshot({ path: last.screenshot });
            last.issues.push(...problems.filter((problem) => !last.issues.includes(problem)), ...issues);
            // The rest of a dialog that is longer than the screen.
            const isLong = await page.evaluate(() => {
              const dialog = document.querySelector("dialog")!;
              dialog.scrollTo(0, dialog.scrollHeight);
              return dialog.scrollTop > 0;
            });
            if (isLong) await page.screenshot({ path: last.screenshot.replace(/\.png$/, "-end.png") });
          }

          // Capture open navigation drawer on mobile.
          if (vp.name === "mobile" && shouldVisit("/management")) {
            problems.length = 0;
            await page.goto(`${seeded.origin}/management`, { waitUntil: "networkidle" });
            await waitForPageReady(page);
            await page.getByRole("button", { name: "Open navigation menu" }).click();
            await page.waitForSelector("#shell-sidebar a[aria-current=page]");
            const drawerFile = join(outDir, `${theme}-mobile-drawer.png`);
            await page.screenshot({ path: drawerFile, fullPage: false });
            const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
            const issues = [...problems, ...(overflow ? ["horizontal overflow with drawer open"] : [])];
            results.push({ theme, page: "/management#drawer", viewport: vp.name, screenshot: drawerFile, issues });
          }
        }

        await context.close();
      }
    }
  } finally {
    await browser.close();
    await seeded.stop();
    await unbootstrapped.stop();
    await upstream.close();
    await renderer.close();
  }

  writeFileSync(join(outDir, "report.json"), JSON.stringify({ outDir, buildId: readFileSync(join(process.cwd(), ".next/BUILD_ID"), "utf8"), results }, null, 2));
  const failed = results.filter((item) => item.issues.length > 0);
  console.log(`Captured ${results.length} screenshots to ${outDir}`);
  if (failed.length > 0) {
    console.error(`Visual audit failed on ${failed.length} capture(s):`);
    for (const item of failed) {
      console.error(`  [${item.theme}/${item.viewport}] ${item.page}: ${item.issues.join("; ")}`);
    }
    process.exitCode = 1;
  } else {
    console.log("All automated visual and geometry checks passed.");
  }
}

await main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
