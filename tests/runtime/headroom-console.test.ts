import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { ContextStore } from "../../server/context-store.ts";
import { createNextRenderer } from "../../server/next-renderer.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { HEADROOM_COMPRESS_DEFAULTS, HEADROOM_MODE_DESCRIPTIONS, PINNED_HEADROOM_VERSION, type HeadroomAdminResponse, type HeadroomOperationAction, type HeadroomOperationState, type HeadroomSidecarStatus } from "../../shared/sidecar-types.ts";
import { launchOptions } from "../support/browser.ts";
import { configIn } from "../support/context.ts";
import { Client, PASSWORD, startTing, type TestInstance } from "../support/ting.ts";

let renderer: Awaited<ReturnType<typeof createNextRenderer>>;
let browser: Browser;
let ting: TestInstance;
let admin: Client;

before(async () => {
  renderer = await createNextRenderer();
  ting = await startTing({ renderer });
  admin = new Client(ting.origin);
  await admin.login();
  browser = await chromium.launch(launchOptions());
});

after(async () => {
  await browser?.close();
  await ting?.stop();
  await renderer?.close();
});

async function signedIn(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  page.setDefaultTimeout(7_000);
  await page.goto(`${ting.origin}/login`);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${ting.origin}/management`);
  return page;
}

test("the sidecar card follows accepted operations, prevents conflicts, and reports health and failure", async () => {
  const context = await browser.newContext();
  try {
    const page = await signedIn(context);
    const previousVersion = "0.46.0";
    const sidecar: HeadroomSidecarStatus = {
      state: "not_installed", desiredState: "stopped", restartAttempts: 0,
      pinnedVersion: previousVersion, installedVersion: null, availableVersions: [], pid: null, uptimeMs: null,
      socketPath: "run/headroom.sock", ipc: "unix", backend: "memory",
      python: { available: true, executable: "python3", version: "3.11.8", hasVenv: true, reason: null },
      health: null, lastError: null,
    };
    const actions: string[] = [];
    let operation: HeadroomOperationState | null = null;
    const base = `${ting.origin}/api/sidecars/headroom`;
    const finish = (state: HeadroomSidecarStatus["state"], error: HeadroomOperationState["error"] = null) => {
      sidecar.state = state;
      operation = { ...operation!, status: error ? "failed" : "succeeded", error, finishedAt: Date.now() };
    };
    await page.route((url) => url.href === base || url.href.startsWith(`${base}/`), async (route) => {
      const action = route.request().url().slice(base.length + 1) as HeadroomOperationAction | "health" | "";
      if (!action || action === "health") {
        await route.fulfill({ json: { sidecar, operation, modes: HEADROOM_MODE_DESCRIPTIONS } satisfies HeadroomAdminResponse });
      } else {
        assert.equal(route.request().method(), "POST");
        assert.deepEqual(route.request().postDataJSON(), {});
        actions.push(action);
        assert.notEqual(operation?.status, "running");
        operation = { id: `${action}-${actions.length}`, action, status: "running", requestedVersion: null, startedAt: Date.now(), finishedAt: null, error: null };
        sidecar.state = ({ install: "installing", upgrade: "upgrading", start: "starting", restart: "starting", stop: "stopping" } as const)[action];
        if (action === "stop") {
          Object.assign(sidecar, { pid: null, uptimeMs: null, health: null, desiredState: "stopped" });
          finish("stopped");
        }
        await route.fulfill({ status: action === "stop" ? 200 : 202, json: { accepted: true, operation, sidecar } });
      }
    });
    await page.goto(`${ting.origin}/modifiers`);
    const card = page.locator("section").filter({ has: page.getByRole("heading", { name: "Headroom sidecar" }) });
    await card.getByText("Not installed", { exact: true }).waitFor();
    await card.getByText(/about 1 GB.*egress proxy/i).waitFor();
    await card.getByText(/Python 3\.11\+.*venv/i).waitFor();
    const control = (name: string) => card.getByRole("button", { name, exact: true });
    assert.equal(await control("Start").isDisabled(), true);
    await control("Install").click();
    await card.getByText(/Install in progress/).waitFor();
    const actionsLocked = async () => {
      const buttons = await card.getByRole("button").all();
      assert.equal(buttons.length, 5);
      for (const button of buttons) assert.equal(await button.isDisabled(), true, await button.innerText());
    };
    await actionsLocked();
    sidecar.installedVersion = previousVersion;
    finish("stopped");
    await card.getByText(/Install succeeded/).waitFor();
    const reinstall = control("Reinstall");
    await reinstall.waitFor();
    assert.equal(await reinstall.isEnabled(), true);
    assert.equal(await reinstall.evaluate((button) => button.classList.contains("bg-brand")), false);
    await card.getByText(/already on the pinned version.*downloads the same version again/i).waitFor();
    assert.equal(await card.getByRole("button", { name: /^Upgrade/ }).count(), 0);
    await reinstall.click();
    await card.getByText(/Reinstall in progress/).waitFor();
    await actionsLocked();
    finish("stopped");
    await card.getByText(/Reinstall succeeded/).waitFor();
    await control("Start").click();
    await card.getByText(/Start in progress/).waitFor();
    Object.assign(sidecar, {
      pinnedVersion: PINNED_HEADROOM_VERSION, desiredState: "running", pid: 4321, uptimeMs: 64_000,
      health: { healthy: true, statusCode: 200, checkedAt: Date.now(), latencyMs: 2, error: null },
    });
    finish("running");
    await card.getByText("Healthy", { exact: true }).waitFor();
    await card.getByText("4321", { exact: true }).waitFor();
    await card.getByText(/Unix socket/).waitFor();
    await card.getByText("Memory", { exact: true }).waitFor();
    const upgrade = control(`Upgrade to ${PINNED_HEADROOM_VERSION}`);
    await upgrade.waitFor();
    assert.equal(await reinstall.count(), 0);
    await upgrade.click();
    await card.getByText(`Upgrade to ${PINNED_HEADROOM_VERSION} in progress…`).waitFor();
    finish("running", { code: "headroom_install_failed", message: "The staged version did not pass its self-check." });
    await card.getByText(/Upgrade to .* failed.*staged version/).waitFor();
    await card.getByText("Healthy", { exact: true }).waitFor();
    await control("Restart").click();
    await card.getByText(/Restart in progress/).waitFor();
    finish("running");
    await card.getByText(/Restart succeeded/).waitFor();
    await control("Stop").click();
    await card.getByText(/Stop succeeded/).waitFor();
    assert.deepEqual(actions, ["install", "upgrade", "start", "upgrade", "restart", "stop"]);
  } finally {
    await context.close();
  }
});

test("Headroom settings save independently and live preview counts the retrieval guide only in CCR mode", async () => {
  const created = await admin.send("POST", "/api/modifiers", { name: "Headroom editor" });
  assert.equal(created.status, 201, created.text);
  const { profile } = created.json;
  const context = await browser.newContext({ viewport: { width: 375, height: 812 } });
  try {
    const page = await signedIn(context);
    await page.goto(`${ting.origin}/modifiers?id=${profile.id}`);
    await page.getByRole("button", { name: "Add Headroom compression" }).click();
    const mode = page.getByLabel("Compression mode");
    assert.equal(await mode.inputValue(), "ccr");
    await page.getByText(/is the recommended default/).waitFor();
    await page.getByText(/sees a summary and a marker.*new tool result.*does not restore.*history/i).waitFor();
    const guideRow = page.getByTestId("preview-tokens").getByRole("row", { name: /Headroom CCR retrieval guide/ });
    await guideRow.waitFor();
    assert.match(await guideRow.innerText(), /\b[1-9]\d*\s+Exact/);
    assert.match(await page.getByTestId("preview-mcp").innerText(), /<ting-router-mcp>[\s\S]*ting_router_retrieve_context/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));

    let revision = 1;
    const save = async (expected: object) => {
      await page.getByRole("button", { name: "Save profile" }).click();
      await page.getByText(`Revision ${++revision} was saved.`, { exact: false }).waitFor();
      const saved = (await admin.send("GET", `/api/modifiers/${profile.id}`)).json.profile.current;
      assert.equal(saved.revision, revision);
      assert.deepEqual(saved.rules[0].options, expected);
    };
    await save(HEADROOM_COMPRESS_DEFAULTS);
    const lossless = { ...HEADROOM_COMPRESS_DEFAULTS, mode: "lossless" };
    for (const markerFree of ["lossless", "lossy_inline"] as const) {
      const response = page.waitForResponse((res) => res.ok() && res.url().endsWith("/api/modifiers/preview") && res.request().postDataJSON().rules[0]?.options.mode === markerFree);
      await mode.selectOption(markerFree);
      await response;
      await page.getByText("No system instructions injected.").waitFor();
      assert.equal(await guideRow.count(), 0);
      assert.equal(await page.getByTestId("preview-mcp").count(), 0);
      await page.getByRole("heading", { name: "Connect ting-router MCP" }).waitFor();
      const modeInfo = HEADROOM_MODE_DESCRIPTIONS.find((entry) => entry.mode === markerFree)!;
      for (const text of [modeInfo.keeps, modeInfo.loses, modeInfo.saves]) await page.getByText(text, { exact: true }).waitFor();
      if (markerFree === "lossless") {
        await page.getByText(/only the formatting may change/i).waitFor();
        await page.getByText(/nothing is dropped.*no original is saved for retrieval/i).waitFor();
        await page.getByTestId("rules").getByText(/may save nothing.*plain prose is not compressed/i).waitFor();
      } else {
        await page.getByText(/dropped details cannot be retrieved.*no original is saved/i).waitFor();
      }
    }
    await mode.selectOption("lossless");
    await save(lossless);
    await page.getByLabel("Timeout (ms)").fill("6000");
    const longerTimeout = { ...lossless, timeoutMs: 6000 };
    await save(longerTimeout);
    await page.getByLabel("Minimum live bytes").fill("0");
    const lowerThreshold = { ...longerTimeout, minLiveBytes: 0 };
    await save(lowerThreshold);
    await page.getByLabel("Allow fail-open on sidecar error").check();
    await save({ ...lowerThreshold, allowFailOpenOnSidecarError: true });
  } finally {
    await context.close();
  }
});

test("the threshold help is under Minimum live bytes on desktop and mobile", async () => {
  const { profile } = (await admin.send("POST", "/api/modifiers", {
    name: "Headroom threshold help",
    rules: [{ type: "headroom-compress", version: 1, options: {} }],
  })).json;
  const context = await browser.newContext();
  try {
    const page = await signedIn(context);
    await page.goto(`${ting.origin}/modifiers?id=${profile.id}`);
    const threshold = page.getByLabel("Minimum live bytes");
    await threshold.waitFor();
    for (const width of [1280, 375]) {
      await page.setViewportSize({ width, height: 812 });
      const geometry = await threshold.evaluate((input) => {
        const help = document.getElementById(input.getAttribute("aria-describedby")!);
        if (!help) throw new Error("Minimum live bytes has no help text.");
        const field = input.getBoundingClientRect();
        const helper = help.getBoundingClientRect();
        return { offset: helper.left - field.left, gap: helper.top - field.bottom, extraWidth: helper.right - field.right };
      });
      assert.ok(Math.abs(geometry.offset) <= 1 && geometry.extraWidth <= 1, `helper must align with and stay within its field at ${width}px: ${JSON.stringify(geometry)}`);
      assert.ok(geometry.gap >= 0 && geometry.gap <= 5, `helper must sit directly below its field at ${width}px: ${JSON.stringify(geometry)}`);
    }
  } finally {
    await context.close();
  }
});

test("the Context Store card shows the persisted CCR row count", async () => {
  const store = new ContextStore(configIn(ting.dataDir), new SecretStore(ting.db, join(ting.dataDir, "provider.key")));
  try {
    for (const hash of ["aaaaaaaaaaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbbbbbbbbbb"]) {
      assert.ok(store.put("ccr_entries", { key_id: "synthetic-key", ccr_hash: hash }, {
        combo_id: "synthetic-combo", tool_name: "test_tool", original_tokens: null, original_item_count: null, compressed_item_count: null,
      }, Buffer.from("synthetic retained original")));
    }
  } finally {
    store.close();
  }
  const context = await browser.newContext();
  try {
    const page = await signedIn(context);
    await page.goto(`${ting.origin}/modifiers`);
    const fact = page.getByTestId("context-store").getByText("CCR entries", { exact: true });
    await fact.waitFor();
    assert.equal(await fact.locator("xpath=../dd").innerText(), "2");
  } finally {
    await context.close();
  }
});
