import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { INITIAL_PASSWORD } from "../../server/admin-auth.ts";
import { APPLICATION_ID, LATEST_VERSION, openDatabase } from "../../server/database.ts";
import { startSocksProxy } from "../support/egress-fixtures.ts";
import { json, startUpstream, TOOL_ANSWER } from "../support/fake-upstream.ts";
import { addStaleAccounts, STALE, STALE_TOKENS } from "../support/stale-accounts.ts";
import { tempDir } from "../support/temp.ts";
import { Client, freePort, PASSWORD } from "../support/ting.ts";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../..", import.meta.url));
let dir: ReturnType<typeof tempDir>;
let env: NodeJS.ProcessEnv;
let origin: string;
let child: ChildProcess | undefined;
let output = "";

const cli = async (...args: string[]) => (await run(process.execPath, ["server/cli.ts", ...args], { cwd: root, env })).stdout.trim();

async function start(cwd = root): Promise<void> {
  child = spawn(process.execPath, ["server/main.ts"], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout!.on("data", (data) => (output += data));
  child.stderr!.on("data", (data) => (output += data));
  for (let i = 0; i < 200; i++) {
    assert.equal(child.exitCode, null, output);
    if (await fetch(`${origin}/setup`).then((r) => r.ok, () => false)) return;
    await delay(50);
  }
  assert.fail(`server did not start: ${output}`);
}

async function stop(): Promise<void> {
  if (!child || child.exitCode !== null) return;
  const exit = once(child, "exit");
  child.kill("SIGTERM");
  assert.deepEqual(await exit, [0, null]);
  child = undefined;
}

beforeEach(async () => {
  dir = tempDir();
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  env = { PATH: process.env.PATH, NODE_ENV: "production", TING_HOST: "127.0.0.1", TING_PORT: String(port), TING_DATA_DIR: dir.path };
  output = "";
});
afterEach(async () => {
  await stop();
  dir.remove();
});

test("the production process bootstraps, persists, recovers, and has no fixtures", async () => {
  await start();
  const client = new Client(origin);
  assert.equal((await client.send("POST", "/api/bootstrap", { initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD })).status, 200);
  assert.equal((await client.login()).status, 200);
  assert.match((await client.send("GET", "/endpoint")).text, /<h1/);
  const { key } = (await client.send("POST", "/api/keys", { name: "persisted" })).json;
  const backup = join(dir.path, "backup.db");
  await cli("backup", backup);
  assert.equal((await client.send("DELETE", `/api/keys/${key.id}`)).status, 200);

  await stop();
  await start();
  assert.equal((await client.send("GET", "/api/keys")).json.keys[0].status, "revoked", "sessions and keys survive a restart");

  // Local operator commands act on the running server.
  await cli("set-public-url", "https://example.com/ting");
  assert.equal((await client.send("GET", "/keys")).status, 404);
  assert.equal((await new Client(`${origin}/ting`).send("GET", "/keys")).headers.get("location"), "/ting/login");
  await assert.rejects(cli("restore", backup), /--accept-credential-rollback/);
  await assert.rejects(cli("restore", backup, "--yes"), /Usage/);
  assert.equal((await new Client(`${origin}/ting`).login()).status, 200, "a refused restore changes nothing");
  await cli("restore", backup, "--accept-credential-rollback");
  assert.equal((await client.login()).status, 200);
  assert.equal((await client.send("GET", "/api/keys")).json.keys[0].status, "active");
  await cli("set-public-url", "https://example.com/ting");
  await cli("reset-public-url");
  assert.equal((await client.login()).status, 200);
  assert.equal(output.includes(INITIAL_PASSWORD), false);
  assert.equal(output.includes(PASSWORD), false);
  assert.equal(existsSync(backup), true);
});

test("reset-admin-password returns a running server to the first setup, and changes nothing without --confirm or a database", async () => {
  await assert.rejects(cli("reset-admin-password", "--confirm"), /There is no database/);
  assert.equal(existsSync(join(dir.path, "ting.db")), false, "a wrong path must not create an empty database");
  await start();
  assert.match(output, /No admin password is set/);
  const external = "https://proxy.example.test:8182/ting-router";
  const admin = new Client(`${origin}/ting-router`);
  assert.equal((await new Client(origin).send("POST", "/api/bootstrap", { initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD })).status, 200);
  await cli("set-public-url", external);
  assert.equal((await admin.login()).status, 200);
  const { secret } = (await admin.send("POST", "/api/keys", { name: "kept" })).json;
  for (const wrong of [[], ["--yes"], ["--confirm", "more"]]) await assert.rejects(cli("reset-admin-password", ...wrong), /Usage/);
  assert.equal((await admin.send("GET", "/api/keys")).status, 200, "nothing was changed");

  const said = await cli("reset-admin-password", "--confirm");
  assert.ok(said.includes(join(dir.path, "ting.db")));
  assert.equal(said.includes(INITIAL_PASSWORD), false);
  assert.equal((await admin.send("GET", "/api/keys")).status, 401);
  assert.match((await admin.send("GET", "/login")).text, /First login password: (?:<!-- -->)?123456/);
  assert.equal((await admin.login()).json.error.code, "bootstrap_required");
  assert.equal((await admin.send("POST", "/api/bootstrap", { initialPassword: INITIAL_PASSWORD, newPassword: "synthetic-password-2" })).status, 200);
  assert.doesNotMatch((await admin.send("GET", "/login")).text, /123456/);
  assert.equal((await admin.login("synthetic-password-2")).status, 200);
  assert.equal((await admin.send("GET", "/api/public-url")).json.configured, external);
  assert.equal((await admin.send("GET", "/v1/models", undefined, { "x-api-key": secret })).status, 200);
});

test("reset-admin-password refuses a file that is not a database of this release, and leaves its content, mode and directory as they are", async () => {
  const file = join(dir.path, "ting.db");
  const create = (sql: string) => {
    const raw = new DatabaseSync(file);
    raw.exec(sql);
    raw.close();
  };
  const current = () => {
    openDatabase(file).close();
    // One file, so that its content can be compared.
    create("PRAGMA journal_mode = DELETE; INSERT INTO admin VALUES (1, 'synthetic', 1)");
  };
  const cases: [string, () => void, RegExp][] = [
    ["empty", () => writeFileSync(file, ""), /not a ting-router database/],
    ["no database", () => writeFileSync(file, "synthetic text ".repeat(100)), /not a database/],
    ["another application", () => create("CREATE TABLE admin (id INTEGER); CREATE TABLE sessions (id INTEGER); INSERT INTO admin VALUES (1)"), /not a ting-router database/],
    ["another application with the same version", () => (current(), create("PRAGMA application_id = 1")), /not a ting-router database/],
    ["an older schema", () => (current(), create("DROP TABLE vendor_headers; DROP TABLE provider_routing; DROP TABLE provider_connections; DROP TABLE provider_accounts; DROP TABLE accounts; DROP TABLE vendor_apps; PRAGMA user_version = 5")), /has to be upgraded first/],
    ["a newer schema", () => (current(), create(`PRAGMA user_version = ${LATEST_VERSION + 1}`)), /is newer than this release supports/],
    ["a changed schema", () => (current(), create("CREATE TRIGGER t AFTER DELETE ON admin BEGIN DELETE FROM api_keys; END")), /does not match schema version/],
    ["the version of this release without its tables", () => create(`PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = ${LATEST_VERSION}`), /does not match schema version/],
  ];
  for (const [name, prepare, expected] of cases) {
    dir.remove();
    mkdirSync(dir.path);
    prepare();
    chmodSync(file, 0o640);
    const state = () => {
      const { mode, mtimeMs, ino } = statSync(file);
      return [readdirSync(dir.path), readFileSync(file, "base64"), mode, mtimeMs, ino];
    };
    const before = state();
    await assert.rejects(cli("reset-admin-password", "--confirm"), (error: Error) => expected.test(error.message) && /Nothing was changed/.test(error.message), name);
    assert.deepEqual(state(), before, name);
  }
  dir.remove();
  await assert.rejects(cli("reset-admin-password", "--confirm"), /There is no database/);
  assert.equal(existsSync(dir.path), false, "not even the directory is created");
  mkdirSync(join(dir.path, "ting.db"), { recursive: true });
  await assert.rejects(cli("reset-admin-password", "--confirm"), /cannot be opened.*Nothing was changed/);
});

test("reset-admin-password changes only what belongs to the sign-in, or nothing if another process holds the database", async () => {
  const file = join(dir.path, "ting.db");
  const db = openDatabase(file);
  const count = (table: string) => db.prepare(`SELECT count(*) n FROM ${table}`).get()!.n;
  db.exec(`INSERT INTO admin VALUES (1, 'synthetic', 1); INSERT INTO sessions VALUES (x'01', 1, 1, 1), (x'02', 1, 1, 1);
    INSERT INTO settings VALUES ('public_base_url', '"https://example.com/ting"', 1), ('other', '{}', 1); INSERT INTO api_keys VALUES ('k', 'kept', x'03', 'h', 'active', 1, 1);`);
  try {
    chmodSync(file, 0o640);
    db.exec("BEGIN IMMEDIATE");
    await assert.rejects(cli("reset-admin-password", "--confirm"), /database is locked.*Nothing was changed/);
    db.exec("ROLLBACK");
    assert.deepEqual([count("admin"), count("sessions"), count("settings")], [1, 2, 2]);
    await cli("reset-admin-password", "--confirm");
    assert.deepEqual([count("admin"), count("sessions"), count("api_keys")], [0, 0, 1]);
    assert.deepEqual(db.prepare("SELECT name, updated_at FROM settings WHERE name <> 'access_revision' ORDER BY name").all().map((row) => ({ ...row })), [{ name: "other", updated_at: 1 }, { name: "public_base_url", updated_at: 1 }]);
    assert.equal(statSync(file).mode & 0o777, 0o640);
    assert.equal(db.prepare("PRAGMA user_version").get()!.user_version, LATEST_VERSION);
  } finally {
    db.close();
  }
});

test("the production process has no fixture routes at root or under a prefix", async () => {
  await cli("set-public-url", origin);
  await start();
  // Same routes, methods and bodies that tests/support/fixture-routes.ts answers in test processes.
  const message = { model: "fixture", stream: true, messages: [{ role: "user", content: "hi" }] };
  const requests: [method: string, path: string, body?: unknown][] = [
    ["GET", "/fixture/slow-stream"],
    ["GET", "/fixture/echo?a=1"],
    ...["POST", "PUT", "PATCH", "DELETE"].map((method): [string, string, unknown] => [method, "/fixture/echo?a=1", { text: "x" }]),
  ];
  // These paths are real now. The fixtures' model must be unknown and unanswered.
  const inference: [path: string, body: object][] = [["/v1/chat/completions", message], ["/v1/messages", { ...message, max_tokens: 8 }]];
  const input = { initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD };
  assert.equal((await new Client(origin).send("POST", "/api/bootstrap", input)).status, 200);
  for (const mount of ["", "/ting"]) {
    await cli("set-public-url", origin + mount);
    const client = new Client(origin + mount);
    await client.login();
    const { secret } = (await client.send("POST", "/api/keys", { name: "sdk" })).json;
    for (const [method, path, body] of requests) {
      for (const headers of [{ authorization: `Bearer ${secret}` }, { "x-api-key": secret, "anthropic-version": "2023-06-01" }]) {
        const response = await client.send(method, path, body, headers as Record<string, string>);
        assert.equal(response.status, 404, `${method} ${mount}${path}`);
        assert.equal(response.json.error.code, "not_found");
      }
    }
    for (const [path, body] of inference) {
      const response = await client.send("POST", path, body, { "x-api-key": secret, "anthropic-version": "2023-06-01" });
      assert.equal(response.status, 404, `${mount}${path}`);
      assert.match(response.json.error.message, /model "fixture" does not exist/);
    }
    assert.deepEqual((await client.send("GET", "/v1/models", undefined, { "x-api-key": secret })).json.data, []);
    // Production wires all 7 OAuth vendor adapters by default.
    const { vendors, accounts } = (await client.send("GET", "/api/accounts")).json;
    assert.deepEqual(
      vendors.map(({ id }: any) => id),
      ["chatgpt", "codex", "github-copilot", "claude", "google-ai-ultra", "google-antigravity", "xai"],
    );
    assert.deepEqual([accounts, (await client.send("GET", "/api/quota")).json.reports], [[], []]);
    assert.equal((await client.send("POST", "/api/accounts/authorizations", { vendor: "synthetic", flow: "callback", label: "x", confirmed: true })).json.error.code, "unsupported_vendor");
  }
});

test("the production process starts with accounts of an earlier version, contacts nobody for them, and still serves API keys", async () => {
  const proxy = await startSocksProxy();
  const upstream = await startUpstream();
  upstream.reply = json(TOOL_ANSWER["openai-chat"].body);
  const port = await freePort();
  Object.assign(env, { TING_TLS_PROXY_PORT: String(port), TING_PRIVATE_UPSTREAMS: upstream.origin });
  try {
    await cli("set-public-url", "https://example.com/ting");
      const db = openDatabase(join(dir.path, "ting.db"));
    addStaleAccounts(db, dir.path);
    // ChatGPT is now a production vendor, so move the stale fixture to a removed vendor ID.
    db.prepare("UPDATE accounts SET vendor = 'removed-vendor' WHERE id = ?").run(STALE.fresh);
    db.close();
    await start();
    const client = new Client(`http://127.0.0.1:${port}/ting`, "https://example.com", { "x-forwarded-proto": "https" });
    assert.equal((await client.send("POST", "/api/bootstrap", { initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD })).status, 200);
    assert.equal((await client.login()).status, 200);
    await client.send("PUT", "/api/egress", { enabled: true, proxyUrl: proxy.url, testUrl: upstream.origin });
    const { id } = (await client.send("POST", "/api/providers", { name: "Key", format: "openai-chat", baseUrl: `${upstream.origin}/v1`, apiKey: "sk-synthetic" })).json.provider;
    await client.send("PUT", `/api/providers/${id}/models`, { models: [{ upstreamModel: "other", alias: "key-model" }] });
    const authorization = `Bearer ${(await client.send("POST", "/api/keys", { name: "sdk" })).json.secret}`;
    const ask = async (model: string) => (await client.send("POST", "/v1/chat/completions", { model, messages: [{ role: "user", content: "hi" }] }, { authorization })).status;
    assert.deepEqual((await client.send("GET", "/v1/models", undefined, { authorization })).json.data.map(({ id }: any) => id), ["key-model"]);
    assert.deepEqual([await ask("stale-plan"), await ask("stale-other"), await ask("stale-combo")], [404, 404, 503]);
    for (const id of Object.values(STALE)) {
      assert.equal((await client.send("POST", `/api/accounts/${id}/check`, {})).json.error.code, "account_unsupported");
      assert.equal((await client.send("POST", `/api/quota/${id}/refresh`, {})).json.report.state, "unsupported");
      assert.equal((await client.send("POST", `/api/accounts/${id}/disconnect`, {})).json.revocation, "unconfirmed");
    }
    for (const id of ["p-plan", "p-other"]) {
      assert.equal((await client.send("POST", `/api/providers/${id}/discover`, {})).json.error.code, "account_unsupported");
      assert.equal((await client.send("POST", `/api/providers/${id}/test`, { upstreamModel: "real-model", acceptCost: true })).json.error.code, "account_unsupported");
    }
    assert.equal(proxy.connections, 0);
    assert.equal(await ask("key-model"), 200);
    assert.deepEqual([...new Set(proxy.targets)], [new URL(upstream.origin).host]);
    for (const secret of STALE_TOKENS) assert.equal(output.includes(secret), false);
  } finally {
    await stop();
    await proxy.close();
    await upstream.close();
  }
});

test("without TING_HOST the server listens on 127.0.0.1 only", async () => {
  delete env.TING_HOST;
  await start();
  assert.match(output, /is listening on 127\.0\.0\.1 port/);
  // A wildcard would answer on every loopback address.
  await assert.rejects(fetch(`${origin.replace("127.0.0.1", "127.0.0.2")}/setup`));
  await stop();
  env.TING_HOST = "0.0.0.0";
  await start();
  assert.equal((await fetch(`${origin.replace("127.0.0.1", "127.0.0.2")}/setup`)).status, 200);
});

test("the TLS proxy listener serves admin access only with the proxy header", async () => {
  const port = await freePort();
  env.TING_TLS_PROXY_PORT = String(port);
  await cli("set-public-url", "https://example.com/ting");
  await start();
  const ingress = `http://127.0.0.1:${port}/ting`;
  const secure = new Client(ingress, "https://example.com", { "x-forwarded-proto": "https" });
  const input = { initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD };
  assert.equal((await secure.send("POST", "/api/bootstrap", input)).status, 200);
  assert.equal((await secure.login()).status, 200);
  assert.match((await secure.send("GET", "/endpoint")).text, /<h1/);
  const plain = new Client(ingress, "https://example.com");
  assert.equal((await plain.login()).json.error.code, "insecure_transport");
  const page = (await plain.send("GET", "/login")).text;
  assert.match(page, /Sign-in is not available here/);
  assert.doesNotMatch(page, /<input/);
});

/** Copies the server without a usable build; the real build stays untouched. */
function installWithoutBuild(): string {
  const app = join(dir.path, "app");
  mkdirSync(app);
  for (const name of ["server", "shared", "package.json", "next.config.ts"]) cpSync(join(root, name), join(app, name), { recursive: true });
  symlinkSync(join(root, "node_modules"), join(app, "node_modules"));
  return app;
}

for (const [name, damage] of [
  ["missing", () => undefined],
  ["damaged", (app: string) => {
    mkdirSync(join(app, ".next"));
    writeFileSync(join(app, ".next", "BUILD_ID"), readFileSync(join(root, ".next", "BUILD_ID")));
  }],
] as const) {
  test(`/setup and CLI recovery work with a ${name} frontend build`, async () => {
    const input = { initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD };
    await cli("set-public-url", "https://typo.example/wrong");
    const app = installWithoutBuild();
    damage(app);
    await start(app);
    assert.match(output, /frontend could not start/);
    const recovery = new Client(`${origin}/setup`);
    assert.match((await recovery.send("GET", "")).text, /<form id="login"/);
    assert.equal((await recovery.send("POST", "/api/bootstrap", input)).status, 200);
    assert.equal((await recovery.login()).status, 200);
    assert.equal((await recovery.send("PUT", "/api/public-url", { url: `${origin}/ting` })).status, 200);
    const page = await new Client(`${origin}/ting`).send("GET", "/login");
    assert.equal(page.status, 503);
    assert.match(page.text, /\/setup/);
    await cli("reset-public-url");
    assert.equal((await new Client(origin).send("GET", "/login")).status, 503);
  });
}

test("an upgrade request cannot bypass the boundary", async () => {
  await start();
  await fetch(`${origin}/login`);
  const response = await new Promise<string>((resolve, reject) => {
    void import("node:net").then(({ connect }) => {
      const socket = connect(Number(new URL(origin).port), "127.0.0.1", () => {
        socket.write("GET /_next/webpack-hmr HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
      });
      socket.setTimeout(3_000, () => reject(new Error("no response")));
      socket.once("data", (data) => {
        socket.destroy();
        resolve(String(data));
      });
      socket.once("error", reject);
    });
  });
  assert.match(response, /^HTTP\/1\.1 404 /);
});

/** Runs npm start until the work is done, then stops it. The copy has no .env of the operator, which npm start would read. */
async function withNpmStart(app: string, work: () => Promise<void>, cwd = app): Promise<void> {
  const npm = spawn("npm", ["start"], { cwd, env, stdio: "ignore", detached: true });
  const isServing = () => fetch(`${origin}/setup`).then((response) => response.ok, () => false);
  try {
    for (let i = 0; i < 200 && !(await isServing()); i++) await delay(50);
    assert.equal(await isServing(), true);
    await work();
    const exit = once(npm, "exit");
    npm.kill("SIGTERM");
    await exit;
    for (let i = 0; i < 100 && (await isServing()); i++) await delay(50);
    assert.equal(await isServing(), false);
  } finally {
    // The whole group, so that a failure leaves no server behind.
    try {
      process.kill(-npm.pid!, "SIGKILL");
    } catch {
      // Everything has ended.
    }
  }
}

test("a stop of npm start stops the server too, and frees its port, without a .env file", async () => {
  const app = installWithoutBuild();
  symlinkSync(join(root, ".next"), join(app, ".next"));
  await withNpmStart(app, async () => assert.equal(existsSync(join(dir.path, "ting.db")), true));
});

test("npm start and npm run admin read .env of the checkout, exported variables win, and the plain entries ignore the file", async () => {
  const app = installWithoutBuild();
  const port = env.TING_PORT!;
  const admin = async (...args: string[]) => (await run("npm", ["run", "--silent", "admin", "--", ...args], { cwd: app, env })).stdout.trim();
  const setUp = async () => (await new Client(origin).send("POST", "/api/bootstrap", { initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD })).status;
  const sample = readFileSync(join(root, "deploy/.env_example"), "utf8");
  writeFileSync(join(app, ".env"), sample.replace("TING_PORT=9175", `TING_PORT=${port}`));
  env = { PATH: env.PATH, NODE_ENV: "production" };
  // From a subdirectory, npm still runs in the checkout.
  await withNpmStart(app, async () => assert.equal(await setUp(), 200, "both use the same data"), join(app, "server"));
  assert.equal(existsSync(join(app, "data/ting.db")), true);
  assert.equal(existsSync(join(app, "server/data")), false);

  writeFileSync(join(app, ".env"), "TING_PORT=99999\nTING_DATA_DIR=./unused\n");
  await assert.rejects(admin("reset-public-url"), /TING_PORT/);
  env = { ...env, TING_PORT: port, TING_DATA_DIR: join(dir.path, "exported") };
  await withNpmStart(app, async () => assert.equal(await setUp(), 200));
  assert.deepEqual([existsSync(join(dir.path, "exported/ting.db")), existsSync(join(app, "unused"))], [true, false]);

  // As systemd and sop.sh start them.
  env = { PATH: env.PATH, NODE_ENV: "production", TING_DATA_DIR: join(dir.path, "plain") };
  await run(process.execPath, ["server/cli.ts", "reset-public-url"], { cwd: app, env });
  assert.equal(existsSync(join(dir.path, "plain/ting.db")), true);
  env.TING_PORT = port;
  await start(app);
  assert.equal(existsSync(join(app, "unused")), false);
});

test("invalid commands and configuration exit with a clear error", async () => {
  await assert.rejects(cli("nonsense"), /Usage/);
  await assert.rejects(cli("set-public-url", "http://192.168.1.4:9175/setup"), /reserved/);
  await assert.rejects(cli("restore", join(dir.path, "missing.db"), "--accept-credential-rollback"), /missing\.db|unable to open/);
  env.TING_PORT = "99999";
  await assert.rejects(cli("reset-public-url"), /TING_PORT/);
});
