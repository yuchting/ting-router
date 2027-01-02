import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, type Browser, type Page } from "playwright-core";
import { createNextRenderer } from "../../server/next-renderer.ts";
import { launchOptions } from "../support/browser.ts";
import { json, startUpstream, TOOL_ANSWER, type FakeUpstream } from "../support/fake-upstream.ts";
import { Client, PASSWORD, startTing, type TestInstance } from "../support/ting.ts";

let renderer: Awaited<ReturnType<typeof createNextRenderer>>;
let browser: Browser;
let upstream: FakeUpstream;
let ting: TestInstance;
let admin: Client;

before(async () => {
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
});

async function openModifiers(path: string, { width = 1280, height = 800 } = {}): Promise<{ page: Page; problems: string[] }> {
  const page = await (await browser.newContext({ viewport: { width, height } })).newPage();
  page.setDefaultTimeout(10_000);
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => {
    if (["error", "warning"].includes(message.type()) && !/status of (400|409|422|502|503)/.test(message.text())) {
      problems.push(message.text());
    }
  });
  page.on("request", (request) => {
    if (!request.url().startsWith(`${ting.origin}/`)) problems.push(`external request: ${request.url()}`);
  });
  await page.goto(`${ting.origin}/login`);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${ting.origin}/management`);
  await page.goto(`${ting.origin}${path}`);
  return { page, problems };
}

test("per-skill delivery mode toggle updates JSON, live preview, token table, Verify Exact, and MCP snippets", async () => {
  const { pack: custom } = (await admin.send("POST", "/api/prompt-packs", {
    slug: "guide",
    name: "Guide",
    description: "Short recallable guide.",
    content: "Detailed instructions inside the recallable skill.",
  })).json;
  assert.ok(custom.id);
  const { profile } = (await admin.send("POST", "/api/modifiers", {
    name: "Hybrid Preview",
    rules: [
      { type: "prompt-pack", version: 1, options: { pack: "caveman" } },
      { type: "prompt-pack", version: 1, options: { pack: "guide" } },
    ],
  })).json;

  const { page, problems } = await openModifiers(`/modifiers?id=${profile.id}`);
  await page.getByRole("heading", { name: "Hybrid Preview" }).waitFor();

  // Toggle Guide to recallable
  const modeSelect = page.getByRole("combobox", { name: "Guide, delivery mode" });
  await modeSelect.selectOption("recallable");
  const jsonText = page.getByLabel("Rules, as a JSON list");
  assert.deepEqual(JSON.parse(await jsonText.inputValue())[1].options.mode, "recallable");

  // Live preview shows both containers
  await page.getByTestId("preview-system").waitFor();
  await page.getByTestId("preview-mcp").waitFor();
  assert.match(await page.getByTestId("preview-system").innerText(), /<ting-router-system>/);
  assert.match(await page.getByTestId("preview-mcp").innerText(), /<ting-router-mcp>/);

  // Token table shows exact/estimated labels, container overhead row, subtotal, and uncalibrated heuristic copy.
  const table = page.getByTestId("preview-tokens");
  await table.waitFor();
  const tableText = await table.innerText();
  assert.match(tableText, /Exact/);
  assert.match(tableText, /Estimated/);
  assert.match(tableText, /Container tags, headers & separators/);
  assert.match(tableText, /Subtotal/i);
  assert.doesNotMatch(tableText, /MCP 2-tool schema|ting-router-mcp fixed 2-tool schema/i, "MCP schema must be visibly separate from system subtotal table");
  await page.getByText(/uncalibrated heuristic/i).waitFor();

  // Separate MCP schema reference table outside preview-tokens
  const mcpSchemaTable = page.getByTestId("preview-mcp-schema");
  await mcpSchemaTable.waitFor();
  assert.match(await mcpSchemaTable.innerText(), /ting-router-mcp fixed 2-tool schema/);

  // Verify Exact with no matching providers -> Unavailable
  await page.getByRole("button", { name: "Verify Exact" }).click();
  const verifyBox = page.getByTestId("verify-results");
  await verifyBox.waitFor();
  await verifyBox.getByText(/Unavailable/).first().waitFor();
  assert.equal(await verifyBox.getByText("Unavailable").count(), 2);

  // MCP install snippets with root mount URL and zero real keys
  assert.equal(await page.getByTestId("mcp-endpoint").innerText(), `${ting.origin}/mcp`);
  const snippetBox = page.getByTestId("mcp-snippet");
  await snippetBox.waitFor();
  assert.match(await snippetBox.innerText(), /claude mcp add/);
  assert.match(await snippetBox.innerText(), /TING_API_KEY/);
  await page.getByRole("tab", { name: "Codex CLI" }).click();
  assert.match(await snippetBox.innerText(), /codex mcp add/);
  assert.match(await snippetBox.innerText(), /--bearer-token-env-var TING_API_KEY/);
  await page.getByRole("tab", { name: "OpenCode" }).click();
  assert.match(await snippetBox.innerText(), /"codemode": false/);
  assert.match(await snippetBox.innerText(), /\{env:TING_API_KEY\}/);

  // Overflow check across viewports
  for (const width of [1280, 768, 375, 320]) {
    await page.setViewportSize({ width, height: 800 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, `horizontal overflow at ${width}px: ${overflow}`);
  }

  // Invalid draft JSON shows error state cleanly
  await jsonText.fill("[");
  await page.getByText(/Fix the rules JSON to update the preview/).waitFor();
  assert.deepEqual(problems, []);
  await page.context().close();
});

test("strictMcpCheck toggle applies immediately to pinned sessions and preserves unsaved draft rules", async () => {
  const { provider } = (await admin.send("POST", "/api/providers", {
    name: "strict-chat",
    format: "openai-chat",
    baseUrl: `${upstream.origin}/v1`,
    apiKey: "sk-synthetic-strict",
  })).json;
  await admin.send("PUT", `/api/providers/${provider.id}/models`, { models: [{ upstreamModel: "m1", alias: "strict-m" }] });
  const modelId = (await admin.send("GET", "/api/combos")).json.models[0].id;
  const { profile } = (await admin.send("POST", "/api/modifiers", {
    name: "Strict Toggle Profile",
    rules: [{ type: "prompt-pack", version: 1, options: { pack: "guide", mode: "recallable" } }],
  })).json;
  await admin.send("POST", "/api/combos", { alias: "strict-combo", candidates: [modelId], profileId: profile.id });
  const { secret } = (await admin.send("POST", "/api/keys", { name: "strict-client" })).json;

  // Pin a session and confirm strict check blocks non-MCP-tool request with 400.
  const ask = () =>
    fetch(`${ting.origin}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", "x-ting-session-id": "pinned-ui" },
      body: JSON.stringify({
        model: "strict-combo",
        tools: [{ type: "function", function: { name: "read_logs", parameters: { type: "object", properties: {} } } }],
        messages: [{ role: "user", content: "hi" }],
      }),
    });
  const blocked = await ask();
  assert.equal(blocked.status, 400);

  const { page, problems } = await openModifiers(`/modifiers?id=${profile.id}`);
  await page.getByRole("heading", { name: "Strict Toggle Profile" }).waitFor();
  // Edit draft rules without saving.
  await page.getByLabel("Add a prompt pack").selectOption({ label: "Caveman (caveman, version 1)" });
  await page.getByRole("button", { name: "Add to the end" }).click();
  const draftBefore = await page.getByLabel("Rules, as a JSON list").inputValue();
  assert.match(draftBefore, /caveman/);

  // Toggle strictMcpCheck OFF immediately.
  const sw = page.getByRole("switch", { name: /Strict MCP check/i });
  assert.equal(await sw.getAttribute("aria-checked"), "true");
  await sw.click();
  await page.getByRole("status").filter({
    hasText: "Strict MCP check is now off. Applies immediately to the next request, including already-pinned sessions.",
  }).waitFor();
  assert.equal(await sw.getAttribute("aria-checked"), "false");

  // Unsaved draft rules were preserved!
  assert.equal(await page.getByLabel("Rules, as a JSON list").inputValue(), draftBefore);
  // Revision did NOT bump.
  assert.equal((await admin.send("GET", `/api/modifiers/${profile.id}`)).json.profile.current.revision, 1);

  // Pinned session is immediately unblocked!
  upstream.reply = json(TOOL_ANSWER["openai-chat"].body);
  const unblocked = await ask();
  assert.equal(unblocked.status, 200, await unblocked.text());

  assert.deepEqual(problems, []);
  await page.context().close();
});

test("Verify Exact lets admin pick provider and model, labels non-official hosts Provider-reported, and caches repeat clicks", async () => {
  const { provider: p1 } = (await admin.send("POST", "/api/providers", {
    name: "anth-ui-first",
    format: "anthropic-messages",
    baseUrl: `${upstream.origin}/anth-ui-1`,
    apiKey: "sk-synthetic-anth-ui-1",
  })).json;
  await admin.send("PUT", `/api/providers/${p1.id}/models`, { models: [{ upstreamModel: "model-1a", alias: "anth-ui-1a" }] });

  const { provider: p2 } = (await admin.send("POST", "/api/providers", {
    name: "anth-ui-second",
    format: "anthropic-messages",
    baseUrl: `${upstream.origin}/anth-ui-2`,
    apiKey: "sk-synthetic-anth-ui-2",
  })).json;
  await admin.send("PUT", `/api/providers/${p2.id}/models`, {
    models: [
      { upstreamModel: "model-2a", alias: "anth-ui-2a" },
      { upstreamModel: "model-2b", alias: "anth-ui-2b" },
    ],
  });

  const { profile } = (await admin.send("POST", "/api/modifiers", {
    name: "Verify UI",
    rules: [{ type: "prompt-pack", version: 1, options: { pack: "caveman" } }],
  })).json;

  upstream.requests.length = 0;
  upstream.reply = json({ input_tokens: 456 });
  const { page, problems } = await openModifiers(`/modifiers?id=${profile.id}`);
  await page.getByTestId("preview-system").waitFor();

  // Select 2nd provider and 2nd model explicitly.
  await page.getByRole("combobox", { name: "Anthropic provider" }).selectOption(p2.id);
  await page.getByRole("combobox", { name: "Anthropic model" }).selectOption("model-2b");

  await page.getByRole("button", { name: "Verify Exact" }).click();
  const verifyBox = page.getByTestId("verify-results");
  await verifyBox.getByText("456").waitFor();
  const host = new URL(upstream.origin).host;
  const anthCard = verifyBox.locator("[data-testid='verify-anthropic']");
  await anthCard.getByText("Provider-reported", { exact: true }).waitFor();
  assert.equal(await anthCard.getByText("Exact", { exact: true }).count(), 0, "non-official host must NEVER show Exact badge");
  assert.ok((await anthCard.innerText()).includes(host), `host ${host} must be shown`);
  assert.ok((await anthCard.innerText()).includes("model-2b"));
  await verifyBox.getByText("Unavailable").waitFor(); // Google unavailable

  const sent = upstream.requests.filter((r) => r.url === "/anth-ui-2/v1/messages/count_tokens");
  assert.equal(sent.length, 1);
  assert.equal((sent[0]!.body as { model: string }).model, "model-2b");

  await page.getByRole("button", { name: "Verify Exact" }).click();
  await anthCard.getByText("Cached").waitFor();
  assert.deepEqual(problems, []);
  await page.context().close();
});

test("rule row Up/Down/Remove buttons align flush with selects even when version helper text is shown", async () => {
  const { pack } = (await admin.send("POST", "/api/prompt-packs", {
    slug: "aligned-pack",
    name: "Aligned pack",
    description: "v1 desc",
    content: "version one text",
  })).json;
  await admin.send("PATCH", `/api/prompt-packs/${pack.id}`, { content: "version two text", description: "v2 desc" });
  const { profile } = (await admin.send("POST", "/api/modifiers", {
    name: "Alignment Check",
    rules: [
      { type: "prompt-pack", version: 1, options: { pack: "caveman" } },
      { type: "prompt-pack", version: 1, options: { pack: "aligned-pack", version: 1, mode: "recallable" } },
    ],
  })).json;

  const { page, problems } = await openModifiers(`/modifiers?id=${profile.id}`);
  await page.getByText(/Version 2 of aligned-pack is the active one/).waitFor();

  for (const width of [1280, 768]) {
    await page.setViewportSize({ width, height: 800 });
    const deltas = await page.evaluate(() => {
      return [...document.querySelectorAll('[data-testid="rules"] > li')].map((li) => {
        const select = li.querySelector("select")!.getBoundingClientRect();
        const button = li.querySelector("button")!.getBoundingClientRect();
        return Math.abs(select.bottom - button.bottom);
      });
    });
    assert.equal(deltas.length, 2);
    for (const [i, delta] of deltas.entries()) {
      assert.ok(delta <= 2, `row ${i + 1} at ${width}px misaligned: select/button bottom delta=${delta.toFixed(1)}px`);
    }
  }
  assert.deepEqual(problems, []);
  await page.context().close();
});

test("MCP install snippets populate the runtime prefixed PublicUrl/mcp with the same build", async () => {
  const prefixed = await startTing({ renderer, privateUpstreams: new Set([upstream.origin]) });
  try {
    const pAdmin = new Client(prefixed.origin);
    await pAdmin.login();
    const putUrl = await pAdmin.send("PUT", "/api/public-url", { url: `${prefixed.origin}/ting` });
    assert.equal(putUrl.status, 200, putUrl.text);
    // Changing public URL moves the API to the new mount prefix and clears the session cookie.
    const mountedAdmin = new Client(`${prefixed.origin}/ting`);
    await mountedAdmin.login();
    const { profile } = (await mountedAdmin.send("POST", "/api/modifiers", {
      name: "Prefixed MCP",
      rules: [{ type: "prompt-pack", version: 1, options: { pack: "caveman", mode: "recallable" } }],
    })).json;

    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    page.setDefaultTimeout(10_000);
    const problems: string[] = [];
    page.on("pageerror", (error) => problems.push(error.message));
    page.on("console", (message) => {
      if (["error", "warning"].includes(message.type())) problems.push(message.text());
    });
    await page.goto(`${prefixed.origin}/ting/login`);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL(`${prefixed.origin}/ting/management`);
    await page.goto(`${prefixed.origin}/ting/modifiers?id=${profile.id}`);

    const expectedMcp = `${prefixed.origin}/ting/mcp`;
    await page.getByTestId("mcp-endpoint").waitFor();
    assert.equal(await page.getByTestId("mcp-endpoint").innerText(), expectedMcp);
    const snippetBox = page.getByTestId("mcp-snippet");
    assert.ok((await snippetBox.innerText()).includes(expectedMcp));
    await page.getByRole("tab", { name: "Codex CLI" }).click();
    assert.ok((await snippetBox.innerText()).includes(expectedMcp));
    await page.getByRole("tab", { name: "OpenCode" }).click();
    const ocText = await snippetBox.innerText();
    assert.ok(ocText.includes(expectedMcp));
    assert.match(ocText, /"codemode": false/);
    assert.deepEqual(problems, []);
    await page.context().close();
  } finally {
    await prefixed.stop();
  }
});
