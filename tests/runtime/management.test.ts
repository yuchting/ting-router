// What an operator and a client do behind a reverse proxy, from the first visit on, with one build for every kind of mount.
// The nginx rules are those of the README. Without nginx, the same steps still run behind a proxy written for the tests.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { chromium, type Browser } from "playwright-core";
import { INITIAL_PASSWORD } from "../../server/admin-auth.ts";
import { ApiKeys } from "../../server/api-keys.ts";
import { createNextRenderer } from "../../server/next-renderer.ts";
import { Providers } from "../../server/providers.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { PAGES } from "../../shared/pages.ts";
import { launchOptions } from "../support/browser.ts";
import { createCertificate, trust } from "../support/egress-fixtures.ts";
import { json, sse, startUpstream, TOOL_ANSWER, type FakeUpstream } from "../support/fake-upstream.ts";
import { createFixtureRoutes } from "../support/fixture-routes.ts";
import { findNginx, readmeRules, startNginx } from "../support/nginx.ts";
import { startProxy, type Listening } from "../support/proxy.ts";
import { PASSWORD, startTing } from "../support/ting.ts";

const HOST = "proxy.example.test";
const nginx = findNginx();
const certificate = createCertificate(HOST, "127.0.0.1");
/** The rules of the README for a prefix, with the address of a test server. */
const sample = (mount: string) => (upstream: string) => readmeRules(mount).replaceAll("http://127.0.0.1:9175", upstream);

let renderer: Awaited<ReturnType<typeof createNextRenderer>>;
let browser: Browser;
let upstream: FakeUpstream;
let untrust: () => void;
const buildId = () => readFileSync(new URL("../../.next/BUILD_ID", import.meta.url), "utf8");
let initialBuildId: string;

before(async () => {
  initialBuildId = buildId();
  untrust = trust(certificate);
  upstream = await startUpstream();
  renderer = await createNextRenderer();
  browser = await chromium.launch({ ...launchOptions(), args: [`--host-resolver-rules=MAP ${HOST} 127.0.0.1`] });
});
after(async () => {
  await browser?.close();
  await renderer?.close();
  await upstream?.close();
  untrust?.();
});

const TARGETS: { name: string; scheme: "http" | "https"; mount: string; strip: boolean; real: boolean }[] = [
  { name: "a proxy that removes the prefix", scheme: "https", mount: "/ting-router", strip: true, real: false },
  { name: "a proxy that removes the prefix", scheme: "http", mount: "/ting-router", strip: true, real: false },
  { name: "a proxy for a whole domain", scheme: "http", mount: "", strip: false, real: false },
  { name: "nginx that removes the prefix", scheme: "https", mount: "/ting-router", strip: true, real: true },
  { name: "nginx that removes the prefix", scheme: "http", mount: "/ting-router", strip: true, real: true },
  { name: "nginx that keeps the prefix", scheme: "https", mount: "/ting", strip: false, real: true },
];

for (const { name, scheme, mount, strip, real } of TARGETS) {
  test(`${scheme}, ${name}: first visit, sign-in, console, SDKs, logout and reset`, { skip: real && !nginx ? "no nginx" : false }, async () => {
    const rules = real ? sample(mount) : null;
    const fixtures = createFixtureRoutes({ aborted: 0, authorize: () => false });
    const ting = await startTing({ renderer, bootstrapped: false, privateUpstreams: new Set([upstream.origin]), extraRoutes: async (context) => context.path.startsWith("/fixture/") && fixtures(context) });
    const tls = scheme === "https" ? certificate : undefined;
    const proxy: Listening & { strayRequests?: string[] } = rules ? await startNginx(nginx!, rules(ting.origin), tls) : await startProxy(() => ting.origin, () => mount, tls, {}, strip);
    const publicUrl = proxy.origin.replace("127.0.0.1", HOST) + mount;
    const local = proxy.origin + mount;
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    try {
      const page = await context.newPage();
      const problems: string[] = [];
      page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
      page.on("response", (response) => void (response.status() >= 400 && problems.push(`${response.status()} ${response.url()}`)));
      page.on("request", (request) => void (request.url() !== publicUrl && !request.url().startsWith(`${publicUrl}/`) && !request.url().startsWith("data:") && problems.push(`outside the mount: ${request.url()}`)));

      // The first visit, with nothing prepared on the server.
      const setUp = async (password: string) => {
        await page.goto(publicUrl);
        assert.equal(page.url(), `${publicUrl}/login`);
        await page.getByText("First login password: 123456", { exact: true }).waitFor({ timeout: 5_000 });
        await page.waitForFunction(() => Boolean((document.querySelector("[name=publicUrl]") as HTMLInputElement | null)?.value), undefined, { timeout: 5_000 });
        assert.equal(await page.getByLabel("Public base URL").inputValue(), publicUrl);
        assert.equal(await page.getByLabel(/token/i).count(), 0);
        await page.getByLabel("First login password").fill(INITIAL_PASSWORD);
        await page.getByLabel("New password (at least 12 characters)").fill(password);
        await page.getByRole("button", { name: "Set admin password" }).click();
        await page.getByRole("button", { name: "Sign in" }).waitFor();
        assert.equal(page.url(), `${publicUrl}/login`);
        assert.equal(await page.getByText("123456").count(), 0);
        assert.deepEqual(await context.cookies(), [], "the setup signs nobody in");
      };
      const signIn = async (password: string) => {
        await page.getByLabel("Password").fill(password);
        await page.getByRole("button", { name: "Sign in" }).click();
        await page.waitForURL(`${publicUrl}/management`);
        await page.waitForLoadState("networkidle");
      };
      await setUp(PASSWORD);
      assert.equal(ting.publicUrl.get()?.href, publicUrl);
      await page.getByText("Help", { exact: true }).click();
      await page.getByText("./sop.sh reset-admin-password --confirm", { exact: true }).waitFor();
      await signIn(PASSWORD);
      const cookies = (await context.cookies()).map(({ name, path, secure, httpOnly, sameSite }) => ({ name, path, secure, httpOnly, sameSite }));
      assert.deepEqual(cookies, [{ name: scheme === "https" ? "__Secure-ting_session" : "ting_session", path: mount || "/", secure: scheme === "https", httpOnly: true, sameSite: "Strict" }]);

      // With a session, the root and the login page open the console, and every page works below the mount.
      for (const path of ["", "/", "/login"]) {
        await page.goto(publicUrl + path);
        assert.equal(page.url(), `${publicUrl}/management`);
      }
      for (const { label, path } of PAGES) {
        await page.getByRole("navigation").getByRole("link", { name: label }).click();
        await page.waitForURL(publicUrl + path);
        assert.equal(await page.getByRole("heading", { level: 1 }).textContent(), label);
      }
      await page.goto(`${publicUrl}/keys/?status=revoked`);
      assert.equal(page.url(), `${publicUrl}/endpoint?status=revoked#api-keys`);

      // Clients.
      const { secret } = new ApiKeys(ting.db).create("sdk");
      const providers = new Providers(ting.db, new SecretStore(ting.db, join(ting.dataDir, "provider.key")), new Set([upstream.origin]));
      const { id } = providers.create({ name: "one", format: "anthropic-messages", baseUrl: upstream.origin, apiKey: "sk-synthetic" });
      providers.setModels(id, [{ upstreamModel: "real-model", alias: "public-model" }]);
      const answer = TOOL_ANSWER["anthropic-messages"];
      const messages = [{ role: "user" as const, content: "hi" }];
      const anthropic = new Anthropic({ apiKey: secret, baseURL: local, maxRetries: 0 });
      upstream.requests.length = 0;
      upstream.reply = json(answer.body);
      const message = await anthropic.messages.create({ model: "public-model", max_tokens: 9, messages });
      assert.equal(message.content[0]?.type === "text" && message.content[0].text, "Looking up.");
      assert.deepEqual([upstream.requests.length, upstream.requests[0]!.method, upstream.requests[0]!.body.messages], [1, "POST", messages]);
      // The provider never ends its answer, so nothing on the way may wait for the end.
      upstream.reply = sse(answer.events.slice(0, answer.events.findIndex((event) => event.includes("Looking ")) + 1), { end: false });
      const stream = await anthropic.messages.create({ model: "public-model", max_tokens: 9, messages, stream: true }, { signal: AbortSignal.timeout(10_000) });
      let received = "";
      for await (const event of stream) if ((received += JSON.stringify(event)).includes("Looking ")) break;
      assert.match(received, /Looking /);
      upstream.reply = sse(answer.events);
      const openai = new OpenAI({ apiKey: secret, baseURL: `${local}/v1`, maxRetries: 0 });
      let text = "";
      for await (const chunk of await openai.chat.completions.create({ model: "public-model", messages, stream: true })) text += chunk.choices[0]?.delta.content ?? "";
      assert.equal(text, "Looking up.");
      assert.deepEqual((await openai.models.list()).data.map(({ id }) => id), ["public-model"]);
      const raw = (path: string, init: RequestInit = {}) => fetch(local + path, { redirect: "manual", ...init });
      for (const init of [{}, { method: "POST", body: "{}" }]) {
        const denied = await raw(init.method ? "/v1/messages" : "/v1/models", init);
        assert.deepEqual([denied.status, denied.headers.get("location")], [401, null]);
      }
      const body = JSON.stringify({ text: "h\u00e9llo" });
      const echo = await raw("/fixture/echo?a=1&b=%2Fx", { method: "PUT", body, headers: { "content-type": "application/json" } });
      assert.deepEqual(await echo.json(), { method: "PUT", search: "?a=1&b=%2Fx", body, type: "application/json" });

      // Canonical addresses. The proxy itself adds the slash to the mount root.
      if (mount) {
        const root = await raw("?a=1&b=%2Fx");
        assert.deepEqual([root.status, root.headers.get("location")], [308, `${mount}/?a=1&b=%2Fx`]);
        assert.equal((await fetch(`${local}s/login`, { redirect: "manual" })).status, 418, "another prefix that only begins like this one");
        assert.equal((await raw("/setup")).status, 404);
      }
      for (const [path, location] of [["/", "/login"], ["/keys", "/login"], ["/keys/", "/keys"]] as const) {
        assert.equal(new URL((await raw(path)).headers.get("location")!, proxy.origin).href, local + location);
      }

      // Logout ends the session in the browser and on the server.
      await page.goto(`${publicUrl}/settings`);
      const [session] = await context.cookies();
      await page.getByRole("main").getByRole("button", { name: "Log out" }).click();
      await page.waitForURL(`${publicUrl}/login`);
      assert.deepEqual(await context.cookies(), []);
      await context.addCookies([session!]);
      await page.goto(`${publicUrl}/keys`);
      assert.equal(page.url(), `${publicUrl}/login`);
      await context.clearCookies();

      // A reset while the server runs and somebody is signed in.
      await page.reload();
      await signIn(PASSWORD);
      ting.auth.reset();
      await page.goto(`${publicUrl}/keys`);
      assert.equal(page.url(), `${publicUrl}/login`);
      await context.clearCookies();
      await setUp("synthetic-password-2");
      await signIn("synthetic-password-2");
      assert.equal(ting.publicUrl.get()?.href, publicUrl);
      assert.deepEqual(problems, []);
      assert.deepEqual(proxy.strayRequests?.filter((path) => path !== `${mount}s/login`) ?? [], []);
      assert.equal(buildId(), initialBuildId);
      console.log(`${name} ${scheme} mount=${mount || "/"} build=${initialBuildId}`);
    } finally {
      await context.close();
      await proxy.close();
      await ting.stop();
    }
  });
}

test("a corrected address is saved and linked, a refused one keeps the form, and a link from another site finds the session", async () => {
  const ting = await startTing({ renderer, bootstrapped: false });
  const other = await startProxy(() => ting.origin, () => "/tools/ting", undefined, {}, true);
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(ting.origin);
    await page.waitForFunction(() => Boolean((document.querySelector("[name=publicUrl]") as HTMLInputElement | null)?.value));
    assert.equal(await page.getByLabel("Public base URL").inputValue(), ting.origin);
    const publicUrl = `${other.origin.replace("127.0.0.1", HOST)}/tools/ting`;
    await page.getByLabel("First login password").fill(INITIAL_PASSWORD);
    await page.getByLabel("New password (at least 12 characters)").fill(PASSWORD);
    await page.getByLabel("Public base URL").fill(`${ting.origin}/setup`);
    await page.getByRole("button", { name: "Set admin password" }).click();
    await page.getByRole("alert").filter({ hasText: "reserved" }).waitFor();
    assert.equal(ting.auth.isInitialized(), false);
    await page.getByLabel("Public base URL").fill(publicUrl);
    await page.getByRole("button", { name: "Set admin password" }).click();
    await page.getByRole("link", { name: `${publicUrl}/` }).click();
    await page.waitForURL(`${publicUrl}/login`);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL(`${publicUrl}/management`);
    // The browser leaves SameSite=Strict cookies out of the first request after a link from elsewhere.
    await page.goto(`${ting.origin}/setup`);
    await page.evaluate((href) => {
      document.body.innerHTML = `<a href="${href}/">link</a>`;
    }, publicUrl);
    await page.getByRole("link", { name: "link" }).click();
    await page.waitForURL(`${publicUrl}/management`);
  } finally {
    await context.close();
    await other.close();
    await ting.stop();
  }
});
