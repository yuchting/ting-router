// Usage, prices, detail logs and the console log: the real server/main.ts process behind a TLS proxy that keeps
// the prefix, the official SDKs as clients, and a real browser. One build serves every mount.
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { chromium, type Browser, type Page } from "playwright-core";
import { INITIAL_PASSWORD } from "../../server/admin-auth.ts";
import { describeEvent } from "../../server/history/events.ts";
import { HistoryStore } from "../../server/history/store.ts";
import { launchOptions } from "../support/browser.ts";
import { createCertificate, trust } from "../support/egress-fixtures.ts";
import { json, sse, startUpstream, TOOL_ANSWER, type FakeUpstream } from "../support/fake-upstream.ts";
import { startProxy, type ProxyFixture } from "../support/proxy.ts";
import { tempDir } from "../support/temp.ts";
import { Client, freePort, PASSWORD } from "../support/ting.ts";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../..", import.meta.url));
const buildId = () => readFileSync(join(root, ".next", "BUILD_ID"), "utf8");
const initialBuildId = buildId();
const certificate = createCertificate("127.0.0.1");
const dir = tempDir();
/** Apart from the main database, as on a volume of its own. */
const historyDir = join(dir.path, "history-volume");
const historyFile = join(historyDir, "history.db");
let env: NodeJS.ProcessEnv;
let origin: string;
let mount = "/ting";
let proxy: ProxyFixture;
let untrust: () => void;
let child: ChildProcess | undefined;
let output = "";
let browser: Browser;
let upstream: FakeUpstream;
let secret: string;
const base = () => proxy.origin + mount;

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
  const client = new Client(base());
  assert.equal((await client.login()).status, 200);
  return client;
}

async function openPage(path: string): Promise<{ page: Page; problems: string[] }> {
  const page = await (await browser.newContext({ ignoreHTTPSErrors: true })).newPage();
  page.setDefaultTimeout(10_000);
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => void (["error", "warning"].includes(message.type()) && problems.push(message.text())));
  page.on("request", (request) => void (!request.url().startsWith(`${base()}/`) && !request.url().startsWith("data:") && problems.push(`outside the mount: ${request.url()}`)));
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto(`${base()}/login`);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${base()}/management`);
  await page.goto(base() + path);
  return { page, problems };
}

const shot = async (page: Page, name: string) => {
  const shots = process.env.TING_TEST_SCREENSHOTS;
  if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true });
};

const total = async (admin: Client) => (await admin.send("GET", "/api/usage")).json.totals.requests as number;
const untilTotal = async (admin: Client, count: number) => {
  for (let i = 0; i < 200 && (await total(admin)) < count; i++) await delay(20);
  assert.equal(await total(admin), count);
};
const messages = [{ role: "user" as const, content: "private question" }];

before(async () => {
  upstream = await startUpstream();
  untrust = trust(certificate);
  const [port, tlsPort] = [await freePort(), await freePort()];
  origin = `http://127.0.0.1:${port}`;
  env = { PATH: process.env.PATH, NODE_ENV: "production", TING_HOST: "127.0.0.1", TING_PORT: String(port), TING_TLS_PROXY_PORT: String(tlsPort), TING_DATA_DIR: dir.path, TING_HISTORY_DIR: historyDir, TING_PRIVATE_UPSTREAMS: upstream.origin };
  proxy = await startProxy(() => `http://127.0.0.1:${tlsPort}`, () => mount, certificate);
  await cli("set-public-url", base());
  browser = await chromium.launch(launchOptions());
  await start();
  assert.equal((await new Client(origin + mount).send("POST", "/api/bootstrap", { initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD })).status, 200);
  const admin = await signedIn();
  for (const [name, format, path] of [["chat", "openai-chat", "/chat/v1"], ["claude", "anthropic-messages", "/claude"]] as const) {
    const { id } = (await admin.send("POST", "/api/providers", { name, format, baseUrl: upstream.origin + path, apiKey: `sk-synthetic-${name}` })).json.provider;
    await admin.send("PUT", `/api/providers/${id}/models`, { models: [{ upstreamModel: "real-model", alias: `via-${name}` }] });
  }
  const { models } = (await admin.send("GET", "/api/combos")).json;
  await admin.send("POST", "/api/combos", { alias: "best", candidates: models.map(({ id }: any) => id) });
  secret = (await admin.send("POST", "/api/keys", { name: "sdk" })).json.secret;
  upstream.reply = (res, request) => {
    const format = request.url.startsWith("/chat/") ? "openai-chat" : "anthropic-messages";
    if (request.body.messages.some(({ content }: any) => content === "fail") && format === "openai-chat") return res.writeHead(503).end();
    return (request.body.stream ? sse(TOOL_ANSWER[format].events) : json(TOOL_ANSWER[format].body))(res, request);
  };
});

after(async () => {
  await browser?.close();
  await stop();
  await proxy?.close();
  await upstream?.close();
  untrust?.();
  dir.remove();
});

test("in the browser: a price is added, edited as a new version, filtered, and later costs use it while earlier ones stay", async () => {
  const openai = new OpenAI({ apiKey: secret, baseURL: `${base()}/v1`, maxRetries: 0 });
  const { page, problems } = await openPage("/pricing");
  await page.getByText("No prices yet.").waitFor();
  await page.getByRole("button", { name: "Add price" }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox", { name: "Provider", exact: true }).selectOption({ label: "chat" });
  await dialog.getByLabel("Model name at the provider").fill("real-model");
  await dialog.getByLabel("Input, not cached").fill("1");
  await dialog.getByLabel("Cache read").fill("0");
  await dialog.getByLabel("Output, including reasoning").fill("1e3");
  await dialog.getByRole("button", { name: "Add price" }).click();
  await dialog.getByText("enter USD per million tokens").waitFor();
  await dialog.getByLabel("Output, including reasoning").fill("10");
  await dialog.getByRole("button", { name: "Add price" }).click();
  await page.waitForURL(/\/pricing\?id=/);
  await page.getByTestId("versions").getByRole("row").nth(1).getByText("$10", { exact: true }).waitFor();
  assert.equal(await page.getByTestId("versions").getByText("$0", { exact: true }).count(), 1, "zero is a price");
  assert.equal(await page.getByTestId("versions").getByText("unknown", { exact: true }).count(), 4, "and nothing is unknown");
  await openai.chat.completions.create({ model: "via-chat", messages });
  const admin = await signedIn();
  await untilTotal(admin, 1);

  await page.getByLabel("Output, including reasoning").fill("20");
  await page.getByRole("button", { name: "Save as a new version" }).click();
  await page.getByTestId("versions").getByText("$20", { exact: true }).waitFor();
  assert.equal(await page.getByTestId("versions").getByRole("row").count(), 3);
  await shot(page, "pricing");
  await openai.chat.completions.create({ model: "via-chat", messages });
  await untilTotal(admin, 2);
  const { requests } = (await admin.send("GET", "/api/usage/requests")).json;
  assert.deepEqual(requests.map(({ cost }: any) => cost), [{ usd: "0.000155", state: "complete" }, { usd: "0.000085", state: "complete" }]);
  await page.goto(`${base()}/pricing?model=other`);
  await page.getByText("No price matches.").waitFor();
  assert.deepEqual(problems.filter((problem) => !/status of 422/.test(problem)), []);
  await page.context().close();
});

test("in the browser: usage of the official SDKs, native, translated, streamed and with a fallback, can be filtered and opened", async () => {
  const admin = await signedIn();
  const openai = new OpenAI({ apiKey: secret, baseURL: `${base()}/v1`, maxRetries: 0 });
  const anthropic = new Anthropic({ apiKey: secret, baseURL: base(), maxRetries: 0 });
  for (const model of ["via-chat", "via-claude"]) {
    await openai.chat.completions.stream({ model, messages, stream_options: { include_usage: true } }).finalChatCompletion();
    await openai.responses.stream({ model, input: "hi" }).finalResponse();
    await openai.responses.create({ model, input: "hi" });
    await anthropic.messages.stream({ model, max_tokens: 9, messages }).finalMessage();
    await anthropic.messages.create({ model, max_tokens: 9, messages });
  }
  await openai.chat.completions.create({ model: "best", messages: [{ role: "user", content: "fail" }] });
  await assert.rejects(new OpenAI({ apiKey: "tr_wrong", baseURL: `${base()}/v1`, maxRetries: 0 }).chat.completions.create({ model: "best", messages }), OpenAI.AuthenticationError);
  await untilTotal(admin, 14);
  const { totals, outcomes } = (await admin.send("GET", "/api/usage")).json;
  assert.deepEqual([totals.attempts, totals.tokens.input, totals.tokens.output, outcomes], [14, { known: "260", unknownAttempts: 1 }, { known: "91", unknownAttempts: 1 }, { completed: 13, denied: 1 }]);

  const { page, problems } = await openPage("/usage");
  const figures = page.getByTestId("totals");
  await figures.waitFor();
  assert.match((await figures.textContent())!, /Requests14Attempts at providers14Input tokens, total260, unknown for 1 of 14/);
  await page.getByText("Unknown counts and prices are never treated as zero.").waitFor();
  assert.ok((await page.locator("svg rect").first().boundingBox())!.height > 0);
  await shot(page, "usage");
  await page.getByRole("combobox", { name: "Provider", exact: true }).selectOption({ label: "claude" });
  await page.getByLabel("Period").selectOption({ label: "Last 7 days" });
  await page.getByRole("button", { name: "Apply" }).click();
  await page.waitForURL(/\/usage\?range=7d&key=&provider=[\w-]+&alias=&model=&outcome=$/);
  await figures.waitFor();
  assert.match((await figures.textContent())!, /^Requests6Attempts at providers6/);
  await page.getByRole("link", { name: "Reset" }).click();
  await page.getByLabel("Outcome").selectOption("denied");
  await page.getByRole("button", { name: "Apply" }).click();
  await page.getByText("denied (invalid_api_key)").waitFor();
  await page.goto(`${base()}/usage?alias=best`);
  await page.getByRole("row", { name: /best real-model \(claude\) completed 2 20, 1 attempts not fully known/ }).getByRole("link").click();
  await page.getByRole("heading", { name: "Attempt 1" }).waitFor();
  await page.getByText("failed (provider_server_error, status 503)").waitFor();
  await page.getByText("not reported by the provider").waitFor();
  await page.getByRole("heading", { name: "Attempt 2" }).waitFor();
  await page.getByText("No detail was collected.").waitFor();
  // The same request, seen from one of its two providers.
  const { requests } = (await admin.send("GET", "/api/usage/requests?alias=best")).json;
  const { attempts } = (await admin.send("GET", `/api/usage/requests/${requests[0].traceId}`)).json;
  const failed = `alias=best&provider=${attempts[0].providerId}`;
  const part = (await admin.send("GET", `/api/usage/requests?${failed}`)).json;
  const report = (await admin.send("GET", `/api/usage?${failed}`)).json;
  assert.deepEqual([part.scope, report.scope, part.requests[0].attempts, part.requests[0].matching, part.requests[0].input, part.requests[0].cost.state, report.totals.tokens.input], ["matching", "matching", 2, 1, null, "unknown", { known: "0", unknownAttempts: 1 }]);
  await page.goto(`${base()}/usage?${failed}`);
  await page.getByRole("row", { name: /best .* completed .*1 of 2 unknown unknown unknown/ }).waitFor();
  await page.getByText("Requests are counted if at least one of their attempts matches the filter.").waitFor();
  await page.getByText("Values", { exact: true }).click();
  // The only period: nothing known, so no amount.
  await page.getByRole("row", { name: / 1 0 unknown unknown unknown$/ }).waitFor();
  await page.goto(`${base()}/usage?alias=best`);
  await page.getByText("Values", { exact: true }).click();
  await page.getByRole("row", { name: / 1 0 20, unknown for 1 of 2 7, unknown for 1 of 2 unknown$/ }).waitFor();
  await shot(page, "usage-periods");
  await shot(page, "usage-request");
  assert.deepEqual(problems, []);
  await page.context().close();
});

test("in the browser: detail logs are off, explain themselves, and show redacted content once turned on; they survive a restart", async () => {
  const admin = await signedIn();
  const count = await total(admin);
  const { page, problems } = await openPage("/settings");
  const toggle = page.getByLabel("Record details of each request");
  await toggle.waitFor();
  assert.equal(await toggle.isChecked(), false);
  assert.deepEqual(await page.getByLabel("Keep details for").locator("option").allTextContents(), ["7 days", "30 days", "180 days", "No limit in time"]);
  assert.equal(await page.getByLabel("Keep details for").inputValue(), "7");
  await page.getByText("Nothing can recognize every secret or private text").waitFor();
  await toggle.check();
  await page.getByLabel("Keep details for").selectOption({ label: "30 days" });
  await page.getByRole("button", { name: "Save log settings" }).click();
  await page.getByText("Saved.", { exact: true }).waitFor();
  await shot(page, "settings-logs");
  const openai = new OpenAI({ apiKey: secret, baseURL: `${base()}/v1`, maxRetries: 0 });
  await openai.chat.completions.create({ model: "best", messages: [{ role: "user", content: `My key is ${secret}` }] });
  await untilTotal(admin, count + 1);
  const traceId = (await admin.send("GET", "/api/usage/requests")).json.requests[0].traceId as string;
  await stop();
  await start();
  await page.goto(`${base()}/usage?request=${traceId}`);
  const detail = page.getByTestId("detail");
  await detail.waitFor();
  assert.match((await detail.textContent())!, /My key is \[redacted\].*Looking up\./s);
  assert.equal((await page.content()).includes(secret), false);
  await page.getByText("The remaining text can still be private.").waitFor();
  await shot(page, "usage-detail");
  await page.goto(`${base()}/settings`);
  assert.equal(await toggle.isChecked(), true);
  await toggle.uncheck();
  await page.getByLabel("Keep details for").selectOption({ label: "7 days" });
  await page.getByRole("button", { name: "Save log settings" }).click();
  await page.getByText("Saved.", { exact: true }).waitFor();
  await page.goto(`${base()}/usage?request=${traceId}`);
  await detail.waitFor();
  assert.deepEqual(problems, []);
  await page.context().close();
});

test("in the browser: the console log shows the newest 200 entries, loads older ones, and new ones neither repeat nor move the reader", async () => {
  const store = new HistoryStore(historyFile);
  // Groups of entries with the same time, larger than what separates two pages.
  for (let i = 0; i < 500; i++) store.log(describeEvent("request.denied", 1_700_000_000_000 + Math.floor(i / 60), { code: `old-${i}`, status: 401 }));
  store.close();
  const { page, problems } = await openPage("/logs?level=warn");
  const box = page.getByTestId("console");
  const rows = box.locator("[data-id]");
  await rows.first().waitFor();
  assert.equal(await rows.count(), 200);
  const atEnd = () => box.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight < 5);
  assert.equal(await atEnd(), true, "the newest entries are visible first");
  await shot(page, "console");

  // Scrolling to the top loads the next page, and the entry that was there stays in place.
  const first = await rows.first().getAttribute("data-id");
  await box.evaluate((element) => void (element.scrollTop = 0));
  await page.getByText("400 entries are loaded.").waitFor();
  const offset = await box.evaluate((element, id) => element.querySelector(`[data-id="${id}"]`)!.getBoundingClientRect().top - element.getBoundingClientRect().top, first);
  assert.ok(offset > -40 && offset < 60, `the reader moved by ${offset}`);

  // New entries arrive while the reader is in the middle.
  await box.evaluate((element) => void (element.scrollTop = 1_000));
  const place = () => box.evaluate((element) => element.scrollTop);
  const before = await place();
  const failing = new OpenAI({ apiKey: "tr_wrong", baseURL: `${base()}/v1`, maxRetries: 0 });
  for (let i = 0; i < 3; i++) await assert.rejects(failing.chat.completions.create({ model: "best", messages }));
  await page.getByText("403 entries are loaded.").waitFor();
  assert.equal(await place(), before);

  // The button does the same with a keyboard.
  await page.getByRole("button", { name: "Load older entries" }).press("Enter");
  await page.getByText(/^All 5\d\d entries are loaded\.$/).waitFor();
  assert.equal(await page.getByRole("button", { name: "Load older entries" }).isDisabled(), true);
  const ids = await rows.evaluateAll((elements) => elements.map((element) => Number(element.getAttribute("data-id"))));
  assert.equal(new Set(ids).size, ids.length);
  const texts = (await rows.allTextContents()).flatMap((text) => /old-(\d+)/.exec(text)?.[1] ?? []).map(Number);
  assert.deepEqual(texts, Array.from({ length: 500 }, (_, index) => index), "every entry once and in order");

  // Who is at the end follows new entries.
  await box.evaluate((element) => void (element.scrollTop = element.scrollHeight));
  await assert.rejects(failing.chat.completions.create({ model: "best", messages }));
  await page.getByText(`All ${ids.length + 1} entries are loaded.`).waitFor();
  assert.equal(await atEnd(), true);
  await rows.last().getByRole("link", { name: "request" }).click();
  await page.getByText("not authenticated").waitFor();
  assert.deepEqual(problems, []);
  await page.context().close();
});

test("one build shows the new pages under every mount, and usage survives a restore of the configuration", async () => {
  const admin = await signedIn();
  const backup = join(dir.path, "backup.db");
  assert.match(await cli("backup", backup), /Usage and logs are not included/);
  const usage = join(dir.path, "usage.db");
  await cli("backup-usage", usage);
  const count = await total(admin);
  await cli("restore", backup, "--accept-credential-rollback");
  assert.match(await cli("restore-usage", usage), /^0 requests added/);
  assert.equal(await total(await signedIn()), count);
  assert.deepEqual([existsSync(historyFile), existsSync(join(dir.path, "history.db"))], [true, false], "server and commands use the separate directory");
  assert.doesNotMatch(readFileSync(usage).toString("latin1"), /private question|My key/);
  await assert.rejects(cli("restore-usage", backup), /not a ting-router history file/);
  for (mount of ["", "/tools/ting", "/ting"]) {
    await cli("set-public-url", base());
    const { page, problems } = await openPage("/usage");
    await page.getByTestId("totals").waitFor();
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "System pricing" }).click();
    await page.getByRole("link", { name: "real-model" }).click();
    await page.getByTestId("versions").waitFor();
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Console log" }).click();
    await page.getByTestId("console").locator("[data-id]").first().waitFor();
    await page.getByRole("link", { name: "warn", exact: true }).click();
    await page.waitForURL(`${base()}/logs?level=warn`);
    assert.deepEqual([problems, proxy.strayRequests], [[], []]);
    await page.context().close();
  }
  assert.equal(buildId(), initialBuildId);
  assert.doesNotMatch(output, /sk-synthetic|tr_|private question/);
});

test("in the browser: usage explains skipped modifiers and degraded compression", async (t) => {
  const admin = await signedIn();
  const count = await total(admin);
  const settings = (await admin.send("GET", "/api/history")).json.settings;
  assert.equal(settings.detailEnabled, false);
  t.after(async () => { await admin.send("PUT", "/api/history", settings); });
  const { profile } = (await admin.send("POST", "/api/modifiers", {
    name: "Compression",
    rules: [{ type: "headroom-compress", version: 1, options: { allowFailOpenOnSidecarError: true } }],
  })).json;
  const { models } = (await admin.send("GET", "/api/combos")).json;
  const alias = "compression-fixture";
  assert.equal((await admin.send("POST", "/api/combos", { alias, candidates: models.map(({ id }: { id: string }) => id), profileId: profile.id })).status, 201);

  const openai = new OpenAI({ apiKey: secret, baseURL: `${base()}/v1`, maxRetries: 0 });
  await openai.chat.completions.create({ model: alias, messages });
  await untilTotal(admin, count + 1);
  await openai.chat.completions.create({ model: alias, messages }, { headers: { "X-Ting-Session-Id": "usage-no-tools" } });
  await untilTotal(admin, count + 2);
  assert.equal((await admin.send("PUT", "/api/history", { ...settings, detailEnabled: true })).status, 200);
  // No sidecar is installed. Eligible tool output should be forwarded uncompressed with a degraded audit entry.
  await openai.chat.completions.create({
    model: alias,
    tools: [{ type: "function", function: { name: "ting-router_ting_router_retrieve_context" } }],
    messages: [
      ...messages,
      { role: "assistant", tool_calls: [{ id: "call_fixture", type: "function", function: { name: "read_logs", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_fixture", content: "synthetic log entry\n".repeat(40) },
    ],
  }, { headers: { "X-Ting-Session-Id": "usage-fixture" } });
  await untilTotal(admin, count + 3);
  const { requests: [degraded, noTools, skipped] } = (await admin.send("GET", `/api/usage/requests?alias=${alias}`)).json;
  assert.equal(skipped.modifierSkipReason, "no_session");
  assert.equal(skipped.modifierPipeline, "no_session");
  assert.equal(skipped.detail, "none");
  assert.equal(noTools.modifierSkipReason, "no_tools");
  assert.equal(noTools.modifierPipeline, "no_tools");
  assert.equal(noTools.detail, "none");
  assert.equal(degraded.modifierSkipReason, null);
  assert.equal(degraded.modifierPipeline, "applied");
  const audit = (await admin.send("GET", `/api/usage/requests/${degraded.traceId}`)).json.detail.modifier.rules[0];
  assert.deepEqual([audit.degraded, audit.degradedReason], [true, "sidecar_error"]);

  const { page, problems } = await openPage(`/usage?alias=${alias}`);
  t.after(() => page.context().close());
  const skipMarker = page.getByText("Modifier skipped", { exact: true });
  const skipReason = page.getByText(/X-Ting-Session-Id or use a recognized harness session/);
  const noToolsReason = page.getByText("No tools were declared in the request. Tool-less requests bypass the modifier pipeline.");
  const appliedMarker = page.getByText("Modifier applied", { exact: true });
  const appliedRevision = page.getByText(`revision 1 of ${profile.id}`);
  const row = (traceId: string) => page.getByRole("row").filter({ has: page.locator(`a[href="./usage?request=${traceId}"]`) });
  await row(skipped.traceId).getByText("Modifier skipped", { exact: true }).waitFor();
  await row(skipped.traceId).getByText(/X-Ting-Session-Id or use a recognized harness session/).waitFor();
  await row(noTools.traceId).getByText("Modifier skipped", { exact: true }).waitFor();
  await row(noTools.traceId).getByText("No tools were declared in the request. Tool-less requests bypass the modifier pipeline.").waitFor();
  await row(degraded.traceId).getByText("Modifier applied", { exact: true }).waitFor();
  assert.equal(await row(degraded.traceId).getByText("Modifier skipped", { exact: true }).count(), 0);
  await row(skipped.traceId).getByRole("link").click();
  await skipMarker.waitFor();
  await skipReason.waitFor();
  await page.getByText("No detail was collected.").waitFor();

  await page.goto(`${base()}/usage?request=${noTools.traceId}`);
  await skipMarker.waitFor();
  await noToolsReason.waitFor();
  await page.getByText("No detail was collected.").waitFor();

  await page.goto(`${base()}/usage?request=${degraded.traceId}`);
  await appliedMarker.waitFor();
  await appliedRevision.waitFor();
  const rules = page.locator("section").filter({ has: page.getByRole("heading", { name: "Modifier rules" }) });
  await rules.getByText("Compression degraded", { exact: true }).waitFor();
  await rules.getByText(/Headroom was unavailable or timed out/).waitFor();
  assert.equal(await skipMarker.count(), 0);
  assert.deepEqual(problems, []);
});
