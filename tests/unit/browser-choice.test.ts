import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright-core";
import { launchOptions } from "../support/browser.ts";

const system = "/usr/bin/google-chrome";

test("CI uses only the pinned browser or an explicit choice", () => {
  const pinned = chromium.executablePath();
  assert.equal(launchOptions({ CI: "true" }, () => true).executablePath, pinned);
  assert.throws(() => launchOptions({ CI: "true" }, (path) => path === system), /playwright-core install/);
  assert.equal(launchOptions({}, (path) => path === system).executablePath, system);
  assert.equal(launchOptions({ CI: "true", TING_TEST_CHROME: "/opt/chrome" }, () => true).executablePath, "/opt/chrome");
  assert.throws(() => launchOptions({ TING_TEST_CHROME: "/missing" }, () => false), /missing/);
});
