// Requests that wait for a body or a password check while another process changes who may sign in, and where.
// Nothing here depends on time: each change happens at a known point of the waiting request.
import assert from "node:assert/strict";
import http from "node:http";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import { AdminAuth, INITIAL_PASSWORD } from "../../server/admin-auth.ts";
import { ApiKeys } from "../../server/api-keys.ts";
import { backupDatabase, restoreDatabase } from "../../server/backup.ts";
import { openDatabase } from "../../server/database.ts";
import { PublicUrlSetting } from "../../server/public-url.ts";
import { Browser, code } from "../support/http-browser.ts";
import { PASSWORD, startTing, type TestInstance } from "../support/ting.ts";

const HOST = "proxy.example.test:8182";
const PUBLIC_URL = `https://${HOST}`;
const OTHER_URL = "https://other.example.test";
const NEXT_PASSWORD = "synthetic-password-2";
/** What a proxy sends for a request to PUBLIC_URL. */
const PROXIED = { host: HOST, "x-forwarded-host": HOST, "x-forwarded-proto": "https", origin: PUBLIC_URL };
const SETUP = { initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD };

let ting: TestInstance;
/** A second handle, as another process has it. */
let other: DatabaseSync;
let onBody: (() => void) | undefined;

const start = async (bootstrapped: boolean) => {
  ting = await startTing({
    bootstrapped,
    extraRoutes: async ({ req }) => {
      const reading = onBody;
      onBody = undefined;
      if (reading) {
        // The server asks for the body only after it has checked the origin.
        const iterator = req.iterator.bind(req);
        req.iterator = (options) => (reading(), iterator(options));
      }
      return false;
    },
  });
  other = openDatabase(join(ting.dataDir, "ting.db"));
};
beforeEach(() => (onBody = undefined));
afterEach(async () => {
  other.close();
  await ting.stop();
});

const sessions = () => ting.db.prepare("SELECT count(*) n FROM sessions").get()!.n;
const send = (path: string, body: object, headers: Record<string, string> = PROXIED) => new Browser(ting.origin, ting.origin).send("POST", path, body, headers);

/** Sends a request whose body ends only after `change`, which runs once the server waits for that body. */
function whileBodyIsRead(path: string, body: object, change: () => unknown, headers: Record<string, string> = PROXIED): Promise<{ code: string; cookies: string[] }> {
  return new Promise((resolve, reject) => {
    const req = http.request(ting.origin + path, { method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (chunk) => (text += chunk)).on("end", () => resolve({ code: res.statusCode === 200 ? "ok" : JSON.parse(text).error.code, cookies: res.headersDistinct["set-cookie"] ?? [] }));
    });
    req.on("error", reject);
    onBody = () => void Promise.resolve().then(change).then(() => req.end(JSON.stringify(body)), reject);
    req.flushHeaders();
  });
}

/** Runs `change` when the next call of the method has begun its password work, which cannot have ended by then. */
function whilePasswordIsChecked(t: TestContext, method: "login" | "bootstrap" | "changePassword", change: () => void): void {
  const original = AdminAuth.prototype[method] as (...args: unknown[]) => Promise<unknown>;
  t.mock.method(AdminAuth.prototype, method, function (this: AdminAuth, ...args: unknown[]) {
    const pending = original.apply(this, args);
    change();
    return pending;
  }, { times: 1 });
}

const urls = () => new PublicUrlSetting(other);
const awayAndBack = () => {
  urls().set(OTHER_URL);
  urls().set(PUBLIC_URL);
};

test("a sign-in whose public URL changes while its body arrives gets no session, also if the URL is back by then", async () => {
  await start(true);
  for (const change of [() => urls().set(OTHER_URL), () => urls().set(null), awayAndBack]) {
    ting.publicUrl.set(PUBLIC_URL);
    const answer = await whileBodyIsRead("/api/login", { password: PASSWORD }, change);
    assert.deepEqual(answer, { code: "access_changed", cookies: [] }, String(change));
    assert.equal(sessions(), 0);
  }
  ting.publicUrl.set(PUBLIC_URL);
  assert.equal(code(await send("/api/login", { password: PASSWORD })), "ok", "a new request is judged by the current URL");
});

test("a sign-in whose public URL changes during the password check gets no session, also if the URL is back by then", async (t) => {
  await start(true);
  for (const change of [() => void urls().set(OTHER_URL), awayAndBack]) {
    ting.publicUrl.set(PUBLIC_URL);
    whilePasswordIsChecked(t, "login", change);
    const answer = await send("/api/login", { password: PASSWORD });
    assert.deepEqual([code(answer), answer.cookies, sessions()], ["access_changed", [], 0]);
  }
});

test("an address that is accepted for the first setup only never gets a session, whatever happens meanwhile", async () => {
  await start(false);
  let waited = false;
  const answer = await whileBodyIsRead("/api/login", { password: PASSWORD }, async () => {
    waited = true;
    await new AdminAuth(other).bootstrap(SETUP);
  });
  assert.deepEqual([answer, waited, sessions()], [{ code: "origin_rejected", cookies: [] }, false, 0]);
  // It can still see the state, which it needs for the setup.
  assert.equal((await new Browser(ting.origin, ting.origin).send("GET", "/api/session", undefined, PROXIED)).json.initialized, false);
  assert.equal(code(await send("/api/bootstrap", SETUP)), "ok");
  assert.equal(code(await send("/api/login", { password: PASSWORD })), "origin_rejected");
  assert.equal(code(await new Browser(ting.origin, ting.origin).login()), "ok", "the loopback address was never limited to the setup");
});

test("a first setup is refused if a reset or a new public URL came after its beginning", async (t) => {
  await start(false);
  const setUpAndReset = async () => {
    const auth = new AdminAuth(other);
    await auth.bootstrap({ ...SETUP, newPassword: NEXT_PASSWORD });
    auth.reset();
  };
  const input = { ...SETUP, publicUrl: PUBLIC_URL };
  const changes: [() => unknown, string][] = [[setUpAndReset, "a whole setup and its reset"], [() => new AdminAuth(other).reset(), "a reset"], [() => (urls().set(OTHER_URL), urls().set(null)), "a public URL that is gone again"]];
  for (const [change, name] of changes) {
    assert.deepEqual(await whileBodyIsRead("/api/bootstrap", input, change), { code: "access_changed", cookies: [] }, name);
    assert.deepEqual([ting.auth.isInitialized(), ting.publicUrl.get()], [false, null], name);
  }
  whilePasswordIsChecked(t, "bootstrap", () => new AdminAuth(other).reset());
  assert.equal(code(await send("/api/bootstrap", input)), "access_changed");
  assert.deepEqual([ting.auth.isInitialized(), ting.publicUrl.get()], [false, null]);
  assert.equal(code(await send("/api/bootstrap", input)), "ok", "the setup after the reset works");
});

test("without a server between them, a setup from before a reset cannot win over the state after it", async () => {
  await start(false);
  const old = ting.auth.bootstrap(SETUP);
  new AdminAuth(other).reset();
  await assert.rejects(old, { code: "access_changed" });
  assert.equal(ting.auth.isInitialized(), false);
  await new AdminAuth(other).bootstrap({ ...SETUP, newPassword: NEXT_PASSWORD });
  assert.ok((await ting.auth.login(NEXT_PASSWORD)).token);
});

test("a reset ends all sessions and whatever is under way, and keeps the public URL and all other data", async (t) => {
  await start(true);
  ting.publicUrl.set(PUBLIC_URL);
  const { secret } = new ApiKeys(ting.db).create("kept");
  const { token } = await ting.auth.login(PASSWORD);
  await ting.auth.login(PASSWORD);
  assert.equal(sessions(), 2);
  whilePasswordIsChecked(t, "login", () => new AdminAuth(other).reset());
  assert.equal(code(await send("/api/login", { password: PASSWORD })), "invalid_credentials");
  assert.deepEqual([sessions(), ting.auth.isInitialized(), ting.auth.findSession([token])], [0, false, null]);
  assert.equal(ting.publicUrl.get()?.href, PUBLIC_URL);
  assert.ok(new ApiKeys(ting.db).authenticate(secret));
  // The same password again is another setup, so a check of the earlier one does not count.
  await ting.auth.bootstrap(SETUP);
  whilePasswordIsChecked(t, "login", () => new AdminAuth(other).reset());
  const late = ting.auth.login(PASSWORD);
  const again = new AdminAuth(other).bootstrap(SETUP);
  await assert.rejects(late, { code: "invalid_credentials" });
  await again;
  assert.equal(sessions(), 0);
});

test("a restore is a change too, also if it brings back the state that a request has seen", async () => {
  await start(true);
  ting.publicUrl.set(PUBLIC_URL);
  const backup = join(ting.dataDir, "backup.db");
  await backupDatabase(join(ting.dataDir, "ting.db"), backup);
  const answer = await whileBodyIsRead("/api/login", { password: PASSWORD }, async () => {
    urls().set(OTHER_URL);
    await restoreDatabase(backup, join(ting.dataDir, "ting.db"), { acceptCredentialRollback: true });
  });
  assert.deepEqual([answer, ting.publicUrl.get()?.href, sessions()], [{ code: "access_changed", cookies: [] }, PUBLIC_URL, 0]);
});

test("a password change goes on working at every accepted address, and ends with the public URL that it began with", async (t) => {
  await start(true);
  ting.publicUrl.set(PUBLIC_URL);
  let current = PASSWORD;
  for (const [opened, headers, name] of [[ting.origin, PROXIED, "__Secure-ting_session"], [`${ting.origin}/setup`, {}, "ting_session"]] as const) {
    const browser = new Browser(ting.origin, opened);
    assert.equal(code(await browser.login(headers, current)), "ok");
    // /setup has no form for it, so the loopback recovery signs in only.
    if (opened === ting.origin) {
      const changed = await browser.send("POST", "/api/password", { currentPassword: current, newPassword: NEXT_PASSWORD }, headers);
      assert.equal(code(changed), "ok");
      current = NEXT_PASSWORD;
    }
    assert.ok(browser.cookie.startsWith(`${name}=`));
    assert.equal((await browser.send("GET", "/api/session", undefined, headers)).json.authenticated, true);
  }
  const browser = new Browser(ting.origin, ting.origin);
  await browser.login(PROXIED, current);
  whilePasswordIsChecked(t, "changePassword", awayAndBack);
  const refused = await browser.send("POST", "/api/password", { currentPassword: current, newPassword: "synthetic-password-3" }, PROXIED);
  assert.deepEqual([code(refused), refused.cookies, sessions()], ["invalid_credentials", [], 0]);
  assert.equal(code(await send("/api/login", { password: current })), "ok", "the password is unchanged");
});
