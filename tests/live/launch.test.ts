// Exercises the launchers with disposable executable probes, never with a live client.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { tempDir } from "../support/temp.ts";

const KEYS = { DEEPSEEK_API_KEY: "sk-synthetic-deepseek-launch-test", OPENROUTER_API_KEY: `sk-or-v1-${"ab".repeat(32)}` };
const VERSIONS = { claude: "2.1.358 (Claude Code)", opencode: "opencode v2.6.7" };

function sandbox(t: TestContext) {
  const home = tempDir();
  t.after(home.remove);
  const bin = join(home.path, "bin");
  mkdirSync(bin);
  for (const tool of ["bash", "dirname", "readlink"]) symlinkSync(`/bin/${tool}`, join(bin, tool));
  symlinkSync(process.execPath, join(bin, "node"));
  const log = join(home.path, "result.jsonl");
  const probe = (name: keyof typeof VERSIONS, executable = join(bin, name)) => {
    // This does not know how to start a session, contact a gateway, or send a request.
    writeFileSync(executable, `#!/bin/sh\n[ "$1" = --version ] || exit 1\nprintf '%s\\n' '${VERSIONS[name]}'\n`, { mode: 0o700 });
    return executable;
  };
  const launch = (provider: "deepseek" | "openrouter", args: string[], env: NodeJS.ProcessEnv = {}) => {
    const result = spawnSync(join(import.meta.dirname, `${provider}-live-smoke.sh`), [...args, "--log", log], {
      cwd: home.path, env: { PATH: bin, HOME: home.path, ...env },
      stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 15_000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    const output = result.stdout + result.stderr;
    for (const key of Object.values(KEYS)) assert.ok(!output.includes(key), "the launcher must not print a key");
    assert.doesNotMatch(output, /input (deepseek|openrouter) key: /, "non-interactive launcher must not prompt");
    assert.ok(!existsSync(log), "the launcher must not open a results file before consent");
    return { code: result.status, output };
  };
  return { launch, probe, home: home.path };
}

test("the launcher reports every missing selected client together with its install hint", (t) => {
  const { launch } = sandbox(t);
  const { code, output } = launch("deepseek", ["--tier", "basic"], KEYS);
  assert.equal(code, 2);
  assert.match(output, /Claude Code was not found.*npm install -g @anthropic-ai\/claude-code/);
  assert.match(output, /OpenCode was not found.*npm install -g @opencode\/cli/);
  assert.match(output, /Nothing was sent\./);
});

test("the selected client is found on PATH without requiring any other client", (t) => {
  const { launch, probe } = sandbox(t);
  probe("opencode");
  for (const [provider, args] of [
    ["deepseek", ["--case", "opencode-chat-short"]],
    ["openrouter", ["--model", "openai/gpt-6-luna", "--tier", "basic"]],
  ] as const) {
    const { code, output } = launch(provider, [...args], KEYS);
    assert.equal(code, 2);
    assert.match(output, /Client:\s+opencode 2\.6\.7/);
    assert.match(output, /Nobody can be asked here/);
    assert.doesNotMatch(output, /was not found/);
  }
});

test("client discovery does not run the available client if another selected one is missing", (t) => {
  const { launch, home } = sandbox(t);
  const marker = join(home, "started");
  writeFileSync(join(home, "bin", "claude"), `#!/bin/sh\n> '${marker}'\n`, { mode: 0o700 });
  const { code, output } = launch("deepseek", ["--tier", "basic"], KEYS);
  assert.equal(code, 2);
  assert.match(output, /OpenCode was not found/);
  assert.doesNotMatch(output, /Using DEEPSEEK_API_KEY|Claude Code was not found/);
  assert.ok(!existsSync(marker));
});

test("an absolute override is used instead of PATH, and a broken override is not replaced", (t) => {
  const { launch, probe, home } = sandbox(t);
  const args = ["--case", "opencode-chat-short"];
  const override = probe("opencode", join(home, "opencode-custom"));
  const chosen = launch("deepseek", args, { ...KEYS, TING_OPENCODE: override });
  assert.equal(chosen.code, 2);
  assert.match(chosen.output, /Client:\s+opencode 2\.6\.7/);
  probe("opencode");
  for (const invalid of [home, "opencode", join(home, "missing")]) {
    const refused = launch("deepseek", args, { ...KEYS, TING_OPENCODE: invalid });
    assert.equal(refused.code, 2);
    assert.match(refused.output, /OpenCode was not found.*TING_OPENCODE/);
    assert.doesNotMatch(refused.output, /Client:/);
  }
});

test("the launcher says it is using only the selected environment variable", (t) => {
  const { launch, probe } = sandbox(t);
  probe("claude");
  probe("opencode");
  for (const [provider, key, other, options] of [
    ["deepseek", "DEEPSEEK_API_KEY", "OPENROUTER_API_KEY", []],
    ["openrouter", "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", ["--model", "anthropic/claude-haiku-5.5"]],
  ] as const) {
    const { code, output } = launch(provider, ["--tier", "basic", ...options], KEYS);
    assert.equal(code, 2);
    assert.equal(output.match(new RegExp(`^Using ${key} from the environment\\.$`, "gm"))?.length, 1);
    assert.ok(!output.includes(`Using ${other}`));
    assert.match(output, /Nobody can be asked here/);
  }
});

test("CI and a missing key without a terminal refuse, while keyless modes never use the environment key", (t) => {
  const { launch, probe } = sandbox(t);
  for (const arg of ["--help", "--plan", "--rehearse"]) {
    const { code, output } = launch("deepseek", [arg], { ...KEYS, CI: "true" });
    // Rehearsal needs clients; help and plan do not. None can reach a gateway in this test.
    assert.equal(code, arg === "--rehearse" ? 2 : 0);
    assert.doesNotMatch(output, /Using DEEPSEEK_API_KEY|A live run is not possible in CI/);
  }
  const ci = launch("deepseek", ["--execute"], { ...KEYS, CI: "true" });
  assert.equal(ci.code, 2);
  assert.match(ci.output, /A live run is not possible in CI/);
  assert.doesNotMatch(ci.output, /was not found|Using DEEPSEEK_API_KEY/);
  probe("claude");
  probe("opencode");
  const missing = launch("deepseek", ["--execute"], { OPENROUTER_API_KEY: KEYS.OPENROUTER_API_KEY });
  assert.equal(missing.code, 2);
  assert.match(missing.output, /Refused: Set DEEPSEEK_API_KEY/);
});
