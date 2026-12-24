import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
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
import { listenLoopback, startProxy, type ProxyFixture } from "../support/proxy.ts";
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
  await page.getByLabel("Bootstrap token").fill(ting.auth.issueBootstrapToken());
  await page.getByLabel("Initial password").fill(INITIAL_PASSWORD);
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
    await page.waitForURL(`${publicUrl}/`);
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

    // Hydration: this form only works when client JavaScript is running.
    await page.goto(`${publicUrl}/keys`);
    await page.getByLabel("Key name").fill(`round-${round}`);
    await page.getByRole("button", { name: "Create key" }).click();
    const secret = await page.getByTestId("new-key").textContent();
    assert.match(secret ?? "", /^tr_/);
    await page.reload();
    await page.getByRole("cell", { name: `round-${round}`, exact: true }).waitFor();
    assert.equal(await page.getByTestId("new-key").count(), 0);
    assert.equal((await page.content()).includes(secret!), false);

    const shots = process.env.TING_TEST_SCREENSHOTS;
    if (shots) await page.screenshot({ path: `${shots}/keys-${round}.png` });

    await page.goto(`${publicUrl}/endpoint`);
    assert.equal(await page.getByTestId("openai-base").textContent(), `${publicUrl}/v1`);
    assert.equal(await page.getByTestId("anthropic-base").textContent(), publicUrl);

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
    assert.equal(await current("/keys"), "All");
    assert.equal(await current("/keys?status=revoked"), "Revoked");
    assert.equal(await current("/keys?other=%2Fx%26status%3Ddisabled&status=active"), "Active");
    assert.equal(await current("/keys?status=unknown"), "All");
    assert.equal(await current("/keys?status=active&status=revoked"), "All");
    // Names Next uses internally must not change which page is rendered.
    assert.match((await client.send("GET", "/usage?nxtPsection=logs&section=logs")).text, /<h1[^>]*>Usage</);

    const { page, problems } = await openPage();
    await page.goto(`${publicUrl}/login`);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL(`${publicUrl}/`);
    await page.goto(`${publicUrl}/keys`);
    await page.getByRole("link", { name: "Revoked", exact: true }).click();
    await page.waitForURL(`${publicUrl}/keys?status=revoked`);
    await page.reload();
    await page.getByRole("cell", { name: "query-check", exact: true }).waitFor();
    assert.deepEqual([...new Set(await page.locator("tbody td:nth-child(3)").allTextContents())], ["revoked"]);
    assert.deepEqual(problems, []);
    await page.context().close();
  }
  assert.deepEqual(proxy.strayRequests, []);
  assert.equal(buildId(), initialBuildId);
});

test("credentials are never sent from an unencrypted remote page", async () => {
  mount = "";
  new PublicUrlSetting(ting.db).set(null);
  const upstream = new URL(ting.origin);
  let forwarded: Record<string, string> = {};
  // A plaintext proxy that rewrites Host, like nginx does by default.
  const plain = await listenLoopback(http.createServer((req, res) => {
    const options = { method: req.method ?? "GET", headers: { ...req.headers, host: upstream.host, ...forwarded } };
    req.pipe(http.request(ting.origin + req.url, options, (incoming) => {
      res.writeHead(incoming.statusCode ?? 502, incoming.headers);
      incoming.pipe(res);
    }));
  }));
  const remoteView = await chromium.launch({ ...launchOptions(), args: ["--host-resolver-rules=MAP ting.test 127.0.0.1"] });
  try {
    const page = await remoteView.newPage();
    const posts: string[] = [];
    page.on("request", (request) => void (request.method() === "POST" && posts.push(request.url())));
    const address = `http://ting.test:${new URL(plain.origin).port}`;
    await page.goto(`${address}/login`);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByText("This connection is not encrypted.").waitFor();
    await page.goto(`${address}/setup`);
    await page.getByText("This connection is not encrypted.").waitFor();
    assert.equal(await page.getByLabel("Admin password").isVisible(), false);

    // Any forwarding header is enough for the server itself to withhold the forms.
    forwarded = { "x-forwarded-for": "192.0.2.10" };
    await page.goto(`${address}/login`);
    await page.getByRole("heading", { name: "Secure connection required" }).waitFor();
    assert.equal(await page.locator("input").count(), 0);
    await page.goto(`${address}/setup`);
    await page.getByText("Sign-in and setup are disabled").waitFor();
    assert.equal(await page.locator("input").count(), 0);
    assert.deepEqual(posts, []);
  } finally {
    await remoteView.close();
    await plain.close();
  }
});

test("behind a TLS proxy the browser keeps a Secure cookie scoped to the mount", async () => {
  mount = "/ting";
  const dir = tempDir();
  const files = { key: join(dir.path, "key.pem"), cert: join(dir.path, "cert.pem") };
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-keyout", files.key, "-out", files.cert], { stdio: "ignore" });
  const tlsProxy = await startProxy(() => ting.tlsOrigin, () => mount, { key: readFileSync(files.key, "utf8"), cert: readFileSync(files.cert, "utf8") });
  const publicUrl = tlsProxy.origin + mount;
  new PublicUrlSetting(ting.db).set(publicUrl);
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await context.newPage();
    await page.goto(`${publicUrl}/keys`);
    assert.equal(page.url(), `${publicUrl}/login`);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL(`${publicUrl}/`);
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
  await page.waitForURL(`${publicUrl}/`);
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
    await page.getByLabel("Bootstrap token").fill(fresh.auth.issueBootstrapToken());
    await page.getByLabel("Initial password").fill(INITIAL_PASSWORD);
    await page.getByLabel("New password (at least 12 characters)").fill(PASSWORD);
    await page.getByRole("button", { name: "Set admin password" }).click();
    await page.getByRole("button", { name: "Sign in" }).waitFor();
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL(`${fresh.origin}/`);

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
