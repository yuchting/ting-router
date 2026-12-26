// The addresses of pages that were merged into others keep working, below whatever mount the browser sees.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { PAGES } from "../../shared/pages.ts";
import { Browser } from "../support/http-browser.ts";
import { startProxy, type ProxyFixture } from "../support/proxy.ts";
import { Client, startTing, type TestInstance } from "../support/ting.ts";

let ting: TestInstance;
let proxy: ProxyFixture | undefined;
afterEach(async () => {
  await proxy?.close();
  proxy = undefined;
  await ting.stop();
});

const MOVED = [
  ["/keys", "/endpoint#api-keys"],
  ["/keys?status=revoked", "/endpoint?status=revoked#api-keys"],
  ["/keys?other=%2Fx%26status%3Ddisabled&status=active", "/endpoint?other=%2Fx%26status%3Ddisabled&status=active#api-keys"],
  ["/accounts", "/providers#oauth-providers"],
  ["/models", "/combos#public-models"],
] as const;

test("old console addresses lead to the merged pages at the root, below prefixes, and behind a proxy that removes the prefix", async () => {
  ting = await startTing();
  for (const [mount, strip] of [["", false], ["/ting", false], ["/tools/ting", false], ["/ting", true], ["/tools/ting", true]] as const) {
    proxy = await startProxy(() => ting.origin, () => mount, undefined, {}, strip);
    ting.publicUrl.set(proxy.origin + mount);
    const browser = new Browser(proxy.origin, proxy.origin + mount);
    for (const [from] of MOVED) assert.equal((await browser.send("GET", from)).location, `${mount}/login`, `${from} without a session`);
    await browser.login();
    for (const [from, to] of MOVED) {
      const { status, location } = await browser.send("GET", from);
      assert.deepEqual([status, location], [303, mount + to], `${mount}${from} strip=${strip}`);
    }
    // Links that were already right are not redirected.
    for (const path of ["/endpoint?status=revoked", "/providers?id=x", "/combos?id=x"]) assert.equal((await browser.send("GET", path)).status, 200, path);
    assert.deepEqual(proxy.strayRequests, []);
    await proxy.close();
  }
  proxy = undefined;
});

test("the navigation has one entry per page, each one segment below the mount", async () => {
  ting = await startTing();
  assert.deepEqual(PAGES.map(({ label }) => label), ["Overview", "Endpoint", "Providers", "Quota tracker", "Combo Models", "Context modifiers", "Usage", "System pricing", "Console log", "Settings"]);
  for (const { path } of PAGES) assert.match(path, /^\/[a-z]+$/);
  const admin = new Client(ting.origin);
  await admin.login();
  for (const { path } of PAGES) assert.equal((await admin.send("GET", path)).text, `page ${path}`);
  // The old addresses have not become writable or lost their method check.
  for (const path of ["/keys", "/accounts", "/models"]) assert.equal((await admin.send("POST", path, {})).status, 405, path);
});
