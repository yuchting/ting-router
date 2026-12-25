// The files in deploy/ and the samples in the README are copied by operators, so they have to fit the program.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { loadConfig } from "../../server/config.ts";
import { RESET_COMMAND } from "../../shared/pages.ts";

const root = new URL("../../", import.meta.url);
const read = (name: string) => readFileSync(new URL(name, root), "utf8");
const LOCAL = "deploy/.env_example";
const SYSTEMD = "deploy/ting-router.systemd.env";
const env = parseEnv(read(SYSTEMD)) as Record<string, string>;
const config = loadConfig(env);

for (const name of [LOCAL, SYSTEMD]) {
  test(`${name} is valid and binds to loopback`, () => {
    const { host, tlsProxyPort } = loadConfig(parseEnv(read(name)) as Record<string, string>);
    assert.equal(host, "127.0.0.1");
    assert.equal(tlsProxyPort, null, "the proxy uses the main port");
    // systemd and Node read quotes, "export" and comments after a value differently.
    for (const line of read(name).split("\n")) assert.match(line, /^(?:|#.*|[A-Z_]+=[^\s"'\\#$]+)$/);
    const optional = loadConfig(parseEnv(read(name).replace(/^#(?=TING_)/gm, "")) as Record<string, string>);
    assert.equal(optional.privateUpstreams.size, 1, "the lines that are turned off are valid too");
    assert.equal(optional.tlsProxyPort, 9176);
  });
}

test("only the systemd sample has an absolute data path, and only that one is installed as /etc/ting-router.env", () => {
  assert.equal(env.TING_DATA_DIR, "/var/lib/ting-router");
  assert.equal(parseEnv(read(LOCAL)).TING_DATA_DIR, "./data");
  assert.doesNotMatch(read(LOCAL), /\/etc\/|history-volume/);
  const installed = [...read("docs/deployment.md").matchAll(/^sudo install .* (\S+) \/etc\/ting-router\.env$/gm)].map(([, name]) => name);
  assert.deepEqual(installed, [SYSTEMD]);
});

test("the README starts a first deployment with a copy of the local sample", () => {
  assert.match(read("README.md"), /^```sh\ncp deploy\/\.env_example \.env\n\.\/sop\.sh start\n```$/m);
  assert.equal(existsSync(new URL("deploy/ting-router.env", root)), false, "the earlier name is gone");
});

test("the unit starts the production entry with the environment file and the data directory", () => {
  const unit = read("deploy/ting-router.service");
  const value = (name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(unit)?.[1];
  const [, script] = /^\S+\/node (\S+)$/.exec(value("ExecStart")!)!;
  assert.ok(existsSync(fileURLToPath(new URL(script!, root))));
  assert.ok(JSON.parse(read("package.json")).scripts.start.endsWith(`node --env-file-if-exists=.env ${script}`), "only npm start reads .env");
  assert.equal(value("Environment"), "NODE_ENV=production");
  assert.equal(value("EnvironmentFile"), "/etc/ting-router.env");
  assert.equal(`/var/lib/${value("StateDirectory")}`, env.TING_DATA_DIR);
  assert.equal(value("User"), "ting-router");
});

test("the drop-in for a history volume names the directory of the environment file everywhere, and the main unit does not", () => {
  const history = /^#TING_HISTORY_DIR=(.*)$/m.exec(read(SYSTEMD))![1]!;
  const settings = read("deploy/history-volume.conf").split("\n").filter((line) => line !== "" && !line.startsWith("#"));
  assert.deepEqual(settings, [
    "[Unit]", `RequiresMountsFor=${history}`, `AssertPathIsMountPoint=${dirname(history)}`,
    "[Service]", `ExecStartPre=/usr/bin/test \${TING_HISTORY_DIR} = ${history}`, `ReadWritePaths=${history}`,
  ]);
  assert.ok(isAbsolute(history) && !history.startsWith(env.TING_DATA_DIR!));
  const unit = read("deploy/ting-router.service");
  assert.match(unit, /^ProtectSystem=strict$/m);
  assert.doesNotMatch(unit, /ReadWritePaths|RequiresMountsFor|ting-history/);
  assert.ok(read("docs/deployment.md").includes(`TING_HISTORY_DIR=${history}`));
});

test("the proxy samples use the main port", () => {
  const readme = read("README.md");
  const samples = (language: string) => [...readme.matchAll(new RegExp(`^\`\`\`${language}\\n(.*?)^\`\`\``, "gms"))].map(([, sample]) => sample!);
  const [kept, removed, ...others] = samples("nginx");
  assert.deepEqual([others.length, samples("caddy").length], [0, 1]);
  assert.match(kept!, new RegExp(`proxy_pass http://127\\.0\\.0\\.1:${config.port};`));
  assert.match(removed!, new RegExp(`proxy_pass http://127\\.0\\.0\\.1:${config.port}/;`));
  assert.match(samples("caddy")[0]!, new RegExp(`127\\.0\\.0\\.1:${config.port} \\{$`, "m"));
});

test("no step needs a token, and the reset command of the login page is the one of the README and of sop.sh", () => {
  for (const name of ["README.md", "docs/deployment.md", "sop.sh", "server/cli.ts", "server/main.ts", "components/bootstrap-form.tsx", "server/recovery-page.ts"]) assert.doesNotMatch(read(name), /bootstrap[- ]token/i, name);
  assert.ok(read("README.md").includes(`\`\`\`sh\n${RESET_COMMAND}\n\`\`\``));
  assert.ok(read("sop.sh").includes(RESET_COMMAND.replace("./sop.sh ", "")));
});
