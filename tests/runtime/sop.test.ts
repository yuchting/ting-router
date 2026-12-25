// Runs the real sop.sh on a temporary copy of the repository, with the real server and the default home inside that copy.
// The first release is a real "npm ci" and build. The later ones use a stand-in for npm that reuses the build of this checkout.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { AdminAuth, INITIAL_PASSWORD } from "../../server/admin-auth.ts";
import { openDatabase } from "../../server/database.ts";
import { PublicUrlSetting } from "../../server/public-url.ts";
import { tempDir } from "../support/temp.ts";
import { Client, freePort, PASSWORD } from "../support/ting.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const dir = tempDir();
const base = realpathSync(dir.path);
const at = (...names: string[]) => join(base, ...names);
const REPO = at("repo");
const DATA = join(REPO, "data");
/** The default of TING_SOP_HOME. */
const HOME = DATA;
const PID_FILE = join(HOME, "run/server.pid");
const LOG = join(HOME, "log/server.log");
/** The default of earlier versions, below the $HOME of these tests. */
const OLD_HOME = at("user/.local/share/ting-router");
const OLD_DATA = join(OLD_HOME, "data");
/** An explicit TING_SOP_HOME outside the checkout. */
const OUTSIDE = at("outside");
/** Is in .env only, so it shows where that file gets to. */
const MARKER = "synthetic-env-marker";
let port: number;
let env: NodeJS.ProcessEnv;
let printed = "";

type Result = { status: number | null; text: string };

function sop(command: string, extra: Partial<NodeJS.ProcessEnv> = {}, cwd = base): Result {
  const { status, stdout, stderr } = spawnSync(join(REPO, "sop.sh"), command.split(" "), { cwd, env: { ...env, ...extra }, encoding: "utf8", timeout: 600_000 });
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
const backups = (home = HOME) => readdirSync(join(home, "backups")).sort();
const source = () => /^Source: +(.*)$/m.exec(sop("status").text)![1]!;
const isDataFile = (name: string) => /^(?:ting|history)\.db|^provider\.key$/.test(name);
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
  for (const name of readdirSync(root)) if (![".git", ".next", "node_modules", "data", "DEV_TODO.md", ".env", "sop.env"].includes(name)) cpSync(join(root, name), join(REPO, name), { recursive: true });
  git("init", "--quiet");
  git("add", "--all");
  git("commit", "--quiet", "--message", "first");
  const npm = execFileSync("sh", ["-c", "command -v npm"], { encoding: "utf8" }).trim();
  const cache = execFileSync(npm, ["config", "get", "cache"], { encoding: "utf8" }).trim();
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
  env = { NODE_ENV: "production", PATH: `${at("bin")}:${process.env.PATH}`, HOME: at("user"), NEXT_TELEMETRY_DISABLED: "1", npm_config_cache: cache, npm_config_prefer_offline: "true", TING_HOST: "127.0.0.1", TING_PORT: String(port) };
});

after(async () => {
  if (existsSync(join(OUTSIDE, "run/server.pid"))) sop("stop", { TING_SOP_HOME: OUTSIDE, TING_SOP_STOP_TIMEOUT: "15" });
  if (existsSync(PID_FILE)) {
    const last = pid();
    sop("stop", { TING_SOP_STOP_TIMEOUT: "15" });
    await until(() => !isAlive(last), "a server was left behind");
  }
  dir.remove();
});

test("wrong usage, wrong settings, and lines that .env does not allow are refused without repeating a value", () => {
  assert.equal(statSync(join(root, "sop.sh")).mode & 0o111, 0o111);
  for (const command of ["", "deploy", "start\nstop", "start --confirm", "reset-admin-password", "reset-admin-password --yes", "reset-admin-password --confirm x"]) expect(command, 2, /Usage: /);
  const file = join(REPO, ".env");
  for (const [line, says] of [
    ["PATH=/hidden-value", / \.env line 2: PATH is not an allowed name/],
    ["TING_UNKNOWN=hidden-value", /line 2: TING_UNKNOWN is not an allowed name/],
    ["export TING_PORT=hidden-value", /line 2 is not a plain/],
    [`touch ${at("executed")} hidden-value`, /line 2 is not a plain/],
    [`TING_DATA_DIR=$(touch ${at("executed")})hidden-value`, /line 2: the value of TING_DATA_DIR must be plain/],
    ['TING_HOST="hidden-value"', /must be plain/],
    ["TING_HOST=hidden-value ", /must be plain/],
    ["TING_DATA_DIR=./hidden-value#1", /must be plain/],
    ["TING_HISTORY_DIR=hidden-value", /TING_HISTORY_DIR must be an absolute path/],
    ["TING_KEY_FILE=./hidden-value", /TING_KEY_FILE must be an absolute path/],
    ["TING_DATA_DIR=./data/releases/hidden-value", /Data must be outside/],
    ["TING_DATA_DIR=./data/current/hidden-value", /Data must be outside/],
    [`TING_KEY_FILE=${HOME}/releases/hidden-value/provider.key`, /Data must be outside/],
    ["TING_SOP_HOME=./hidden-value", /TING_SOP_HOME must be an absolute path/],
    ["TING_DATA_DIR=./data/..", /cannot be a data directory/],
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
  assert.equal(existsSync(HOME), false, "nothing was created");
});

test("a home that is not clearly in data/ or outside the checkout is refused, and so is data in a place that is pruned", () => {
  const files = () => String(git("status", "--porcelain", "--ignored"));
  const before = files();
  const isUnchanged = () => assert.equal(files(), before);
  const refuse = (says: RegExp, extra: Partial<NodeJS.ProcessEnv>) => {
    for (const command of ["status", "build", "start", "stop"]) expect(command, 1, says, extra);
  };
  const withLink = (target: string, path: string, work: () => void) => {
    symlinkSync(target, path);
    work();
    rmSync(path);
  };
  for (const home of ["/", base, REPO, `${DATA}/..`]) refuse(/must not be the checkout .* or a directory around it/, { TING_SOP_HOME: home });
  for (const home of ["home", "server", "database", "data/../server"]) refuse(/or outside the checkout/, { TING_SOP_HOME: `${REPO}/${home}` });
  for (const name of ["releases/0123456789abcdef", "backups", "current", "run"]) refuse(/belongs to the default home/, { TING_SOP_HOME: join(DATA, name) });
  isUnchanged();

  withLink(DATA, at("alias"), () => refuse(/symbolic link/, { TING_SOP_HOME: at("alias") }));
  withLink(REPO, at("alias"), () => refuse(/symbolic link/, { TING_SOP_HOME: at("alias/data") }));
  withLink(at("user"), join(REPO, "exit"), () => refuse(/symbolic link/, { TING_SOP_HOME: join(REPO, "exit/home") }));
  for (const target of [at("user"), join(REPO, "server")]) withLink(target, DATA, () => refuse(/symbolic link|or outside the checkout/, {}));
  for (const home of [DATA, OUTSIDE]) {
    mkdirSync(home);
    for (const name of ["releases", "backups", "run", "log"]) withLink(join(REPO, "server"), join(home, name), () => refuse(/must not be a symbolic link/, { TING_SOP_HOME: home }));
    rmSync(home, { recursive: true });
  }
  isUnchanged();

  // Also what the default home prunes while another one is in use, and through its links.
  mkdirSync(join(DATA, "releases/0123456789abcdef"), { recursive: true });
  symlinkSync("releases/0123456789abcdef", join(DATA, "current"));
  symlinkSync(join(DATA, "releases"), at("alias"));
  for (const TING_SOP_HOME of ["", OUTSIDE]) {
    for (const path of [join(DATA, "releases/0123456789abcdef/data"), join(DATA, "current/data"), at("alias/x"), join(DATA, "backups/x")]) {
      for (const name of ["TING_DATA_DIR", "TING_HISTORY_DIR", "TING_KEY_FILE"]) expect("status", 1, /Data must be outside/, { TING_SOP_HOME, [name]: path });
    }
  }
  rmSync(at("alias"));
  rmSync(DATA, { recursive: true });
  // A deeper directory in data/ is fine, and so is one whose name only begins like the checkout.
  for (const home of [join(DATA, "other"), `${REPO}-state`]) assert.ok(expect("status", 3, /(?:)/, { TING_SOP_HOME: home }).includes(`Log:      ${home}/log/server.log`));
  isUnchanged();
  assert.deepEqual([existsSync(OUTSIDE), existsSync(OLD_HOME)], [false, false]);
});

test("a server of the earlier default home is neither seen nor signaled, until the command of the README names that home", async () => {
  const id = "0123456789abcdef";
  const release = join(OLD_HOME, "releases", id);
  mkdirSync(join(release, "server"), { recursive: true });
  mkdirSync(join(OLD_HOME, "run"));
  writeFileSync(join(release, "server/main.ts"), "setInterval(() => undefined, 1000);\n");
  const old = spawn(process.execPath, [join(release, "server/main.ts")], { cwd: release, stdio: "ignore" });
  try {
    const exit = once(old, "exit");
    const file = join(OLD_HOME, "run/server.pid");
    const content = `pid=${old.pid}\nrelease=${id}\nTING_HOST=127.0.0.1\nTING_PORT=${port}\n`;
    writeFileSync(file, content);
    assert.doesNotMatch(expect("status", 3, /^PID: +none$/m), /\.local/);
    assert.doesNotMatch(expect("stop", 0, /Stopped already/), /\.local/);
    assert.equal(isAlive(old.pid!), true);
    assert.equal(readFileSync(file, "utf8"), content);
    assert.deepEqual(readdirSync(OLD_HOME).sort(), ["releases", "run"]);

    const command = /^TING_SOP_HOME=.* \.\/sop\.sh stop$/m.exec(readFileSync(join(REPO, "README.md"), "utf8"))![0];
    assert.match(execFileSync("bash", ["-c", command], { cwd: REPO, env, encoding: "utf8" }), new RegExp(`Stopped release ${id} \\(PID ${old.pid}\\)`));
    assert.deepEqual(await exit, [null, "SIGTERM"]);
  } finally {
    old.kill("SIGKILL");
  }
  rmSync(OLD_HOME, { recursive: true });
  rmSync(DATA, { recursive: true });
});

test("data is in the checkout by default, a relative path counts from there, and the earlier default is ignored", () => {
  const home = at("other-home");
  const old = join(home, "data");
  const uses = (data: string, extra: Partial<NodeJS.ProcessEnv> = {}, cwd = base) => {
    const { status, text } = sop("status", { TING_SOP_HOME: home, ...extra }, cwd);
    assert.equal(status, 3, text);
    const [found, history] = ["Data", "History"].map((name) => new RegExp(`^${name}: +(.*)$`, "m").exec(text)![1]!);
    assert.deepEqual([found, history], [data, data]);
    assert.doesNotMatch(text, /^sop\.sh: /m, "no warning");
    if (!data.startsWith(home)) assert.equal(text.includes(old), false);
  };
  const usesAll = () => {
    for (const cwd of [base, join(REPO, "server"), "/"]) {
      for (const TING_DATA_DIR of ["", "./data", "data"]) uses(DATA, { TING_DATA_DIR }, cwd);
      uses(at("beside"), { TING_DATA_DIR: "../beside" }, cwd);
      uses(at("absolute"), { TING_DATA_DIR: at("absolute") }, cwd);
    }
    // The old directory only if it is named.
    uses(old, { TING_DATA_DIR: old });
  };
  usesAll();
  assert.deepEqual([existsSync(home), existsSync(DATA)], [false, false], "status creates nothing");

  const names = ["history.db", "provider.key", "ting.db"];
  for (const directory of [old, DATA]) {
    mkdirSync(directory, { recursive: true });
    for (const name of names) writeFileSync(join(directory, name), `synthetic ${directory}`);
    usesAll();
  }
  writeFileSync(join(REPO, ".env"), `TING_DATA_DIR=${old}\n`);
  uses(old);
  uses(DATA, { TING_DATA_DIR: "./data" });
  rmSync(join(REPO, ".env"));
  for (const directory of [old, DATA]) {
    assert.deepEqual(readdirSync(directory).sort(), names);
    for (const name of names) assert.equal(readFileSync(join(directory, name), "utf8"), `synthetic ${directory}`);
    rmSync(directory, { recursive: true });
  }
  rmSync(home, { recursive: true });
});

test(".env is the only settings file, and neither it nor sop.env is source, also without .gitignore", () => {
  const files = [".env", "sop.env"];
  for (const name of [...files, "data/ting.db", "data/provider.key"]) git("check-ignore", "--quiet", name);
  assert.throws(() => git("check-ignore", "--quiet", "--no-index", "deploy/.env_example"), "the sample is not ignored");
  assert.match(String(git("ls-files", "deploy")), /^deploy\/\.env_example$/m);

  writeFileSync(join(REPO, "sop.env"), "TING_HOST=127.0.0.9\nnot a setting\n");
  expect("status", 3, /^Listen: +127\.0\.0\.1 port 9175$/m, { TING_HOST: "", TING_PORT: "" });
  rmSync(join(REPO, "sop.env"));

  const undo = edit(".gitignore", (text) => text.replace(/^(?:\.env|\/sop\.env)$/gm, ""));
  const before = source();
  for (const name of files) {
    writeFileSync(join(REPO, name), "# synthetic\n");
    assert.throws(() => git("check-ignore", "--quiet", name));
    assert.equal(source(), before, name);
    // Even if somebody has added it to Git.
    git("add", name);
    assert.equal(source(), before, name);
    git("rm", "--quiet", "--cached", name);
    rmSync(join(REPO, name));
  }
  undo();
});

test("nothing in data/ is source: releases, logs, other repositories, and files that were added to Git", () => {
  const before = source();
  const undo = edit(".gitignore", (text) => text.replace("/data/\n", ""));
  const edited = source();
  assert.notEqual(edited, before);
  const nested = join(DATA, "nested");
  for (const path of ["releases/0123456789abcdef/server", "log", "nested"]) mkdirSync(join(DATA, path), { recursive: true });
  for (const path of ["releases/0123456789abcdef/server/main.ts", "releases/0123456789abcdef/package.json", "log/build.log", "nested/file.ts", "ting.db"]) writeFileSync(join(DATA, path), "synthetic\n");
  assert.equal(source(), edited);
  execFileSync("git", ["init", "--quiet"], { cwd: nested });
  assert.equal(source(), edited);
  rmSync(join(nested, ".git"), { recursive: true });
  git("add", "--force", "data");
  assert.notEqual(String(git("ls-files", "data")), "");
  assert.equal(source(), edited);
  undo();
  assert.equal(source(), before);
  git("rm", "-r", "--quiet", "--cached", "data");
  rmSync(DATA, { recursive: true });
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

  await step("the sample is copied to .env, which alone sets the port", () => {
    execFileSync("cp", ["deploy/.env_example", ".env"], { cwd: REPO });
    delete env.TING_HOST;
    delete env.TING_PORT;
    expect("status", 3, /^Listen: +127\.0\.0\.1 port 9175$/m);
    edit(".env", (text) => `${text.replace("TING_PORT=9175", `TING_PORT=${port}`)}# ${MARKER}\n`);
    expect("status", 3, new RegExp(`^Listen: +127\\.0\\.0\\.1 port ${port}$`, "m"));
    expect("status", 3, /^Listen: +127\.0\.0\.9 port 9999$/m, { TING_HOST: "127.0.0.9", TING_PORT: "9999" });
  });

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
    // Not a database, so the start would fail if it were opened.
    mkdirSync(OLD_DATA, { recursive: true });
    // In Git by mistake.
    mkdirSync(join(DATA, "tracked"));
    writeFileSync(join(DATA, "tracked/note.ts"), "synthetic\n");
    git("add", "--force", "data/tracked", ".env");
    writeFileSync(join(OLD_DATA, "ting.db"), "synthetic old data");
    const text = expect("start", 0, /http:\/\/127\.0\.0\.1:\d+\/setup/);
    assert.doesNotMatch(text, /sop\.sh: /);
    assert.deepEqual(readFileSync(at("npm-calls"), "utf8").trim().split("\n"), ["ci --include=dev", "run build"]);
    writeFileSync(at("quick"), "");
    first = field("release");
    assert.deepEqual(releases(), [first]);
    assert.equal(linked("current"), first);
    assert.equal(await answers(), 200);
    assert.deepEqual(backups(), [], "there was no database before");
    assert.equal(lstatSync(join(HOME, "releases", first, "node_modules")).isSymbolicLink(), false);
    assert.equal(existsSync(join(HOME, "releases", first, ".git")), false);
    assert.equal(existsSync(join(HOME, "releases", first, "deploy/.env_example")), true);
    assert.equal(existsSync(join(HOME, "releases", first, ".env")), false);
    assert.equal(spawnSync("grep", ["-rqF", "--exclude-dir=node_modules", "--exclude=sop.test.ts", MARKER, join(HOME, "releases", first)]).status, 1, "no line of .env is in the release");
    git("rm", "-r", "--quiet", "--cached", "data/tracked", ".env");
    rmSync(join(DATA, "tracked"), { recursive: true });
    // The release is the source and what the build made of it, and the checkout around it has no influence.
    const release = join(HOME, "releases", first);
    const made = [".next", ".sop-release", "next-env.d.ts", "node_modules", "tsconfig.tsbuildinfo"];
    const tracked = new Set(String(git("ls-files")).trim().split("\n").map((name) => name.split("/")[0]!));
    assert.deepEqual(readdirSync(release).filter((name) => !made.includes(name)).sort(), [...tracked].sort());
    assert.doesNotMatch(readFileSync(join(HOME, "log/build.log"), "utf8"), /lockfile|workspace root/);
    const styles = (app: string) => readdirSync(join(app, ".next/static/chunks")).filter((name) => name.endsWith(".css"));
    assert.deepEqual(styles(release), styles(root), "the same style sheet as a build outside of data/");
    const inside = spawnSync(join(release, "sop.sh"), ["stop"], { env, encoding: "utf8" });
    assert.equal(inside.status, 1);
    assert.match(inside.stderr, /is a release, not a checkout/);
    assert.equal(existsSync(join(release, "data")), false);
    assert.deepEqual(["current", "releases", "backups", "log/build.log", "log/server.log", "run/server.pid", "run/lock", "ting.db"].filter((name) => !existsSync(join(DATA, name))), []);
    assert.equal(statSync(HOME).mode & 0o777, 0o700);
    assert.equal(statSync(LOG).mode & 0o777, 0o600);

    // Nothing has to be done on the server first, and the password is only on the page.
    assert.match(text, /Next steps:[^]*Open http:\/\/127\.0\.0\.1:\d+\/ /);
    assert.doesNotMatch(text + readFileSync(LOG, "utf8"), /token|123456/);
    const client = new Client(`http://127.0.0.1:${port}`);
    assert.equal((await client.send("POST", "/api/bootstrap", { initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD })).status, 200);
    assert.deepEqual(readdirSync(OLD_DATA), ["ting.db"]);
    assert.equal(readFileSync(join(OLD_DATA, "ting.db"), "utf8"), "synthetic old data");
    assert.equal(existsSync(join(HOME, "releases", first, "data")), false);
    writeFileSync(join(DATA, "provider.key"), "synthetic key file\n", { mode: 0o600 });
  });

  await step("status shows a healthy server, and a second start changes nothing", () => {
    const text = expect("status", 0, /^State: +running$/m);
    for (const line of [`PID: +${pid()}`, `Release: +${first}, built \\S+Z from commit [0-9a-f]{40}, uncommitted changes: no`, `Source: +${first}[0-9a-f]{48}`, " +unchanged since that build", `Listen: +127\\.0\\.0\\.1 port ${port}`, `Data: +${DATA}`, `History: +${DATA}`, `Log: +${LOG}`, "Health: +ok"]) {
      assert.match(text, new RegExp(`^${line}$`, "m"));
    }
    assert.match(text, /ting-router is listening on/);
    const before = readFileSync(PID_FILE, "utf8");
    assert.deepEqual(["TING_DATA_DIR", "TING_HISTORY_DIR", "TING_KEY_FILE"].map(field), [DATA, DATA, join(DATA, "provider.key")]);
    expect("start", 0, /running already/);
    assert.doesNotMatch(expect("start", 0, /running already/, { TING_DATA_DIR: "./data" }), /settings have changed/);
    expect("build", 0, /built already/);
    expect("start", 0, /settings have changed.*restart/, { TING_PORT: "9999" });
    assert.equal(readFileSync(PID_FILE, "utf8"), before);
    assert.equal(isAlive(pid()), true);
  });

  await step("reset-admin-password returns the running server to the first setup, and only the server that the settings name", async () => {
    const client = new Client(`http://127.0.0.1:${port}`);
    const isSignedIn = async () => (await client.send("GET", "/api/keys")).status === 200;
    const setUp = async () => (await client.send("POST", "/api/bootstrap", { initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD })).status;
    await client.login();
    const running = pid();
    const key = readFileSync(join(DATA, "provider.key"), "utf8");
    // Exported variables win over .env, which names ./data. Then the settings are not those of the running server.
    expect("reset-admin-password --confirm", 1, /uses the data in .*data, but the settings name .*elsewhere/, { TING_DATA_DIR: at("elsewhere") });
    assert.deepEqual([await isSignedIn(), existsSync(at("elsewhere"))], [true, false]);
    assert.ok(expect("reset-admin-password --confirm", 0, /admin password was removed/).includes(join(DATA, "ting.db")));
    assert.equal(await isSignedIn(), false);
    assert.deepEqual([await setUp(), await setUp()], [200, 409]);
    await client.login();
    assert.equal(await isSignedIn(), true);
    assert.deepEqual([pid(), readFileSync(join(DATA, "provider.key"), "utf8")], [running, key]);
  });

  await step("ignored files are no change; content, a new file, and the executable bit are", () => {
    writeFileSync(join(REPO, "DEV_TODO.md"), "ignored\n");
    writeFileSync(join(DATA, "note"), "ignored\n");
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
    for (const TING_DATA_DIR of [join(REPO, "state"), "./state"]) expect("status", 0, /unchanged since that build/, { TING_DATA_DIR });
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
    assert.match(readFileSync(join(path, "manifest"), "utf8"), new RegExp(`^data=${DATA}$`, "m"));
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

  await step("an explicit home outside the checkout has all the state, and the data stays in ./data", async () => {
    const extra = { TING_SOP_HOME: OUTSIDE };
    const kept = [releases(), backups(), linked("current"), readFileSync(LOG, "utf8")];
    expect("build", 0, /Built release/, extra);
    expect("start", 0, /No earlier release could write the backup/, extra);
    const undo = edit("README.md", (text) => `${text}\nedited for another home\n`);
    assert.ok(expect("restart", 0, /Running: release/, extra).includes(`Log: ${OUTSIDE}/log/server.log`));
    assert.match(expect("status", 0, /^State: +running$/m, extra), new RegExp(`^Data: +${DATA}$`, "m"));
    assert.equal((await new Client(`http://127.0.0.1:${port}`).login()).status, 200, "the same data");
    expect("status", 3, /^State: +stopped$/m);
    assert.equal(backups(OUTSIDE).length, 2);
    for (const name of backups(OUTSIDE)) assert.match(readFileSync(join(OUTSIDE, "backups", name, "manifest"), "utf8"), new RegExp(`^data=${DATA}$`, "m"));
    expect("stop", 0, /^Stopped release/, extra);
    undo();
    assert.deepEqual([releases(), backups(), linked("current"), readFileSync(LOG, "utf8")], kept);
    assert.equal(existsSync(PID_FILE), false);
    assert.equal(existsSync(join(OUTSIDE, "data")), false);
  });

  await step("a data directory elsewhere is kept through restart and backup with the default home", () => {
    const extra = { TING_DATA_DIR: at("elsewhere") };
    const database = readFileSync(join(DATA, "ting.db"));
    const before = backups();
    expect("start", 0, /Next steps/, extra);
    const undo = edit("README.md", (text) => `${text}\nedited for other data\n`);
    expect("restart", 0, /Running: release/, extra);
    assert.deepEqual(["TING_DATA_DIR", "TING_HISTORY_DIR", "TING_KEY_FILE"].map(field), [at("elsewhere"), at("elsewhere"), at("elsewhere/provider.key")]);
    const [backup, ...others] = backups().filter((name) => !before.includes(name));
    assert.deepEqual(others, []);
    assert.match(readFileSync(join(HOME, "backups", backup!, "manifest"), "utf8"), new RegExp(`^data=${at("elsewhere")}$`, "m"));
    expect("stop", 0);
    undo();
    assert.deepEqual(readFileSync(join(DATA, "ting.db")), database);
    assert.deepEqual(readdirSync(at("elsewhere")).filter((name) => !isDataFile(name)), []);
  });

  await step("data at the earlier default is only used if .env or the environment names it", async () => {
    const signIn = async () => (await new Client(`http://127.0.0.1:${port}`).login()).status;
    // As an earlier version left it.
    rmSync(join(OLD_DATA, "ting.db"));
    const move = (from: string, to: string) => {
      for (const name of readdirSync(from).filter(isDataFile)) renameSync(join(from, name), join(to, name));
    };
    move(DATA, OLD_DATA);
    const files = readdirSync(OLD_DATA).sort();
    assert.doesNotMatch(expect("start", 0, /Next steps/), /sop\.sh: /);
    assert.deepEqual(["TING_DATA_DIR", "TING_KEY_FILE"].map(field), [DATA, join(DATA, "provider.key")]);
    assert.notEqual(await signIn(), 200, "a new database");
    assert.deepEqual(readdirSync(OLD_DATA).sort(), files);
    expect("stop", 0);

    const undo = edit(".env", (text) => text.replace("TING_DATA_DIR=./data", `TING_DATA_DIR=${OLD_DATA}`));
    assert.doesNotMatch(expect("start", 0, /Running: release/), /Next steps/);
    assert.equal(field("TING_DATA_DIR"), OLD_DATA);
    assert.equal(await signIn(), 200);
    // An exported path wins over the file, also a relative one.
    expect("restart", 0, /Next steps/, { TING_DATA_DIR: "./data" });
    assert.equal(field("TING_DATA_DIR"), DATA);
    expect("stop", 0);
    undo();
    for (const name of readdirSync(DATA).filter(isDataFile)) rmSync(join(DATA, name));
    move(OLD_DATA, DATA);
    assert.deepEqual(readdirSync(OLD_HOME), ["data"], "nothing else was made there");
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

  await step("the README restores a backup, and runs an admin command in the release in use", () => {
    expect("stop", 0);
    const readme = readFileSync(join(REPO, "README.md"), "utf8");
    const run = (begin: string, values: Record<string, string>) => {
      let block = readme.slice(readme.indexOf(`\n${begin}`) + 1);
      block = block.slice(0, block.indexOf("\n```"));
      for (const [name, value] of Object.entries(values)) {
        assert.ok(block.includes(name), name);
        block = block.replace(name, () => value);
      }
      return execFileSync("bash", ["-ec", block], { cwd: REPO, env, encoding: "utf8", stdio: "pipe" });
    };
    const backup = backups().findLast((name) => existsSync(join(HOME, "releases", /^release=(.*)$/m.exec(readFileSync(join(HOME, "backups", name, "manifest"), "utf8"))![1]!)))!;
    const release = /^release=(.*)$/m.exec(readFileSync(join(HOME, "backups", backup, "manifest"), "utf8"))![1]!;
    run("DATA=/PATH/OF/THE/DATA", { "/PATH/OF/THE/DATA": DATA, "releases/RELEASE": `releases/${release}`, "backups/BACKUP": `backups/${backup}` });
    assert.deepEqual([existsSync(join(DATA, "ting.db")), existsSync(join(DATA, "upgraded/ting.db"))], [true, true]);
    run("cd data/current", { "/PATH/OF/THE/DATA": DATA, "/PATH/OF/THE/HISTORY": DATA });
  });

  await step("reset-admin-password finds the database of a stopped server as start does, and needs no release", async () => {
    const [moved, exported] = [at("moved/ting.db"), at("exported/ting.db")];
    for (const file of [moved, exported]) {
      const db = openDatabase(file);
      await new AdminAuth(db).bootstrap({ initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD });
      new PublicUrlSetting(db).set("https://proxy.example.test:8182/ting-router");
      db.close();
    }
    // Read as it is: the release in use has a newer schema than this checkout by now.
    const schema = (file: string) => {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return Number(db.prepare("PRAGMA user_version").get()!.user_version);
      } finally {
        db.close();
      }
    };
    const state = (file: string) => {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        const url = db.prepare("SELECT value FROM settings WHERE name = 'public_base_url'").get()?.value;
        return [db.prepare("SELECT count(*) n FROM admin").get()?.n === 1, url === undefined ? undefined : JSON.parse(String(url))];
      } finally {
        db.close();
      }
    };
    const url = "https://proxy.example.test:8182/ting-router";
    const undo = edit(".env", (text) => text.replace("TING_DATA_DIR=./data", "TING_DATA_DIR=../moved"));
    expect("status", 3);
    // Only a start upgrades a database.
    const before = schema(moved);
    expect("reset-admin-password --confirm", 1, /has to be upgraded first\. Nothing was changed/);
    assert.deepEqual([schema(moved), state(moved)], [before, [true, url]]);
    for (const file of [moved, exported]) execFileSync(process.execPath, ["server/cli.ts", "set-public-url", url], { cwd: join(HOME, "releases", linked("current")), env: { PATH: process.env.PATH, NODE_ENV: "production", TING_DATA_DIR: dirname(file) }, stdio: "pipe" });
    assert.ok(schema(moved) > before);
    expect("reset-admin-password --confirm", 0, /exported\/ting\.db/, { TING_DATA_DIR: at("exported") });
    assert.deepEqual([state(moved), state(exported)], [[true, url], [false, url]], "the exported variable wins");
    expect("reset-admin-password --confirm", 0, /moved\/ting\.db/);
    assert.deepEqual(state(moved), [false, url]);
    expect("reset-admin-password --confirm", 1, /There is no database/, { TING_DATA_DIR: at("nowhere") });
    assert.equal(existsSync(at("nowhere")), false);
    assert.equal(state(join(DATA, "ting.db"))[0], true, "the default data was not touched");

    // After npm ci and npm start, without any release.
    const TING_SOP_HOME = at("no-release");
    expect("reset-admin-password --confirm", 1, /npm ci/, { TING_SOP_HOME });
    symlinkSync(join(root, "node_modules"), join(REPO, "node_modules"));
    expect("reset-admin-password --confirm", 0, /moved\/ting\.db/, { TING_SOP_HOME });
    rmSync(join(REPO, "node_modules"));
    undo();
  });

  await step("no secret was printed or logged", () => {
    const text = printed + readFileSync(LOG, "utf8");
    for (const secret of [PASSWORD, "synthetic key file", MARKER]) assert.equal(text.includes(secret), false);
  });
});
