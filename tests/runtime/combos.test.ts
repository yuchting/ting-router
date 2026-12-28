// Combos and context modifiers in a real browser and on the real server/main.ts process, with one build.
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import OpenAI from "openai";
import { chromium, type Browser, type Page } from "playwright-core";
import { INITIAL_PASSWORD } from "../../server/admin-auth.ts";
import { createNextRenderer } from "../../server/next-renderer.ts";
import { launchOptions } from "../support/browser.ts";
import { markRule } from "../support/combo.ts";
import { json, startUpstream, TOOL_ANSWER, type FakeUpstream } from "../support/fake-upstream.ts";
import { tempDir } from "../support/temp.ts";
import { Client, freePort, PASSWORD, startTing } from "../support/ting.ts";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../..", import.meta.url));
const buildId = () => readFileSync(join(root, ".next", "BUILD_ID"), "utf8");
const MOUNTS = ["", "/ting", "/tools/ting"];
const initialBuildId = buildId();
const dir = tempDir();
let env: NodeJS.ProcessEnv;
let origin: string;
let mount = "";
let child: ChildProcess | undefined;
let output = "";
let browser: Browser;
let upstream: FakeUpstream;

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

async function openPage(base: string, path: string): Promise<{ page: Page; problems: string[] }> {
  const page = await (await browser.newContext()).newPage();
  page.setDefaultTimeout(10_000);
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => void (["error", "warning"].includes(message.type()) && problems.push(message.text())));
  page.on("request", (request) => void (!request.url().startsWith(`${base}/`) && !request.url().startsWith("data:") && problems.push(`outside the mount: ${request.url()}`)));
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto(`${base}/login`);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${base}/management`);
  await page.goto(base + path);
  return { page, problems };
}

const shot = async (page: Page, name: string) => {
  const shots = process.env.TING_TEST_SCREENSHOTS;
  if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true });
};

before(async () => {
  upstream = await startUpstream();
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  env = { PATH: process.env.PATH, NODE_ENV: "production", TING_HOST: "127.0.0.1", TING_PORT: String(port), TING_DATA_DIR: dir.path, TING_PRIVATE_UPSTREAMS: upstream.origin };
  browser = await chromium.launch(launchOptions());
  await start();
  const input = { initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD };
  assert.equal((await new Client(origin).send("POST", "/api/bootstrap", input)).status, 200);
  const admin = await signedIn();
  for (const name of ["one", "two"]) {
    const { id } = (await admin.send("POST", "/api/providers", { name, format: "openai-chat", baseUrl: `${upstream.origin}/${name}/v1`, apiKey: `sk-synthetic-provider-${name}` })).json.provider;
    await admin.send("PUT", `/api/providers/${id}/models`, { models: [{ upstreamModel: "real", alias: `model-${name}` }] });
  }
});

after(async () => {
  await browser?.close();
  await stop();
  await upstream?.close();
  dir.remove();
});

test("in the browser: a profile and a Combo are created, ordered, edited, disabled and deleted, under every mount", async () => {
  for (mount of MOUNTS) {
    const base = origin + mount;
    await cli("set-public-url", base);
    const { page, problems } = await openPage(base, "/modifiers");
    await page.getByText("No rules are available in this release.").waitFor();
    await page.getByRole("button", { name: "Create profile" }).first().click();
    const profileDialog = page.getByRole("dialog");
    await profileDialog.getByLabel("Profile name").fill("Plain");
    await profileDialog.getByRole("button", { name: "Create profile" }).click();
    await page.waitForURL(/\/modifiers\?id=/);
    await page.getByTestId("revisions").getByText(/Revision 1, .*: no rules/).waitFor();
    assert.equal(await page.locator("textarea").count(), 0, "there is nothing to configure without rules");
    await page.getByLabel("Profile name").fill("Renamed");
    await page.getByRole("button", { name: "Save profile" }).click();
    await page.getByRole("heading", { name: "Renamed" }).waitFor();
    await shot(page, `modifier${mount.replaceAll("/", "-") || "-root"}`);

    await page.getByRole("navigation").getByRole("link", { name: "Combo Models" }).click();
    await page.getByText("No Combos yet.").waitFor();
    await page.getByRole("button", { name: "Create Combo" }).first().click();
    const comboDialog = page.getByRole("dialog");
    assert.equal(await comboDialog.getByRole("button", { name: "Create Combo" }).isDisabled(), true);
    await comboDialog.getByLabel("Public name").fill("model-one");
    for (const label of ["model-one (one)", "model-two (two)"]) {
      await comboDialog.getByLabel("Add a model").selectOption({ label });
      await comboDialog.getByRole("button", { name: "Add to the end" }).click();
    }
    const order = () => page.getByTestId("candidates").locator("code").allTextContents();
    assert.deepEqual(await order(), ["model-one", "model-two"]);
    await comboDialog.getByRole("button", { name: "Move model-two up" }).click();
    assert.deepEqual(await order(), ["model-two", "model-one"]);
    await comboDialog.getByLabel("Context modifier profile").selectOption({ label: "Renamed" });
    await comboDialog.getByRole("button", { name: "Create Combo" }).click();
    await comboDialog.getByText('The public name "model-one" is already in use.').waitFor();
    await comboDialog.getByLabel("Public name").fill("best");
    await comboDialog.getByRole("button", { name: "Create Combo" }).click();
    await page.waitForURL(/\/combos\?id=/);
    await page.getByRole("heading", { name: "best" }).waitFor();
    assert.deepEqual(await order(), ["model-two", "model-one"]);
    await page.getByRole("button", { name: "Move model-two down" }).click();
    const affinity = page.getByRole("switch", { name: "Prefer matching protocol" });
    assert.equal(await affinity.getAttribute("aria-checked"), "false");
    await affinity.click();
    assert.equal(await affinity.getAttribute("aria-checked"), "true");
    await page.getByRole("button", { name: "Save Combo" }).click();
    const stored = async () => (await (await signedIn()).send("GET", "/api/combos")).json.combos[0];
    for (let i = 0; i < 100 && ((await stored()).candidates[0].alias !== "model-one" || !(await stored()).preferMatchingProtocol); i++) await delay(20);
    await page.reload();
    await page.getByRole("heading", { name: "best" }).waitFor();
    assert.deepEqual(await order(), ["model-one", "model-two"]);
    assert.equal(await page.getByRole("switch", { name: "Prefer matching protocol" }).getAttribute("aria-checked"), "true");
    await shot(page, `combo${mount.replaceAll("/", "-") || "-root"}`);
    await page.getByRole("button", { name: "Disable Combo" }).click();
    await page.getByRole("button", { name: "Enable Combo" }).waitFor();
    await page.getByRole("link", { name: "All Combos" }).click();
    await page.getByRole("row", { name: "best model-one, model-two Renamed disabled Protocol affinity" }).waitFor();
    await page.getByRole("link", { name: "best" }).click();
    await page.getByRole("button", { name: "Delete Combo" }).click();
    await page.getByText("No Combos yet.").waitFor();

    await page.goto(`${base}/modifiers`);
    await page.getByRole("link", { name: "Renamed" }).click();
    await page.getByRole("button", { name: "Disable profile" }).click();
    await page.getByRole("button", { name: "Enable profile" }).waitFor();
    await page.getByRole("button", { name: "Archive profile" }).click();
    await page.getByText("No profiles yet.").waitFor();
    // The refused name is answered with 409, which Chrome logs.
    assert.deepEqual(problems.filter((problem) => !/status of 409/.test(problem)), []);
    assert.equal(buildId(), initialBuildId);
    await page.context().close();
  }
});

test("fallback, pinned sessions and keys survive restarts, upgrades of the address, and a backup", async () => {
  mount = "/ting";
  await cli("set-public-url", origin + mount);
  const admin = await signedIn();
  const { secret } = (await admin.send("POST", "/api/keys", { name: "client" })).json;
  const { models } = (await admin.send("GET", "/api/combos")).json;
  const profile = (await admin.send("POST", "/api/modifiers", { name: "P" })).json.profile;
  const combo = (await admin.send("POST", "/api/combos", { alias: "best", candidates: models.map((model: any) => model.id), profileId: profile.id })).json.combo;
  assert.equal((await admin.send("PATCH", `/api/modifiers/${profile.id}`, { rules: [{ type: "test-mark", version: 1, options: { text: "x" } }] })).json.error.code, "invalid_rules", "test rules are not in the product");
  upstream.reply = (res, request) => (request.url.startsWith("/one/") ? res.writeHead(503).end() : json(TOOL_ANSWER["openai-chat"].body)(res, request));
  const ask = async (session: string) => {
    const openai = new OpenAI({ apiKey: secret, baseURL: `${origin + mount}/v1`, maxRetries: 0, defaultHeaders: { "X-Ting-Session-Id": session } });
    return (await openai.chat.completions.create({ model: "best", messages: [{ role: "user", content: "hi" }] })).model;
  };
  const sessions = async () => (await (await signedIn()).send("GET", "/api/combos")).json.combos[0].sessions;
  assert.equal(await ask("s1"), "best");
  assert.deepEqual(upstream.requests.slice(-2).map(({ url }) => url), ["/one/v1/chat/completions", "/two/v1/chat/completions"]);
  await stop();
  await start();
  assert.equal(await ask("s1"), "best");
  assert.equal(await sessions(), 1);

  const backup = join(dir.path, "combo-backup.db");
  await cli("backup", backup);
  await ask("s2");
  assert.equal(await sessions(), 2);
  assert.equal((await (await signedIn()).send("DELETE", `/api/combos/${combo.id}`)).status, 200);
  await assert.rejects(ask("s1"), OpenAI.NotFoundError);
  await cli("restore", backup, "--accept-credential-rollback");
  mount = "/ting";
  assert.equal(await sessions(), 1);
  assert.equal(await ask("s1"), "best");
  assert.equal(await sessions(), 1, "the restored session is the same one");

  await assert.rejects(cli("forget-sessions", "30"), /Usage/);
  await assert.rejects(cli("forget-sessions", "0", "--accept-session-loss"), /Usage/);
  assert.match(await cli("forget-sessions", "30", "--accept-session-loss"), /^0 sessions deleted/);
  assert.equal(await sessions(), 1);
  assert.doesNotMatch(output, /sk-synthetic|tr_/);
});

test("in the browser: a Combo with a removed model can be renamed and gets another profile, and keeps working", async () => {
  mount = "/tools/ting";
  const base = origin + mount;
  await cli("set-public-url", base);
  const admin = await signedIn();
  const provider = (name: string) => admin.send("GET", "/api/providers").then(({ json }) => json.providers.find((entry: any) => entry.name === name).id as string);
  const models = async () => (await admin.send("GET", "/api/combos")).json.models as any[];
  const { secret } = (await admin.send("POST", "/api/keys", { name: "removed" })).json;
  await admin.send("POST", "/api/modifiers", { name: "Later" });
  const candidates = (await models()).map(({ id }) => id as string);
  const { id } = (await admin.send("POST", "/api/combos", { alias: "before", candidates })).json.combo;
  await admin.send("PUT", `/api/providers/${await provider("one")}/models`, { models: [] });
  const stored = async () => (await admin.send("GET", "/api/combos")).json.combos.find((entry: any) => entry.id === id);

  const { page, problems } = await openPage(base, `/combos?id=${id}`);
  const sent: any[] = [];
  page.on("request", (request) => void (request.method() === "PATCH" && sent.push(request.postDataJSON())));
  await page.getByText("removed, skipped").waitFor();
  await page.getByText("You can keep them while you change other settings.").waitFor();
  await page.getByLabel("Public name").fill("after");
  await page.getByLabel("Context modifier profile").selectOption({ label: "Later" });
  await page.getByRole("button", { name: "Save Combo" }).click();
  await page.getByRole("heading", { name: "after" }).waitFor();
  assert.deepEqual(sent.map((body) => Object.keys(body).sort()), [["alias", "profileId"]]);
  const saved = await stored();
  assert.deepEqual([saved.alias, saved.candidates.map(({ modelId }: any) => modelId), saved.candidates.map(({ state }: any) => state)], ["after", candidates, ["removed", "available"]]);
  assert.notEqual(saved.profileId, null);
  await shot(page, "combo-removed");

  upstream.requests.length = 0;
  upstream.reply = json(TOOL_ANSWER["openai-chat"].body);
  const openai = new OpenAI({ apiKey: secret, baseURL: `${base}/v1`, maxRetries: 0 });
  const ask = () => openai.chat.completions.create({ model: "after", messages: [{ role: "user", content: "hi" }] });
  await ask();
  assert.deepEqual(upstream.requests.map(({ url }) => url), ["/two/v1/chat/completions"], "the removed model is skipped");

  // A changed list must not contain it any more.
  await page.getByRole("button", { name: "Move model-two up" }).click();
  await page.getByText("Remove them to save the changed list.").waitFor();
  assert.equal(await page.getByRole("button", { name: "Save Combo" }).isDisabled(), true);
  assert.equal((await admin.send("PATCH", `/api/combos/${id}`, { candidates: candidates.toReversed() })).json.error.code, "unknown_candidate");
  await page.getByRole("button", { name: /^Remove removed model/ }).click();
  await page.getByRole("button", { name: "Save Combo" }).click();
  await page.getByText("Models that no longer exist").waitFor({ state: "detached" });
  for (let i = 0; i < 100 && (await stored()).candidates.length !== 1; i++) await delay(20);
  assert.deepEqual((await stored()).candidates.map(({ alias }: any) => alias), ["model-two"]);
  await ask();
  assert.deepEqual(problems, []);
  await page.context().close();
});

test("where a release has rules, the page edits them as revisions", async () => {
  // The same build and pages, in a test process that registers a rule.
  const renderer = await createNextRenderer();
  const ting = await startTing({ renderer, rules: [markRule] });
  try {
    const { page, problems } = await openPage(ting.origin, "/modifiers");
    await page.getByText("Adds a text to the messages. Only for tests.").waitFor();
    assert.equal(await page.getByText("No rules are available").count(), 0);
    await page.getByRole("button", { name: "Create profile" }).first().click();
    const profileDialog = page.getByRole("dialog");
    await profileDialog.getByLabel("Profile name").fill("Marked");
    await profileDialog.getByRole("button", { name: "Create profile" }).click();
    const rules = page.getByLabel("Rules, as a JSON list");
    await rules.fill("[");
    await page.getByRole("button", { name: "Save profile" }).click();
    await page.getByText("The rules are not valid JSON.").waitFor();
    await rules.fill('[{"type":"test-mark","version":1,"options":{"text":"x"}}]');
    await page.getByRole("button", { name: "Save profile" }).click();
    await page.getByTestId("revisions").getByText(/Revision 2, .*test-mark/).waitFor();
    await page.getByTestId("revisions").getByText(/Revision 1, .*no rules/).waitFor();
    assert.deepEqual(problems, []);
    await page.context().close();
  } finally {
    await ting.stop();
    await renderer.close();
  }
  assert.equal(buildId(), initialBuildId);
});
