// Provider features on the real server/main.ts process and in a real browser.
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { chromium, type Browser, type Page } from "playwright-core";
import { INITIAL_PASSWORD } from "../../server/admin-auth.ts";
import { launchOptions } from "../support/browser.ts";
import { createCertificate, startConnectProxy, startSocksProxy, trust } from "../support/egress-fixtures.ts";
import { TOOL_ANSWER } from "../support/fake-upstream.ts";
import { PROTOCOLS, PROVIDER_KEY, providerBase } from "../support/inference.ts";
import { listenLoopback, startProxy, type Listening, type ProxyFixture } from "../support/proxy.ts";
import { tempDir } from "../support/temp.ts";
import { Client, freePort, PASSWORD } from "../support/ting.ts";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../..", import.meta.url));
const HEADER_VALUE = "synthetic-header-value";
const MOUNTS = ["", "/ting", "/tools/ting"];
const certificate = createCertificate("origin.example", "127.0.0.1");
const requests: { url: string; headers: http.IncomingHttpHeaders; body: any }[] = [];
const dir = tempDir();
let untrust: () => void;
let env: NodeJS.ProcessEnv;
let origin: string;
let port: number;
let tlsPort: number;
let upstream: Listening;
let publicProxy: ProxyFixture;
let mount = "";
let child: ChildProcess | undefined;
let output = "";
let browser: Browser;
let secret: string;
let connections = 0;

/** Answers every provider format like the real service would, over TLS. */
function provider(req: http.IncomingMessage, res: http.ServerResponse): void {
  let text = "";
  req.setEncoding("utf8").on("data", (chunk) => (text += chunk)).on("end", () => {
    const body = text ? JSON.parse(text) : null;
    requests.push({ url: req.url!, headers: req.headers, body });
    const path = req.url!.split("?")[0]!;
    const send = (value: unknown, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (path.endsWith("/models")) return void send({ object: "list", data: [{ id: "real-model" }, { id: "second-model" }, { id: "third-model" }] });
    const format = path.endsWith("/chat/completions") ? "openai-chat" : path.endsWith("/responses") ? "openai-responses" : path.endsWith("/messages") ? "anthropic-messages" : null;
    if (!format) return void send({ ok: true });
    if (body.model !== "real-model") return void send({ error: { message: "no such model" } }, 404);
    if (!body.stream) return void send(TOOL_ANSWER[format].body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of TOOL_ANSWER[format].events) res.write(event);
    res.end();
  });
}

const cli = async (...args: string[]) => (await run(process.execPath, ["server/cli.ts", ...args], { cwd: root, env })).stdout.trim();

async function start(): Promise<void> {
  child = spawn(process.execPath, ["server/main.ts"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout!.on("data", (chunk) => (output += chunk));
  child.stderr!.on("data", (chunk) => (output += chunk));
  for (let i = 0; i < 200; i++) {
    assert.equal(child.exitCode, null, output);
    if (await fetch(`${origin}/setup`).then((response) => response.ok, () => false)) return;
    await delay(50);
  }
  assert.fail(`server did not start: ${output}`);
}

async function stop(): Promise<void> {
  if (!child || child.exitCode !== null) return;
  const exit = once(child, "exit");
  child.kill("SIGTERM");
  assert.deepEqual(await exit, [0, null]);
}

async function signedIn(): Promise<Client> {
  const client = new Client(origin + mount);
  assert.equal((await client.login()).status, 200);
  return client;
}

/** Loopback public URLs let the browser use plain HTTP, as an SSH tunnel would. */
async function use(nextMount: string): Promise<void> {
  mount = nextMount;
  await cli("set-public-url", origin + mount);
}

async function openPage(path: string): Promise<{ page: Page; problems: string[] }> {
  const page = await (await browser.newContext()).newPage();
  page.setDefaultTimeout(10_000);
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => void (["error", "warning"].includes(message.type()) && problems.push(message.text())));
  page.on("request", (request) => void (!request.url().startsWith(`${origin + mount}/`) && !request.url().startsWith("data:") && problems.push(`outside the mount: ${request.url()}`)));
  await page.goto(`${origin + mount}/login`);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${origin + mount}/management`);
  await page.goto(`${origin + mount}${path}`);
  return { page, problems };
}

before(async () => {
  const server = https.createServer(certificate, provider);
  server.on("connection", () => (connections += 1));
  upstream = await listenLoopback(server, { scheme: "https" });
  const ca = join(dir.path, "ca.pem");
  writeFileSync(ca, certificate.cert);
  port = await freePort();
  tlsPort = await freePort();
  origin = `http://127.0.0.1:${port}`;
  env = {
    PATH: process.env.PATH, NODE_ENV: "production", TING_HOST: "127.0.0.1", TING_PORT: String(port), TING_TLS_PROXY_PORT: String(tlsPort), TING_DATA_DIR: dir.path,
    TING_PRIVATE_UPSTREAMS: upstream.origin, NODE_EXTRA_CA_CERTS: ca,
  };
  untrust = trust(certificate);
  publicProxy = await startProxy(() => `http://127.0.0.1:${tlsPort}`, () => mount, certificate);
  browser = await chromium.launch(launchOptions());
  await start();
  const input = { initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD };
  assert.equal((await new Client(origin).send("POST", "/api/bootstrap", input)).status, 200);
  secret = (await (await signedIn()).send("POST", "/api/keys", { name: "sdk" })).json.secret;
});

after(async () => {
  await browser?.close();
  await stop();
  await publicProxy?.close();
  await upstream?.close();
  untrust?.();
  dir.remove();
});

test("in the browser: add, discover, select all, rename, test, edit, disable and delete, under every mount", async () => {
  for (const nextMount of MOUNTS) {
    await use(nextMount);
    const { page, problems } = await openPage("/providers");
    await page.getByRole("button", { name: "Add OpenAI Compatible" }).click();
    await page.getByLabel("Name", { exact: true }).fill("Browser provider");
    await page.getByLabel("API format").selectOption("openai-chat");
    await page.getByLabel("API URL").fill(`${upstream.origin}/v1`);
    await page.getByLabel("API Key").fill(PROVIDER_KEY);
    await page.getByRole("button", { name: "Save" }).click();
    await page.waitForURL(/\/providers\?id=/);
    await page.getByRole("heading", { name: "Browser provider" }).waitFor();
    assert.equal((await page.content()).includes(PROVIDER_KEY), false);

    // Import immediately stores discovered models.
    await page.getByRole("button", { name: "Import from /models" }).click();
    await page.getByText("3 found, 3 added.").waitFor();
    await page.getByRole("button", { name: "Delete third-model" }).click();
    await page.getByRole("button", { name: "Delete third-model" }).waitFor({ state: "detached" });

    // Manual add stores immediately without a Save models button.
    await page.getByLabel("Model ID").fill("manual-model");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByText("Added manual-model.").waitFor();
    assert.equal(await page.getByRole("button", { name: "Save models" }).count(), 0);

    // Direct inline test (no confirmation dialog).
    await page.getByRole("button", { name: "Test real-model" }).click();
    await page.getByTestId("model-test").getByText(/Test passed for real-model.*status 200/).waitFor();
    await page.getByRole("button", { name: "Test manual-model" }).click();
    await page.getByTestId("model-test").getByText(/Test failed for manual-model: no such model/).waitFor();

    // Multi-connection controls: add a second API key, toggle Round Robin, run Test One-by-One.
    await page.getByRole("button", { name: "Add API Key" }).click();
    const connDialog = page.getByRole("dialog");
    await connDialog.getByLabel("Connection name").fill("backup-key");
    await connDialog.getByLabel("API key").fill("sk-synthetic-backup");
    await connDialog.getByRole("button", { name: "Add API Key" }).click();
    await connDialog.waitFor({ state: "detached" });
    assert.equal(await page.getByTestId("provider-connection").count(), 2);
    await page.getByRole("switch", { name: "Round Robin" }).click();
    await page.getByRole("button", { name: "Test One-by-One" }).click();
    await page.getByTestId("connection-test").first().waitFor();
    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: "Delete backup-key" }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="provider-connection"]').length === 1);

    // Collapsible Custom Headers card.
    await page.getByRole("button", { name: "Custom Headers" }).click();
    await page.getByRole("button", { name: "Add header" }).click();
    await page.getByLabel("Name", { exact: true }).fill("X-Team");
    await page.getByRole("combobox", { name: "Mode" }).selectOption("override");
    await page.getByLabel("Value", { exact: true }).fill(HEADER_VALUE);
    await page.getByRole("button", { name: "Save headers" }).click();
    const effective = page.getByTestId("effective-headers");
    await effective.getByRole("row", { name: "x-team (hidden) your setting" }).waitFor();
    await effective.getByRole("row", { name: "authorization (hidden) ting-router" }).waitFor();
    await page.getByLabel("Name", { exact: true }).waitFor();
    assert.equal(await page.getByLabel("Value", { exact: true }).inputValue(), "");

    const shots = process.env.TING_TEST_SCREENSHOTS;
    if (shots) await page.screenshot({ path: `${shots}/provider${nextMount.replaceAll("/", "-") || "-root"}.png`, fullPage: true });

    // Edit modal: a new host needs every credential again, and all of it is one request.
    const stored = async () => (await (await signedIn()).send("GET", "/api/providers")).json.providers[0];
    const patches: any[] = [];
    page.on("request", (request) => void (request.method() === "PATCH" && patches.push(request.postDataJSON())));
    const original = await stored();
    await page.getByRole("button", { name: "Edit", exact: true }).first().click();
    const editDialog = page.getByRole("dialog");
    await editDialog.getByLabel("Base URL").fill("https://other.example/v1");
    await editDialog.getByText("Credentials for https://other.example").waitFor();
    const newKey = editDialog.getByLabel("API key for default");
    const newHeader = editDialog.getByLabel("New value for header x-team");
    assert.deepEqual([await newKey.inputValue(), await newHeader.inputValue()], ["", ""]);
    await newKey.fill("typed-for-other");
    await editDialog.getByLabel("Base URL").fill("https://third.example/v1");
    assert.equal(await newKey.inputValue(), "", "a value entered for one host is not offered to the next");
    // Nothing is sent while a value is neither entered nor removed.
    await editDialog.getByRole("button", { name: "Change host and save" }).click();
    assert.equal(await newKey.evaluate((input: HTMLInputElement) => input.validity.valueMissing), true);
    assert.equal(patches.length, 0);
    await editDialog.getByLabel("Provider name").fill("Moved provider");
    await newKey.fill("bad key");
    await newHeader.fill("green");
    await editDialog.getByRole("button", { name: "Change host and save" }).click();
    await editDialog.getByText("Enter the API key as printable").waitFor();
    assert.deepEqual(await stored(), original, "a refused change stores nothing");
    if (shots) await page.screenshot({ path: `${shots}/host-change${nextMount.replaceAll("/", "-") || "-root"}.png`, fullPage: true });
    await newKey.fill("new-host-key");
    await editDialog.getByLabel("Remove header x-team").and(editDialog.getByRole("checkbox")).check();
    await editDialog.getByRole("button", { name: "Change host and save" }).click();
    await editDialog.waitFor({ state: "detached" });
    assert.equal(patches.length, 2);
    assert.deepEqual(patches[1], {
      name: "Moved provider",
      format: "openai-chat",
      baseUrl: "https://third.example/v1",
      enabled: true,
      thinkingCompat: false,
      connections: [{ id: original.connections[0].id, apiKey: "new-host-key" }],
      headers: [],
    });
    const moved = await stored();
    assert.deepEqual([moved.name, moved.baseUrl, moved.hasApiKey, moved.headers, moved.models], ["Moved provider", "https://third.example/v1", true, [], original.models]);
    assert.equal((await page.content()).includes("new-host-key"), false);

    // Rename back and disable via Edit modal.
    await page.getByRole("button", { name: "Edit", exact: true }).first().click();
    await editDialog.getByLabel("Provider name").fill("Browser provider");
    await editDialog.getByRole("switch", { name: "Provider enabled" }).click();
    await editDialog.getByRole("button", { name: "Save changes" }).click();
    await editDialog.waitFor({ state: "detached" });
    await page.getByRole("heading", { name: "Browser provider" }).waitFor();
    await page.getByText("disabled", { exact: true }).first().waitFor();
    await page.getByRole("link", { name: "Combo Models", exact: true }).click();
    await page.getByRole("row", { name: "real-model Browser provider real-model no" }).waitFor();
    await page.getByRole("link", { name: "Browser provider" }).first().click();
    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: "Delete", exact: true }).first().click();
    await page.waitForURL(`${origin + mount}/providers`);
    await page.getByText("No custom providers yet.").waitFor();
    // The refused key is answered with 422, which Chrome logs.
    assert.deepEqual(problems.filter((problem) => !/status of 422/.test(problem)), []);
    await page.context().close();
  }
});

test("in the browser: each new OpenAI-compatible provider starts with the Responses API, and Chat Completions stays a choice", async () => {
  await use("");
  const { page, problems } = await openPage("/providers");
  const posts: { path: string; format: string }[] = [];
  page.on("request", (request) => void (request.method() === "POST" && posts.push({ path: new URL(request.url()).pathname, format: request.postDataJSON().format })));
  const opener = page.getByRole("button", { name: "Add OpenAI Compatible" });
  const dialog = page.getByRole("dialog");
  const format = dialog.getByLabel("API format");
  const thinking = dialog.getByRole("switch", { name: "Thinking history compatibility" });
  const hint = dialog.getByText("Responses API is recommended for new integrations and supports more features. Chat Completions API has fewer features but offers broader compatibility with older OpenAI-compatible endpoints.", { exact: true });
  const options = () => format.locator("option").evaluateAll((all) => all.map((option) => [(option as HTMLOptionElement).value, option.textContent]));
  const assertHint = async () => {
    assert.equal(await hint.isVisible(), true);
    assert.equal(await format.getAttribute("aria-describedby"), await hint.getAttribute("id"));
    const [control, text] = [(await format.boundingBox())!, (await hint.boundingBox())!];
    const gap = text.y - (control.y + control.height);
    assert.ok(gap >= 0 && gap <= 8, `the hint is directly below the format, at ${gap}`);
  };

  await opener.click();
  assert.equal(await format.inputValue(), "openai-responses", "the default format of a new provider");
  assert.deepEqual(await options(), [["openai-responses", "Responses API"], ["openai-chat", "Chat Completions API (Old)"]]);
  await assertHint();
  assert.equal(await thinking.count(), 0);

  // An explicit choice is what is tested, and it does not outlive the dialog.
  await format.selectOption({ label: "Chat Completions API (Old)" });
  await thinking.waitFor();
  await assertHint();
  await dialog.getByLabel("API URL").fill(`${upstream.origin}/v1`);
  await dialog.getByRole("button", { name: "Test" }).click();
  await dialog.getByTestId("draft-test").getByText(/Status 200/).waitFor();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.waitFor({ state: "detached" });

  await opener.click();
  assert.equal(await format.inputValue(), "openai-responses", "the default of the next opening");
  await dialog.getByLabel("Name", { exact: true }).fill("Untouched format");
  await dialog.getByLabel("API URL").fill(`${upstream.origin}/v1`);
  await dialog.getByRole("button", { name: "Save" }).click();
  await page.waitForURL(/\/providers\?id=/);
  await page.getByRole("heading", { name: "Untouched format" }).waitFor();
  assert.deepEqual(posts, [{ path: "/api/providers/test", format: "openai-chat" }, { path: "/api/providers", format: "openai-responses" }]);
  const { providers } = (await (await signedIn()).send("GET", "/api/providers")).json;
  assert.deepEqual(providers.map((item: any) => [item.name, item.format, item.thinkingCompat]), [["Untouched format", "openai-responses", false]]);

  // The editor of a saved provider keeps its own order and labels.
  await page.getByRole("button", { name: "Edit", exact: true }).first().click();
  assert.equal(await format.inputValue(), "openai-responses");
  assert.deepEqual(await options(), [["openai-chat", "OpenAI Chat Completions"], ["openai-responses", "OpenAI Responses"], ["anthropic-messages", "Anthropic Messages"]]);
  assert.deepEqual([await hint.count(), await format.getAttribute("aria-describedby")], [0, null]);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.waitFor({ state: "detached" });

  page.once("dialog", (prompt) => void prompt.accept());
  await page.getByRole("button", { name: "Delete", exact: true }).first().click();
  await page.waitForURL(`${origin}/providers`);
  assert.deepEqual(problems, []);
  await page.context().close();
});

test("in the browser: DeepSeek OpenAI Chat auto-enables thinking compatibility and persists edits", async () => {
  await use("");
  const { page, problems } = await openPage("/providers");
  await page.getByRole("button", { name: "Add OpenAI Compatible" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name", { exact: true }).fill("Relay");
  await dialog.getByLabel("API format").selectOption("openai-chat");
  const toggle = dialog.getByRole("switch", { name: "Thinking history compatibility" });
  assert.equal(await toggle.getAttribute("aria-checked"), "false");
  await dialog.getByLabel("API URL").fill("https://api.deepseek.com/v1");
  assert.equal(await toggle.getAttribute("aria-checked"), "true");
  await dialog.getByRole("button", { name: "Save" }).click();
  await page.waitForURL(/\/providers\?id=/);
  await page.getByText("Thinking compat", { exact: true }).waitFor();

  await page.getByRole("button", { name: "Edit", exact: true }).first().click();
  const editDialog = page.getByRole("dialog");
  const editToggle = editDialog.getByRole("switch", { name: "Thinking history compatibility" });
  assert.equal(await editToggle.getAttribute("aria-checked"), "true");
  await editToggle.click();
  await editDialog.getByRole("button", { name: "Save changes" }).click();
  await editDialog.waitFor({ state: "detached" });
  assert.equal(await page.getByText("Thinking compat", { exact: true }).count(), 0);

  // Switching format away and back without touching the switch must preserve the saved off value.
  await page.getByRole("button", { name: "Edit", exact: true }).first().click();
  const reopenDialog = page.getByRole("dialog");
  await reopenDialog.getByLabel("API format").selectOption("openai-responses");
  await reopenDialog.getByLabel("API format").selectOption("openai-chat");
  assert.equal(await reopenDialog.getByRole("switch", { name: "Thinking history compatibility" }).getAttribute("aria-checked"), "false");
  await reopenDialog.getByRole("button", { name: "Cancel" }).click();
  await reopenDialog.waitFor({ state: "detached" });

  page.once("dialog", (prompt) => void prompt.accept());
  await page.getByRole("button", { name: "Delete", exact: true }).first().click();
  await page.waitForURL(`${origin}/providers`);
  assert.deepEqual(problems, []);
  await page.context().close();
});

test("real SDKs work against the production handlers over HTTPS, at the root and under prefixes", async () => {
  await use("");
  const admin = await signedIn();
  for (const format of PROTOCOLS) {
    const input = { name: format, format, baseUrl: providerBase(upstream.origin, format), apiKey: PROVIDER_KEY, headers: [{ name: "x-team", mode: "default", value: HEADER_VALUE }] };
    const { id } = (await admin.send("POST", "/api/providers", input)).json.provider;
    await admin.send("PUT", `/api/providers/${id}/models`, { models: [{ upstreamModel: "real-model", alias: `via-${format}` }] });
  }
  const messages = [{ role: "user" as const, content: "hi" }];
  for (mount of [...MOUNTS, ""]) {
    const base = publicProxy.origin + mount;
    await cli("set-public-url", base);
    const openai = new OpenAI({ apiKey: secret, baseURL: `${base}/v1`, maxRetries: 0 });
    for (const anthropic of [
      new Anthropic({ apiKey: secret, baseURL: base, maxRetries: 0 }),
      new Anthropic({ apiKey: null, authToken: null, defaultHeaders: { "x-api-key": secret }, baseURL: base, maxRetries: 0 }),
    ]) {
      assert.equal((await anthropic.models.list()).data.length, 3);
      for (const format of PROTOCOLS) {
        const model = `via-${format}`;
        const { content } = await anthropic.messages.stream({ model, max_tokens: 9, messages }).finalMessage();
        assert.deepEqual(content.map((block) => (block.type === "tool_use" ? block.input : block.type === "text" && block.text)), ["Looking up.", { city: "Rome" }]);
        assert.equal((await anthropic.messages.create({ model, max_tokens: 9, messages })).stop_reason, "tool_use");
      }
    }
    assert.equal((await openai.models.list()).data.length, 3);
    for (const format of PROTOCOLS) {
      const model = `via-${format}`;
      const completion = await openai.chat.completions.stream({ model, messages }).finalChatCompletion();
      assert.equal(completion.choices[0]!.message.content, "Looking up.");
      assert.equal((await openai.chat.completions.create({ model, messages })).choices[0]!.finish_reason, "tool_calls");
      assert.equal((await openai.responses.stream({ model, input: "hi" }).finalResponse()).output_text, "Looking up.");
      assert.equal((await openai.responses.create({ model, input: "hi" })).output_text, "Looking up.");
    }
    await assert.rejects(new OpenAI({ apiKey: "tr_wrong", baseURL: `${base}/v1`, maxRetries: 0 }).models.list(), OpenAI.AuthenticationError);
  }
  assert.deepEqual(publicProxy.strayRequests, []);
  assert.ok(requests.slice(-10).every(({ headers }) => headers["user-agent"] === "ting-router" && headers["x-team"] === HEADER_VALUE));
});

test("in the browser: proxy settings are tested, used, and fail closed", async () => {
  await use("/ting");
  const credential = { username: "synthetic-user", password: "synthetic-pass" };
  const named = upstream.origin.replace("127.0.0.1", "origin.example");
  for (const createProxy of [() => startSocksProxy({ credential }), () => startConnectProxy(certificate, { credential })]) {
    const proxy = await createProxy();
    let proxyClosed = false;
    let page: Page | undefined;
    try {
      const opened = await openPage("/settings");
      page = opened.page;
      const { problems } = opened;
      await page.getByLabel("Send provider traffic through a proxy").check();
      await page.getByLabel("Proxy address").fill(proxy.url);
      await page.getByLabel("Proxy user name").fill(credential.username);
      await page.getByLabel("Proxy password").fill(credential.password);
      await page.getByLabel("Test URL").fill(named);
      await page.getByRole("button", { name: "Save proxy settings" }).click();
      await page.getByText("Saved.").waitFor();
      assert.equal(await page.getByLabel("Proxy password").inputValue(), "");
      assert.equal((await page.content()).includes(credential.password), false);
      await page.getByRole("button", { name: "Test saved settings" }).click();
      await page.getByTestId("egress-test").getByText(/through the proxy: status 200, \d+ ms/).waitFor();
      assert.equal(proxy.targets.at(-1), new URL(named).host);
      const probe = requests.at(-1)!.headers;
      assert.deepEqual([probe.authorization, probe["x-api-key"], probe["x-team"], probe.cookie], [undefined, undefined, undefined, undefined]);

      const openai = new OpenAI({ apiKey: secret, baseURL: `${origin}/ting/v1`, maxRetries: 0 });
      const stream = () => openai.chat.completions.stream({ model: "via-anthropic-messages", messages: [{ role: "user", content: "hi" }] }).finalChatCompletion();
      const used = proxy.connections;
      assert.equal((await stream()).choices[0]!.message.content, "Looking up.");
      assert.ok(proxy.connections > used, "inference uses the proxy");

      await proxy.close();
      proxyClosed = true;
      const direct = connections;
      await page.getByRole("button", { name: "Test saved settings" }).click();
      await page.getByTestId("egress-test").getByText(/Failed after \d+ ms \(through the proxy\)/).waitFor();
      await assert.rejects(stream(), OpenAI.InternalServerError);
      assert.equal(connections, direct, "no direct connection after a proxy failure");

      if (process.env.TING_TEST_SCREENSHOTS) await page.screenshot({ path: `${process.env.TING_TEST_SCREENSHOTS}/egress.png`, fullPage: true });
      await page.getByLabel("Send provider traffic through a proxy").uncheck();
      await page.getByLabel("Remove the stored proxy credential").check();
      await page.getByRole("button", { name: "Save proxy settings" }).click();
      await page.getByText("Saved.").waitFor();
      assert.equal((await stream()).choices[0]!.message.content, "Looking up.");
      assert.deepEqual(problems, []);
    } finally {
      await page?.context().close();
      if (!proxyClosed) await proxy.close();
    }
  }
});

test("providers survive a restart; backups need the separate key; a lost key is recoverable", async () => {
  await use("");
  const openai = new OpenAI({ apiKey: secret, baseURL: `${origin}/v1`, maxRetries: 0 });
  const ask = () => openai.chat.completions.create({ model: "via-openai-chat", messages: [{ role: "user", content: "hi" }] });
  await stop();
  await start();
  assert.equal((await ask()).model, "via-openai-chat");

  const keyFile = join(dir.path, "provider.key");
  assert.equal(statSync(keyFile).mode & 0o777, 0o600);
  const backup = join(dir.path, "providers-backup.db");
  await cli("backup", backup);
  for (const file of [backup, join(dir.path, "ting.db"), join(dir.path, "ting.db-wal")]) {
    const content = readFileSync(file);
    for (const value of [PROVIDER_KEY, HEADER_VALUE, "synthetic-pass"]) assert.equal(content.includes(value), false, `${file} contains plaintext`);
  }

  renameSync(keyFile, `${keyFile}.away`);
  await assert.rejects(ask(), OpenAI.InternalServerError);
  const restored = await run(process.execPath, ["server/cli.ts", "restore", backup, "--accept-credential-rollback"], { cwd: root, env });
  assert.match(restored.stderr, /cannot be decrypted.*missing/);
  await assert.rejects(ask(), OpenAI.InternalServerError);
  renameSync(`${keyFile}.away`, keyFile);
  assert.equal((await ask()).model, "via-openai-chat", "putting the key back needs no restart");

  // This proxy would also accept connections without the credential.
  const proxy = await startSocksProxy();
  try {
    const setProxy = async (input: object) => (await (await signedIn()).send("PUT", "/api/egress", { enabled: true, proxyUrl: proxy.url, testUrl: "https://www.google.com", ...input })).json;
    assert.equal((await setProxy({ credential: { username: "synthetic-user", password: "synthetic-pass" } })).hasCredential, true);
    assert.equal((await ask()).model, "via-openai-chat");
    const again = await run(process.execPath, ["server/cli.ts", "restore", backup, "--accept-credential-rollback"], { cwd: root, env });
    assert.match(again.stdout, /now go out directly/);
    assert.match(again.stderr, /Before the restore they went out through the proxy socks5:.*Check it/);
    assert.equal((await setProxy({ credential: { username: "synthetic-user", password: "synthetic-pass" } })).hasCredential, true);
    assert.equal((await ask()).model, "via-openai-chat");

    renameSync(keyFile, `${keyFile}.lost`);
    await assert.rejects(cli("discard-provider-secrets"), /Usage/);
    await assert.rejects(cli("discard-provider-secrets", "--yes"), /Usage/);
    assert.match(await cli("discard-provider-secrets", "--accept-secret-loss"), /3 providers were disabled.*All provider requests are blocked/s);
    await assert.rejects(ask(), OpenAI.NotFoundError);
    const admin = await signedIn();
    const { providers } = (await admin.send("GET", "/api/providers")).json;
    const { id } = providers.find((provider: any) => provider.format === "openai-chat");
    assert.equal((await admin.send("PATCH", `/api/providers/${id}`, { apiKey: PROVIDER_KEY, enabled: true })).status, 200);
    const used = [proxy.connections, connections];
    await assert.rejects(ask(), OpenAI.InternalServerError);
    await stop();
    await start();
    await assert.rejects(ask(), OpenAI.InternalServerError);
    assert.deepEqual([proxy.connections, connections], used, "neither the proxy without its credential nor a direct connection is used");

    const { page, problems } = await openPage("/settings");
    try {
      await page.getByText("The stored proxy credential was discarded. All provider requests are blocked").waitFor();
      await page.getByRole("button", { name: "Save proxy settings" }).click();
      await page.getByText("The credential of the proxy was discarded, so").waitFor();
      await page.getByLabel("This proxy needs no credential").check();
      await page.getByRole("button", { name: "Save proxy settings" }).click();
      await page.getByText("Saved.").waitFor();
      assert.equal(await page.getByText("All provider requests are blocked").count(), 0);
      assert.deepEqual(problems.filter((problem) => !/status of 422/.test(problem)), []);
    } finally {
      await page.context().close();
    }
    assert.equal((await ask()).model, "via-openai-chat");
    assert.ok(proxy.connections > used[0]!);
    await setProxy({ enabled: false });
  } finally {
    await proxy.close();
  }
});

test("the process never printed a credential", () => {
  for (const value of [PROVIDER_KEY, HEADER_VALUE, "synthetic-pass", secret, PASSWORD]) assert.equal(output.includes(value), false);
});
