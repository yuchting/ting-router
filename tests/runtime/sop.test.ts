// Runs the real sop.sh on a temporary copy of the repository, with the real server and a home of its own.
// The first release is a real "npm ci" and build. The later ones use a stand-in for npm that reuses the build of this checkout.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { INITIAL_PASSWORD } from "../../server/admin-auth.ts";
import { tempDir } from "../support/temp.ts";
import { Client, freePort, PASSWORD } from "../support/ting.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const dir = tempDir();
const base = realpathSync(dir.path);
const at = (...names: string[]) => join(base, ...names);
const REPO = at("repo");
const HOME = at("home");
const PID_FILE = join(HOME, "run/server.pid");
const LOG = join(HOME, "log/server.log");
let port: number;
let env: NodeJS.ProcessEnv;
let printed = "";

type Result = { status: number | null; text: string };

function sop(command: string, extra: Partial<NodeJS.ProcessEnv> = {}): Result {
  const { status, stdout, stderr } = spawnSync(join(REPO, "sop.sh"), [command], { cwd: base, env: { ...env, ...extra }, encoding: "utf8", timeout: 600_000 });
  printed += stdout + stderr;
  return { status, text: stdout + stderr };
}
function expect(command: string, status: number, says: RegExp = /(?:)/, extra?: Partial<NodeJS.ProcessEnv>): string {
  const result = sop(command, extra);
  assert.equal(result.status, status, `${command}:\n${result.text}`);
  assert.match(result.text, says);
  return result.text;
}
const start = () => spawn(join(REPO, "sop.sh"), ["restart"], { cwd: base, env, stdio: "ignore" });
const field = (name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(readFileSync(PID_FILE, "utf8"))![1]!;
const pid = () => Number(field("pid"));
const releases = () => readdirSync(join(HOME, "releases")).sort();
const backups = () => readdirSync(join(HOME, "backups")).sort();
const linked = (name: string) => readlinkSync(join(HOME, name)).replace("releases/", "");
const isAlive = (process_: number) => {
  try {
    return process.kill(process_, 0);
  } catch {
    return false;
  }
};
const answers = () => fetch(`http://127.0.0.1:${port}/login`, { headers: { connection: "close" } }).then((response) => response.status, () => 0);
const until = async (check: () => boolean, what: string) => {
  for (let i = 0; i < 600; i++) {
    if (check()) return;
    await delay(50);
  }
  assert.fail(what);
};
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: REPO, stdio: "pipe" });
/** Changes a file of the copy and returns a function that brings the original back. */
function edit(name: string, change: (text: string) => string): () => void {
  const original = readFileSync(join(REPO, name), "utf8");
  const changed = change(original);
  assert.notEqual(changed, original);
  writeFileSync(join(REPO, name), changed);
  return () => writeFileSync(join(REPO, name), original);
}

before(async () => {
  mkdirSync(REPO);
  mkdirSync(at("bin"));
  for (const name of readdirSync(root)) if (![".git", ".next", "node_modules", "data", "DEV_TODO.md", "sop.env"].includes(name)) cpSync(join(root, name), join(REPO, name), { recursive: true });
  git("init", "--quiet");
  git("add", "--all");
  git("commit", "--quiet", "--message", "first");
  const npm = execFileSync("sh", ["-c", "command -v npm"], { encoding: "utf8" }).trim();
  writeFileSync(at("bin/npm"), `#!/bin/sh
echo "$*" >> '${at("npm-calls")}'
if [ ! -e '${at("quick")}' ]; then exec '${npm}' "$@"; fi
case "$*" in
  "ci --include=dev")
    while [ -e '${at("hold")}' ]; do sleep 0.05; done
    if [ -e '${at("break-build")}' ]; then echo "synthetic build failure"; exit 1; fi
    ln -s '${join(root, "node_modules")}' node_modules;;
  "run build") mkdir .next && cd '${join(root, ".next")}' && cp -r BUILD_ID *.json server static "$OLDPWD/.next/";;
  *) if [ -e '${at("break-backup")}' ]; then echo "synthetic backup failure" >&2; exit 1; fi; exec '${npm}' "$@";;
esac
`, { mode: 0o755 });
  port = await freePort();
  // The build must not inherit NODE_ENV, or npm would leave out what it needs.
  env = { NODE_ENV: "production", PATH: `${at("bin")}:${process.env.PATH}`, HOME: process.env.HOME, NEXT_TELEMETRY_DISABLED: "1", npm_config_prefer_offline: "true", TING_SOP_HOME: HOME, TING_HOST: "127.0.0.1", TING_PORT: String(port) };
});

after(async () => {
  if (existsSync(PID_FILE)) {
    const last = pid();
    sop("stop", { TING_SOP_STOP_TIMEOUT: "15" });
    await until(() => !isAlive(last), "a server was left behind");
  }
  dir.remove();
});

test("wrong usage, wrong settings, and lines that sop.env does not allow are refused without repeating a value", () => {
  assert.equal(statSync(join(root, "sop.sh")).mode & 0o111, 0o111);
  for (const command of ["", "deploy", "start\nstop"]) expect(command, 2, /Usage: /);
  const file = join(REPO, "sop.env");
  for (const [line, says] of [
    ["PATH=/hidden-value", /line 2: PATH is not an allowed name/],
    ["TING_UNKNOWN=hidden-value", /line 2: TING_UNKNOWN is not an allowed name/],
    ["export TING_PORT=hidden-value", /line 2 is not a plain/],
    [`touch ${at("executed")} hidden-value`, /line 2 is not a plain/],
    [`TING_DATA_DIR=$(touch ${at("executed")})hidden-value`, /line 2: the value of TING_DATA_DIR must be plain/],
    ['TING_HOST="hidden-value"', /must be plain/],
    ["TING_HOST=hidden-value ", /must be plain/],
    ["TING_DATA_DIR=hidden-value", /TING_DATA_DIR must be an absolute path/],
    [`TING_HISTORY_DIR=${HOME}/releases/hidden-value`, /Data must be outside/],
    [`TING_DATA_DIR=${REPO}`, /cannot be a data directory/],
    ["TING_SOP_STOP_TIMEOUT=hidden-value", /positive integer/],
  ] as const) {
    writeFileSync(file, `# comment\n${line}\n`);
    assert.doesNotMatch(expect("start", 1, says), /hidden-value/);
  }
  assert.equal(existsSync(at("executed")), false);
  writeFileSync(file, "TING_HOST=127.0.0.9\nTING_SOP_KEEP_RELEASES=0\nTING_TLS_PROXY_PORT=1234");
  expect("status", 3, /^Listen: +127\.0\.0\.9 port \d+, for the TLS proxy 127\.0\.0\.1 port 1234$/m, { TING_HOST: "" });
  expect("status", 3, /^Listen: +127\.0\.0\.1 port /m);
  rmSync(file);
  expect("status", 3, /^Listen: +127\.0\.0\.1 port 9175$/m, { TING_HOST: "", TING_PORT: "" });
  for (const host of ["0.0.0.0", "::", "192.0.2.1"]) assert.ok(expect("status", 3, /(?:)/, { TING_HOST: host }).includes(`Listen:   ${host} port `));
  expect("status", 1, /outside the checkout/, { TING_SOP_HOME: join(REPO, "home") });
  assert.equal(existsSync(HOME), false, "nothing was created");
});

test("an unsuitable Node.js is refused", () => {
  mkdirSync(at("old"));
  writeFileSync(at("old/node"), "#!/bin/sh\nif [ \"$1\" = --version ]; then echo v22.0.0; fi\nexit 1\n", { mode: 0o755 });
  expect("start", 1, /24\.12 or newer is required, but node is v22\.0\.0/, { PATH: `${at("old")}:${env.PATH}` });
});

test("sop.sh works as the README says", async (t) => {
  // Each step needs the state that the one before has left.
  const step = async (name: string, work: () => unknown) => {
    let failure: unknown;
    await t.test(name, async () => {
      try {
        await work();
      } catch (error) {
        failure = error ?? new Error("failed");
        throw error;
      }
    });
    if (failure) throw new Error(`stopped after: ${name}`);
  };
  let first = "";
  let second = "";

  await step("a port that something else uses is refused before the build", async () => {
    const other = createServer().listen(port, "127.0.0.1");
    await once(other, "listening");
    expect("start", 1, /Cannot listen on 127\.0\.0\.1 port \d+ \(TING_PORT\)/);
    other.close();
    await once(other, "close");
    assert.deepEqual(releases(), []);
  });

  await step("the first start makes a real build, serves, and explains the next steps", async () => {
    // As if an earlier build had been interrupted.
    mkdirSync(join(HOME, "releases/0123456789abcdef/node_modules"), { recursive: true });
    const text = expect("start", 0, /http:\/\/127\.0\.0\.1:\d+\/setup/);
    assert.deepEqual(readFileSync(at("npm-calls"), "utf8").trim().split("\n"), ["ci --include=dev", "run build"]);
    writeFileSync(at("quick"), "");
    first = field("release");
    assert.deepEqual(releases(), [first]);
    assert.equal(linked("current"), first);
    assert.equal(await answers(), 200);
    assert.deepEqual(backups(), [], "there was no database before");
    assert.equal(lstatSync(join(HOME, "releases", first, "node_modules")).isSymbolicLink(), false);
    assert.equal(existsSync(join(HOME, "releases", first, ".git")), false);
    assert.equal(statSync(HOME).mode & 0o777, 0o700);
    assert.equal(statSync(LOG).mode & 0o777, 0o600);

    // The printed command creates the token; the script itself does not.
    const command = /^ +(\(cd .* bootstrap-token\))$/m.exec(text)![1]!;
    const token = execFileSync("bash", ["-c", command], { env, encoding: "utf8", stdio: "pipe" }).trim().split("\n").at(-1)!;
    const client = new Client(`http://127.0.0.1:${port}`);
    assert.equal((await client.send("POST", "/api/bootstrap", { token, initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD })).status, 200);
    writeFileSync(join(HOME, "data/provider.key"), "synthetic key file\n", { mode: 0o600 });
  });

  await step("status shows a healthy server, and a second start changes nothing", () => {
    const text = expect("status", 0, /^State: +running$/m);
    for (const line of [`PID: +${pid()}`, `Release: +${first}, built \\S+Z from commit [0-9a-f]{40}, uncommitted changes: no`, `Source: +${first}[0-9a-f]{48}`, " +unchanged since that build", `Listen: +127\\.0\\.0\\.1 port ${port}`, `Data: +${HOME}/data`, `History: +${HOME}/data`, `Log: +${LOG}`, "Health: +ok"]) {
      assert.match(text, new RegExp(`^${line}$`, "m"));
    }
    assert.match(text, /ting-router is listening on/);
    const before = readFileSync(PID_FILE, "utf8");
    expect("start", 0, /running already/);
    expect("build", 0, /built already/);
    expect("start", 0, /settings have changed.*restart/, { TING_PORT: "9999" });
    assert.equal(readFileSync(PID_FILE, "utf8"), before);
    assert.equal(isAlive(pid()), true);
  });

  await step("ignored files are no change; content, a new file, and the executable bit are", () => {
    writeFileSync(join(REPO, "DEV_TODO.md"), "ignored\n");
    mkdirSync(join(REPO, "data"));
    writeFileSync(join(REPO, "data/ting.db"), "ignored\n");
    expect("status", 0, /unchanged since that build/);
    chmodSync(join(REPO, "LICENSE"), 0o755);
    expect("status", 0, /needs rebuild/);
    chmodSync(join(REPO, "LICENSE"), 0o644);
    writeFileSync(join(REPO, "new file\n.txt"), "");
    expect("status", 0, /needs rebuild/);
    rmSync(join(REPO, "new file\n.txt"));
    expect("status", 0, /unchanged since that build/);
    // State inside the checkout is no source, also without an entry in .gitignore.
    mkdirSync(join(REPO, "state"));
    writeFileSync(join(REPO, "state/provider.key"), "");
    expect("status", 0, /unchanged since that build/, { TING_DATA_DIR: join(REPO, "state") });
    expect("status", 0, /needs rebuild/);
    rmSync(join(REPO, "state"), { recursive: true });
  });

  await step("after a change, start refuses; a failed build or backup leaves the old release running", async () => {
    edit("README.md", (text) => `${text}\nedited\n`);
    const running = pid();
    expect("status", 0, /changed since that build, needs rebuild/);
    expect("start", 1, /source has changed.*\.\/sop\.sh restart/);
    writeFileSync(at("break-build"), "");
    expect("restart", 1, /synthetic build failure[^]*The build failed/);
    rmSync(at("break-build"));
    assert.deepEqual(releases(), [first]);
    writeFileSync(at("break-backup"), "");
    expect("restart", 1, /The backup failed\. The running release .* was left alone/);
    rmSync(at("break-backup"));
    assert.deepEqual(backups(), []);
    assert.equal(pid(), running);
    assert.equal(await answers(), 200);
  });

  await step("restart builds while the old release serves, refuses a second command, backs up, and switches", async () => {
    // The release was built in the step before, so another change is needed.
    edit("README.md", (text) => `${text}\nedited again\n`);
    const running = pid();
    writeFileSync(at("hold"), "");
    const calls = () => readFileSync(at("npm-calls"), "utf8").split("\n").length;
    const before = calls();
    const restart = start();
    const exit = once(restart, "exit");
    try {
      await until(() => calls() > before, "the build did not start");
      for (const command of ["start", "stop", "restart", "build"]) expect(command, 1, /Another sop\.sh is at work/);
      expect("status", 0, /^State: +running$/m);
      assert.equal(await answers(), 200);
      assert.equal(pid(), running);
    } finally {
      rmSync(at("hold"));
    }
    assert.deepEqual(await exit, [0, null]);
    second = field("release");
    assert.notEqual(second, first);
    assert.notEqual(pid(), running);
    await until(() => !isAlive(running), "the earlier server is still there");
    assert.deepEqual([linked("current"), linked("previous")], [second, first]);
    assert.equal(await answers(), 200);
    assert.equal((await new Client(`http://127.0.0.1:${port}`).login()).status, 200, "the data is kept");
    expect("status", 0, /uncommitted changes: yes/);

    const [backup, ...others] = backups();
    assert.deepEqual(others, []);
    const path = join(HOME, "backups", backup!);
    assert.equal(statSync(path).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(path).sort(), ["manifest", "provider.key", "ting.db"]);
    for (const name of readdirSync(path)) assert.equal(statSync(join(path, name)).mode & 0o777, 0o600, name);
    assert.match(readFileSync(join(path, "manifest"), "utf8"), new RegExp(`^release=${first}$`, "m"));
    assert.equal(readFileSync(join(path, "provider.key"), "utf8"), "synthetic key file\n");
  });

  await step("a release that ends, never gets healthy, or has no frontend is rolled back", async () => {
    for (const [change, says, extra] of [
      [(text: string) => `console.error("synthetic crash");\nprocess.exit(1);\n${text}`, /synthetic crash/, {}],
      [(text: string) => `await new Promise((resolve) => setTimeout(resolve, 600_000));\n${text}`, /not healthy within 10 seconds/, { TING_SOP_START_TIMEOUT: "10" }],
      [(text: string) => text.replace("await loadRenderer()", '(console.error("The console frontend could not start: synthetic"), await loadRenderer())'), /console frontend could not start/, {}],
    ] as const) {
      const undo = edit("server/main.ts", change);
      const before = pid();
      // The timeout also counts for the rollback, which needs the usual time.
      const text = expect("restart", 1, /Rolled back: release /, extra);
      assert.match(text, says);
      assert.equal(field("release"), second);
      assert.notEqual(pid(), before);
      assert.equal(await answers(), 200);
      assert.equal(linked("current"), second);
      undo();
    }
    // The settings return too.
    expect("restart", 1, /Rolled back: release /, { TING_PRIVATE_UPSTREAMS: "not an origin" });
    assert.doesNotMatch(readFileSync(PID_FILE, "utf8"), /not an origin/);
    expect("status", 0, /unchanged since that build/);
  });

  await step("old releases and backups are pruned, but never those in use", async () => {
    edit("README.md", (text) => `${text}\nedited a third time\n`);
    expect("restart", 0, /Running: release/, { TING_SOP_KEEP_RELEASES: "0", TING_SOP_KEEP_BACKUPS: "2", TING_SOP_LOG_MAX_BYTES: "1" });
    assert.deepEqual(releases(), [field("release"), second].sort());
    assert.deepEqual([linked("current"), linked("previous")], [field("release"), second]);
    assert.equal(backups().length, 2);
    assert.equal(existsSync(`${LOG}.1`), true);
    assert.equal(readFileSync(LOG, "utf8").match(/starting release/g)!.length, 1, "the log was rotated");
  });

  await step("stop is graceful and can be repeated", async () => {
    const running = pid();
    expect("stop", 0, /^Stopped release/);
    await until(() => !isAlive(running), "the server is still there");
    assert.equal(await answers(), 0);
    expect("stop", 0, /Stopped already/);
    expect("status", 3, /^State: +stopped$/m);
  });

  await step("a process that has the PID by now is never stopped", async () => {
    const other = spawn("sleep", ["600"], { cwd: join(HOME, "current"), stdio: "ignore" });
    try {
      const stale = `pid=${other.pid}\nrelease=${linked("current")}\nTING_PORT=${port}\n`;
      writeFileSync(PID_FILE, stale);
      expect("status", 3, /PID file is stale/);
      expect("stop", 0, /stale: process \d+ is not this server/);
      assert.equal(existsSync(PID_FILE), false);
      writeFileSync(PID_FILE, stale);
      expect("start", 0, /Running: release/);
      assert.notEqual(pid(), other.pid);
      assert.equal(isAlive(other.pid!), true);
    } finally {
      other.kill("SIGKILL");
    }
  });

  await step("a server that ignores SIGTERM is killed after the timeout, and stop says so", async () => {
    const undo = edit("server/main.ts", (text) => text.replace('process.on("SIGTERM", stop);', 'process.on("SIGTERM", () => undefined);'));
    expect("restart", 0);
    const running = pid();
    expect("stop", 1, /Sending SIGKILL[^]*had to be killed/, { TING_SOP_STOP_TIMEOUT: "1" });
    await until(() => !isAlive(running), "the server is still there");
    undo();
    expect("start", 0);
  });

  await step("after an upgrade of the database the rollback fails clearly, and a corrected release can start", async () => {
    edit("server/database.ts", (text) => text.replace(/^(const MIGRATIONS = \[.*?)^\];/ms, '$1  "CREATE INDEX only_for_this_test ON api_keys (name);",\n];'));
    const undo = edit("server/main.ts", (text) => text.replace("const renderer =", "process.exit(1);\nconst renderer ="));
    const old = field("release");
    const text = expect("restart", 1, /newer than this release supports[^]*The rollback failed too\. Nothing is running/);
    const backup = /state from before is in (\S+);/.exec(text)![1]!;
    assert.match(readFileSync(join(backup, "manifest"), "utf8"), new RegExp(`^release=${old}$`, "m"));
    expect("status", 3);
    undo();
    expect("start", 0, /No earlier release could write the backup/);
    assert.equal((await new Client(`http://127.0.0.1:${port}`).login()).status, 200);
  });

  await step("no secret was printed or logged", () => {
    const text = printed + readFileSync(LOG, "utf8");
    for (const secret of [PASSWORD, "synthetic key file"]) assert.equal(text.includes(secret), false);
  });
});
