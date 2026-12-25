// The first password, set in the browser with the published initial password only, and the way back to that state.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { INITIAL_PASSWORD } from "../../server/admin-auth.ts";
import { ApiKeys } from "../../server/api-keys.ts";
import { Browser, code } from "../support/http-browser.ts";
import { PASSWORD, startTing, type StartOptions, type TestInstance } from "../support/ting.ts";

const ORIGIN = "https://proxy.example.test:8182";
const MOUNT = "/ting-router";
const PUBLIC_URL = ORIGIN + MOUNT;
const FORWARDED = { host: "proxy.example.test:8182", "x-forwarded-host": "proxy.example.test:8182", "x-forwarded-proto": "https", "x-forwarded-prefix": MOUNT, "x-forwarded-for": "203.0.113.9", origin: ORIGIN };
const INPUT = { initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD, publicUrl: PUBLIC_URL };

let ting: TestInstance;
afterEach(() => ting.stop());
const start = async (options: StartOptions = {}) => (ting = await startTing({ bootstrapped: false, peerAddress: "192.0.2.10", ...options }));
const setUp = (input: object = INPUT, headers: Record<string, string> = {}) => new Browser(ting.origin, ting.origin).send("POST", "/api/bootstrap", input, { ...FORWARDED, ...headers });
const login = (password: string, headers: Record<string, string> = {}) => new Browser(ting.origin, ting.origin).login({ ...FORWARDED, ...headers }, password);

test("behind a proxy with a public name, the first password and the public URL are set together, without a token or a session", async () => {
  await start();
  const { secret } = new ApiKeys(ting.db).create("before");
  assert.equal(code(await login(INITIAL_PASSWORD)), "origin_rejected", "the address is accepted for the setup only");
  assert.equal(code(await new Browser(ting.origin, ting.origin).login({}, INITIAL_PASSWORD)), "bootstrap_required");
  for (const [change, expected] of [
    [{ initialPassword: "wrong" }, "bootstrap_rejected"],
    [{ initialPassword: PASSWORD }, "bootstrap_rejected"],
    [{ newPassword: INITIAL_PASSWORD }, "weak_password"],
    [{ newPassword: "short" }, "weak_password"],
    [{ publicUrl: `${PUBLIC_URL}/../x` }, "invalid_public_url"],
    [{ publicUrl: 5 }, "invalid_field"],
  ] as const) {
    const refused = await setUp({ ...INPUT, ...change });
    assert.equal(code(refused), expected);
    assert.deepEqual(refused.cookies, []);
    assert.deepEqual([ting.auth.isInitialized(), ting.publicUrl.get()], [false, null], "nothing is stored by a refusal");
  }
  const done = await setUp();
  assert.equal(code(done), "ok");
  assert.equal(done.json.configured, PUBLIC_URL);
  assert.deepEqual(done.cookies, [], "the setup signs nobody in");
  assert.equal(ting.publicUrl.get()?.href, PUBLIC_URL);
  assert.equal(code(await setUp({ ...INPUT, newPassword: "another-password-1" })), "already_initialized");
  assert.equal(code(await login(INITIAL_PASSWORD)), "invalid_credentials");
  assert.match((await login(PASSWORD)).cookies[0]!, /^__Secure-ting_session=[\w-]{43}; Path=\/ting-router; .*; Secure$/);
  assert.equal(code(await login(secret)), "invalid_credentials", "an API key is no admin password");
});

test("the first run accepts only the browser origin of the address that was opened", async () => {
  await start();
  for (const headers of [
    { origin: "https://evil.example" }, { origin: "null" }, { origin: "http://proxy.example.test:8182" }, { origin: "https://proxy.example.test" }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" },
    { "x-forwarded-host": "a.example, proxy.example.test:8182" }, { "x-forwarded-host": "user@proxy.example.test:8182" }, { "x-forwarded-host": "proxy.example.test:8182/" }, { "x-forwarded-host": "" },
    { "x-forwarded-proto": "https, http" }, { "x-forwarded-proto": "HTTPS" }, { "x-forwarded-proto": "ftp" }, { "x-forwarded-proto": "" },
  ] as Record<string, string>[]) {
    assert.equal(code(await setUp(INPUT, headers)), "origin_rejected", JSON.stringify(headers));
  }
  assert.equal(ting.auth.isInitialized(), false);
  // Without forwarding headers, Host names the address, and the browser alone knows the scheme.
  const plain = new Browser(ting.origin, "https://router.example/");
  assert.equal(code(await plain.send("POST", "/api/bootstrap", INPUT, { origin: "https://other.example" })), "origin_rejected");
  assert.equal(code(await plain.send("POST", "/api/bootstrap", { ...INPUT, publicUrl: "https://router.example" })), "ok");
  assert.equal(ting.publicUrl.get()?.href, "https://router.example");
});

test("of several first setups at once, one wins with its password and its public URL", async () => {
  await start();
  const attempts = [1, 2, 3, 4].map((n) => ({ ...INPUT, newPassword: `synthetic-password-${n}`, publicUrl: `${ORIGIN}/mount-${n}` }));
  const results = (await Promise.all(attempts.map((input) => setUp(input)))).map(code);
  assert.deepEqual(results.toSorted(), ["already_initialized", "already_initialized", "already_initialized", "ok"]);
  const winner = attempts[results.indexOf("ok")]!;
  assert.equal(ting.publicUrl.get()?.href, winner.publicUrl);
  assert.ok((await ting.auth.login(winner.newPassword)).token);
});

test("a failure while the public URL is stored leaves no password behind", async (t) => {
  await start();
  t.mock.method(console, "error", () => undefined);
  ting.db.exec("CREATE TRIGGER broken BEFORE INSERT ON settings BEGIN SELECT RAISE(ABORT, 'synthetic'); END");
  assert.equal((await setUp()).status, 500);
  assert.deepEqual([ting.auth.isInitialized(), ting.publicUrl.get()], [false, null]);
  ting.db.exec("DROP TRIGGER broken");
  assert.equal(code(await setUp()), "ok");
});

test("the loopback default is not stored as a public URL, so other addresses go on working", async () => {
  await start();
  for (const host of ["127.0.0.1", "localhost"]) {
    const local = new Browser(ting.origin, `http://${host}:${ting.port}`);
    assert.equal(code(await local.send("POST", "/api/bootstrap", { ...INPUT, publicUrl: `http://${host}:${ting.port}` })), "ok");
    assert.equal(ting.publicUrl.get(), null);
    ting.auth.reset();
  }
});

test("guesses of the first setup are limited", async () => {
  await start();
  let last = await setUp({ ...INPUT, initialPassword: "guess" });
  for (let i = 0; i < 12 && last.status === 403; i++) last = await setUp({ ...INPUT, initialPassword: "guess" });
  assert.equal(code(last), "too_many_attempts");
});

test("a reset ends every session on the running server and returns to the first setup, with everything else kept", async () => {
  await start();
  await setUp();
  const { secret } = new ApiKeys(ting.db).create("kept");
  const browser = new Browser(ting.origin, ting.origin);
  await browser.login(FORWARDED);
  const list = () => browser.send("GET", "/api/keys", undefined, FORWARDED);
  assert.equal((await list()).status, 200);
  // The reset renews only the revision, which ends what is under way.
  const others = () => ["settings WHERE name <> 'access_revision'", "api_keys"].map((table) => JSON.stringify(ting.db.prepare(`SELECT * FROM ${table}`).all()));
  const before = others();

  ting.auth.reset();
  assert.deepEqual(others(), before);
  assert.equal((await list()).status, 401);
  assert.equal((await browser.send("GET", "/", undefined, FORWARDED)).location, `${MOUNT}/login`);
  assert.equal(code(await login(PASSWORD)), "bootstrap_required");
  assert.equal(code(await login(INITIAL_PASSWORD)), "bootstrap_required");
  // The address is configured, so the headers of a request cannot name another one.
  const evil = { host: "evil.example", "x-forwarded-host": "evil.example", origin: "https://evil.example" };
  assert.equal(code(await setUp(INPUT, evil)), "origin_rejected");
  assert.equal((await browser.send("GET", "/v1/models", undefined, { ...FORWARDED, authorization: `Bearer ${secret}` })).status, 200);
  assert.equal(code(await setUp({ ...INPUT, newPassword: "synthetic-password-2" })), "ok");
  assert.equal(code(await login(PASSWORD)), "invalid_credentials");
  assert.equal(code(await login("synthetic-password-2")), "ok");
  assert.equal((await list()).status, 401, "the session from before the reset stays ended");
});

test("a sign-in or password change that is under way cannot survive a reset", async () => {
  await start();
  await setUp();
  const { token } = await ting.auth.login(PASSWORD);
  const pending = [ting.auth.login(PASSWORD), ting.auth.changePassword(token, PASSWORD, "synthetic-password-2")];
  ting.auth.reset();
  for (const { status } of await Promise.allSettled(pending)) assert.equal(status, "rejected");
  assert.equal(ting.auth.isInitialized(), false);
  assert.equal(ting.db.prepare("SELECT count(*) n FROM sessions").get()?.n, 0);
});

test("the setup leaves no password in the process output or the console log", async (t) => {
  const lines: string[] = [];
  for (const method of ["log", "warn", "error", "info"] as const) t.mock.method(console, method, (...args: unknown[]) => void lines.push(args.join(" ")));
  await start();
  await setUp({ ...INPUT, initialPassword: "mistyped-initial" });
  await setUp();
  const browser = new Browser(ting.origin, ting.origin);
  await browser.login(FORWARDED);
  const text = lines.join("\n") + (await browser.send("GET", "/api/console", undefined, FORWARDED)).text;
  for (const value of [INITIAL_PASSWORD, PASSWORD, "mistyped-initial"]) assert.equal(text.includes(value), false);
});
