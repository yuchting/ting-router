// The merged console pages in a real browser, with one build for the root, a prefix, and a proxy that removes the prefix.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { chromium, type Browser, type Locator, type Page } from "playwright-core";
import { openaiCodex, PRODUCTION_VENDORS } from "../../server/accounts/providers.ts";
import { ApiKeys } from "../../server/api-keys.ts";
import { createNextRenderer } from "../../server/next-renderer.ts";
import { Providers } from "../../server/providers.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { UNLICENSED_NOTICE } from "../../shared/account-types.ts";
import { openAccounts, signedIn } from "../support/accounts.ts";
import { launchOptions } from "../support/browser.ts";
import { json, startUpstream, type FakeUpstream, type RecordedRequest } from "../support/fake-upstream.ts";
import { startVendor, type FakeVendor } from "../support/fake-vendor.ts";
import { startProxy, type ProxyFixture } from "../support/proxy.ts";
import { PASSWORD, startTing, type TestInstance } from "../support/ting.ts";

const MOUNTS = [{ mount: "", strip: false }, { mount: "/ting", strip: false }, { mount: "/tools/ting", strip: true }];
const KEY = "sk-synthetic-draft-key";
const VENDORS = ["ChatGPT (SIWC Plan)", "ChatGPT (Codex CLI)", "GitHub Copilot", "Claude (Claude Code)", "Google AI Ultra", "Google Antigravity", "xAI / Grok"];
const shots = process.env.TING_TEST_SCREENSHOTS;
const buildId = () => readFileSync(new URL("../../.next/BUILD_ID", import.meta.url), "utf8");
const initialBuildId = buildId();
const listing = (...slugs: string[]): FakeVendor["api"] => (res, request) => json({ models: slugs.map((slug) => ({ slug })) })(res, request as never);
let vendor: FakeVendor;
let upstream: FakeUpstream;
let ting: TestInstance;
let browser: Browser;
let renderer: Awaited<ReturnType<typeof createNextRenderer>>;
let proxy: ProxyFixture;
let current: (typeof MOUNTS)[number] = MOUNTS[0]!;
let base = "";

before(async () => {
  renderer = await createNextRenderer();
  vendor = await startVendor();
  upstream = await startUpstream();
  const codex = openaiCodex({ issuer: vendor.origin, api: `${vendor.origin}/backend-api/codex` });
  const adapters = PRODUCTION_VENDORS.map((adapter) => (adapter.info.id === "codex" ? codex : adapter));
  ting = await startTing({ renderer, privateUpstreams: new Set([vendor.origin, upstream.origin]), vendors: adapters });
  const store = openAccounts(ting.db, ting.dataDir, vendor, adapters);
  signedIn(store.accounts, vendor, { adapter: codex, label: "Work", subject: "user-1" });
  signedIn(store.accounts, vendor, { adapter: codex, label: "Private", subject: "user-2" });
  await store.egress.close();
  vendor.api = (res, request) => (request.path.endsWith("/models") ? json({ models: [{ slug: "gpt5-6" }, { slug: "gpt-5.6" }] })(res, request as never) : res.writeHead(404).end());
  browser = await chromium.launch(launchOptions());
});
after(async () => {
  await browser?.close();
  await proxy?.close();
  await ting?.stop();
  await upstream?.close();
  await vendor?.close();
  await renderer?.close();
});

/** Opens the console as an admin does, below the mount, and records what must not happen. */
async function openConsole(next = current): Promise<{ page: Page; problems: string[] }> {
  current = next;
  await proxy?.close();
  // Each proxy has a port of its own, so no session of an earlier mount is sent.
  proxy = await startProxy(() => ting.origin, () => current.mount, undefined, {}, current.strip);
  base = proxy.origin + current.mount;
  ting.publicUrl.set(base);
  const page = await (await browser.newContext()).newPage();
  page.setDefaultTimeout(10_000);
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => void (["error", "warning"].includes(message.type()) && problems.push(message.text())));
  page.on("request", (request) => void (!request.url().startsWith(`${base}/`) && !request.url().startsWith("data:") && problems.push(`outside the mount: ${request.url()}`)));
  await page.goto(`${base}/login`);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${base}/management`);
  return { page, problems };
}

const headings = (page: Page) => page.getByRole("main").getByRole("heading").allTextContents();
/** True if all are there, in this order. */
const inOrder = (all: string[], expected: string[]) => expected.every((name, index) => all.includes(name) && (index === 0 || all.indexOf(expected[index - 1]!) < all.indexOf(name)));
const dialogOf = (page: Page) => page.getByRole("dialog");
/** The same state in all sizes of the visual check, for the states that its script cannot reach. */
async function shot(page: Page, name: string, subject?: Locator): Promise<void> {
  for (const [size, width, height] of [["mobile", 375, 812], ["tablet", 768, 1024], ["desktop", 1280, 800]] as const) {
    await page.setViewportSize({ width, height });
    await subject?.scrollIntoViewIfNeeded();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${name} overflows on ${size}`);
    if (shots) await page.screenshot({ path: `${shots}/${size}-${name}.png` });
  }
}
const rows = (table: string) => Number(ting.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n);

test("Providers: custom providers with two actions, then one icon and name for each OAuth vendor", async () => {
  const { page, problems } = await openConsole();
  await page.goto(`${base}/providers`);
  await page.getByRole("heading", { name: "Configured providers" }).or(page.getByRole("heading", { name: "Custom Providers" })).first().waitFor();
  const custom = page.getByRole("main").getByRole("button");
  assert.deepEqual(await custom.allTextContents(), ["Add Anthropic Compatible", "Add OpenAI Compatible"]);
  const list = page.getByRole("list", { name: "OAuth Providers" });
  await list.getByRole("link").first().waitFor();
  assert.deepEqual(
    await list.getByRole("link").allTextContents(),
    VENDORS.map((name) => (name === "ChatGPT (Codex CLI)" ? `${name}2 Connected` : name)),
  );
  assert.ok(inOrder(await headings(page), ["Providers", "Custom Providers", "OAuth Providers"]));
  for (const link of await list.getByRole("link").all()) assert.deepEqual([await link.locator("svg[aria-hidden=true]").count(), await link.locator("img, image").count()], [1, 0]);
  assert.equal(await page.getByRole("button", { name: /test all/i }).count(), 0);
  assert.equal(vendor.requests.length, 0);
  assert.deepEqual(problems, []);
  await page.context().close();
});

test("one build: merged pages, their order, relative links and the old addresses, under every kind of mount", async () => {
  new ApiKeys(ting.db).create("desk");
  const { key } = new ApiKeys(ting.db).create("gone");
  new ApiKeys(ting.db).revoke(key.id);
  for (const next of MOUNTS) {
    const { page, problems } = await openConsole(next);
    const nav = page.getByRole("navigation", { name: "Main" });
    assert.deepEqual(await nav.getByRole("link").allTextContents(), ["Overview", "Endpoint", "Providers", "Quota tracker", "Combo Models", "Context modifiers", "Usage", "System pricing", "Console log", "Settings"]);

    await nav.getByRole("link", { name: "Endpoint" }).click();
    await page.waitForURL(`${base}/endpoint`);
    await page.getByRole("cell", { name: "desk", exact: true }).waitFor();
    assert.ok(inOrder(await headings(page), ["Endpoint", "Client base URL", "API Keys", "Existing keys"]));
    assert.equal(await page.getByTestId("api-base").textContent(), `${base}/v1`);
    await page.getByRole("link", { name: "Revoked", exact: true }).click();
    await page.waitForURL(`${base}/endpoint?status=revoked#api-keys`);
    await page.getByRole("cell", { name: "gone", exact: true }).waitFor();
    assert.equal(await page.getByRole("cell", { name: "desk", exact: true }).count(), 0);

    await nav.getByRole("link", { name: "Providers" }).click();
    await page.waitForURL(`${base}/providers`);
    await page.getByRole("link", { name: "GitHub Copilot" }).click();
    await page.waitForURL(`${base}/providers?vendor=github-copilot`);
    await page.getByRole("button", { name: "Sign in with GitHub Copilot" }).waitFor();
    assert.equal(await nav.locator("[aria-current=page]").textContent(), "Providers");
    await page.getByRole("link", { name: "All providers" }).click();
    await page.waitForURL(`${base}/providers`);

    await nav.getByRole("link", { name: "Combo Models" }).click();
    await page.waitForURL(`${base}/combos`);
    await page.getByRole("heading", { name: "Configured Combos" }).waitFor();
    assert.ok(inOrder(await headings(page), ["Combo Models", "Configured Combos", "Public Models"]));

    // Bookmarks from before.
    for (const [from, to, seen] of [
      ["/keys?status=revoked", "/endpoint?status=revoked#api-keys", "gone"], ["/keys", "/endpoint#api-keys", "desk"], ["/accounts", "/providers#oauth-providers", "GitHub Copilot"], ["/models", "/combos#public-models", "Public Models"],
    ] as const) {
      await page.goto(`${base}${from}`);
      assert.equal(page.url(), base + to);
      await page.getByRole("main").getByText(seen, { exact: true }).first().waitFor();
      await page.locator(`[id="${to.split("#")[1]}"]`).waitFor();
    }
    await page.goto(`${base}/providers?vendor=nobody`);
    await page.getByText("This vendor does not exist.").waitFor();
    assert.deepEqual(problems, []);
    assert.deepEqual(proxy.strayRequests, []);
    assert.equal(vendor.requests.length, 0, "no page asks a vendor on its own");
    await page.context().close();
  }
  assert.equal(buildId(), initialBuildId);
});

test("both dialogs test a draft without saving it, forget the result after a change, and save on demand", async () => {
  const presented = ({ headers }: RecordedRequest) => headers["x-api-key"] ?? headers.authorization?.replace("Bearer ", "");
  const guarded = (res: ServerResponse, request: RecordedRequest) => json(presented(request) === KEY ? { data: [{ id: "real-model" }] } : { type: "error", error: { type: "authentication_error", code: "invalid_api_key", message: "no key" } }, presented(request) === KEY ? 200 : 401)(res, request);
  for (const [index, { action, url, format }] of [
    { action: "Add Anthropic Compatible", url: upstream.origin, format: "anthropic-messages" },
    { action: "Add OpenAI Compatible", url: `${upstream.origin}/v1`, format: "openai-responses" },
  ].entries()) {
    const { page, problems } = await openConsole(MOUNTS[index + 1]!);
    await page.goto(`${base}/providers`);
    const opener = page.getByRole("button", { name: action });
    await opener.click();
    const dialog = dialogOf(page);
    assert.equal(await dialog.getAttribute("aria-labelledby").then((id) => page.locator(`[id="${id}"]`).textContent()), action);
    assert.equal(await dialog.getByLabel("Name", { exact: true }).evaluate((input) => input === document.activeElement), true, "the first field has the focus");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    assert.equal(await opener.evaluate((button) => button === document.activeElement), true, "the focus returns");
    await opener.click();

    const result = dialog.getByTestId("draft-test");
    const [before, sent] = [rows("providers"), upstream.requests.length];
    await dialog.getByRole("button", { name: "Test" }).click();
    assert.equal(await dialog.getByLabel("API URL").evaluate((input: HTMLInputElement) => input.validity.valueMissing), true);
    assert.equal(upstream.requests.length, sent, "nothing is sent without an address");
    await dialog.getByLabel("API URL").fill(url);
    await dialog.getByLabel("API Key").fill(KEY);
    if (format === "openai-responses") await dialog.getByLabel("API format").selectOption(format);
    else assert.equal(await dialog.getByLabel("API format").count(), 0);
    upstream.reply = guarded;
    await dialog.getByRole("button", { name: "Test" }).click();
    await result.getByText("Connection and API key accepted").waitFor();
    await result.getByText(/No model was asked/).waitFor();
    await shot(page, `draft-accepted-${index}`);
    await dialog.getByLabel("API Key").fill("sk-synthetic-wrong");
    assert.equal(await result.textContent(), "", "a result belongs to what was tested");
    await dialog.getByRole("button", { name: "Test" }).click();
    await result.getByText("Access refused").waitFor();
    upstream.reply = json({ status: "ok" });
    await dialog.getByRole("button", { name: "Test" }).click();
    await result.getByText("Not testable").waitFor();
    await shot(page, `draft-not-testable-${index}`);
    await dialog.getByLabel("API URL").fill("https://10.0.0.1/v1");
    await dialog.getByRole("button", { name: "Test" }).click();
    await dialog.getByRole("alert").getByText("This address is not public.").waitFor();
    assert.equal(rows("providers"), before, "tests store nothing");
    assert.ok(upstream.requests.slice(sent).every(({ method }) => method === "GET"));
    await page.reload();
    const configured = page.locator("section").filter({ has: page.getByRole("heading", { name: "Configured providers" }) });
    await configured.getByText("No custom providers yet.").or(configured.getByRole("table")).waitFor();
    assert.equal(await page.getByRole("link", { name: `Draft ${index}` }).count(), 0);

    await opener.click();
    await dialog.getByLabel("Name", { exact: true }).fill(`Draft ${index}`);
    await dialog.getByLabel("API URL").fill(url);
    if (index === 0) await dialog.getByLabel("API Key").fill(KEY);
    if (format === "openai-responses") await dialog.getByLabel("API format").selectOption(format);
    await dialog.getByRole("button", { name: "Save" }).click();
    await page.waitForURL(/\/providers\?id=/);
    await page.getByRole("heading", { name: `Draft ${index}` }).waitFor();
    // The full editor still offers everything else.
    await page.getByRole("heading", { name: "Custom Headers", exact: true }).waitFor();
    await page.getByRole("button", { name: "Edit", exact: true }).first().click();
    assert.equal(await dialogOf(page).getByLabel("API format").inputValue(), format);
    await dialogOf(page).getByRole("button", { name: "Cancel" }).click();
    await dialogOf(page).waitFor({ state: "detached" });
    assert.deepEqual({ ...ting.db.prepare("SELECT format, base_url, secret IS NULL AS keyless FROM providers WHERE name = ?").get(`Draft ${index}`) }, { format, base_url: url, keyless: index });
    assert.equal((await page.content()).includes(KEY), false);
    // The refused address is answered with 422, which Chrome logs.
    assert.deepEqual(problems.filter((problem) => !/status of 422/.test(problem)), []);
    await page.context().close();
  }
});

test("only Google AI Ultra has lost its risk notice, on its page and in its sign-in", async () => {
  const { page, problems } = await openConsole(MOUNTS[1]!);
  for (const [id, action, hasNotice] of [["google-ai-ultra", "Sign in with Google AI Ultra", false], ["claude", "Sign in with Claude", true], ["codex", "Sign in with Codex CLI", true], ["github-copilot", "Sign in with GitHub Copilot", true], ["google-antigravity", "Sign in with Antigravity", true], ["xai", "Sign in with xAI / Grok", true]] as const) {
    await page.goto(`${base}/providers?vendor=${id}`);
    await page.getByRole("button", { name: action }).click();
    await dialogOf(page).getByRole("checkbox").waitFor();
    const main = page.getByRole("main");
    assert.equal(await main.getByText(UNLICENSED_NOTICE).count(), hasNotice ? 2 : 0, id);
    assert.equal(await main.getByText(/risk notice|not officially licensed/i).count() > 0, hasNotice, id);
    if (id === "google-ai-ultra" || id === "claude") await shot(page, `sign-in-${id}`);
    await dialogOf(page).getByRole("button", { name: "Cancel" }).click();
  }
  assert.deepEqual(problems, []);
  await page.context().close();
});

test("two accounts of one vendor: refresh each, choose both in the editor, and save the Combo", async () => {
  const { page, problems } = await openConsole(MOUNTS[2]!);
  await page.goto(`${base}/providers?vendor=codex`);
  await page.getByTestId("account").first().waitFor();
  assert.equal(await page.getByTestId("account").count(), 2);
  assert.equal(vendor.requests.length, 0);
  for (const label of ["Work", "Private"]) {
    const account = page.getByRole("listitem", { name: label });
    await account.getByRole("button", { name: `Refresh Models for ${label}` }).click();
    await account.getByText(`${label}: 2 models found, 2 added.`).waitFor();
    await account.getByRole("link", { name: label }).waitFor();
  }
  await page.getByRole("button", { name: "Refresh Models for Work" }).click();
  await page.getByText("Work: 2 models found, 0 added.").waitFor();
  await shot(page, "vendor-refreshed");
  const id = String(ting.db.prepare("SELECT id FROM accounts WHERE label = 'Private'").get()!.id).slice(0, 8);

  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Combo Models" }).click();
  await page.getByRole("button", { name: "Create Combo" }).first().click();
  const comboDialog = dialogOf(page);
  await comboDialog.getByLabel("Public name").fill("both");
  for (const label of [`codex/gpt5-6@${id} (account Private)`, "codex/gpt5-6 (account Work)"]) {
    await comboDialog.getByLabel("Add a model").selectOption({ label });
    await comboDialog.getByRole("button", { name: "Add to the end" }).click();
  }
  await shot(page, "combo-two-accounts");
  await comboDialog.getByRole("button", { name: "Create Combo" }).click();
  await page.waitForURL(/\/combos\?id=/);
  await page.reload();
  await page.getByRole("heading", { name: "both" }).waitFor();
  assert.deepEqual(await page.getByTestId("candidates").locator("code").allTextContents(), [`codex/gpt5-6@${id}`, "codex/gpt5-6"]);

  // A failed refresh says so, and the Combo stays as it is.
  const candidates = () => ting.db.prepare("SELECT x.position, x.model_id, m.alias, m.upstream_model FROM combo_candidates x JOIN provider_models m ON m.id = x.model_id ORDER BY x.position").all();
  const saved = candidates();
  vendor.api = (res) => res.writeHead(500).end();
  await page.goto(`${base}/providers?vendor=codex`);
  await page.getByRole("button", { name: "Refresh Models for Private" }).click();
  await page.getByText(/Private: The refresh failed\. .*Nothing was changed\./).waitFor();
  assert.deepEqual(candidates(), saved);
  assert.equal(saved.length, 2);
  assert.deepEqual(problems, []);
  await page.context().close();
});

/** Holds requests of the page until release() is called. With another status than 200 they then fail with it. */
async function hold(page: Page, method: string, path: string, status = 200, fromPath?: string): Promise<{ held: () => number; release: () => void }> {
  const gate = Promise.withResolvers<void>();
  let held = 0;
  await page.route((url) => url.pathname.endsWith(path), async (route) => {
    const request = route.request();
    const framePath = (() => {
      try { return new URL(request.frame().url()).pathname; } catch { return ""; }
    })();
    const matchesFrame = fromPath === undefined || framePath.endsWith(fromPath);
    if (request.method() === method && matchesFrame) {
      held += 1;
      await gate.promise;
      if (status !== 200) return route.fulfill({ status, contentType: "application/json", body: '{"error":{"code":"internal","message":"Synthetic failure."}}' });
    }
    await route.continue();
  });
  return { held: () => held, release: gate.resolve };
}

test("while a new provider is being saved, the dialog says so and cannot be left; afterwards it can", async () => {
  const { page, problems } = await openConsole(MOUNTS[1]!);
  await page.goto(`${base}/providers`);
  await page.getByRole("button", { name: "Add OpenAI Compatible" }).click();
  const dialog = dialogOf(page);
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  for (const [url, succeeds] of [["https://10.0.0.1/v1", false], [`${upstream.origin}/v1`, true]] as const) {
    const before = rows("providers");
    const { held, release } = await hold(page, "POST", "/api/providers");
    await dialog.getByLabel("Name", { exact: true }).fill("Held provider");
    await dialog.getByLabel("API URL").fill(url);
    await button("Save").click();
    await button("Saving\u2026").waitFor();
    await dialog.getByText("The provider is being saved.").waitFor();
    for (const name of ["Saving\u2026", "Cancel", "Test"]) assert.equal(await button(name).isDisabled(), true, name);
    // Chrome closes a dialog on a repeated Escape even if a page refuses the first one.
    for (let i = 0; i < 3; i++) await page.keyboard.press("Escape");
    assert.equal(await dialog.evaluate((element: HTMLDialogElement) => element.open), true);
    if (!succeeds) await shot(page, "draft-saving");
    assert.deepEqual([held(), rows("providers")], [1, before], "sent once, and not answered yet");
    release();
    if (succeeds) {
      await page.waitForURL(/\/providers\?id=/);
      assert.equal(rows("providers"), before + 1);
    } else {
      await dialog.getByRole("alert").getByText("This address is not public.").waitFor();
      assert.equal(await button("Cancel").isEnabled(), true);
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      await page.getByRole("button", { name: "Add OpenAI Compatible" }).click();
      // A running test is another matter: it changes nothing, so it can be left.
      const reply = upstream.reply;
      upstream.reply = () => undefined;
      await dialog.getByLabel("API URL").fill(`${upstream.origin}/v1`);
      const canceled = upstream.canceled;
      const sent = upstream.requests.length;
      await button("Test").click();
      await page.waitForFunction(() => [...document.querySelectorAll("dialog button")].some((element) => element.textContent === "Test" && (element as HTMLButtonElement).disabled));
      while (upstream.requests.length === sent) await page.waitForTimeout(10);
      await button("Cancel").click();
      await dialog.waitFor({ state: "detached" });
      for (let i = 0; i < 200 && upstream.canceled === canceled; i++) await page.waitForTimeout(10);
      assert.equal(upstream.canceled, canceled + 1, "leaving ends the test at the provider");
      upstream.reply = reply;
      await page.getByRole("button", { name: "Add OpenAI Compatible" }).click();
    }
    await page.unrouteAll({ behavior: "wait" });
  }
  assert.deepEqual(problems.filter((problem) => !/status of 422/.test(problem)), []);
  await page.context().close();
});

test("accounts: what a refresh leads to is said before it, equal names are told apart, and a disabled provider is never called served", async () => {
  const label = "ChatGPT (Codex CLI)";
  const codex = openaiCodex({ issuer: vendor.origin, api: `${vendor.origin}/backend-api/codex` });
  const store = openAccounts(ting.db, ting.dataDir, vendor, [codex]);
  const twins = ["user-3", "user-4"].map((subject) => signedIn(store.accounts, vendor, { adapter: codex, label, subject }));
  await store.egress.close();
  vendor.api = listing("gpt5-6", "gpt-5.6", "gpt-extra");
  ting.db.exec("UPDATE providers SET enabled = 0 WHERE name = 'Work'");
  const sent = vendor.requests.length;
  const { page, problems } = await openConsole(MOUNTS[1]!);
  await page.goto(`${base}/providers?vendor=codex`);

  const note = page.getByText(/Refresh Models asks the vendor/);
  await note.waitFor();
  assert.match((await note.textContent())!, /only if .*stored .*provider is enabled.* disabled provider can be selected in Combos, but are skipped/);
  assert.doesNotMatch((await note.textContent())!, /every model that is found/i, "no promise before the vendor has answered");
  const describedBy = await page.getByRole("button", { name: "Refresh Models for Work" }).getAttribute("aria-describedby");
  assert.equal(await note.getAttribute("id"), describedBy);
  assert.equal(vendor.requests.length, sent, "said before anything is asked");

  for (const { id } of twins) {
    const name = `${label} (${id.slice(0, 8)})`;
    const item = page.getByRole("listitem", { name, exact: true });
    await item.getByRole("heading", { name, exact: true }).waitFor();
    await item.getByRole("button", { name: `Refresh Models for ${name}`, exact: true }).waitFor();
  }
  assert.equal(await page.getByRole("heading", { name: "Private", exact: true }).count(), 1, "a name of its own stays as it is");
  assert.doesNotMatch(await page.content(), /synthetic-(?:access|refresh)/);
  await shot(page, "accounts-same-name");

  const work = page.getByRole("listitem", { name: "Work", exact: true });
  await work.getByText("disabled, not served").waitFor();
  await work.getByRole("button", { name: "Refresh Models for Work" }).click();
  const result = work.getByText(/Work: 3 models found, 1 added\./);
  await result.waitFor();
  assert.match((await result.textContent())!, /stored .*not served/);
  assert.doesNotMatch((await result.textContent())!, /public now|can be used now|available now/i);
  await shot(page, "refresh-disabled-provider", result);
  const other = page.getByRole("listitem", { name: "Private", exact: true });
  await other.getByRole("button", { name: "Refresh Models for Private" }).click();
  assert.match((await other.getByText(/Private: 3 models found, 1 added\./).textContent())!, /can be used now/);

  await page.goto(`${base}/combos`);
  await page.getByRole("row", { name: /^codex\/gpt-extra Work .* no$/ }).waitFor();
  const workId = String(ting.db.prepare("SELECT id FROM providers WHERE name = 'Work'").get()!.id);
  await page.goto(`${base}/providers?id=${workId}`);
  await page.getByLabel("Model ID").fill("gpt-extra-check");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByText("Added codex/gpt-extra-check, but not served, because this provider is disabled.").waitFor();
  ting.db.exec("UPDATE providers SET enabled = 1 WHERE name = 'Work'");
  assert.deepEqual(problems, []);
  await page.context().close();
});

test("a model list that was open during a refresh is not saved over it: the API refuses stale base", async () => {
  const { id: providerId, account_id: accountId } = ting.db.prepare("SELECT p.id, l.account_id FROM providers p JOIN provider_accounts l ON l.provider_id = p.id WHERE p.name = 'Private'").get()!;
  const models = () => ting.db.prepare("SELECT upstream_model FROM provider_models WHERE provider_id = ? ORDER BY upstream_model").all(providerId!).map((row) => row.upstream_model);
  const { page, problems } = await openConsole(MOUNTS[1]!);
  await page.goto(`${base}/providers?id=${providerId}`);
  const staleBase = await page.evaluate(async (pid) => {
    const res = await fetch("./api/providers");
    const data = await res.json();
    return data.providers.find((p: any) => p.id === pid).models;
  }, providerId);
  vendor.api = listing("gpt-late");
  assert.equal(await page.evaluate(async (path) => (await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, `./api/accounts/${accountId}/models`), 200);
  const before = models();
  const conflict = await page.evaluate(async ({ pid, baseList }) => {
    const res = await fetch(`./api/providers/${pid}/models`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ models: baseList.filter((m: any) => m.upstreamModel !== "gpt-extra"), base: baseList }),
    });
    return { status: res.status, body: await res.json() };
  }, { pid: providerId, baseList: staleBase });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, "models_changed");
  assert.deepEqual(models(), before);
  const updated = await page.evaluate(async (pid) => {
    const res = await fetch("./api/providers");
    const data = await res.json();
    const freshBase = data.providers.find((p: any) => p.id === pid).models;
    const put = await fetch(`./api/providers/${pid}/models`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ models: freshBase.filter((m: any) => m.upstreamModel !== "gpt-extra"), base: freshBase }),
    });
    return put.status;
  }, providerId);
  assert.equal(updated, 200);
  assert.deepEqual(models(), before.filter((name) => name !== "gpt-extra"));
  assert.deepEqual(problems.filter((problem) => !/status of 409/.test(problem)), []);
  await page.context().close();
});

test("an old address leads to its section even if what stands above it arrives later, and then leaves the reader alone", async () => {
  const providers = new Providers(ting.db, new SecretStore(ting.db, join(ting.dataDir, "provider.key")), new Set([upstream.origin]));
  for (let i = 0; i < 40; i++) providers.create({ name: `Row ${i}`, format: "openai-chat", baseUrl: `${upstream.origin}/v1` });
  const { page, problems } = await openConsole(MOUNTS[2]!);
  await page.setViewportSize({ width: 1280, height: 800 });
  for (const [from, heading, above, late, own] of [
    ["/accounts", "OAuth Providers", "/api/providers", () => page.getByRole("cell", { name: "Row 39", exact: true }), () => page.getByRole("link", { name: "GitHub Copilot" })],
    ["/models", "Public Models", "/api/combos", () => page.getByRole("heading", { name: "Configured Combos" }), () => page.getByRole("heading", { name: "Direct models" })],
  ] as const) {
    const { held, release } = await hold(page, "GET", above, 200, from === "/accounts" ? "/providers" : "/combos");
    await page.goto(base + from);
    await own().waitFor();
    for (let i = 0; i < 200 && held() === 0; i++) await page.waitForTimeout(10);
    assert.ok(held() > 0);
    release();
    await late().waitFor();
    const target = page.getByRole("heading", { name: heading, exact: true });
    const isInView = () => target.evaluate((element) => {
      const { top } = element.getBoundingClientRect();
      return top >= 0 && top < window.innerHeight;
    });
    for (let i = 0; i < 100 && !(await isInView()); i++) await page.waitForTimeout(10);
    assert.equal(await isInView(), true, from);
    await page.mouse.move(700, 400);
    await page.mouse.wheel(0, -100_000);
    await page.waitForFunction(() => window.scrollY === 0);
    await page.setViewportSize({ width: 1270, height: 800 });
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => window.scrollY), 0, "the reader is not pulled back");
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.unrouteAll({ behavior: "wait" });
  }
  ting.db.exec("DELETE FROM providers WHERE name GLOB 'Row *'");
  assert.deepEqual(problems, []);
  await page.context().close();
});

test("an account whose vendor this release does not know stays reachable from its provider, and can be ended there", async () => {
  ting.db.exec(`INSERT INTO accounts (id, vendor, label, client_id, callback, subject, identity, status, problem, credential, renewable, expires_at, checked_at, renewing_until, version, created_at, updated_at)
      VALUES ('44444444-4444-4444-8444-444444444444', 'retired', 'Kept', 'c', NULL, 's', 'kept@example.com', 'authentication_required', NULL, NULL, 0, NULL, NULL, 0, 1, 1, 1);
    INSERT INTO providers (id, name, enabled, format, base_url, secret, headers, created_at, updated_at) VALUES ('p-kept', 'Kept provider', 1, 'openai-chat', 'https://api.example.com/v1', NULL, NULL, 1, 1);
    INSERT INTO provider_accounts VALUES ('p-kept', '44444444-4444-4444-8444-444444444444')`);
  const { page, problems } = await openConsole(MOUNTS[1]!);
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto(`${base}/providers?id=p-kept`);
  await page.getByRole("link", { name: "Kept", exact: true }).click();
  await page.waitForURL(`${base}/providers?vendor=retired`);
  const account = page.getByRole("listitem", { name: "Kept", exact: true });
  await account.getByText("kept@example.com").waitFor();
  await page.getByText(/This release does not know the vendor/).waitFor();
  assert.equal(await page.getByText("This vendor does not exist.").count(), 0);
  assert.equal(await account.getByRole("button", { name: /Refresh|Sign in|Use as/ }).count(), 0);
  await shot(page, "retired-vendor");
  await account.getByRole("link", { name: "Kept provider" }).click();
  await page.getByRole("button", { name: "Delete provider" }).click();
  await page.waitForURL(`${base}/providers`);
  await page.goto(`${base}/providers?vendor=retired`);
  await account.getByRole("button", { name: "Remove Kept" }).click();
  await page.getByText("This vendor does not exist.").waitFor();
  assert.deepEqual(problems, []);
  await page.context().close();
});

test("a saved model list is called public only if the list of Direct Models says it is available", async () => {
  const providers = new Providers(ting.db, new SecretStore(ting.db, join(ting.dataDir, "provider.key")), new Set([upstream.origin]));
  const create = (name: string, apiKey: string | null) => {
    const { id } = providers.create({ name, format: "openai-chat", baseUrl: `${upstream.origin}/v1`, apiKey });
    providers.setModels(id, [{ upstreamModel: "m", alias: `state/${name}` }]);
    return id;
  };
  const ids = { served: create("served", null), disabled: create("disabled", null), unreadable: create("unreadable", KEY), retired: create("retired", null) };
  ting.db.prepare("UPDATE providers SET enabled = 0 WHERE id = ?").run(ids.disabled);
  ting.db.prepare("UPDATE providers SET secret = x'00' WHERE id = ?").run(ids.unreadable);
  ting.db.prepare("UPDATE provider_connections SET secret = x'00' WHERE provider_id = ?").run(ids.unreadable);
  ting.db.exec(`INSERT INTO accounts (id, vendor, label, client_id, callback, subject, identity, status, problem, credential, renewable, expires_at, checked_at, renewing_until, version, created_at, updated_at)
      VALUES ('55555555-5555-4555-8555-555555555555', 'retired', 'Old', 'c', NULL, 's5', 'old@example.com', 'authentication_required', NULL, NULL, 0, NULL, NULL, 0, 1, 1, 1);
    DELETE FROM provider_connections WHERE provider_id = '${ids.retired}';
    INSERT INTO provider_accounts VALUES ('${ids.retired}', '55555555-5555-4555-8555-555555555555')`);
  const { page, problems } = await openConsole(MOUNTS[1]!);
  for (const [name, id, message] of [
    ["served", ids.served, "Added m-extra."],
    ["disabled", ids.disabled, "Added disabled/m-extra, but not served, because this provider is disabled."],
    ["unreadable", ids.unreadable, "Added unreadable/m-extra, but not served, because the stored credentials of this provider cannot be read."],
  ] as const) {
    await page.goto(`${base}/providers?id=${id}`);
    await page.getByLabel("Model ID").fill("m-extra");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    const status = page.getByRole("status").filter({ hasText: /^Added / });
    await status.waitFor();
    assert.equal(await status.textContent(), message, name);
  }
  await page.goto(`${base}/providers?id=${ids.retired}`);
  assert.equal(await page.getByRole("button", { name: "Add", exact: true }).isDisabled(), true);
  await page.goto(`${base}/combos`);
  for (const [name, state] of [["served", "yes"], ["disabled", "no"], ["unreadable", "no"], ["retired", "no"]]) await page.getByRole("row", { name: new RegExp(`^state/${name} .* ${state}$`) }).waitFor();
  // To be stored, to be selectable for a Combo, and to be served are three things.
  await page.getByRole("button", { name: "Create Combo" }).first().click();
  const options = (await dialogOf(page).getByLabel("Add a model").locator("option").allTextContents()).filter((option) => option.startsWith("state/"));
  assert.deepEqual(options, ["state/disabled (disabled, disabled)", "state/served (served)", "state/unreadable (unreadable)"]);
  ting.db.exec("DELETE FROM providers WHERE id IN (SELECT provider_id FROM provider_models WHERE alias GLOB 'state/*'); DELETE FROM accounts WHERE vendor = 'retired'");
  assert.deepEqual(problems, []);
  await page.context().close();
});

/** Counts what observes the size of the page, and what the reader does. Runs before any script of the page. */
function watchPage(): void {
  const state = { observers: 0, inputs: 0 };
  Object.assign(window, { sections: state });
  for (const type of ["wheel", "keydown"]) window.addEventListener(type, () => (state.inputs += 1), true);
  const observing = new WeakSet<ResizeObserver>();
  const { observe, disconnect } = ResizeObserver.prototype;
  ResizeObserver.prototype.observe = function (target, options) {
    if (target === document.body && !observing.has(this)) state.observers += 1;
    if (target === document.body) observing.add(this);
    observe.call(this, target, options);
  };
  ResizeObserver.prototype.disconnect = function () {
    if (observing.delete(this)) state.observers -= 1;
    disconnect.call(this);
  };
}

for (const [name, input, status] of [
  ["input before the direct models arrive ends the correction for the whole page", "before", 200],
  ["input after the direct models have arrived ends the correction for the whole page", "after", 200],
  ["without any input the section is reached, and the last list ends the correction", null, 200],
  ["a list that fails ends the correction as well", null, 500],
] as const) {
  test(`old address of the models, Combos last: ${name}`, async (context) => {
    const providers = new Providers(ting.db, new SecretStore(ting.db, join(ting.dataDir, "provider.key")), new Set([upstream.origin]));
    const { id } = providers.create({ name: "Long", format: "openai-chat", baseUrl: `${upstream.origin}/v1` });
    providers.setModels(id, Array.from({ length: 40 }, (_, index) => ({ upstreamModel: `m${index}`, alias: `long/${index}` })));
    context.after(() => providers.remove(id));
    const { page, problems } = await openConsole(MOUNTS[2]!);
    context.after(() => page.context().close());
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.addInitScript(watchPage);
    const seen = () => page.evaluate(() => ({ ...(window as never as { sections: { observers: number; inputs: number } }).sections, y: window.scrollY }));
    /** Layout, observers and effects of what was done before have run after two frames. */
    const settle = () => page.evaluate(() => new Promise<void>((resolve) => void requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const combos = await hold(page, "GET", "/api/combos", status, "/combos");
    const direct = await hold(page, "GET", "/api/providers", 200, "/combos");
    await page.goto(`${base}/models`);
    assert.equal(page.url(), `${base}/combos#public-models`);
    // Both are asked by effects of the page, so its scripts run by now; wait for PageSections' observer too.
    while (direct.held() === 0 || combos.held() === 0) await page.waitForTimeout(5);
    await page.waitForFunction(() => (window as never as { sections: { observers: number } }).sections.observers > 0);
    const act = async () => {
      await page.mouse.move(700, 400);
      await page.mouse.wheel(0, -100_000);
      await page.waitForFunction(() => (window as never as { sections: { inputs: number } }).sections.inputs > 0 && window.scrollY === 0);
    };
    if (input === "before") await act();
    direct.release();
    await page.getByRole("cell", { name: "long/39", exact: true }).waitFor();
    await settle();
    if (input === "after") await act();
    await settle();
    if (input !== null) assert.equal((await seen()).y, 0, "not moved before Combos arrive");
    combos.release();
    if (status === 200) await page.getByRole("heading", { name: "Configured Combos" }).waitFor();
    else await page.getByRole("alert").getByText("Synthetic failure.").waitFor();
    await settle();
    const { y, observers } = await seen();
    const top = await page.getByRole("heading", { name: "Public Models", exact: true }).evaluate((element) => element.getBoundingClientRect().top);
    if (input === null) assert.ok(top >= 0 && top < 200, `the section is at the top, at ${top}`);
    else assert.equal(y, 0, "not moved when Combos arrive");
    if (shots) await page.screenshot({ path: `${shots}/desktop-old-address-${input ?? "no-input"}-${status}.png` });
    assert.equal(observers, 0, "nothing goes on watching the page");
    assert.deepEqual(problems.filter((problem) => status === 200 || !/status of 500/.test(problem)), []);
  });
}
