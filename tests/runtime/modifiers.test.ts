// Prompt packs, version-aware rules, the context store and the advice for Combos in a real browser. The approved source is a
// local server behind a proxy fixture, the provider is a fake one, and the context store has synthetic entries only.
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import type http from "node:http";
import https from "node:https";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { chromium, type Browser, type Page } from "playwright-core";
import { contextStats, ContextStore } from "../../server/context-store.ts";
import { renderSystemInjection } from "../../server/modifier-injection.ts";
import { createNextRenderer } from "../../server/next-renderer.ts";
import { PromptPacks } from "../../server/prompt-packs.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { launchOptions } from "../support/browser.ts";
import { configIn } from "../support/context.ts";
import { createCertificate, startSocksProxy, trust, type TunnelProxy } from "../support/egress-fixtures.ts";
import { json, startUpstream, TOOL_ANSWER, type FakeUpstream } from "../support/fake-upstream.ts";
import { listenLoopback, type Listening } from "../support/proxy.ts";
import { Client, PASSWORD, startTing, type TestInstance } from "../support/ting.ts";

const HOST = "raw.githubusercontent.com";
const REF = "0123456789abcdef0123456789abcdef01234567";
const FETCHED = "Synthetic upgraded text.\n";
const PLAIN = "synthetic private thinking";
const shots = process.env.TING_TEST_SCREENSHOTS;
const buildId = () => readFileSync(new URL("../../.next/BUILD_ID", import.meta.url), "utf8");
const initialBuildId = buildId();

let renderer: Awaited<ReturnType<typeof createNextRenderer>>;
let browser: Browser;
let upstream: FakeUpstream;
let ting: TestInstance;
let admin: Client;
let source: Listening;
let proxy: TunnelProxy;
let untrust: () => void;
/** Paths that were asked for at the approved source. */
const fetched: string[] = [];

const useProxy = async (options: Parameters<typeof startSocksProxy>[0]) => {
  await proxy?.close();
  proxy = await startSocksProxy(options);
  assert.equal((await admin.send("PUT", "/api/egress", { enabled: true, proxyUrl: proxy.url, credential: null, testUrl: "https://www.google.com" })).status, 200);
};

before(async () => {
  const certificate = createCertificate(HOST);
  untrust = trust(certificate);
  source = await listenLoopback(https.createServer(certificate, (req: http.IncomingMessage, res: http.ServerResponse) => {
    fetched.push(req.url!);
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(FETCHED);
  }), { scheme: "https" });
  renderer = await createNextRenderer();
  upstream = await startUpstream();
  ting = await startTing({ renderer, privateUpstreams: new Set([upstream.origin]) });
  admin = new Client(ting.origin);
  await admin.login();
  browser = await chromium.launch(launchOptions());
});
after(async () => {
  await browser?.close();
  await ting?.stop();
  await renderer?.close();
  await upstream?.close();
  await proxy?.close();
  await source?.close();
  untrust?.();
});

/** Refusals that a test provokes are logged by the browser as failed requests, and only they are left out. */
async function openPage(path: string, { width = 1280, height = 800 } = {}): Promise<{ page: Page; problems: string[] }> {
  const page = await (await browser.newContext({ viewport: { width, height } })).newPage();
  page.setDefaultTimeout(10_000);
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => void (["error", "warning"].includes(message.type()) && !/status of (409|422|502|503)/.test(message.text()) && problems.push(message.text())));
  page.on("request", (request) => void (!request.url().startsWith(`${ting.origin}/`) && problems.push(`external request: ${request.url()}`)));
  await page.goto(`${ting.origin}/login`);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${ting.origin}/management`);
  await page.goto(ting.origin + path);
  return { page, problems };
}
const shot = async (page: Page, name: string) => void (shots && (await page.screenshot({ path: join(shots, `flow-${name}.png`) })));
const focused = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.closest("label")?.textContent ?? document.activeElement?.textContent ?? "");
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

test("the Combo form says which formats suit Claude Code and Codex, that the format never changes the order, and what a translation can leave out", async () => {
  for (const [name, format] of [["chat", "openai-chat"], ["messages", "anthropic-messages"]] as const) {
    const { id } = (await admin.send("POST", "/api/providers", { name, format, baseUrl: `${upstream.origin}/${name}${format === "openai-chat" ? "/v1" : ""}`, apiKey: `sk-synthetic-${name}` })).json.provider;
    assert.equal((await admin.send("PUT", `/api/providers/${id}/models`, { models: [{ upstreamModel: "real", alias: `model-${name}` }] })).status, 200);
  }
  for (const width of [1280, 375, 320]) {
    const { page, problems } = await openPage("/combos", { width });
    await page.getByRole("heading", { name: "Configured Combos" }).waitFor();
    const opener = page.getByRole("button", { name: "Create Combo" }).first();
    await opener.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    assert.equal(await focused(page), "Public name");
    const advice = dialog.getByTestId("protocol-guidance");
    await advice.getByText("Claude Code sends Anthropic Messages. It works best with models of Anthropic-compatible providers.").waitFor();
    await advice.getByText("Codex CLI sends OpenAI Responses. It works best with models of providers in the OpenAI Responses format.").waitFor();
    await advice.getByText(/A model in the format of your client supports more of its features\. The format never changes the order below/).waitFor();
    await advice.getByText(/A translation can leave out what only the format of the client has/).waitFor();
    assert.equal(await dialog.getByText(/Prefer matching protocol/i).count() + (await dialog.getByRole("switch").count()), 0);
    await dialog.getByLabel("Public name").fill(`advised-${width}`);
    await dialog.getByLabel("Add a model").selectOption({ label: "model-chat (chat)" });
    await dialog.getByRole("button", { name: "Add to the end" }).click();
    assert.deepEqual([await dialog.getByLabel("Public name").inputValue(), await dialog.getByTestId("candidates").locator("code").allTextContents()], [`advised-${width}`, ["model-chat"]]);
    assert.ok((await overflow(page)) <= 0, `${width}`);
    assert.ok(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth), `the dialog at ${width}`);
    await shot(page, `combo-dialog-${width}`);
    if (width !== 1280) {
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      assert.equal(await focused(page), "Create Combo");
    } else {
      await dialog.getByRole("button", { name: "Create Combo" }).click();
      await page.waitForURL(/\/combos\?id=/);
      await page.getByTestId("protocol-guidance").waitFor();
      assert.equal(await page.getByRole("switch").count(), 0);
    }
    assert.deepEqual(problems, []);
    await page.context().close();
  }
});

test("a custom pack is created, edited into versions that never change, and refusals keep what was written", async () => {
  const { page, problems } = await openPage("/modifiers");
  await page.getByTestId("packs").waitFor();
  assert.deepEqual(await page.getByTestId("packs").locator("tbody code").allTextContents(), ["caveman", "ponytail"]);
  await page.getByRole("button", { name: "Create prompt pack" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  assert.equal(await focused(page), "Name");
  await dialog.getByLabel("Name", { exact: true }).fill("House rules");
  await dialog.getByLabel("Short name").fill("caveman");
  await dialog.getByRole("textbox", { name: "Text", exact: true }).fill("First text.\nSecond line.");
  await dialog.getByText("24 of 32,768 bytes").waitFor();
  await dialog.getByRole("button", { name: "Create prompt pack" }).click();
  await dialog.getByText("Another prompt pack already has this short name.").waitFor();
  assert.equal(await dialog.getByRole("textbox", { name: "Text", exact: true }).inputValue(), "First text.\nSecond line.");
  await dialog.getByLabel("Short name").fill("house");
  await dialog.getByRole("button", { name: "Create prompt pack" }).click();
  await dialog.getByText(/Enter a short description of 1 to 1024 characters/).waitFor();
  assert.equal(await dialog.getByRole("textbox", { name: "Text", exact: true }).inputValue(), "First text.\nSecond line.");
  await dialog.getByLabel("Description", { exact: true }).fill("Short house rules.");
  await dialog.getByRole("button", { name: "Create prompt pack" }).click();
  await page.waitForURL(/\/modifiers\?pack=/);
  await page.getByRole("heading", { name: "House rules" }).waitFor();

  const text = page.getByRole("textbox", { name: "Text", exact: true });
  assert.equal(await text.inputValue(), "First text.\nSecond line.");
  const desc = page.getByLabel("Description", { exact: true });
  assert.equal(await desc.inputValue(), "Short house rules.");
  const save = page.getByRole("button", { name: "Save prompt pack" });
  await text.fill("</ting-router-house>");
  await save.click();
  await page.getByText(/Enter a plain text of at most 32768 bytes/).waitFor();
  assert.equal(await text.inputValue(), "</ting-router-house>");
  await text.fill("Bad </skill> tag.");
  await save.click();
  await page.getByText(/Enter a plain text of at most 32768 bytes/).waitFor();
  await text.fill("Changed text.");
  await desc.fill("Updated house rules.");
  await save.click();
  await page.getByText("Version 2 is the active one now. No profile was changed.").waitFor();
  const versions = page.getByTestId("versions").locator("tbody tr");
  await versions.nth(1).waitFor();
  assert.match(await versions.nth(0).innerText(), /^2\s*active/i);
  await page.getByRole("button", { name: "Read version 1" }).click();
  assert.equal(await page.getByTestId("pack-text").innerText(), "First text.\nSecond line.");
  await shot(page, "read-version");
  await page.keyboard.press("Escape");
  assert.equal(await focused(page), "Read version 1");
  // Description-only edit creates version 3; reverting description reactivates version 2 without a new version.
  await desc.fill("Description only v3.");
  await save.click();
  await page.getByText("Version 3 is the active one now.").waitFor();
  await versions.nth(2).waitFor();
  assert.equal(await versions.count(), 3);
  await desc.fill("Updated house rules.");
  await save.click();
  await page.getByText("Version 2 is the active one now.").waitFor();
  await page.getByTestId("versions").locator("tbody tr", { hasText: /^2\s*active/i }).waitFor();
  assert.equal(await versions.count(), 3);
  // Changing content to frontmatter without editing Description lets frontmatter win and updates the input.
  await text.fill("---\nname: house\ndescription: Frontmatter wins.\n---\n\nFM body.");
  await save.click();
  await page.getByText("Version 4 is the active one now.").waitFor();
  assert.equal(await desc.inputValue(), "Frontmatter wins.");
  // Changing content to plain text without editing Description keeps the previous description.
  await text.fill("Plain follow-up.");
  await save.click();
  await page.getByText("Version 5 is the active one now.").waitFor();
  assert.equal(await desc.inputValue(), "Frontmatter wins.");
  // Reverting both text and description to version 1 makes no new version.
  await text.fill("First text.\nSecond line.");
  await desc.fill("Short house rules.");
  await save.click();
  await page.getByText("Version 1 is the active one now.").waitFor();
  await versions.nth(4).waitFor();
  assert.equal(await versions.count(), 5);

  const { id } = (await admin.send("GET", "/api/prompt-packs")).json.packs.find(({ slug }: any) => slug === "house");
  const { profile } = (await admin.send("POST", "/api/modifiers", { name: "Holds it", rules: [{ type: "prompt-pack", version: 1, options: { pack: "house" } }] })).json;
  page.on("dialog", (confirmation) => void confirmation.accept());
  await page.getByRole("button", { name: "Delete prompt pack" }).click();
  await page.getByText(/A revision of a context modifier profile refers to this prompt pack/).waitFor();
  assert.equal((await admin.send("GET", `/api/prompt-packs/${id}`)).status, 200);
  await admin.send("DELETE", `/api/modifiers/${profile.id}`);
  await page.getByRole("button", { name: "Delete prompt pack" }).click();
  await page.waitForURL(/\/modifiers#prompt-packs$/);
  await page.getByTestId("packs").waitFor();
  assert.deepEqual(await page.getByTestId("packs").locator("tbody code").allTextContents(), ["caveman", "ponytail"]);
  assert.deepEqual(problems, []);
  const log = await admin.send("GET", "/api/console");
  assert.doesNotMatch(log.text, /First text|Changed text/);
  await page.context().close();
});

test("an upgrade is asked for by hand, changes no profile, and is adopted by saving the rule: started sessions keep their text", async () => {
  await useProxy({ behavior: "refuse" });
  const { models } = (await admin.send("GET", "/api/combos")).json;
  const { profile } = (await admin.send("POST", "/api/modifiers", { name: "Terse", rules: [{ type: "prompt-pack", version: 1, options: { pack: "caveman" } }] })).json;
  await admin.send("POST", "/api/combos", { alias: "terse", candidates: [models.find(({ alias }: any) => alias === "model-chat").id], profileId: profile.id });
  const { secret } = (await admin.send("POST", "/api/keys", { name: "client" })).json;
  // The proxy of the upgrade would also be the one of the provider, so requests are made while it is off.
  const ask = async (session: string) => {
    const settings = (await admin.send("GET", "/api/egress")).json;
    await admin.send("PUT", "/api/egress", { enabled: false, proxyUrl: null, credential: null, testUrl: settings.testUrl });
    upstream.reply = json(TOOL_ANSWER["openai-chat"].body);
    const response = await fetch(`${ting.origin}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", "x-ting-session-id": session }, body: JSON.stringify({ model: "terse", tools: [{ type: "function", function: { name: "ping", parameters: { type: "object", properties: {} } } }], messages: [{ role: "user", content: "hi" }] }) });
    assert.equal(response.status, 200, await response.text());
    return String((upstream.requests.at(-1)!.body as any).messages[0].content);
  };
  const first = await ask("started");
  const expectedV1 = renderSystemInjection({ skills: [{ mode: "inline", slug: "caveman", content: new PromptPacks(ting.db).snapshot("caveman", 1)!.text }] }).systemContainer!;
  assert.equal(first, expectedV1);
  assert.match(first, /^<ting-router-system>\n<skill name="caveman">/);
  await useProxy({ behavior: "refuse" });

  const { page, problems } = await openPage("/modifiers");
  await page.getByTestId("packs").waitFor();
  assert.deepEqual([fetched, proxy.connections], [[], 0], "opening the page fetches nothing");
  const opener = page.getByRole("button", { name: "Upgrade Caveman" });
  await opener.click();
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  assert.equal(await focused(page), "Commit SHA or release tag");
  await dialog.getByText("github.com/JuliusBrussee/caveman").waitFor();
  await dialog.getByText("skills/caveman/SKILL.md").waitFor();
  const ref = dialog.getByLabel("Commit SHA or release tag");
  await ref.fill("main");
  await dialog.getByRole("button", { name: "Fetch and activate" }).click();
  await dialog.getByText("Enter a full commit SHA, or a release tag such as v1.2.3.").waitFor();
  assert.equal(proxy.connections, 0);
  await ref.fill(REF);
  await dialog.getByRole("button", { name: "Fetch and activate" }).click();
  await dialog.getByText(/The prompt pack could not be fetched\..*Nothing was changed\. Check the network access and the proxy on the Settings page/).waitFor();
  assert.equal(await ref.inputValue(), REF);
  await shot(page, "upgrade-refused");
  await useProxy({ port: Number(new URL(source.origin).port) });
  await dialog.getByRole("button", { name: "Fetch and activate" }).click();
  await page.getByText(/Version 2 of Caveman is the active one now\. No profile was changed\./).waitFor();
  assert.deepEqual([fetched, proxy.targets], [[`/JuliusBrussee/caveman/${REF}/skills/caveman/SKILL.md`], [`${HOST}:443`]]);
  assert.equal(await focused(page), "Upgrade Caveman");
  await page.getByRole("link", { name: "Read the text" }).click();
  await page.waitForURL(/\?pack=/);
  await page.getByRole("button", { name: "Read version 2" }).click();
  assert.equal((await page.getByTestId("pack-text").textContent())!, FETCHED);
  await page.keyboard.press("Escape");
  // The same text again.
  await page.getByRole("button", { name: "Upgrade Caveman" }).click();
  await page.getByLabel("Commit SHA or release tag").fill("v2.0.0");
  await page.getByRole("button", { name: "Fetch and activate" }).click();
  await page.getByText("The fetched text is the one of version 2, which is active already. Nothing was changed.").waitFor();
  assert.equal(await page.getByTestId("versions").locator("tbody tr").count(), 2);

  assert.equal((await admin.send("GET", `/api/modifiers/${profile.id}`)).json.profile.current.revision, 1);
  assert.equal(await ask("before-adoption"), first, "an upgrade alone changes nothing for new sessions either");
  await page.goto(`${ting.origin}/modifiers?id=${profile.id}`);
  await page.getByText("Version 2 of caveman is the active one. Choose it here and save the profile to use it in new sessions.").waitFor();
  await page.getByText(/A session that has started keeps its revision for good, with the exact version of each prompt pack/).waitFor();
  const version = page.getByRole("combobox", { name: "Caveman, version" });
  assert.deepEqual([await version.inputValue(), await version.locator("option").allTextContents()], ["1", ["Version 2 (active)", "Version 1"]]);
  await version.selectOption("2");
  assert.deepEqual(JSON.parse(await page.getByLabel("Rules, as a JSON list").inputValue()), [{ type: "prompt-pack", version: 1, options: { pack: "caveman", version: 2 } }]);
  await page.getByRole("button", { name: "Save profile" }).click();
  await page.getByText("Revision 2 was saved. New sessions use it, and those that have started keep theirs.").waitFor();
  await page.getByTestId("revisions").getByText(/Revision 2, .*caveman \(version 2\)/).waitFor();
  await page.getByTestId("revisions").getByText(/Revision 1, .*caveman \(version 1\)/).waitFor();
  await shot(page, "adopted");
  assert.equal(await ask("started"), first);
  assert.equal(await ask("before-adoption"), first);
  assert.equal(await ask("new"), renderSystemInjection({ skills: [{ mode: "inline", slug: "caveman", content: FETCHED }] }).systemContainer!);
  assert.deepEqual(problems, []);
  await page.context().close();
});

test("rules are added, ordered and removed with their versions, and the JSON always says the same", async () => {
  const { profile } = (await admin.send("POST", "/api/modifiers", { name: "Ordered" })).json;
  const { pack } = (await admin.send("POST", "/api/prompt-packs", { slug: "lines", name: "Lines", content: "one", description: "Line rules" })).json;
  assert.equal((await admin.send("PATCH", `/api/prompt-packs/${pack.id}`, { content: "two", description: "Line rules v2" })).json.pack.activeVersion, 2);
  const { page, problems } = await openPage(`/modifiers?id=${profile.id}`, { width: 320 });
  const jsonText = page.getByLabel("Rules, as a JSON list");
  const packs = async () => JSON.parse(await jsonText.inputValue()).map(({ options }: any) => `${options.pack}@${options.version}`);
  for (const [name, active] of [["Lines", 2], ["Ponytail", 1]] as const) {
    await page.getByLabel("Add a prompt pack").selectOption({ label: `${name} (${name.toLowerCase()}, version ${active})` });
    await page.getByRole("button", { name: "Add to the end" }).click();
  }
  assert.deepEqual(await packs(), ["lines@2", "ponytail@1"]);
  await page.getByRole("button", { name: "Move rule 2, ponytail, up" }).click();
  assert.deepEqual(await packs(), ["ponytail@1", "lines@2"]);
  await page.getByRole("combobox", { name: "Lines, version" }).selectOption("1");
  assert.deepEqual(await packs(), ["ponytail@1", "lines@1"]);
  for (const screen of [480, 375, 320]) {
    await page.setViewportSize({ width: screen, height: 800 });
    assert.ok((await overflow(page)) <= 0);
    for (const name of ["Lines, version", "Ponytail, version"]) {
      const { width } = (await page.getByRole("combobox", { name }).boundingBox())!;
      assert.ok(width >= 160, `the choice of a version can be read at ${screen}px: ${width}px`);
    }
  }
  await shot(page, "rules-320");
  await page.getByRole("button", { name: "Remove rule 1, ponytail" }).click();
  assert.deepEqual(await packs(), ["lines@1"]);
  // What the list does not know, and what is no list yet, can still be written as JSON.
  await jsonText.fill('[{"type":"unknown-rule","version":1}]');
  await page.getByTestId("rules").getByText("unknown-rule").waitFor();
  await page.getByRole("button", { name: "Save profile" }).click();
  await page.getByText('This release has no rule "unknown-rule" in version 1.').waitFor();
  await jsonText.fill("[");
  await page.getByText("The JSON below is not a list of rules yet").waitFor();
  assert.equal(await page.getByRole("button", { name: "Add to the end" }).isDisabled(), true);
  await jsonText.fill('[{"type":"prompt-pack","version":1,"options":{"pack":"ponytail"}}]');
  assert.equal(await page.getByRole("combobox", { name: "Ponytail, version" }).inputValue(), "");
  await page.getByRole("button", { name: "Save profile" }).click();
  await page.getByText("Revision 2 was saved.").waitFor();
  assert.equal(await page.getByRole("combobox", { name: "Ponytail, version" }).inputValue(), "1", "the server has written down which one it is");
  assert.deepEqual(problems, []);
  await page.context().close();
});

test("the context store is shown and cleared only after an explicit confirmation, and problems are said without a path", async () => {
  const config = configIn(ting.dataDir);
  const before = await openPage("/modifiers");
  await before.page.getByText("There is no context store yet.").waitFor();
  assert.equal(await before.page.getByRole("button", { name: "Clear context store" }).isDisabled(), true);
  assert.equal(contextStats(config), null, "looking has made none");
  await before.page.context().close();

  const store = new ContextStore(config, new SecretStore(ting.db, config.keyFile));
  for (const id of ["r1", "r2", "r3"]) assert.equal(store.put("response_chains", { key_id: "k", route_id: "r", response_id: id }, { parent_response_id: null, turn_count: 1 }, Buffer.from(PLAIN)), true);
  store.close();
  const providers = (await admin.send("GET", "/api/providers")).text;

  const { page, problems } = await openPage("/modifiers", { width: 375, height: 812 });
  const clears: string[] = [];
  page.on("request", (request) => void (request.url().endsWith("/clear") && clears.push(request.postData() ?? "")));
  const facts = page.getByTestId("context-store");
  await facts.getByText("189 bytes of 512 MiB").waitFor();
  assert.match(await facts.innerText(), /Response chains\s+3\s/);
  const opener = page.getByRole("button", { name: "Clear context store" });
  await opener.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  const remove = dialog.getByRole("button", { name: "Delete all entries" });
  assert.equal(await focused(page), "I want to delete all entries of the context store.", "a second Enter deletes nothing");
  await page.keyboard.press("Enter");
  assert.equal(await remove.isDisabled(), true);
  await shot(page, "clear-dialog-375");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  assert.equal(await focused(page), "Clear context store");
  assert.deepEqual([clears, contextStats(config)?.rows.response_chains], [[], 3]);

  await page.keyboard.press("Enter");
  await page.keyboard.press("Space");
  await remove.click();
  await page.getByText("The context store was cleared: 3 entries with 189 bytes were deleted.").waitFor();
  await facts.getByText("0 bytes of 512 MiB").waitFor();
  assert.deepEqual([clears, contextStats(config)?.rows.response_chains], [['{"acceptContextLoss":true}'], 0]);
  assert.equal((await admin.send("GET", "/api/providers")).text, providers);
  await shot(page, "cleared-375");

  // A question that is answered late does not replace a newer answer.
  let hold: (() => void) | null = null;
  await page.route("**/api/context-store", async (route) => {
    const response = await route.fetch();
    if (hold === null) await new Promise<void>((resolve) => (hold = resolve));
    await route.fulfill({ response });
  });
  await page.reload();
  await opener.waitFor();
  assert.equal(await opener.isDisabled(), true, "nothing can be cleared before anything is known");
  while (hold === null) await page.waitForTimeout(10);
  (hold as () => void)();
  await facts.getByText("0 bytes of 512 MiB").waitFor();
  await page.unroute("**/api/context-store");

  for (const suffix of ["", "-wal", "-shm"]) rmSync(config.context.path + suffix, { force: true });
  writeFileSync(config.context.path, "synthetic damage ".repeat(500));
  await page.getByRole("button", { name: "Refresh" }).click();
  await page.getByText("The context store could not be read. Run context-stats on the server to see why.").waitFor();
  assert.equal(await facts.count(), 0, "no old numbers beside it");
  await opener.click();
  await dialog.getByRole("checkbox").check();
  await remove.click();
  await dialog.getByText(/could not be cleared completely/).waitFor();
  assert.equal((await page.content()).includes(ting.dataDir), false);
  assert.deepEqual(problems, []);
  rmSync(config.context.path);
  await page.context().close();
  assert.equal(buildId(), initialBuildId);
});
