import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { chromium, type Browser, type Page } from "playwright-core";
import { INITIAL_PASSWORD } from "../../server/admin-auth.ts";
import { ApiKeys } from "../../server/api-keys.ts";
import { createNextRenderer } from "../../server/next-renderer.ts";
import { Providers } from "../../server/providers.ts";
import { PublicUrlSetting } from "../../server/public-url.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { PAGES } from "../../shared/pages.ts";
import { launchOptions } from "../support/browser.ts";
import { chatChunk, data, sse, startUpstream, type FakeUpstream } from "../support/fake-upstream.ts";
import { createFixtureRoutes, type FixtureState } from "../support/fixture-routes.ts";
import { startProxy, type ProxyFixture } from "../support/proxy.ts";
import { tempDir } from "../support/temp.ts";
import { Client, PASSWORD, startTing, type TestInstance } from "../support/ting.ts";

const MOUNTS = ["", "/ting", "/tools/ting", ""];
const buildId = () => readFileSync(new URL("../../.next/BUILD_ID", import.meta.url), "utf8");
const state: FixtureState = { aborted: 0, authorize: () => false };
/** Echo and slow-stream helpers only: /v1 is always answered by the real server. */
function consoleFixtures(): ReturnType<typeof createFixtureRoutes> {
  const routes = createFixtureRoutes(state);
  return async (context) => context.path.startsWith("/fixture/") && routes(context);
}
let upstream: FakeUpstream;
let mount = "";
let ting: TestInstance;
let proxy: ProxyFixture;
let browser: Browser;
let renderer: Awaited<ReturnType<typeof createNextRenderer>>;
let initialBuildId: string;

before(async () => {
  initialBuildId = buildId();
  renderer = await createNextRenderer();
  upstream = await startUpstream();
  ting = await startTing({ renderer, extraRoutes: consoleFixtures(), bootstrapped: false, privateUpstreams: new Set([upstream.origin]) });
  proxy = await startProxy(() => ting.origin, () => mount);
  browser = await chromium.launch(launchOptions());
});

after(async () => {
  await browser?.close();
  await proxy?.close();
  await ting?.stop();
  await upstream?.close();
  await renderer?.close();
});

/** Records everything that would reveal a leaked or broken request. */
async function openPage(): Promise<{ page: Page; problems: string[]; requests: string[] }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  const problems: string[] = [];
  const requests: string[] = [];
  page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") problems.push(`console: ${message.text()}`);
  });
  page.on("response", (response) => {
    if (response.status() >= 400) problems.push(`${response.status()} ${response.url()}`);
  });
  page.on("request", (request) => {
    requests.push(request.url());
    if (request.headers().rsc !== undefined) problems.push(`unexpected RSC request: ${request.url()}`);
  });
  return { page, problems, requests };
}

test("first run: /setup replaces the initial password in a browser", async () => {
  const { page, problems } = await openPage();
  await page.goto(`${ting.origin}/setup`);
  await page.getByText("First login password: 123456", { exact: true }).waitFor();
  await page.getByLabel("First login password").fill(INITIAL_PASSWORD);
  await page.getByLabel("New password (at least 12 characters)").fill(PASSWORD);
  await page.getByRole("button", { name: "Set admin password" }).click();
  await page.getByText("Password set.").waitFor();
  assert.equal(await page.getByLabel("Admin password").isVisible(), true);
  assert.deepEqual(problems, []);
  await page.context().close();
});

test("one build serves root, /ting, /tools/ting and root again", async () => {
  for (const [round, nextMount] of MOUNTS.entries()) {
    const publicUrl = proxy.origin + nextMount;
    const { page, problems, requests } = await openPage();

    // The owner changes the public URL through the fixed recovery entry.
    await page.goto(`${ting.origin}/setup`);
    await page.getByLabel("Admin password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByLabel("Public base URL").fill(publicUrl);
    await page.getByRole("button", { name: "Save public URL" }).click();
    const entry = page.locator("#entry");
    await entry.waitFor();
    mount = nextMount;
    assert.equal(await entry.getAttribute("href"), `${publicUrl}/`);

    // The new entry requires a fresh sign-in, then deep links and reloads work.
    await entry.click();
    await page.waitForURL(`${publicUrl}/login`);
    requests.length = 0;
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL(`${publicUrl}/management`);
    const cookies = (await page.context().cookies()).filter((cookie) => cookie.path !== "/setup");
    assert.deepEqual(cookies.map(({ path, httpOnly, sameSite }) => ({ path, httpOnly, sameSite })), [{ path: nextMount || "/", httpOnly: true, sameSite: "Strict" }]);

    for (const { label, path } of PAGES) {
      await page.getByRole("navigation").getByRole("link", { name: label }).click();
      await page.waitForURL(publicUrl + path);
      await page.reload({ waitUntil: "networkidle" });
      assert.equal(await page.getByRole("heading", { level: 1 }).textContent(), label);
      assert.equal(await page.getByRole("navigation").locator("[aria-current=page]").textContent(), label);
    }
    const sidebar = await page.getByRole("complementary").boundingBox();
    const main = await page.getByRole("main").boundingBox();
    assert.ok(sidebar && main && sidebar.x === 0 && main.x >= sidebar.width, "stylesheet must place the sidebar left of the work area");

    // Hydration: this modal form only works when client JavaScript is running.
    await page.goto(`${publicUrl}/endpoint`);
    await page.getByRole("button", { name: "Create key" }).first().click();
    const keyDialog = page.getByRole("dialog");
    await keyDialog.getByLabel("Key name").fill(`round-${round}`);
    await keyDialog.getByRole("button", { name: "Create key" }).click();
    const secret = await page.getByTestId("new-key").textContent();
    assert.match(secret ?? "", /^tr_/);
    await page.reload();
    await page.getByRole("cell", { name: `round-${round}`, exact: true }).waitFor();
    assert.equal(await page.getByTestId("new-key").count(), 0);
    assert.equal((await page.content()).includes(secret!), false);

    const shots = process.env.TING_TEST_SCREENSHOTS;
    if (shots) await page.screenshot({ path: `${shots}/keys-${round}.png` });

    await page.goto(`${publicUrl}/endpoint`);
    assert.equal(await page.getByTestId("api-base").textContent(), `${publicUrl}/v1`);
    assert.equal(await page.getByTestId("anthropic-base").count(), 0);

    await page.goto(`${publicUrl}/management`);
    await page.getByRole("heading", { name: "Client base URL", exact: true }).waitFor();
    assert.equal(await page.getByTestId("api-base").textContent(), `${publicUrl}/v1`);
    assert.equal(await page.getByText("Anthropic base URL").count(), 0);

    await page.getByRole("button", { name: "Sign out" }).click();
    await page.waitForURL(`${publicUrl}/login`);

    assert.ok(requests.some((url) => url.startsWith(`${publicUrl}/_next/static/`) && url.endsWith(".js")));
    assert.ok(requests.some((url) => url.startsWith(`${publicUrl}/_next/static/`) && url.endsWith(".css")));
    assert.deepEqual(requests.filter((url) => !url.startsWith(`${publicUrl}/`) && !url.startsWith("data:")), []);
    assert.deepEqual(problems, []);
    assert.deepEqual(proxy.strayRequests, []);
    assert.equal(buildId(), initialBuildId);
    console.log(`mount=${nextMount || "/"} build=${initialBuildId} requests=${requests.length}`);
    await page.context().close();
  }
});

test("official SDKs and streaming work with a managed key on the same server", async () => {
  const setting = new PublicUrlSetting(ting.db);
  const { secret } = new ApiKeys(ting.db).create("sdk");
  const providers = new Providers(ting.db, new SecretStore(ting.db, join(ting.dataDir, "provider.key")), new Set([upstream.origin]));
  const { id } = providers.create({ name: "sdk", format: "openai-chat", baseUrl: `${upstream.origin}/v1`, apiKey: "sk-synthetic" });
  providers.setModels(id, [{ upstreamModel: "real-model", alias: "public-model" }]);
  upstream.reply = sse([chatChunk({ role: "assistant", content: "Hel" }), chatChunk({ content: "lo" }), chatChunk({}, "stop"), data("[DONE]")]);
  for (mount of MOUNTS) {
    const publicUrl = proxy.origin + mount;
    setting.set(publicUrl);
    const openai = new OpenAI({ apiKey: secret, baseURL: `${publicUrl}/v1`, maxRetries: 0 });
    let text = "";
    for await (const chunk of await openai.chat.completions.create({ model: "public-model", stream: true, messages: [{ role: "user", content: "hi" }] })) {
      text += chunk.choices[0]?.delta.content ?? "";
    }
    assert.equal(text, "Hello");
    const anthropic = new Anthropic({ apiKey: secret, baseURL: publicUrl, maxRetries: 0 });
    assert.equal(await anthropic.messages.stream({ model: "public-model", max_tokens: 8, messages: [{ role: "user", content: "hi" }] }).finalText(), "Hello");
    const anthropicV1 = new Anthropic({ apiKey: secret, baseURL: `${publicUrl}/v1`, maxRetries: 0 });
    assert.equal(await anthropicV1.messages.stream({ model: "public-model", max_tokens: 8, messages: [{ role: "user", content: "hi" }] }).finalText(), "Hello");
    const listed = [];
    for await (const model of anthropicV1.models.list()) listed.push(model.id);
    assert.deepEqual(listed, ["public-model"]);

    const echo = await fetch(`${publicUrl}/fixture/echo?q=1`, { method: "PUT", body: "payload", headers: { "content-type": "text/plain" } });
    assert.deepEqual(await echo.json(), { method: "PUT", search: "?q=1", body: "payload", type: "text/plain" });

    const abortedBefore = state.aborted;
    const controller = new AbortController();
    const stream = await fetch(`${publicUrl}/fixture/slow-stream`, { signal: controller.signal });
    const { value } = await stream.body!.getReader().read();
    assert.equal(new TextDecoder().decode(value), "data: first\n\n");
    controller.abort();
    for (let i = 0; i < 100 && state.aborted === abortedBefore; i++) await delay(10);
    assert.equal(state.aborted, abortedBefore + 1);
  }
  assert.equal(buildId(), initialBuildId);
});

test("server-rendered pages receive the exact query under every mount", async () => {
  const setting = new PublicUrlSetting(ting.db);
  const { key } = new ApiKeys(ting.db).create("query-check");
  new ApiKeys(ting.db).revoke(key.id);
  for (mount of MOUNTS) {
    const publicUrl = proxy.origin + mount;
    setting.set(publicUrl);
    const client = new Client(publicUrl);
    await client.login();
    const current = async (path: string) => /aria-current="true"[^>]*>([^<]+)</.exec((await client.send("GET", path)).text)?.[1];
    assert.equal(await current("/endpoint"), "All");
    assert.equal(await current("/endpoint?status=revoked"), "Revoked");
    assert.equal(await current("/endpoint?other=%2Fx%26status%3Ddisabled&status=active"), "Active");
    assert.equal(await current("/endpoint?status=unknown"), "All");
    assert.equal(await current("/endpoint?status=active&status=revoked"), "All");
    // Names Next uses internally must not change which page is rendered.
    assert.match((await client.send("GET", "/usage?nxtPsection=logs&section=logs")).text, /<h1[^>]*>Usage</);

    const { page, problems } = await openPage();
    await page.goto(`${publicUrl}/login`);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL(`${publicUrl}/management`);
    await page.goto(`${publicUrl}/keys`);
    assert.equal(page.url(), `${publicUrl}/endpoint#api-keys`);
    await page.getByRole("link", { name: "Revoked", exact: true }).click();
    await page.waitForURL(`${publicUrl}/endpoint?status=revoked#api-keys`);
    await page.reload();
    await page.getByRole("cell", { name: "query-check", exact: true }).waitFor();
    assert.deepEqual([...new Set(await page.locator("tbody td:nth-child(3)").allTextContents())], ["revoked"]);
    assert.deepEqual(problems, []);
    await page.context().close();
  }
  assert.deepEqual(proxy.strayRequests, []);
  assert.equal(buildId(), initialBuildId);
});

test("a LAN browser sets up, signs in and creates a key over plain HTTP", async () => {
  const fresh = await startTing({ renderer, bootstrapped: false, peerAddress: "192.0.2.10" });
  // Neither address is loopback for the browser, so it treats the pages as insecure, as on a real LAN.
  const lan = await chromium.launch({ ...launchOptions(), args: ["--host-resolver-rules=MAP 192.0.2.1 127.0.0.1, MAP router.test 127.0.0.1"] });
  try {
    const page = await lan.newPage();
    const problems: string[] = [];
    page.on("pageerror", (error) => problems.push(error.message));
    await page.goto(`http://192.0.2.1:${fresh.port}/setup`);
    assert.equal(await page.evaluate(() => window.isSecureContext), false);
    await page.getByLabel("First login password").fill(INITIAL_PASSWORD);
    await page.getByLabel("New password (at least 12 characters)").fill(PASSWORD);
    await page.getByRole("button", { name: "Set admin password" }).click();
    await page.getByLabel("Admin password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    const publicUrl = `http://router.test:${fresh.port}/tools/ting`;
    await page.getByLabel("Public base URL").fill(publicUrl);
    await page.getByRole("button", { name: "Save public URL" }).click();
    await page.locator("#entry").click();
    await page.waitForURL(`${publicUrl}/login`);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL(`${publicUrl}/management`);
    const cookies = (await page.context().cookies(publicUrl)).map(({ name, path, secure }) => ({ name, path, secure }));
    assert.deepEqual(cookies, [{ name: "ting_session", path: "/tools/ting", secure: false }]);
    await page.goto(`${publicUrl}/keys`);
    await page.getByRole("button", { name: "Create key" }).first().click();
    const keyDialog = page.getByRole("dialog");
    await keyDialog.getByLabel("Key name").fill("lan");
    await keyDialog.getByRole("button", { name: "Create key" }).click();
    assert.match((await page.getByTestId("new-key").textContent()) ?? "", /^tr_/);
    assert.deepEqual(problems, []);
  } finally {
    await lan.close();
    await fresh.stop();
  }
});

test("a page at an address that is not accepted says so and has no form", async () => {
  mount = "";
  new PublicUrlSetting(ting.db).set(null);
  const other = await chromium.launch({ ...launchOptions(), args: ["--host-resolver-rules=MAP ting.test 127.0.0.1"] });
  try {
    const page = await other.newPage();
    await page.goto(`http://ting.test:${ting.port}/login`);
    await page.getByRole("heading", { name: "Sign-in is not available here" }).waitFor();
    assert.equal(await page.locator("input").count(), 0);
    await page.goto(`http://ting.test:${ting.port}/setup`);
    await page.getByText("Sign-in and setup are not available at this address").waitFor();
    assert.equal(await page.locator("input").count(), 0);
  } finally {
    await other.close();
  }
});

test("behind a TLS proxy the browser keeps a Secure cookie scoped to the mount", async () => {
  mount = "/ting";
  const dir = tempDir();
  const files = { key: join(dir.path, "key.pem"), cert: join(dir.path, "cert.pem") };
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-keyout", files.key, "-out", files.cert], { stdio: "ignore" });
  // To the main listener, without any header from the proxy.
  const tlsProxy = await startProxy(() => ting.origin, () => mount, { key: readFileSync(files.key, "utf8"), cert: readFileSync(files.cert, "utf8") }, {});
  const publicUrl = tlsProxy.origin + mount;
  new PublicUrlSetting(ting.db).set(publicUrl);
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await context.newPage();
    await page.goto(`${publicUrl}/keys`);
    assert.equal(page.url(), `${publicUrl}/login`);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL(`${publicUrl}/management`);
    const cookies = await context.cookies();
    assert.deepEqual(cookies.map(({ name, path, secure }) => ({ name, path, secure })), [{ name: "__Secure-ting_session", path: "/ting", secure: true }]);
    assert.deepEqual(tlsProxy.strayRequests, []);
  } finally {
    await context.close();
    await tlsProxy.close();
    dir.remove();
  }
});

test("the password can be changed in the browser and pages are never cached", async () => {
  mount = "/ting";
  const publicUrl = proxy.origin + mount;
  new PublicUrlSetting(ting.db).set(publicUrl);
  const { page, problems } = await openPage();
  const response = await page.goto(`${publicUrl}/login`);
  assert.match(response!.headers()["cache-control"] ?? "", /no-store/);
  assert.match(response!.headers()["content-security-policy"] ?? "", /nonce-/);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${publicUrl}/management`);
  await page.goto(`${publicUrl}/settings`);
  await page.getByLabel("Current password").fill(PASSWORD);
  await page.getByLabel("New password").fill("synthetic-password-2");
  await page.getByRole("button", { name: "Change password" }).click();
  await page.getByText("Password changed").waitFor();
  await page.reload();
  assert.equal(page.url(), `${publicUrl}/settings`);
  await page.getByLabel("Public base URL").fill(`${proxy.origin}/tools/ting`);
  await page.getByRole("button", { name: "Save public URL" }).click();
  const entry = page.getByRole("link", { name: `${proxy.origin}/tools/ting/` });
  await entry.waitFor();
  mount = "/tools/ting";
  await entry.click();
  await page.waitForURL(`${proxy.origin}/tools/ting/login`);
  assert.deepEqual(problems, []);
  await page.context().close();
});

test("the login page bootstraps and the key table disables, enables and revokes", async () => {
  const fresh = await startTing({ renderer, bootstrapped: false });
  const { page, problems } = await openPage();
  try {
    await page.goto(`${fresh.origin}/keys`);
    await page.getByLabel("First login password").fill(INITIAL_PASSWORD);
    await page.getByLabel("New password (at least 12 characters)").fill(PASSWORD);
    await page.getByRole("button", { name: "Set admin password" }).click();
    await page.getByRole("button", { name: "Sign in" }).waitFor();
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL(`${fresh.origin}/management`);

    const { secret } = new ApiKeys(fresh.db).create("desk");
    const works = () => new ApiKeys(fresh.db).authenticate(secret) !== null;
    await page.goto(`${fresh.origin}/keys`);
    await page.getByRole("button", { name: "Disable desk" }).click();
    await page.getByRole("button", { name: "Enable desk" }).waitFor();
    assert.equal(works(), false);
    await page.getByRole("button", { name: "Enable desk" }).click();
    await page.getByRole("button", { name: "Disable desk" }).waitFor();
    assert.equal(works(), true);
    page.on("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: "Revoke desk" }).click();
    await page.getByRole("cell", { name: "revoked", exact: true }).waitFor();
    assert.equal(works(), false);
    assert.deepEqual(problems, []);
  } finally {
    await page.context().close();
    await fresh.stop();
  }
});

test("theme toggle switches between system, light, and dark without passive storage writes", async () => {
  mount = "";
  new PublicUrlSetting(ting.db).set(null);
  const { page, problems } = await openPage();
  try {
    await page.goto(`${ting.origin}/login`);
    assert.equal(await page.evaluate(() => localStorage.length), 0, "passive load must not write localStorage");
    await page.getByLabel("Password").fill("synthetic-password-2");
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL(`${ting.origin}/management`);
    assert.equal(await page.evaluate(() => localStorage.length), 0, "console load must not write localStorage");

    await page.getByRole("button", { name: "Dark theme" }).click();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark");
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), "rgb(9, 11, 14)");
    await page.reload({ waitUntil: "networkidle" });
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark");
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), "rgb(9, 11, 14)");

    await page.getByRole("button", { name: "Light theme" }).click();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "light");
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), "rgb(255, 255, 255)");

    await page.getByRole("button", { name: "System theme" }).click();
    assert.equal(await page.evaluate(() => localStorage.length), 0);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), undefined);
    assert.deepEqual(problems, []);
  } finally {
    await page.context().close();
  }
});

test("mobile viewport collapses sidebar into drawer and prevents horizontal overflow", async () => {
  mount = "";
  new PublicUrlSetting(ting.db).set(null);
  const context = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const page = await context.newPage();
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") problems.push(`console: ${message.text()}`);
  });
  page.on("response", (response) => {
    if (response.status() >= 400) problems.push(`${response.status()} ${response.url()}`);
  });
  try {
    await page.goto(`${ting.origin}/login`);
    await page.getByLabel("Password").fill("synthetic-password-2");
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL(`${ting.origin}/management`);

    assert.equal(await page.getByRole("complementary").isVisible(), false, "sidebar must start collapsed on mobile");
    const main = await page.getByRole("main").boundingBox();
    assert.ok(main && main.x === 0 && main.width === 375, "main content must fill the mobile viewport");

    await page.getByRole("button", { name: "Open navigation menu" }).click();
    assert.equal(await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Overview" }).isVisible(), true);
    await page.getByRole("button", { name: "Close navigation menu" }).click();
    assert.equal(await page.getByRole("complementary").isVisible(), false);

    for (const path of ["/management", "/endpoint", "/providers", "/providers?vendor=codex", "/combos", "/usage", "/pricing", "/logs", "/settings"]) {
      await page.goto(`${ting.origin}${path}`, { waitUntil: "networkidle" });
      const dims = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
      assert.ok(dims.scroll <= dims.inner, `horizontal overflow on mobile ${path}: ${dims.scroll} > ${dims.inner}`);
    }
    assert.deepEqual(problems, []);
  } finally {
    await context.close();
  }
});
