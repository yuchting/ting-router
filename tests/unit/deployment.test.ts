// The files in deploy/ and the samples in the README are copied by operators, so they have to fit the program.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { loadConfig } from "../../server/config.ts";

const root = new URL("../../", import.meta.url);
const read = (name: string) => readFileSync(new URL(name, root), "utf8");
const env = parseEnv(read("deploy/ting-router.env")) as Record<string, string>;
const config = loadConfig(env);

test("the environment file is valid, binds to loopback, and has an absolute data path", () => {
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.tlsProxyPort, null, "the proxy uses the main port");
  assert.ok(isAbsolute(env.TING_DATA_DIR!));
  // systemd and Node read quotes, "export" and comments after a value differently.
  for (const line of read("deploy/ting-router.env").split("\n")) assert.match(line, /^(?:|#.*|[A-Z_]+=[^\s"'\\#$]+)$/);
  const optional = parseEnv(read("deploy/ting-router.env").replace(/^#(?=TING_)/gm, "")) as Record<string, string>;
  assert.equal(loadConfig(optional).privateUpstreams.size, 1, "the lines that are turned off are valid too");
  assert.equal(loadConfig(optional).tlsProxyPort, 9176);
});

test("the unit starts the production entry with the environment file and the data directory", () => {
  const unit = read("deploy/ting-router.service");
  const value = (name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(unit)?.[1];
  const [, script] = /^\S+\/node (\S+)$/.exec(value("ExecStart")!)!;
  assert.ok(existsSync(fileURLToPath(new URL(script!, root))));
  assert.ok(JSON.parse(read("package.json")).scripts.start.endsWith(`node ${script}`));
  assert.equal(value("Environment"), "NODE_ENV=production");
  assert.equal(value("EnvironmentFile"), "/etc/ting-router.env");
  assert.equal(`/var/lib/${value("StateDirectory")}`, env.TING_DATA_DIR);
  assert.equal(value("User"), "ting-router");
});

test("the drop-in for a history volume names the directory of the environment file everywhere, and the main unit does not", () => {
  const history = /^#TING_HISTORY_DIR=(.*)$/m.exec(read("deploy/ting-router.env"))![1]!;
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

test("the proxy samples use the main port and keep the path", () => {
  const readme = read("README.md");
  for (const language of ["nginx", "caddy"]) {
    const [, sample] = new RegExp(`^\`\`\`${language}\\n(.*?)^\`\`\``, "ms").exec(readme)!;
    assert.match(sample!, new RegExp(`127\\.0\\.0\\.1:${config.port}(?:;|$)`, "m"));
  }
});
