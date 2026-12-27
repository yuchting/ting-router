// Accounts and the quota tracker in a real browser: first as released, without any vendor,
// then the dormant framework with a synthetic vendor on this machine.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { createNextRenderer } from "../../server/next-renderer.ts";
import { PublicUrlSetting } from "../../server/public-url.ts";
import { UNLICENSED_NOTICE } from "../../shared/account-types.ts";
import { launchOptions } from "../support/browser.ts";
import { sse, TOOL_ANSWER } from "../support/fake-upstream.ts";
import { chatgptAt, CLIENT, startVendor, syntheticAt, type FakeVendor } from "../support/fake-vendor.ts";
import { addStaleAccounts } from "../support/stale-accounts.ts";
import { Client, PASSWORD, startTing, type TestInstance } from "../support/ting.ts";

const MOUNTS = ["", "/ting", "/tools/ting", ""];
const buildId = () => readFileSync(new URL("../../.next/BUILD_ID", import.meta.url), "utf8");
const shots = process.env.TING_TEST_SCREENSHOTS;
let vendor: FakeVendor;
let ting: TestInstance;
let browser: Browser;
let renderer: Awaited<ReturnType<typeof createNextRenderer>>;
let initialBuildId: string;
let base = "";

before(async () => {
  initialBuildId = buildId();
  renderer = await createNextRenderer();
  vendor = await startVendor();
  ting = await startTing({ renderer, privateUpstreams: new Set([vendor.origin]), vendors: [chatgptAt(vendor), syntheticAt(vendor, { riskNotice: UNLICENSED_NOTICE })], authorization: { secondMs: 20 } });
  browser = await chromium.launch(launchOptions());
});
after(async () => {
  await browser?.close();
  await ting?.stop();
  await vendor?.close();
  await renderer?.close();
});

async function openConsole(mount: string, path = "/providers?vendor=chatgpt", heading = "ChatGPT"): Promise<{ context: BrowserContext; page: Page; problems: string[] }> {
  base = ting.origin + mount;
  new PublicUrlSetting(ting.db).set(base);
  const context = await browser.newContext();
  const problems: string[] = [];
  context.on("request", (request) => {
    const url = request.url();
    if (!url.startsWith(`${base}/`) && !url.startsWith("data:") && !url.startsWith(`${vendor.origin}/`)) problems.push(`outside: ${url}`);
    const referrer = request.headers().referer ?? "";
    if (/code=|state=/.test(referrer)) problems.push(`leaked: ${referrer}`);
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => void (["error", "warning"].includes(message.type()) && problems.push(message.text())));
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto(`${base}/login`);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${base}/management`);
  await page.goto(base + path);
  await page.getByRole("heading", { name: heading, exact: true }).waitFor();
  return { context, page, problems };
}

/** Opens the vendor's page the way an admin does, in a new tab. */
async function vendorPage(context: BrowserContext, page: Page): Promise<Page> {
  const opened = context.waitForEvent("page");
  await page.getByTestId("authorization-url").click();
  const tab = await opened;
  await tab.getByRole("heading").first().waitFor();
  return tab;
}

const dialogOf = (page: Page) => page.getByRole("dialog");
const settle = (page: Page) => dialogOf(page).getByRole("button", { name: "Close", exact: true }).click();

test("without vendors: no sign-in and no quota is offered, and what is left can be deleted", async () => {
  const injected = ting;
  ting = await startTing({ renderer, vendors: [] });
  addStaleAccounts(ting.db, ting.dataDir);
  try {
    const { context, page, problems } = await openConsole("/ting", "/providers?vendor=chatgpt", "ChatGPT plans");
    const offers = page.getByRole("button", { name: /sign in|continue|check|use as|refresh/i }).filter({ hasNotText: "Sign out" });
    assert.equal(await offers.count(), 0);
    const plan = page.locator("section").filter({ has: page.getByRole("heading", { name: "Unavailable", exact: true }) });
    assert.deepEqual([await plan.getByRole("button").count(), await plan.getByText("not available", { exact: true }).count()], [0, 3]);
    if (shots) await page.screenshot({ path: `${shots}/unavailable-accounts.png`, fullPage: true });
    await page.goto(`${base}/providers`);
    await page.getByText("Account sign-in is unavailable in this release").waitFor();
    assert.equal(await offers.count(), 0);
    assert.equal(await page.getByRole("list", { name: "OAuth Providers" }).count(), 0);
    await page.getByRole("link", { name: "ChatGPT plans" }).waitFor();
    if (shots) await page.screenshot({ path: `${shots}/unavailable-providers.png`, fullPage: true });
    const account = page.getByRole("listitem", { name: "Stale plan" });
    await account.getByText("unavailable, this release cannot use it").waitFor();
    await account.getByRole("button", { name: "Disconnect" }).click();
    await page.getByText("Disconnected. It is not confirmed").waitFor();
    // The other account was signed in with this application.
    await page.getByRole("button", { name: "Delete the application of synthetic" }).click();
    await page.getByText("Disconnect them first.").waitFor();
    await page.getByRole("button", { name: "Disconnect Stale other" }).click();
    await page.getByText("Disconnected. It is not confirmed").waitFor();
    await page.getByRole("button", { name: "Delete the application of synthetic" }).click();
    await page.getByText("The application was deleted.").waitFor();

    await page.goto(`${base}/quota`);
    await page.getByRole("heading", { name: "Unavailable" }).waitFor();
    assert.equal(await page.getByText("Unknown.").count(), 2);
    assert.deepEqual([await page.getByRole("table").count(), await page.getByRole("button", { name: "Refresh" }).count()], [0, 0]);
    if (shots) await page.screenshot({ path: `${shots}/unavailable-quota.png`, fullPage: true });

    await page.goto(`${base}/combos`);
    await page.getByText("stale-plan (skipped), stale-other (skipped)").waitFor();
    await page.getByRole("link", { name: "stale-combo" }).click();
    await page.getByText("account unavailable in this release, skipped").first().waitFor();
    await page.goto(`${base}/providers?id=p-plan`);
    await page.getByText("Unavailable: this release cannot use accounts of this vendor.").waitFor();
    assert.equal(await page.getByRole("button", { name: "Import from /models" }).isDisabled(), true);
    assert.equal(await page.getByRole("button", { name: "Test real-model" }).isDisabled(), true);
    await page.getByRole("button", { name: "Delete provider" }).click();
    await page.waitForURL(`${base}/providers`);
    await page.getByRole("listitem", { name: "Stale other" }).getByRole("link", { name: "Stale other" }).waitFor();
    await account.getByRole("button", { name: "Remove" }).click();
    await page.getByText("Removed.").waitFor();
    assert.equal(await page.getByTestId("account").count(), 1);
    // The refused deletion is answered with 409, which Chrome logs.
    assert.deepEqual(problems.filter((problem) => !/status of 409/.test(problem)), []);
    await context.close();
  } finally {
    await ting.stop();
    ting = injected;
  }
});

test("in the browser: sign in with ChatGPT, use the plan, disconnect and remove, under every mount", async () => {
  for (const [round, mount] of MOUNTS.entries()) {
    const { context, page, problems } = await openConsole(mount);
    const start = async () => {
      await dialogOf(page).getByLabel("This is my own ChatGPT account").check();
      await dialogOf(page).getByRole("button", { name: "Continue" }).click();
      return vendorPage(context, page);
    };
    // Vendors without a sign-in are explained and have no button for one.
    for (const name of ["GitHub Copilot", "Claude subscriptions", "Google AI Ultra and Antigravity", "Grok subscriptions"]) {
      await page.goto(`${base}/providers`);
      await page.getByRole("link", { name, exact: true }).click();
      await page.getByRole("heading", { name, exact: true }).waitFor();
      const card = page.locator("section").filter({ has: page.getByRole("heading", { name: "Unavailable", exact: true }) });
      assert.equal(await card.getByRole("button").count(), 0, name);
      await card.getByText("Instead of an account:").waitFor();
    }
    await page.goto(`${base}/providers?vendor=chatgpt`);

    await page.getByRole("button", { name: "Continue with ChatGPT" }).click();
    assert.equal(await dialogOf(page).getByText("Risk Notice").count(), 0, "an official integration has no such notice");
    await dialogOf(page).getByRole("button", { name: "Continue" }).click();
    assert.equal(await page.getByTestId("authorization-url").count(), 0, "the statement has to be confirmed");
    const declined = await start();
    await declined.getByRole("link", { name: "Deny" }).click();
    await declined.getByText("The sign-in was declined on the vendor's page.").waitFor();
    await dialogOf(page).getByRole("alert").getByText("declined").waitFor();
    await declined.close();
    await settle(page);

    await page.getByRole("button", { name: "Continue with ChatGPT" }).click();
    await dialogOf(page).getByLabel("Name of the account in ting-router").fill(`Plan ${round}`);
    const tab = await start();
    if (shots && round === 1) await page.screenshot({ path: `${shots}/authorization-dialog.png` });
    await tab.getByRole("link", { name: "Allow" }).click();
    await tab.getByText("The account is signed in. You can close this page.").waitFor();
    assert.equal(tab.url(), `${base}/oauth-callback`, "the code is no longer in the address");
    for (const target of [page, tab]) assert.deepEqual(await target.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);
    await tab.close();
    await dialogOf(page).getByRole("link", { name: "Manage usage" }).waitFor();
    await settle(page);
    const account = page.getByTestId("account").filter({ hasText: `Plan ${round}` });
    await account.getByText("user-1@example.com").waitFor();
    if (shots) await page.screenshot({ path: `${shots}/accounts-${round}.png`, fullPage: true });
    const html = await page.content();
    for (const secret of [...vendor.live, ...vendor.access]) assert.equal(html.includes(secret), false);

    await account.getByRole("button", { name: "Check" }).click();
    await page.getByText("The vendor confirmed the account.").waitFor();
    await account.getByRole("button", { name: "Use as provider" }).click();
    await account.getByRole("button", { name: "Create provider" }).click();
    await page.waitForURL(/\/providers\?id=/);
    await page.getByText("This provider uses the account").waitFor();
    assert.equal(await page.getByLabel("Base URL").count(), 0);
    await page.getByLabel("Model ID").fill("real-model");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByText("Added chatgpt/real-model.").waitFor();
    vendor.api = sse(TOOL_ANSWER["openai-responses"].events) as never;
    await page.getByRole("button", { name: "Test real-model" }).click();
    await page.getByTestId("model-test").getByText("Test passed").waitFor();
    if (shots && round === 0) await page.screenshot({ path: `${shots}/account-provider.png`, fullPage: true });

    await page.goto(`${base}/quota`);
    const quota = page.getByTestId("quota");
    await quota.getByText("Unknown.").waitFor();
    assert.equal(await quota.getByRole("button").count(), 0);
    assert.equal(await quota.getByRole("table").count(), 0);

    await page.goto(`${base}/providers?vendor=chatgpt`);
    await account.getByRole("button", { name: "Disconnect" }).click();
    await page.getByText("Disconnected. The vendor confirmed that the sign-in was revoked.").waitFor();
    await account.getByText("sign-in required").waitFor();
    await account.getByRole("button", { name: "Sign in again" }).click();
    const again = await start();
    await again.getByRole("link", { name: "Allow" }).click();
    await again.getByText("The account is signed in.").waitFor();
    await again.close();
    await settle(page);
    await account.getByText("signed in", { exact: true }).waitFor();

    await account.getByRole("link", { name: `Plan ${round}` }).click();
    await page.getByRole("button", { name: "Delete provider" }).click();
    await page.waitForURL(`${base}/providers`);
    await page.goto(`${base}/providers?vendor=chatgpt`);
    await account.getByRole("button", { name: "Remove" }).click();
    await page.getByText("No accounts yet.").waitFor();
  assert.deepEqual([vendor.live.size, problems, buildId()], [0, [], initialBuildId]);
  await context.close();
  }
});

test("in the browser: default server renders all 7 OAuth vendors and opens paste/device dialog under a BasePath", async () => {
  const injected = ting;
  ting = await startTing({ renderer });
  try {
    const { context, page, problems } = await openConsole("/ting", "/accounts", "OAuth Providers");
    for (const name of [
      "ChatGPT (SIWC Plan)",
      "ChatGPT (Codex CLI)",
      "GitHub Copilot",
      "Claude (Claude Code)",
      "Google AI Ultra",
      "Google Antigravity",
      "xAI / Grok",
    ]) {
      await page.getByRole("list", { name: "OAuth Providers" }).getByRole("link", { name, exact: true }).waitFor();
    }
    await page.getByRole("link", { name: "Claude (Claude Code)" }).click();
    await page.getByRole("button", { name: "Sign in with Claude" }).click();
    await dialogOf(page).getByText("Risk Notice").waitFor();
    await dialogOf(page).getByLabel("Kind of sign-in").selectOption("paste");
    await dialogOf(page).getByRole("button", { name: "Cancel" }).click();

    // Verify Custom Headers collapse/expand and Save/Reset UI on OAuth vendor page.
    await page.getByRole("button", { name: "Custom Headers" }).click();
    await page.getByLabel("Header name 1", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Add header" }).click();
    const count = await page.locator('input[aria-label^="Header name "]').count();
    await page.getByLabel(`Header name ${count}`, { exact: true }).fill("X-Vendor-Test");
    await page.getByLabel(`Header value ${count}`, { exact: true }).fill("ok");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByText("Custom headers saved.").waitFor();
    await page.getByRole("button", { name: "Reset", exact: true }).click();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByText("Custom headers saved.").waitFor();

    assert.deepEqual(problems, []);
    await context.close();
  } finally {
    await ting.stop();
    ting = injected;
  }
});

test("in the browser: a registered application, a pasted address, a device code, and a quota", async () => {
  const { context, page, problems } = await openConsole("/ting", "/providers?vendor=synthetic", "Synthetic vendor");
  const card = page.locator("section").filter({ has: page.getByRole("heading", { name: "Connections", exact: true }) });
  assert.equal(await card.getByRole("button", { name: "Sign in to the synthetic vendor" }).count(), 0, "no sign-in before there is an application");
  assert.equal(await card.getByTestId("callback").textContent(), `${base}/oauth-callback`);
  await card.getByLabel("Client ID").fill(CLIENT.clientId);
  await card.getByLabel("Client secret").fill(CLIENT.clientSecret);
  await card.getByRole("button", { name: "Save application" }).click();
  await page.getByText("The application was saved.").waitFor();
  assert.equal(await card.getByLabel("Client secret").inputValue(), "");
  assert.equal((await page.content()).includes(CLIENT.clientSecret), false);

  const begin = async (flow: string) => {
    await card.getByRole("button", { name: "Sign in to the synthetic vendor" }).click();
    await dialogOf(page).getByLabel("Kind of sign-in").selectOption(flow);
    await dialogOf(page).getByText(UNLICENSED_NOTICE).waitFor();
    await dialogOf(page).getByLabel("This account is synthetic.").check();
    await dialogOf(page).getByRole("button", { name: "Continue" }).click();
  };
  await begin("paste");
  const url = await page.getByTestId("authorization-url").getAttribute("href");
  const back = await vendor.approve(url!);
  const field = dialogOf(page).getByLabel("Complete address from the browser's address bar");
  await field.fill("https://other.example/oauth-callback?code=x");
  await dialogOf(page).getByRole("button", { name: "Finish sign-in" }).click();
  await dialogOf(page).getByText("Copy the complete address").waitFor();
  assert.equal(await field.inputValue(), "");
  await field.fill(back.href);
  await dialogOf(page).getByRole("button", { name: "Finish sign-in" }).click();
  await dialogOf(page).getByText("The account is signed in.").waitFor();
  await settle(page);

  vendor.device = Array.from({ length: 10_000 }, () => "authorization_pending");
  await begin("device");
  assert.equal(await page.getByTestId("user-code").textContent(), "WDJB-MJHT");
  await (await vendorPage(context, page)).close();
  if (shots) await page.screenshot({ path: `${shots}/device-dialog.png` });
  vendor.device = [];
  await dialogOf(page).getByText("The account is signed in.").waitFor();
  await settle(page);
  // Escape cancels an open sign-in at the server, too.
  vendor.device = Array.from({ length: 10_000 }, () => "authorization_pending");
  await begin("device");
  await page.getByTestId("user-code").waitFor();
  const canceled = page.waitForResponse((response) => response.request().method() === "DELETE");
  await page.keyboard.press("Escape");
  assert.equal(((await (await canceled).json()) as any).authorization.state, "canceled");
  await dialogOf(page).waitFor({ state: "detached" });
  vendor.device = [];

  const reset = Date.now() + 3_600_000;
  vendor.override.set("/quota", (res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ quotas: [{ name: "Requests", window: "5 hours", unit: "requests", limit: "100", remaining: "40", reset }] })));
  await page.goto(`${base}/quota`);
  const quota = page.getByTestId("quota").first();
  await quota.getByText("Not read yet.").waitFor();
  await quota.getByRole("button", { name: "Refresh" }).click();
  await quota.getByText("Current.").waitFor();
  await quota.getByRole("row", { name: /Requests 5 hours 100 not reported 40 requests/ }).waitFor();
  assert.equal(await quota.getByRole("button", { name: "Refresh" }).isDisabled(), true, "readings are spaced out");
  if (shots) await page.screenshot({ path: `${shots}/quota.png`, fullPage: true });

  // The public address changes: accounts stay, and the page says what to change at the vendor.
  new PublicUrlSetting(ting.db).set(`${ting.origin}/moved`);
  const moved = new Client(`${ting.origin}/moved`);
  await moved.login();
  base = `${ting.origin}/moved`;
  await page.goto(`${base}/login`);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${base}/management`);
  await page.goto(`${base}/providers?vendor=synthetic`);
  await card.getByText("The public address changed.").waitFor();
  assert.equal(await card.getByTestId("callback").textContent(), `${base}/oauth-callback`);
  await page.getByTestId("account").getByText("signed in", { exact: true }).waitFor();
  // OAuth Providers list shows a green connected badge only when active accounts exist.
  await page.goto(`${base}/providers`);
  const list = page.getByRole("list", { name: "OAuth Providers" });
  await list.getByText("1 Connected").waitFor();
  assert.equal(await list.getByText(/Connected/).count(), 1);
  // The address that was refused is answered with 422, which Chrome logs.
  assert.deepEqual(problems.filter((problem) => !/status of 422/.test(problem)), []);
  await context.close();
});
