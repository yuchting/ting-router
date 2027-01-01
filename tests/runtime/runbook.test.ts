// Runs the command blocks of docs/deployment.md as they are written, with the real server, on temporary state.
// Only paths, ports and the repository address are replaced. Stand-ins for what needs root or a long time: sudo drops
// its options, systemctl starts and stops the process itself, mountpoint asks a file, and npm reuses this build.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { after, before, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { INITIAL_PASSWORD } from "../../server/admin-auth.ts";
import { LATEST_VERSION } from "../../server/database.ts";
import { HISTORY } from "../../server/history/format.ts";
import { json, startUpstream, TOOL_ANSWER, type FakeUpstream } from "../support/fake-upstream.ts";

const LATEST_HISTORY = HISTORY.migrations.length;
import { tempDir } from "../support/temp.ts";
import { Client, freePort, PASSWORD } from "../support/ting.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const guide = readFileSync(join(root, "docs/deployment.md"), "utf8");
const blocks = new Map([...guide.matchAll(/^( *)```sh\n(.*?)^\1```/gms)].map(([, indent, code]) => {
  const text = code!.replaceAll(new RegExp(`^${indent}`, "gm"), "");
  return [/^# (.*)\.\n/.exec(text)?.[1] ?? text.slice(0, 40), text];
}));

const dir = tempDir();
const base = realpathSync(dir.path);
const at = (...names: string[]) => join(base, ...names);
const OPT = at("opt/ting-router");
const DATA = at("var/lib/ting-router");
const VOLUME = at("srv/ting-history");
const ENV_FILE = at("etc/ting-router.env");
const UNITS = at("etc/systemd/system");
const SERVICE_LOG = at("service.log");
const PROVIDER_KEY = "sk-synthetic-provider-key";
const revisions: Record<"first" | "second" | "newer", string> = { first: "", second: "", newer: "" };
let port: number;
let trialPort: number;
let upstream: FakeUpstream;
let printed = "";

const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: at("origin"), encoding: "utf8", stdio: "pipe" }).trim();

/** With the command at which the block stopped. In a pipe, that can be either side. */
function run(name: string, values: Record<string, string> = {}): { ok: boolean; text: string; last: string } {
  let code = blocks.get(name);
  assert.ok(code, `the guide has no block "${name}"`);
  for (const [from, to] of [
    ["https://github.com/yuchting/ting-router.git", at("origin")], ["/opt/ting-router", OPT], ["/var/lib/ting-router", DATA], ["/srv/ting-history", VOLUME],
    ["/etc/ting-router.env", ENV_FILE], ["/etc/systemd/system", UNITS], ["/usr/bin/node", process.execPath], ["19175", String(trialPort)], ["-o ting-router -g ting-router ", ""],
  ] as const) code = code.replaceAll(from, to);
  for (const [variable, value] of Object.entries(values)) {
    assert.match(code, new RegExp(`^${variable}=`, "m"));
    code = code.replace(new RegExp(`^${variable}=.*`, "m"), `${variable}='${value}'`);
  }
  const { status, stdout, stderr } = spawnSync("sh", ["-c", code], { cwd: base, env: { PATH: `${at("bin")}:${process.env.PATH}`, TMPDIR: at("tmp"), NODE_ENV: "production" }, encoding: "utf8", timeout: 120_000 });
  const text = `${stdout}${stderr}`;
  printed += text;
  const ok = /^OK: .*$/m.test(text);
  assert.equal(ok, status === 0, `"${name}" ended with ${status}, but its OK line says otherwise:\n${text}`);
  const last = stderr.split("\n").findLast((line) => /^\++ (?!kill |wait |rm -rf )/.test(line)) ?? "";
  return { ok, text, last };
}
const succeed = (name: string, values?: Record<string, string>) => {
  const { ok, text } = run(name, values);
  assert.ok(ok, `"${name}" failed:\n${text}\n${existsSync(SERVICE_LOG) ? readFileSync(SERVICE_LOG, "utf8") : ""}`);
  return text;
};
const refuse = (name: string, values: Record<string, string>, stopsAt: RegExp, says: RegExp = /(?:)/) => {
  const { ok, text, last } = run(name, values);
  assert.equal(ok, false, `"${name}" must refuse ${JSON.stringify(values)}`);
  assert.match(last, stopsAt, text);
  assert.match(text, says);
};
const save = (): string => /^OK: SET=(.*)$/m.exec(succeed("Stop and save"))![1]!;
const check = (REVISION: string, BASE_PATH = "/ting") => succeed("Start and check", { REVISION, BASE_PATH });
const systemctl = (...args: string[]) => execFileSync(at("bin/systemctl"), args, { encoding: "utf8" }).trim();
const pid = () => systemctl("show", "--property=MainPID");
const active = () => basename(readlinkSync(join(OPT, "current")));
const maintenance = (prefix = "") => readdirSync(join(DATA, "maintenance")).filter((name) => name.startsWith(prefix)).map((name) => join(DATA, "maintenance", name));
const contents = (path: string) => readdirSync(path).sort().map((name) => [name, readFileSync(join(path, name), "base64")]);
const schema = (path: string) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return Number(db.prepare("PRAGMA user_version").get()!.user_version);
  } finally {
    db.close();
  }
};
/** The blocks run synchronously. Only afterwards does fetch() notice that a server has closed its connections. */
const settle = () => delay(50);
const admin = async (password = PASSWORD) => {
  await settle();
  const client = new Client(`http://127.0.0.1:${port}/ting`);
  assert.equal((await client.login(password)).status, 200);
  return client;
};
const ask = async (secret: string) => (await settle(), await new Client(`http://127.0.0.1:${port}/ting`).send("POST", "/v1/chat/completions", { model: "chat", messages: [{ role: "user", content: "hi" }] }, { authorization: `Bearer ${secret}` })).status;
const cli = (...args: string[]) => execFileSync(process.execPath, [`--env-file=${ENV_FILE}`, "server/cli.ts", ...args], { cwd: join(OPT, "current"), env: { PATH: process.env.PATH, NODE_ENV: "production" }, encoding: "utf8", stdio: "pipe" }).trim();

function shim(name: string, code: string): void {
  writeFileSync(at("bin", name), `#!/bin/sh\n${code}\n`, { mode: 0o755 });
}

before(async () => {
  for (const path of ["origin", "bin", "tmp", "etc/systemd/system", "srv/ting-history"]) mkdirSync(at(path), { recursive: true });
  mkdirSync(OPT, { recursive: true });
  mkdirSync(DATA, { recursive: true, mode: 0o700 });
  [port, trialPort] = [await freePort(), await freePort()];
  upstream = await startUpstream();
  upstream.reply = json(TOOL_ANSWER["openai-chat"].body);

  // Three releases. The last one has newer schemas, and it is the state of the default branch.
  for (const name of readdirSync(root)) if (![".git", ".next", "node_modules", "data", "DEV_TODO.md", ".env", "sop.env"].includes(name)) cpSync(join(root, name), at("origin", name), { recursive: true });
  git("init", "--quiet", "--initial-branch=main");
  const commit = (message: string) => {
    git("add", "--all");
    git("commit", "--quiet", "--message", message);
    return git("rev-parse", "HEAD");
  };
  revisions.first = commit("first");
  writeFileSync(at("origin/second.txt"), "second\n");
  revisions.second = commit("second");
  for (const [file, table] of [["server/database.ts", "api_keys (name)"], ["server/history/format.ts", "events (level)"]] as const) {
    const text = readFileSync(at("origin", file), "utf8");
    const changed = text.replace(/^(const MIGRATIONS = \[.*?)^\];/ms, `$1  "CREATE INDEX only_for_this_test ON ${table};",\n];`);
    assert.notEqual(changed, text);
    writeFileSync(at("origin", file), changed);
  }
  revisions.newer = commit("newer schemas");

  shim("sudo", 'if [ "$1" = -u ]; then shift 2; fi\nexec env -i PATH="$PATH" "$@"');
  shim("useradd", "exit 0");
  shim("mountpoint", `test -e '${at("mounted")}'`);
  shim("npm", `case "$*" in\n  ci) ln -s '${join(root, "node_modules")}' node_modules;;\n  "run build") mkdir .next && cd '${join(root, ".next")}' && cp -r BUILD_ID *.json server static "$OLDPWD/.next/";;\n  *) exit 1;;\nesac`);
  shim("systemctl", `pid=$(cat '${at("pid")}' 2> /dev/null)
case $1 in
  start)
    cd '${join(OPT, "current")}' || exit 1
    env -i PATH="$PATH" NODE_ENV=production $(grep -v '^#' '${ENV_FILE}') '${process.execPath}' server/main.ts >> '${SERVICE_LOG}' 2>&1 < /dev/null &
    echo $! > '${at("pid")}';;
  stop)
    if [ -n "$pid" ]; then kill "$pid" 2> /dev/null; while kill -0 "$pid" 2> /dev/null; do sleep 0.05; done; rm '${at("pid")}'; fi;;
  show)
    if [ -n "$pid" ] && kill -0 "$pid" 2> /dev/null; then state=active; else state=inactive; pid=0; fi
    case $2 in --property=MainPID) echo "$pid";; --property=ActiveState) echo "$state";; *) exit 1;; esac;;
esac`);
  if (spawnSync("systemd-analyze", ["--version"]).error) shim("systemd-analyze", "exit 0");
});

after(async () => {
  if (existsSync(at("bin/systemctl"))) systemctl("stop");
  await upstream?.close();
  dir.remove();
});

test("the deployment guide works as written", async (t) => {
  let secret = "";
  let removed: { id: string; secret: string };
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

  await step("only a full commit SHA is prepared, and never the default branch in its place", () => {
    for (const REVISION of ["FULL_COMMIT_SHA", "main", "", revisions.first.slice(0, 12), `${revisions.first}\nmain`]) refuse("Prepare a release", { REVISION }, /^\+ (?:test \d+ = 40|main)/);
    refuse("Prepare a release", { REVISION: "g".repeat(40) }, /printf|grep -Eqx/);
    assert.deepEqual(readdirSync(OPT), []);
    const unknown = "0123456789".repeat(4);
    refuse("Prepare a release", { REVISION: unknown }, /git checkout --detach/);
    assert.equal(existsSync(join(OPT, `${unknown}.prepared`)), false);
    refuse("Install the service", { REVISION: unknown }, /test \S+ = \d{40}$/);
    rmSync(join(OPT, unknown), { recursive: true });
    assert.match(succeed("Prepare a release", { REVISION: revisions.first }), new RegExp(`^OK: prepared ${revisions.first}, build `, "m"));
    assert.equal(existsSync(join(OPT, revisions.first, "second.txt")), false);
    assert.deepEqual(readdirSync(OPT).sort(), [revisions.first, `${revisions.first}.prepared`], "nothing is activated");
    assert.deepEqual(readdirSync(at("tmp")), [], "the trial start leaves nothing behind");
    refuse("Prepare a release", { REVISION: revisions.first }, /^\+ mkdir/);
  });

  await step("first installation: start, a recorded request, setup", async () => {
    succeed("Install the service", { REVISION: revisions.first });
    assert.equal(active(), revisions.first);
    refuse("Install the service", { REVISION: revisions.first }, /^\+ test ! -e/);
    const settings = readFileSync(ENV_FILE, "utf8").replace("9175", String(port)).replace("9176", String(await freePort())).replace("/var/lib/ting-router", DATA);
    assert.match(settings, new RegExp(`^TING_DATA_DIR=${DATA}$`, "m"), "the block installs the sample with the absolute path");
    writeFileSync(ENV_FILE, `${settings}TING_PRIVATE_UPSTREAMS=${upstream.origin}\n`);
    assert.match(check(revisions.first, ""), new RegExp(`written and read: ${DATA}/history.db`));
    cli("set-public-url", "https://example.com/ting");
    const client = new Client(`http://127.0.0.1:${port}/ting`);
    assert.equal((await client.send("POST", "/api/bootstrap", { initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD })).status, 200);
    await client.login();
    const { id } = (await client.send("POST", "/api/providers", { name: "one", format: "openai-chat", baseUrl: `${upstream.origin}/v1`, apiKey: PROVIDER_KEY })).json.provider;
    await client.send("PUT", `/api/providers/${id}/models`, { models: [{ upstreamModel: "real-model", alias: "chat" }] });
    secret = (await client.send("POST", "/api/keys", { name: "kept" })).json.secret;
    const other = (await client.send("POST", "/api/keys", { name: "removed later" })).json;
    removed = { id: other.key.id, secret: other.secret };
    assert.equal(await ask(secret), 200);
    assert.equal((await client.send("GET", "/api/usage")).json.outcomes.denied, 1, "the console reads the synthetic request too");
  });

  await step("the next release is prepared beside the running one, and cannot be activated while that runs", () => {
    const running = pid();
    succeed("Prepare a release", { REVISION: revisions.second });
    refuse("Activate", { REVISION: revisions.second, SET: DATA }, /--property=ActiveState|grep -Eqx inactive/);
    assert.deepEqual([pid(), active()], [running, revisions.first]);
  });

  let first: string;
  await step("a recovery point is private and complete, and a failed one changes no other", () => {
    first = save();
    assert.equal(pid(), "0");
    assert.deepEqual(readdirSync(first).sort(), ["SHA256SUMS", "manifest", "provider.key", "ting.db", "usage.db"]);
    assert.equal(statSync(first).mode & 0o777, 0o700);
    for (const name of readdirSync(first)) assert.equal(statSync(join(first, name)).mode & 0o777, 0o600, name);
    assert.match(readFileSync(join(first, "manifest"), "utf8"), new RegExp(`^release=${OPT}/${revisions.first}\ncreated=\\S+Z\nschema=${LATEST_VERSION}\nhistory_schema=${LATEST_HISTORY}\n$`));
    const before = contents(first);

    const key = join(DATA, "provider.key");
    renameSync(key, at("key"));
    refuse("Stop and save", {}, /^\+ exit 1$/, /cannot be decrypted: the key file .* is missing/);
    writeFileSync(key, readFileSync(at("key"), "utf8").replace(/:.{4}/, ":AAAA"), { mode: 0o600 });
    refuse("Stop and save", {}, /^\+ exit 1$/, /cannot be decrypted: the key file .* is mismatch/);
    renameSync(at("key"), key);
    renameSync(join(DATA, "history.db"), at("history.db"));
    refuse("Stop and save", {}, /server\/cli\.ts backup-usage/, /There is no history file yet/);
    assert.match(succeed("Stop and save", { USAGE: "skip" }), /OK: SET=/);
    renameSync(at("history.db"), join(DATA, "history.db"));
    refuse("Stop and save", { USAGE: "maybe" }, /^\+ exit 1$/, /save or skip/);

    assert.deepEqual(contents(first), before);
    const failed = maintenance().filter((path) => !existsSync(join(path, "SHA256SUMS")));
    assert.equal(failed.length, 4);
    for (const SET of failed) refuse("Activate", { REVISION: revisions.second, SET }, /sha256sum --check/);
    assert.equal(active(), revisions.first);
    check(revisions.first);
  });

  await step("repeated upgrades and rollbacks with the same schema keep all data, and each starts the service", async () => {
    // Used since then.
    systemctl("stop");
    refuse("Activate", { REVISION: revisions.second, SET: first }, /test ! \S+ -nt SHA256SUMS/);
    check(revisions.first);
    const sets = new Set([first]);
    for (const [from, to] of [["first", "second"], ["second", "first"], ["first", "second"]] as const) {
      const client = await admin();
      assert.equal((await client.send("POST", "/api/keys", { name: `with ${from} ${sets.size}` })).status, 201);
      const SET = save();
      sets.add(SET);
      succeed("Activate", { REVISION: revisions[to], SET });
      assert.deepEqual([active(), pid()], [revisions[to], "0"]);
      refuse("Activate", { REVISION: revisions[from], SET }, /grep -qxF release=/);
      check(revisions[to]);
      assert.equal(await ask(secret), 200);
    }
    assert.equal(sets.size, 4);
    assert.equal((await (await admin()).send("GET", "/api/keys")).json.keys.length, 5);
  });

  await step("what was changed or damaged is refused", () => {
    const SET = save();
    const file = join(SET, "usage.db");
    const bytes = readFileSync(file);
    writeFileSync(file, bytes.subarray(1));
    refuse("Activate", { REVISION: revisions.first, SET }, /sha256sum --check/, /usage\.db: FAILED/);
    writeFileSync(file, bytes);
    const extra = join(OPT, revisions.first, "server/main.ts");
    const code = readFileSync(extra);
    writeFileSync(extra, `${code}\n`);
    refuse("Activate", { REVISION: revisions.first, SET }, /^\+ test -z {2}M server/);
    writeFileSync(extra, code);
    assert.equal(active(), revisions.second);
    check(revisions.second);
  });

  succeed("Prepare a release", { REVISION: revisions.newer });
  for (const round of [1, 2]) {
    await step(`round ${round}: upgrade to newer schemas and return to the recovery point`, async () => {
      const SET = save();
      const saved = contents(SET);
      succeed("Activate", { REVISION: revisions.newer, SET });
      check(revisions.newer);
      const client = await admin();
      const next = "synthetic-password-2";
      assert.equal((await client.send("POST", "/api/password", { currentPassword: PASSWORD, newPassword: next })).status, 200);
      assert.equal((await client.send("DELETE", `/api/keys/${removed.id}`)).status, 200);
      const added = (await client.send("POST", "/api/keys", { name: "added" })).json.secret;
      assert.deepEqual([await ask(added), await ask(removed.secret)], [200, 401]);

      const present = save();
      assert.match(readFileSync(join(present, "manifest"), "utf8"), new RegExp(`^schema=${LATEST_VERSION + 1}\\nhistory_schema=${LATEST_HISTORY + 1}$`, "m"));
      refuse("Restore the old release", { REVISION: revisions.second, SET: present }, /grep -qxF release=/);
      assert.equal(schema(join(DATA, "ting.db")), LATEST_VERSION + 1, "a refusal leaves the files in place");
      // As if the key had been replaced after the recovery point.
      const key = join(DATA, "provider.key");
      const original = readFileSync(key, "utf8");
      const replaced = original.replace(/:.{4}/, ":AAAA");
      if (round === 2) writeFileSync(key, replaced);

      const text = succeed("Restore the old release", { REVISION: revisions.second, SET });
      assert.equal(/cannot be decrypted/.test(text), round === 2);
      const quarantine = /^Quarantine: (.*)$/m.exec(text)![1]!;
      assert.deepEqual([schema(join(quarantine, "ting.db")), schema(join(DATA, "ting.db"))], [LATEST_VERSION + 1, LATEST_VERSION]);
      assert.equal(maintenance("quarantine-2").length, round);
      if (round === 2) {
        assert.equal(readFileSync(join(quarantine, "provider.key"), "utf8"), replaced);
        succeed("Return to the earlier provider key", { SET });
        assert.equal(readFileSync(key, "utf8"), original);
        assert.equal(readFileSync(join(maintenance("quarantine-key-")[0]!, "provider.key"), "utf8"), replaced);
      }

      // The pages work, but the old release cannot use the newer history.
      refuse("Start and check", { REVISION: revisions.second, BASE_PATH: "/ting" }, /--input-type=module/, /HISTORY FAILED/);
      await settle();
      assert.equal((await fetch(`http://127.0.0.1:${port}/ting/login`)).status, 200);
      systemctl("stop");
      const aside = succeed("Set the history aside", { SET });
      assert.equal(schema(join(/^Quarantine: (.*)$/m.exec(aside)![1]!, "history.db")), LATEST_HISTORY + 1);
      check(revisions.second);
      await settle();
      assert.equal((await new Client(`http://127.0.0.1:${port}/ting`).login(next)).status, 401);
      assert.deepEqual([await ask(secret), await ask(removed.secret), await ask(added)], [200, 200, 401], "credentials are those of the recovery point");
      assert.ok((await (await admin()).send("GET", "/api/usage")).json.outcomes.completed >= 4, "usage of the recovery point");
      assert.deepEqual(contents(SET), saved);
    });
  }

  await step("the history moves to a volume, and only to a mounted one", async () => {
    refuse("Prepare the history volume", {}, /^\+ mountpoint/);
    assert.deepEqual(readdirSync(VOLUME), []);
    writeFileSync(at("mounted"), "");
    succeed("Prepare the history volume");
    save();
    // The real unit needs a program at /usr/bin/node to be valid.
    const unit = join(UNITS, "ting-router.service");
    writeFileSync(unit, readFileSync(unit, "utf8").replace("/usr/bin/node", process.execPath));
    rmSync(at("mounted"));
    refuse("Use the history volume", {}, /^\+ mountpoint/);
    writeFileSync(at("mounted"), "");
    const { size } = statSync(join(DATA, "history.db"));
    succeed("Use the history volume");
    assert.ok(existsSync(join(UNITS, "ting-router.service.d/history-volume.conf")));
    assert.equal(existsSync(join(DATA, "history.db")), false);
    assert.equal(statSync(join(maintenance("quarantine-history-")[0]!, "history.db")).size, size);
    assert.match(check(revisions.second), new RegExp(`written and read: ${VOLUME}/ting-router/history.db`));
    assert.ok((await (await admin()).send("GET", "/api/usage")).json.outcomes.completed >= 4, "earlier usage is there");
    systemctl("stop");
    refuse("Use the history volume", {}, /^\+ exit 1$/, /set already/);
    check(revisions.second);
  });

  await step("pages that answer are not enough: without a writable history the check fails", async () => {
    systemctl("stop");
    const directory = join(VOLUME, "ting-router");
    chmodSync(join(directory, "history.db"), 0o400);
    chmodSync(directory, 0o500);
    try {
      refuse("Start and check", { REVISION: revisions.second, BASE_PATH: "/ting" }, /--input-type=module/);
      await settle();
      assert.equal((await fetch(`http://127.0.0.1:${port}/ting/login`)).status, 200);
      assert.equal(await ask(secret), 200);
    } finally {
      systemctl("stop");
      chmodSync(directory, 0o700);
      chmodSync(join(directory, "history.db"), 0o600);
    }
    check(revisions.second);
    save();
  });

  await step("no credential was printed", () => {
    const output = printed + readFileSync(SERVICE_LOG, "utf8");
    const key = readFileSync(join(DATA, "provider.key"), "utf8").trim().split(":")[1]!;
    for (const value of [PASSWORD, PROVIDER_KEY, key, secret, removed.secret]) assert.equal(output.includes(value), false);
  });
});

test("the unit and its drop-in are valid for systemd, and the drop-in is really read", { skip: spawnSync("systemd-analyze", ["--version"]).error ? "no systemd" : false }, () => {
  const units = at("verify");
  mkdirSync(join(units, "ting-router.service.d"), { recursive: true });
  writeFileSync(join(units, "ting-router.service"), readFileSync(join(root, "deploy/ting-router.service"), "utf8").replace("/usr/bin/node", process.execPath));
  const dropIn = readFileSync(join(root, "deploy/history-volume.conf"), "utf8");
  const verify = (text: string) => {
    writeFileSync(join(units, "ting-router.service.d/history-volume.conf"), text);
    const { status, stdout, stderr } = spawnSync("systemd-analyze", ["verify", "--man=no", join(units, "ting-router.service")], { encoding: "utf8" });
    // Other units of this machine can have problems of their own.
    return { status, text: `${stdout}${stderr}`.split("\n").filter((line) => /ting-router|history-volume/.test(line)).join("\n") };
  };
  assert.deepEqual(verify(dropIn), { status: 0, text: "" });
  assert.match(verify(dropIn.replace("ReadWritePaths=", "ReadWritePath=")).text, /history-volume\.conf.*ReadWritePath/);
});

test("the guide can be copied: blocks with a here-document are not indented", () => {
  for (const [, indent] of guide.matchAll(/^( *)EOF$/gm)) assert.equal(indent, "");
  assert.equal(blocks.size, 15);
});
