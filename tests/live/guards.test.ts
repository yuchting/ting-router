// What keeps a live run harmless, without any client and without any network. "npm run check:live" runs it, "npm test" does not.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ESLint } from "eslint";
import ts from "typescript";
import { Egress, type EgressRequest } from "../../server/egress.ts";
import { parseUpstreamUrl } from "../../server/upstream-url.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { ROUTES } from "../support/inference.ts";
import { tempDir } from "../support/temp.ts";
import type { Summary } from "./cases.ts";
import { startFixture, type Fixture } from "./fixture.ts";
import { fixtureTransport, Gate, liveTransport } from "./gate.ts";
import { ALIAS, startGateway } from "./gateway.ts";
import { openJournal } from "./journal.ts";
import { CASES, contractOf, parseCommand, planOf, UsageError, VENDORS, type CaseSpec, type Json, type Plan, type Vendor } from "./plan.ts";
import { main, type Surroundings } from "./run.ts";
// Keep the check:live entry point under tests/live. Rehearsal uses real clients and remains separate.
import "./cache.test.ts";
import "./combo-witness.test.ts";
import "./headroom.test.ts";
import "./listener-check.test.ts";
import "./puzzle.test.ts";
import "./launch.test.ts";
import "./reasoning.test.ts";
import "./reported-cost.test.ts";
import "./usage.test.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const RANDOM = "0123456789abcdef".repeat(4);
const spec = (id: string): CaseSpec => CASES.find((entry) => entry.id === id)!;
const planFor = (id: Vendor["id"], ...cases: string[]): Plan => planOf(VENDORS[id], cases.map((name) => {
  const original = spec(name);
  return id === "deepseek" ? original : parseCommand(id, ["--case", `${original.protocol === "anthropic-messages" ? "claude-haiku-5.5" : "gpt-6-luna"}-${name}`]).plan.cases[0]!;
}));

/** A request as the clients send it, in its smallest form. */
function bodyFor({ vendor, cases }: Plan, protocol: Protocol, extra: Json = {}): Json {
  const entry = cases.find((own) => own.protocol === protocol)!;
  const { cap, settings } = contractOf(vendor, entry);
  const content = 'Join "AAAAAA" and "BBBBBB"';
  return { model: entry.model, stream: true, [cap]: entry.outputCap, ...settings, ...(protocol === "openai-responses" ? { input: [{ role: "user", content }], store: false } : { messages: [{ role: "user", content }] }), ...extra };
}

// --- The command ---

test("backlog tiers enumerate exact paid and injected counts", () => {
  for (const [vendor, full, counts] of [["deepseek", 102, [8, 12, 6, 2, 24, 28]], ["openrouter", 129, [8, 12, 9, 3, 24, 28]]] as const) {
    const plan = (...argv: string[]) => parseCommand(vendor, argv).plan;
    assert.equal(plan().maxPosts, full);
    assert.equal(plan("--tier", "reasoning").maxPosts, counts[0]);
    assert.equal(plan("--tier", "cross").maxPosts, counts[1]);
    assert.equal(plan("--tier", "failover").maxPosts, counts[2]);
    assert.equal(plan("--tier", "failover").maxInjections, counts[3]);
    assert.equal(plan("--tier", "headroom").maxPosts, counts[4]);
    assert.equal(plan("--tier", "headroom").cases.length, 8);
    assert.equal(plan("--tier", "headroom").maxInjections, 0);
    assert.ok(plan("--tier", "headroom").cases.every(({ reasoning, outputCap }) => reasoning === "off" && outputCap === 512));
    assert.equal(plan("--tier", "headroom-ext").maxPosts, counts[5]);
    assert.equal(plan("--tier", "headroom-ext").cases.length, 8);
    assert.equal(plan("--tier", "headroom-ext").maxInjections, 0);
    assert.ok(plan("--tier", "headroom-ext").cases.every(({ reasoning, outputCap }) => reasoning === "off" && outputCap === 512));
    assert.ok(plan("--tier", "reasoning").cases.every(({ outputCap }) => outputCap === 4096));
    assert.equal(new Set(plan("--tier", "cross").cases.map(({ protocol, upstreamProtocol }) => `${protocol}:${upstreamProtocol}`)).size, 6);
    assert.throws(() => planOf(VENDORS[vendor], [...plan().cases, plan().cases[0]!]), UsageError);
  }
});

test("OpenRouter keeps its original native matrix, and selectors narrow the plan", () => {
  const command = (...argv: string[]) => parseCommand("openrouter", argv).plan;
  const native = (cases: readonly CaseSpec[]) => cases.filter(({ task }) => task === "short" || task === "read" || task === "cache");
  const cases = native(command().cases);
  const matrix = [
    ["anthropic/claude-haiku-5.5", "off", 512, ["claude:anthropic-messages", "opencode:anthropic-messages"]],
    ["anthropic/claude-sonnet-5.6", "low", 2048, ["claude:anthropic-messages", "opencode:anthropic-messages"]],
    ["openai/gpt-6-luna", "off", 512, ["opencode:openai-chat", "opencode:openai-responses"]],
    ["openai/gpt-6.2-sol", "low", 2048, ["opencode:openai-chat", "opencode:openai-responses"]],
  ] as const;
  assert.deepEqual([cases.length, new Set(cases.map(({ id }) => id)).size, planOf(VENDORS.openrouter, cases).maxPosts], [24, 24, 48]);
  assert.equal(command("--tier", "basic").maxPosts, 8);
  assert.equal(command("--tier", "cache").maxPosts, 24);
  for (const [model, reasoning, outputCap, rows] of matrix) {
    const own = cases.filter((entry) => entry.model === model);
    assert.deepEqual(native(command("--model", model).cases), own);
    assert.equal(planOf(VENDORS.openrouter, own).maxPosts, 12);
    for (const [task, posts] of [["short", 1], ["read", 2], ["cache", 3]] as const) {
      const entries = own.filter((entry) => entry.task === task);
      assert.deepEqual(entries.map(({ client, protocol }) => `${client}:${protocol}`).sort(), [...rows].sort());
      for (const entry of entries) {
        assert.deepEqual([entry.reasoning, entry.outputCap, entry.maxPosts], [reasoning, outputCap, posts]);
        assert.deepEqual(command("--case", entry.id).cases, [entry]);
      }
    }
  }
  assert.throws(() => planOf(VENDORS.openrouter, [...command().cases, cases[0]!]), UsageError);
  assert.throws(() => command("--model", "author/model"), UsageError);
  assert.throws(() => parseCommand("deepseek", ["--model", "deepseek-v4-pro"]), UsageError);
});

test("OpenRouter explains native formats and each case's endpoint, reasoning, cap, client and limit", async (t) => {
  const { code, said } = await attempt(t, ["openrouter", "--plan"], { clients: false, explicitLog: false });
  assert.equal(code, 0);
  assert.match(said, /Anthropic models.*Anthropic.*OpenAI models.*Chat Completions and Responses.*natively/);
  for (const entry of parseCommand("openrouter", []).plan.cases) {
    const line = said.split("\n").find((row) => row.includes(entry.id));
    assert.ok(line);
    for (const part of [entry.protocol, String(entry.outputCap), entry.client, entry.reasoning, `at most ${entry.maxPosts} request`, VENDORS.openrouter.contracts[entry.upstreamProtocol ?? entry.protocol].url]) assert.ok(line.includes(part), part);
    assert.ok(said.includes(entry.model));
  }
});

test("gate checks the exact output cap rather than allowing any smaller cap", () => {
  const plan = planFor("deepseek", "opencode-chat-short");
  const key = plan.vendor.syntheticKey(RANDOM);
  const gate = new Gate(plan, liveTransport(plan, key));
  gate.open(plan.cases[0]!);
  assert.throws(() => gate.admit(outbound(plan, "openai-chat", key, { body: bodyFor(plan, "openai-chat", { max_tokens: 511 }) })));
  assert.equal(gate.posts, 0);
});

test("the plan has the promised limits, and a run cannot have more", () => {
  const command = (...argv: string[]) => parseCommand("deepseek", argv).plan;
  assert.deepEqual(command().cases.slice(0, CASES.length), CASES);
  assert.equal(planOf(VENDORS.deepseek, CASES).maxPosts, 24);
  assert.deepEqual([command("--tier", "cache").maxPosts, command("--tier", "cache").cases.length], [12, 4]);
  assert.ok(command("--tier", "cache").cases.every(({ task, maxPosts }) => task === "cache" && maxPosts === 3));
  assert.deepEqual([command("--tier", "basic").maxPosts, command("--tier", "basic").cases.length], [4, 4]);
  assert.deepEqual(command("--tier", "full"), command());
  assert.deepEqual(command("--case", "opencode-chat-read").cases, [spec("opencode-chat-read")]);
  assert.equal(command("--case", "opencode-chat-read").maxPosts, 2);
  assert.throws(() => planOf(VENDORS.deepseek, [...command().cases, CASES[0]!]), UsageError);
  for (const protocol of ["openai-chat", "openai-responses", "anthropic-messages"]) assert.ok(CASES.some((entry) => entry.protocol === protocol && entry.task === "read"));
});

test("wrong arguments are refused without repeating them", () => {
  const secret = VENDORS.openrouter.syntheticKey(RANDOM);
  for (const [vendor, argv] of [
    ["deepseek", ["--log", ""]], ["deepseek", ["--log", "/tmp/x", "--tier", "all"]], ["deepseek", ["--log", "/tmp/x", "--case", secret]], ["deepseek", ["--log", "/tmp/x", secret]], ["deepseek", ["--log", "/tmp/x", `--${secret}`]],
    ["deepseek", ["--log", "/tmp/x", "--model", "claude-opus-5"]], ["deepseek", ["--log", "/tmp/x", "--url", "https://example.com"]], ["deepseek", ["--log", "/tmp/x", "--tier", "full", "--case", "opencode-chat-read"]],
    ["openrouter", ["--log", "/tmp/x", "--model", secret]], ["elsewhere", ["--log", "/tmp/x"]],
    ...["openrouter/auto", "~author/model-latest", "@preset/x", "author/model:online", "author/model:nitro", "model", "https://example.com/v1"].map((model) => ["openrouter", ["--log", "/tmp/x", "--model", model]] as const),
  ] as [string, string[]][]) {
    assert.throws(() => parseCommand(vendor, argv), (error) => error instanceof UsageError && !error.message.includes(secret), argv.join(" "));
  }
  assert.equal(parseCommand("openrouter", ["--log", "/tmp/x", "--model", "openai/gpt-6-luna"]).plan.cases[0]?.model, "openai/gpt-6-luna");
});

/** Runs main() with programs that only know their version, and records whether it came as far as the first case. */
async function attempt(t: TestContext, argv: string[], { env = {}, terminal = false, clients = true, explicitLog = true, summary, realHeadroom = false }: { env?: object; terminal?: boolean; clients?: boolean; explicitLog?: boolean; summary?: Summary; realHeadroom?: boolean } = {}) {
  const home = tempDir();
  t.after(home.remove);
  const programs = { claude: "2.1.358 (Claude Code)", opencode: "opencode v2.6.7" };
  for (const [name, version] of Object.entries(programs)) if (clients) writeFileSync(join(home.path, name), `#!/bin/sh\necho '${version}'\n`, { mode: 0o755 });
  const log = join(home.path, "result.jsonl");
  const repository = join(home.path, "repo");
  mkdirSync(repository);
  const reached: string[] = [];
  let casesRun: readonly CaseSpec[] = [];
  let selectedKey = false;
  let said = "";
  const { DEEPSEEK_API_KEY, OPENROUTER_API_KEY, ...other } = env as Record<string, string | undefined>;
  const surroundings: Surroundings = {
    env: { PATH: home.path, ...other } as unknown as NodeJS.ProcessEnv,
    key: argv[0] === "openrouter" ? OPENROUTER_API_KEY : DEEPSEEK_API_KEY,
    repository,
    say: (text) => void (said += `${text}\n`),
    terminal,
    signal: new AbortController().signal,
    ...(realHeadroom ? {} : { prepareHeadroom: async () => join(home.path, "headroom-cache") }),
    run: async (plan, { transport }) => {
      reached.push(transport.mode);
      selectedKey = transport.credential === surroundings.key;
      casesRun = plan.cases;
      return summary ?? { passed: casesRun.length, failed: 0, unsupported: 0, notRun: 0, posts: 0 };
    },
  };
  const code = await main(explicitLog ? [...argv, "--log", log] : argv, surroundings);
  return { code, said, reached, hasLog: existsSync(log), repository, hasData: existsSync(join(repository, "data")), casesRun, selectedKey };
}

const KEYS = { DEEPSEEK_API_KEY: VENDORS.deepseek.syntheticKey(RANDOM), OPENROUTER_API_KEY: VENDORS.openrouter.syntheticKey(RANDOM) };

test("no arguments defaults to the full DeepSeek run in a terminal, with a new private log", async (t) => {
  const refused = await attempt(t, ["deepseek"], { env: KEYS, explicitLog: false });
  assert.deepEqual([refused.code, refused.reached, refused.hasData], [2, [], false]);
  assert.match(refused.said, /at most 102 POST requests/);
  assert.match(refused.said, /2 unsent local failures/);
  assert.match(refused.said, /Extra tiers list-price estimate.*typical.*full cap/);
  assert.match(refused.said, /Refused: A live run requires a terminal unless --execute is given/);
  assert.doesNotMatch(refused.said, /^Results:/m);
  const paths = new Set<string>();
  for (let i = 0; i < 2; i += 1) {
    const { code, reached, casesRun, repository, said } = await attempt(t, ["deepseek"], { env: KEYS, terminal: true, explicitLog: false });
    assert.deepEqual([code, reached, casesRun], [0, ["live"], parseCommand("deepseek", []).plan.cases]);
    const path = /^Results: (.+)$/m.exec(said)?.[1];
    assert.ok(path);
    assert.equal(said.match(/^Target:/gm)?.length, 1);
    assert.match(said, /Extra tiers list-price estimate[\s\S]+Client:[\s\S]+Results:/);
    assert.doesNotMatch(said, /Type "yes"/);
    assert.match(relative(repository, path), /^data\/log\/live-smoke-deepseek-[^/]+\.jsonl$/);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(said.trimEnd().split("\n").at(-1), `Results: ${path}`);
    assert.ok(!paths.has(path));
    paths.add(path);
  }
});

test("OpenRouter with no arguments runs the full matrix in a terminal", async (t) => {
  const { code, reached, hasData, casesRun } = await attempt(t, ["openrouter"], { env: KEYS, terminal: true, explicitLog: false });
  assert.deepEqual([code, reached, hasData], [0, ["live"], true]);
  assert.deepEqual(casesRun, parseCommand("openrouter", []).plan.cases);
});

test("OpenRouter admits the documented API-key format only", () => {
  const { openrouter, deepseek } = VENDORS;
  assert.equal(openrouter.isKey(KEYS.OPENROUTER_API_KEY), true);
  assert.equal(deepseek.isKey(KEYS.OPENROUTER_API_KEY), false);
  for (const candidate of [KEYS.DEEPSEEK_API_KEY, `sk-or-v1-${"a".repeat(63)}`, `sk-or-v1-${"A".repeat(64)}`, `${KEYS.OPENROUTER_API_KEY}\n`]) {
    assert.equal(openrouter.isKey(candidate), false);
  }
});

test("without a key, terminal or client, or outside of a safe place, a run ends before the first case", async (t) => {
  const run = ["deepseek", "--execute"];
  const refused: Record<string, Promise<Awaited<ReturnType<typeof attempt>>>> = {
    "no key": attempt(t, run),
    "the key of the other provider only": attempt(t, run, { env: { OPENROUTER_API_KEY: KEYS.OPENROUTER_API_KEY } }),
    "a key of the other provider in the variable": attempt(t, run, { env: { DEEPSEEK_API_KEY: KEYS.OPENROUTER_API_KEY } }),
    "a key with a line break": attempt(t, run, { env: { DEEPSEEK_API_KEY: `${KEYS.DEEPSEEK_API_KEY}\n` } }),
    "non-terminal without --execute": attempt(t, ["deepseek"], { env: KEYS }),
    "CI even with --execute": attempt(t, run, { env: { ...KEYS, CI: "true" } }),
    "GitHub Actions even in a terminal": attempt(t, ["deepseek"], { env: { ...KEYS, GITHUB_ACTIONS: "true" }, terminal: true }),
    "TLS checks turned off": attempt(t, run, { env: { ...KEYS, NODE_TLS_REJECT_UNAUTHORIZED: "0" } }),
    "no clients": attempt(t, run, { env: KEYS, clients: false }),
    "another program as client": attempt(t, run, { env: { ...KEYS, TING_CLAUDE: "/bin/true" } }),
    "a relative path as client": attempt(t, run, { env: { ...KEYS, TING_CLAUDE: "claude" } }),
  };
  for (const [name, result] of Object.entries(refused)) {
    const { code, said, reached, hasLog, hasData } = await result;
    assert.deepEqual([code, reached, hasLog, hasData], [2, [], false, false], name);
    assert.match(said, /Refused: [\s\S]+\nNothing was sent\./, name);
    for (const key of Object.values(KEYS)) assert.ok(!said.includes(key), name);
  }
});

test("the plan is shown first, says what it does not limit, and needs neither key nor client", async (t) => {
  const { code, said, reached, hasLog, hasData } = await attempt(t, ["openrouter", "--plan", "--tier", "full"], { clients: false, explicitLog: false });
  assert.deepEqual([code, reached, hasLog, hasData], [0, [], false, false]);
  const help = await attempt(t, ["openrouter", "--help"], { clients: false, explicitLog: false });
  assert.deepEqual([help.code, help.hasLog, help.hasData], [0, false, false]);
  assert.match(help.said, /--execute +permits a non-terminal live run with an environment key/);
  assert.match(help.said, /an empty line or Ctrl\+C cancels without sending/);
  assert.match(help.said, /non-blocking outcomes, never passed/i);
  assert.doesNotMatch(help.said, /Type "yes"|agrees to the plan/);
  assert.match(said, /Wrong computed answers.*non-blocking, never passed/);
  for (const text of ["OpenRouter, for real and at your cost", "at most 129 POST requests", "3 unsent local failures", "8,000", "extra list-price estimate", "NOT a limit in USD", "1 GB", "Python 3.11+", "TING_HEADROOM_CACHE", "Headroom-ext tier list-price estimate", ...parseCommand("openrouter", []).plan.cases.map(({ id }) => id)]) assert.ok(said.includes(text), text);
});

test("a terminal or explicitly non-terminal run starts once with the right provider", async (t) => {
  for (const result of [await attempt(t, ["deepseek", "--execute"], { env: KEYS }), await attempt(t, ["deepseek"], { env: KEYS, terminal: true })]) {
    assert.deepEqual([result.code, result.reached, result.hasLog, result.selectedKey], [0, ["live"], true, true]);
    assert.ok(!result.said.includes(KEYS.DEEPSEEK_API_KEY));
  }
  // A rehearsal neither needs nor takes a key, and may run anywhere.
  const rehearsal = await attempt(t, ["deepseek", "--rehearse"], { env: { ...KEYS, CI: "true" } });
  assert.deepEqual([rehearsal.code, rehearsal.reached], [0, ["fixture"]]);
  assert.match(rehearsal.said, /LOCAL FIXTURE.*no live test/s);
  assert.match(rehearsal.said, /NOT a live result/);
});

test("non-blocking outcomes are counted separately and only other failures make the exit nonzero", async (t) => {
  const summary = { passed: 0, failed: 0, unsupported: 0, notRun: 0, posts: 2 };
  for (const key of ["known_client_limitation", "model_wrong_answer"] as const) {
    const nonBlocking = { known_client_limitation: 0, model_wrong_answer: 0, [key]: 1 };
    const accepted = await attempt(t, ["deepseek", "--rehearse", "--case", "reasoning-opencode-responses"], { summary: { ...summary, nonBlocking } });
    assert.equal(accepted.code, 0);
    assert.match(accepted.said, /0 passed, 0 failed/);
    assert.match(accepted.said, new RegExp(`Non-blocking \\(not passed\\):[^\\n]*1 ${key.replaceAll("_", " ")}`));
    for (const other of [{ failed: 1 }, { unsupported: 1 }, { notRun: 1 }, { backlogUnverified: { reasoning_unverified: 1, opaque_unverified: 0 } }]) {
      const rejected = await attempt(t, ["deepseek", "--rehearse", "--tier", "reasoning"], { summary: { ...summary, passed: 2, nonBlocking, ...other } });
      assert.equal(rejected.code, 1);
    }
  }
  const cache = { client_changed_prefix: 0, client_cache_markers_missing: 0, upstream_cache_miss: 1, cache_unverified: 0 };
  const miss = await attempt(t, ["deepseek", "--rehearse", "--tier", "cache"], { summary: { ...summary, passed: 3, cache } });
  assert.equal(miss.code, 1, "a cache non-pass still makes the exit nonzero");
});

test("the launchers refuse in the same way, and drop variables that weaken TLS", async (t) => {
  const home = tempDir();
  t.after(home.remove);
  const launch = (name: string, args: string[], env: Record<string, string> = {}) =>
    new Promise<{ code: number | null; output: string }>((resolve) => {
      const child = spawn(join(import.meta.dirname, name), args, { cwd: home.path, env: { PATH: process.env.PATH, HOME: home.path, ...env } as unknown as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (chunk) => (output += chunk));
      child.on("close", (code) => resolve({ code, output }));
    });
  for (const name of ["deepseek-live-smoke.sh", "openrouter-live-smoke.sh"]) {
    assert.ok((statSync(join(import.meta.dirname, name)).mode & 0o111) === 0o111, `${name} is executable`);
    const args = ["--log", join(home.path, "result.jsonl")];
    const bare = await launch(name, []);
    assert.equal(bare.code, 2);
    assert.match(bare.output, /Refused:/);
    assert.equal((await launch(name, ["--help"])).code, 0);
    assert.equal((await launch(name, ["--plan"])).code, 0);
    for (const [label, given, env, pattern] of [
      ["no key", ["--execute"], {}, /Refused:/],
      ["CI", ["--execute"], { ...KEYS, CI: "1" }, /Refused: A live run is not possible in CI/],
      ["missing client", [], { ...KEYS, NODE_TLS_REJECT_UNAUTHORIZED: "0", NODE_DEBUG: "http,tls", TING_CLAUDE: "/nonexistent" }, /Refused: Claude Code was not found/],
    ] as [string, string[], Record<string, string>, RegExp][]) {
      const { code, output } = await launch(name, [...args, ...given], env);
      assert.deepEqual([label, code], [label, 2]);
      assert.match(output, pattern);
      for (const key of Object.values(KEYS)) assert.ok(!output.includes(key));
    }
    assert.ok(!existsSync(join(home.path, "result.jsonl")));
  }
});

test("the launchers find their files when Bash gets a bare name, and through a symlink", async (t) => {
  const home = tempDir();
  t.after(home.remove);
  for (const name of ["deepseek-live-smoke.sh", "openrouter-live-smoke.sh"]) {
    const link = join(home.path, name);
    symlinkSync(join(import.meta.dirname, name), link);
    for (const [command, args, cwd] of [["bash", [name], import.meta.dirname], [link, [], home.path]] as [string, string[], string][]) {
      const child = spawn(command, [...args, "--help"], { cwd, env: { PATH: process.env.PATH, HOME: home.path } as unknown as NodeJS.ProcessEnv, stdio: "ignore" });
      const code = await new Promise((resolve) => child.on("close", resolve));
      assert.equal(code, 0, `${command} ${name}`);
    }
  }
});

test("both launchers keep both keys out of the CLI and its ancestors' initial environment and arguments", async (t) => {
  const home = tempDir();
  t.after(home.remove);
  const report = join(home.path, "probe.jsonl");
  const probe = join(home.path, "claude");
  // This client does not send an inference request. It tests only the process and descriptor boundary.
  writeFileSync(probe, `#!${process.execPath}
const { readFileSync, appendFileSync } = require("node:fs");
const { readlinkSync } = require("node:fs");
const keys = ${JSON.stringify(Object.values(KEYS))};
const version = process.argv.includes("--version");
let sawRunner = false;
let exposed = false;
for (let pid = process.pid; pid > 0;) {
  const from = (file) => readFileSync('/proc/' + pid + '/' + file, 'utf8');
  const info = from('status');
  try {
    const argv = from('cmdline');
    const env = from('environ');
    sawRunner ||= argv.includes('/tests/live/run.ts\\0');
    exposed ||= keys.some((key) => argv.includes(key) || env.includes(key));
  } catch (error) {
    // The container's init can run as another user. This process and the runner must be readable.
    if (!['EACCES', 'EPERM'].includes(error.code)) throw error;
  }
  pid = Number(/^PPid:\\s+(\\d+)/m.exec(info)[1]);
}
let pipe = false;
try { pipe = readlinkSync('/proc/self/fd/3').startsWith('pipe:'); } catch {}
appendFileSync(${JSON.stringify(report)}, JSON.stringify({ version, sawRunner, exposed, pipe }) + '\\n');
if (version) console.log('2.1.358 (Claude Code)');
else process.exitCode = 1;
`, { mode: 0o700 });
  for (const [vendor, id] of [["deepseek", "claude-messages-short"], ["openrouter", "claude-haiku-5.5-claude-messages-short"]] as const) {
    const log = join(home.path, `${vendor}.jsonl`);
    const code = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(join(import.meta.dirname, `${vendor}-live-smoke.sh`), ["--execute", "--case", id, "--log", log], {
        cwd: home.path,
        env: { PATH: process.env.PATH, HOME: home.path, TING_CLAUDE: probe, ...KEYS } as unknown as NodeJS.ProcessEnv,
        stdio: "ignore",
      });
      child.on("error", reject).on("close", resolve);
    });
    assert.equal(code, 1);
    assert.deepEqual(readFileSync(report, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as unknown), [
      { version: true, sawRunner: true, exposed: false, pipe: false },
      { version: false, sawRunner: true, exposed: false, pipe: false },
    ], vendor);
    const rows = readFileSync(log, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as Json);
    assert.deepEqual([rows[0]?.mode, rows.at(-1)?.posts], ["live", 0]);
    unlinkSync(report);
  }
});

// --- The gate ---

const signal = () => AbortSignal.timeout(20_000);
const outbound = (plan: Plan, protocol: Protocol, credential: string, { url = plan.vendor.contracts[protocol].url, search = "", headers = {} as Record<string, string>, body = bodyFor(plan, protocol) as Json | string | undefined, method = "POST" as "GET" | "POST" } = {}): EgressRequest => ({
  url: { ...parseUpstreamUrl(url), ...(search ? { search } : {}) },
  method,
  headers: { ...(protocol === "anthropic-messages" ? { "x-api-key": credential } : { authorization: `Bearer ${credential}` }), "content-type": "application/json", ...headers },
  ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  signal: signal(),
});

test("only the planned request to the official address with its own key gets through", () => {
  const cases: Record<string, Record<Protocol, string>> = {
    deepseek: { "openai-chat": "https://api.deepseek.com/chat/completions", "openai-responses": "https://api.deepseek.com/responses", "anthropic-messages": "https://api.deepseek.com/anthropic/v1/messages" },
    openrouter: { "openai-chat": "https://openrouter.ai/api/v1/chat/completions", "openai-responses": "https://openrouter.ai/api/v1/responses", "anthropic-messages": "https://openrouter.ai/api/v1/messages" },
  };
  for (const id of ["deepseek", "openrouter"] as const) {
    for (const [name, protocol] of [["opencode-chat-read", "openai-chat"], ["opencode-responses-read", "openai-responses"], ["claude-messages-read", "anthropic-messages"]] as const) {
      const plan = planFor(id, name);
      const key = plan.vendor.syntheticKey(RANDOM);
      const { url, cap } = plan.vendor.contracts[protocol];
      assert.equal(url, cases[id]![protocol]);
      const refusalOf = (options: Parameters<typeof outbound>[3], credential = key) => {
        const gate = new Gate(plan, liveTransport(plan, key));
        const entry = gate.open(plan.cases[0]!);
        let error: unknown = null;
        try {
          gate.admit(outbound(plan, protocol, credential, options));
        } catch (caught) {
          error = caught;
        }
        assert.equal(error === null, entry.refused.length === 0);
        assert.deepEqual([gate.posts, entry.posts], error === null ? [1, 1] : [0, 0]);
        return entry.refused[0] ?? null;
      };
      const label = `${id} ${protocol}`;
      assert.equal(refusalOf({}), null, label);
      for (const other of ["https://example.com/chat/completions", url.replace("https://", "https://evil."), url.replace(".com/", ".com.example.org/").replace(".ai/", ".ai.example.org/"), `${url}/extra`, url.replace("https:", "http:"), "http://127.0.0.1:9175/v1/messages", "https://openrouter.ai/api/v1/models", "https://api.deepseek.com/user/balance"]) {
        assert.equal(refusalOf({ url: other }), "wrong_target", `${label} ${other}`);
      }
      assert.equal(refusalOf({ method: "GET", body: undefined }), "wrong_target", label);
      assert.equal(refusalOf({ search: "?key=1" }), "wrong_target", label);
      assert.equal(refusalOf({ search: "?beta=true" }), protocol === "anthropic-messages" ? null : "wrong_target", label);
      assert.equal(refusalOf({}, "sk-of-somebody-else-1234567890"), "wrong_credential", label);
      assert.equal(refusalOf({ headers: { "api-key": key } }), "wrong_credential", label);
      assert.equal(refusalOf({ headers: { "x-title": `for ${key}` } }), "wrong_credential", label);
      const tool = (name: string, extra: Json = {}) => (protocol === "openai-chat" ? { type: "function", function: { name }, ...extra } : { ...(protocol === "openai-responses" ? { type: "function" } : {}), name, ...extra });
      const reader = name.startsWith("claude") ? "Read" : "read";
      const body = (extra: Json) => ({ body: bodyFor(plan, protocol, extra) });
      assert.equal(refusalOf(body({ tools: [tool(reader)] })), null, label);
      for (const [what, extra] of Object.entries({
        "another model": { model: "another" }, "no stream": { stream: false }, "no limit": { [cap]: undefined }, "a higher limit": { [cap]: plan.cases[0]!.outputCap + 1 }, "thinking by default": { thinking: undefined, reasoning: undefined },
        "another tool": { tools: [tool("bash")] }, "one more tool": { tools: [tool(reader), tool("write")] }, "a tool of the provider": { tools: [tool(reader, { type: "web_search" })] }, "a plugin": { plugins: [{ id: "web" }] },
        "a stored answer": { store: true }, "an earlier answer": { previous_response_id: "resp_1" }, "another route": { provider: { only: ["x"] } }, "more models": { models: ["a/b"] }, "web search": { web_search_options: {} },
      })) assert.equal(refusalOf(body(extra)), "unplanned_request", `${label} ${what}`);
      assert.equal(refusalOf({ body: "{" }), "unplanned_request", label);
    }
  }
});

test("Headroom plan prints estimate and install details; missing offline rehearsal cache refuses without opening a journal", async (t) => {
  const dsPlan = await attempt(t, ["deepseek", "--plan", "--tier", "headroom"], { clients: false, explicitLog: false });
  assert.equal(dsPlan.code, 0);
  for (const part of ["CNY 0.289152", "1 GB", "Python 3.11+", "TING_HEADROOM_CACHE", "at most 24 POST requests"]) {
    assert.ok(dsPlan.said.includes(part), part);
  }
  const orPlan = await attempt(t, ["openrouter", "--plan", "--tier", "headroom"], { clients: false, explicitLog: false });
  assert.equal(orPlan.code, 0);
  for (const part of ["USD 0.030144", "1 GB", "Python 3.11+", "TING_HEADROOM_CACHE", "at most 24 POST requests"]) {
    assert.ok(orPlan.said.includes(part), part);
  }
  const missingCache = tempDir();
  t.after(missingCache.remove);
  const refused = await attempt(t, ["deepseek", "--rehearse", "--tier", "headroom"], { env: { TING_HEADROOM_CACHE: join(missingCache.path, "absent") }, realHeadroom: true });
  assert.deepEqual([refused.code, refused.reached, refused.hasLog, refused.hasData], [2, [], false, false]);
  assert.match(refused.said, /Refused: Headroom 0\.47\.0 cache is missing/);
  assert.match(refused.said, /offline/i);
});

test("gate enforces exact tool allow-lists and request caps for Headroom compression and passthrough", () => {
  const compressPlan = parseCommand("deepseek", ["--case", "headroom-claude-messages-compress"]).plan;
  const compressKey = compressPlan.vendor.syntheticKey(RANDOM);
  const compressGate = new Gate(compressPlan, liveTransport(compressPlan, compressKey));
  const compressEntry = compressGate.open(compressPlan.cases[0]!);
  const allowedTools = [
    { name: "Bash" },
    { name: "mcp__ting-router__ting_router_retrieve_context" },
    { name: "mcp__ting-router__ting_router_read_skill" },
  ];
  const makeCompress = (extra: Json = {}) => outbound(compressPlan, "anthropic-messages", compressKey, { body: bodyFor(compressPlan, "anthropic-messages", { tools: allowedTools, ...extra }) });
  assert.throws(() => compressGate.admit(makeCompress({ tools: [...allowedTools, { name: "Write" }] })));
  assert.throws(() => compressGate.admit(makeCompress({ tools: [{ name: "Read" }] })));
  assert.throws(() => compressGate.admit(makeCompress({ max_tokens: 513 })));
  for (let i = 0; i < 5; i += 1) compressGate.admit(makeCompress());
  assert.throws(() => compressGate.admit(makeCompress()));
  assert.deepEqual([compressEntry.posts, compressEntry.refused.at(-1)], [5, "case_budget"]);

  const passPlan = parseCommand("deepseek", ["--case", "headroom-opencode-chat-passthrough"]).plan;
  const passKey = passPlan.vendor.syntheticKey(RANDOM);
  const passGate = new Gate(passPlan, liveTransport(passPlan, passKey));
  const passEntry = passGate.open(passPlan.cases[0]!);
  assert.throws(() => passGate.admit(outbound(passPlan, "openai-chat", passKey, { body: bodyFor(passPlan, "openai-chat", { tools: [{ type: "function", function: { name: "shell" } }] }) })));
  passGate.admit(outbound(passPlan, "openai-chat", passKey, { body: bodyFor(passPlan, "openai-chat") }));
  assert.throws(() => passGate.admit(outbound(passPlan, "openai-chat", passKey, { body: bodyFor(passPlan, "openai-chat") })));
  assert.deepEqual([passEntry.posts, passEntry.refused], [1, ["unplanned_request", "case_budget"]]);
});

test("the tools of a short case are none, and without an open case nothing passes", () => {
  const plan = planFor("deepseek", "opencode-chat-short");
  const key = plan.vendor.syntheticKey(RANDOM);
  const gate = new Gate(plan, liveTransport(plan, key));
  const request = outbound(plan, "openai-chat", key, { body: bodyFor(plan, "openai-chat", { tools: [{ type: "function", function: { name: "read" } }] }) });
  assert.throws(() => gate.admit(outbound(plan, "openai-chat", key)));
  const entry = gate.open(spec("opencode-chat-short"));
  assert.throws(() => gate.admit(request));
  entry.close();
  assert.throws(() => gate.admit(outbound(plan, "openai-chat", key)));
  assert.deepEqual([gate.posts, entry.refused], [0, ["unplanned_request"]]);
});

test("a live request leaves the gate unchanged, and only the fixture gets a request on loopback, with a key of its own", () => {
  const plan = planFor("openrouter", "opencode-messages-short");
  const key = plan.vendor.syntheticKey(RANDOM);
  const live = new Gate(plan, liveTransport(plan, key));
  live.open(plan.cases[0]!);
  const request = outbound(plan, "anthropic-messages", key);
  assert.equal(live.admit(request), request);
  assert.equal(live.transport.mode, "live");

  const transport = fixtureTransport(plan, "http://127.0.0.1:12345", "ab".repeat(32));
  assert.equal(transport.mode, "fixture");
  assert.notEqual(transport.credential, key);
  const gate = new Gate(plan, transport);
  gate.open(plan.cases[0]!);
  assert.throws(() => gate.admit(request), "a real key does not get to the fixture");
  const { url } = gate.admit(outbound(plan, "anthropic-messages", transport.credential));
  assert.deepEqual([url.origin, url.href], ["http://127.0.0.1:12345", "http://127.0.0.1:12345/api/v1/messages"]);
  for (const origin of ["https://127.0.0.1:1", "http://127.0.0.1", "http://localhost:1", "http://127.0.0.1:1@example.com", "http://127.0.0.1:1/x", "http://10.0.0.1:1", "https://api.deepseek.com", "http://example.com:80", ""]) {
    assert.throws(() => fixtureTransport(plan, origin, "ab".repeat(32)), UsageError, origin);
  }
  assert.throws(() => liveTransport(plan, "sk-of-somebody-else-1234567890"), UsageError);
});

/** The real server behind the gate, in front of the recording fixture. Requests come from this test, so it says nothing about clients. */
async function pipeline(t: TestContext, id: string, plan = planFor("deepseek", id)) {
  const fixture = await startFixture();
  const home = tempDir();
  const transport = fixtureTransport(plan, fixture.origin, RANDOM);
  const gate = new Gate(plan, transport);
  const uninstall = gate.install();
  const selected = plan.cases[0]!;
  const entry = gate.open(selected);
  const { protocol } = selected;
  const gateway = await startGateway(plan, selected, transport, home.path);
  t.after(async () => {
    uninstall();
    await gateway.stop();
    await fixture.close();
    home.remove();
  });
  const post = (abort?: AbortSignal) =>
    fetch(gateway.origin + ROUTES[protocol], {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${gateway.secret}`, "anthropic-version": "2023-06-01" }, body: JSON.stringify(bodyFor(plan, protocol, { model: ALIAS })), signal: abort ?? signal(),
    }).then(async (response) => ({ status: response.status, text: await response.text() }));
  return { fixture, gate, entry, gateway, post, transport };
}

test("an allowed request goes through the production pipeline", async (t) => {
  for (const id of ["opencode-chat-short", "opencode-responses-short", "opencode-messages-short"]) {
    for (const vendor of ["deepseek", "openrouter"] as const) {
      await t.test(`${vendor} ${id}`, async (own) => {
        const plan = planFor(vendor, id);
        const { fixture, gateway, post, transport } = await pipeline(own, id, plan);
        const { status, text } = await post();
        assert.equal(status, 200);
        assert.ok(text.includes("AAAAAA-BBBBBB"));
        const [request] = fixture.requests;
        const contract = plan.vendor.contracts[spec(id).protocol];
        assert.deepEqual([request!.method, request!.url, request!.body.model], ["POST", new URL(contract.url).pathname, plan.cases[0]!.model]);
        assert.equal(request!.headers["x-api-key"] ?? request!.headers.authorization, spec(id).protocol === "anthropic-messages" ? transport.credential : `Bearer ${transport.credential}`);
        await delay(50);
        assert.deepEqual(gateway.attempts.map(({ outcome, contacted }) => [outcome, contacted]), [["completed", true]]);
      });
    }
  }
});

/** Waits for a number of requests at the fixture, and then a little for one too many. */
async function settled(fixture: Fixture, count: number): Promise<number> {
  for (let wait = 0; fixture.requests.length < count && wait < 100; wait += 1) await delay(20);
  await delay(200);
  return fixture.requests.length;
}

test("requests at the same time do not get past the limit of their case", async (t) => {
  const { fixture, gate, entry, post } = await pipeline(t, "opencode-chat-short");
  const statuses = (await Promise.all(Array.from({ length: 12 }, () => post()))).map(({ status }) => status);
  assert.equal(statuses.filter((status) => status === 200).length, 1);
  assert.equal(await settled(fixture, 1), 1);
  assert.deepEqual([gate.posts, entry.posts, entry.refused.length, new Set(entry.refused)], [1, 1, 11, new Set(["case_budget"])]);
});

test("failover admits only A, an unsent second-turn A, B on that same turn, then A", async (t) => {
  const plan = parseCommand("openrouter", ["--case", "failover-opencode-messages"]).plan;
  const spec = plan.cases[0]!;
  const key = plan.vendor.syntheticKey(RANDOM);
  const gate = new Gate(plan, liveTransport(plan, key));
  let candidate = { traceId: "first", position: 0 };
  const entry = gate.open(spec, undefined, undefined, () => candidate);
  const original = Egress.prototype.request;
  const sent: EgressRequest[] = [];
  Egress.prototype.request = async function (request) {
    sent.push(request);
    return { statusCode: 400 } as Awaited<ReturnType<typeof original>>;
  };
  const uninstall = gate.install();
  t.after(() => { uninstall(); Egress.prototype.request = original; });
  const egress = new Egress({} as never, {} as never, new Set());
  const a = outbound(plan, spec.protocol, key);
  const b = outbound(plan, spec.protocol, key, { body: bodyFor(plan, spec.protocol, { model: spec.backupModel }) });
  await egress.request(a);
  await assert.rejects(egress.request(a), { code: "live_gate_refused" });
  candidate = { traceId: "second", position: 0 };
  await assert.rejects(egress.request(a), { code: "connect_failed" });
  assert.deepEqual([sent.length, entry.posts, gate.injections], [1, 1, 1]);
  candidate = { traceId: "unrelated", position: 1 };
  await assert.rejects(egress.request(b), { code: "live_gate_refused" });
  candidate = { traceId: "second", position: 1 };
  await egress.request(b);
  candidate = { traceId: "third", position: 0 };
  await egress.request(a);
  await assert.rejects(egress.request(a), { code: "live_gate_refused" });
  assert.deepEqual([gate.posts, gate.injections, sent.length], [3, 1, 3]);
  assert.ok(sent[0] === a && sent[1] === b && sent[2] === a);
});

test("cache continuations are counted before their live pause and never rewrite the body", async (t) => {
  const original = Egress.prototype.request;
  const seen: EgressRequest[] = [];
  Egress.prototype.request = async function (request) {
    seen.push(request);
    return { statusCode: 400 } as Awaited<ReturnType<typeof original>>;
  };
  const plan = planFor("deepseek", "opencode-chat-cache");
  const key = plan.vendor.syntheticKey(RANDOM);
  const gate = new Gate(plan, liveTransport(plan, key));
  const entry = gate.open(plan.cases[0]!);
  const uninstall = gate.install();
  t.after(() => { uninstall(); Egress.prototype.request = original; });
  const egress = new Egress({} as never, {} as never, new Set());
  const first = outbound(plan, "openai-chat", key);
  const second = outbound(plan, "openai-chat", key, { body: bodyFor(plan, "openai-chat", { messages: [{ role: "user", content: "Synthetic continuation" }] }) });
  const canceled = new AbortController();
  await egress.request(first);
  const later = egress.request(second);
  const third = egress.request({ ...second, signal: canceled.signal });
  assert.deepEqual([gate.posts, entry.posts, seen.length], [3, 3, 1]);
  canceled.abort();
  await Promise.all([
    assert.rejects(third, { name: "AbortError" }),
    assert.rejects(egress.request(second), { name: "EgressError", code: "live_gate_refused" }),
    later,
  ]);
  assert.equal(seen[0], first);
  assert.equal(seen[1], second);
  assert.deepEqual([seen.length, gate.posts, entry.refused], [2, 3, ["case_budget"]]);
});

test("a request counts even if it was never answered, canceled or failed", async (t) => {
  for (const [name, fault] of [["never answered and canceled", "hang"], ["failed", { status: 500 }], ["broken off", "cut"]] as const) {
    await t.test(name, async (own) => {
      const { fixture, gate, entry, post } = await pipeline(own, "claude-messages-read");
      fixture.fault = fault;
      for (let count = 0; count < 5; count += 1) await post(AbortSignal.timeout(300)).catch(() => undefined);
      assert.equal(await settled(fixture, 2), 2);
      assert.deepEqual([gate.posts, entry.posts, entry.refused], [2, 2, ["case_budget", "case_budget", "case_budget"]]);
    });
  }
});

test("the limit of the run holds over all cases, whatever a case may do", async (t) => {
  const plan = { ...planFor("deepseek", "opencode-chat-read"), maxPosts: 3 };
  const { fixture, gate, entry, post } = await pipeline(t, "opencode-chat-read", plan);
  for (let count = 0; count < 3; count += 1) await post();
  entry.close();
  const second = gate.open(spec("opencode-chat-read"));
  for (let count = 0; count < 3; count += 1) await post();
  assert.equal(await settled(fixture, 3), 3);
  assert.deepEqual([gate.posts, second.posts, second.refused], [3, 1, ["run_budget", "run_budget"]]);
  assert.equal(VENDORS.deepseek.maxRunPosts, 102);
  assert.equal(VENDORS.openrouter.maxRunPosts, 129);
});

test("the gate covers every way out of the server, and is gone afterwards", async (t) => {
  const original = Egress.prototype.request;
  const plan = planFor("deepseek", "opencode-chat-short");
  const uninstall = new Gate(plan, liveTransport(plan, plan.vendor.syntheticKey(RANDOM))).install();
  t.after(uninstall);
  const egress = new Egress({} as never, {} as never, new Set());
  for (const own of [egress, egress.separate()]) await assert.rejects(own.request({ url: parseUpstreamUrl("https://example.com"), method: "GET", headers: {}, signal: signal() }), { name: "EgressError", code: "live_gate_refused" });
  uninstall();
  assert.equal(Egress.prototype.request, original);
});

test("observing an answer changes none of its bytes, and an observation that failed is not an absent one", async (t) => {
  const original = Egress.prototype.request;
  t.after(() => void (Egress.prototype.request = original));
  const plan = parseCommand("openrouter", ["--case", "gpt-6.2-sol-opencode-responses-read"]).plan;
  const entry = plan.cases[0]!;
  const key = plan.vendor.syntheticKey(RANDOM);
  const call = { type: "function_call", call_id: "call_a" };
  const frame = (value: unknown) => Buffer.from(`data: ${JSON.stringify(value)}\n\n`);
  const answer = [frame({ type: "response.output_item.done", item: call }), frame({ type: "response.completed", response: { output: [call], usage: { cost: 0.25 } } })];
  for (const [name, chunks, replay, costs] of [
    ["complete", answer, "not_produced", [0.25, 0.25]],
    ["split inside a frame", [Buffer.concat(answer).subarray(0, 25), Buffer.concat(answer).subarray(25)], "not_produced", [0.25, 0.25]],
    ["not JSON", [...answer, Buffer.from("data: {oops}\n\n")], "observation_failed", [null, null]],
    ["too large", [...answer, Buffer.alloc(2 * 1024 * 1024 + 1, ":")], "observation_failed", [null, null]],
    ["without a charge", [answer[0]!], "not_produced", [null, null]],
  ] as const) {
    Egress.prototype.request = async () => ({ statusCode: 200, headers: {}, body: Readable.from(chunks) }) as never;
    const gate = new Gate(plan, liveTransport(plan, key));
    const uninstall = gate.install();
    const own = gate.open(entry);
    const egress = new Egress({} as never, {} as never, new Set());
    for (let count = 0; count < 2; count += 1) {
      const { body } = await egress.request(outbound(plan, entry.protocol, key, { body: bodyFor(plan, entry.protocol, { input: [call] }) }));
      const received: Buffer[] = [];
      for await (const chunk of body.iterator({ destroyOnReturn: false })) received.push(chunk as Buffer);
      assert.ok(Buffer.concat(received).equals(Buffer.concat(chunks)), name);
    }
    uninstall();
    assert.deepEqual(own.reasoningReplay("call_a"), {
      replay, issue: replay === "observation_failed" ? "invalid_stream" : null, shape: { blocks: 0, withText: 0, withSignature: 0 },
    }, name);
    assert.deepEqual(own.reportedCosts, costs, name);
  }
});

// --- What is left behind ---

test("default journals are distinct private files and never access unrelated files in the data directory", (t) => {
  const home = tempDir();
  t.after(home.remove);
  const repository = home.path;
  const data = join(repository, "data");
  const dir = join(data, "log");
  const open = (vendor: Vendor["id"], path: string | null = null) => openJournal(path, [], { repository, vendor });
  const first = open("deepseek");
  first.close();
  assert.match(relative(repository, first.path), /^data\/log\/live-smoke-deepseek-[^/]+\.jsonl$/);
  assert.deepEqual([data, dir, first.path].map((path) => statSync(path).mode & 0o777), [0o700, 0o700, 0o600]);

  chmodSync(data, 0o750);
  chmodSync(dir, 0o755);
  for (const file of ["server.log", "build.log"]) writeFileSync(join(dir, file), file);
  writeFileSync(join(data, "synthetic-state"), "unchanged");
  for (const path of [join(dir, "server.log"), join(dir, "build.log"), join(dir, "new.log"), join(data, "live-smoke-wrong.jsonl"), join(repository, "live-smoke-wrong.jsonl")]) {
    assert.throws(() => open("deepseek", path), UsageError);
  }
  symlinkSync(join(dir, "server.log"), join(dir, "live-smoke-link.jsonl"));
  assert.throws(() => open("deepseek", join(dir, "live-smoke-link.jsonl")), UsageError);
  symlinkSync(join(dir, "missing"), join(dir, "live-smoke-dangling.jsonl"));
  assert.throws(() => open("deepseek", join(dir, "live-smoke-dangling.jsonl")), UsageError);
  assert.equal(existsSync(join(dir, "missing")), false);

  const journals = [open("deepseek"), open("openrouter"), open("openrouter", join(dir, "live-smoke-explicit.jsonl"))];
  for (const journal of journals) journal.close();
  assert.equal(new Set([first.path, ...journals.map(({ path }) => path)]).size, 4);
  assert.match(relative(dir, journals[1]!.path), /^live-smoke-openrouter-[^/]+\.jsonl$/);
  assert.throws(() => open("deepseek", first.path), UsageError);
  assert.deepEqual([data, dir].map((path) => statSync(path).mode & 0o777), [0o750, 0o755]);
  for (const file of ["server.log", "build.log"]) assert.equal(readFileSync(join(dir, file), "utf8"), file);
  assert.equal(readFileSync(join(data, "synthetic-state"), "utf8"), "unchanged");
});

test("symlinked data and log directories are not used for default results", (t) => {
  const home = tempDir();
  t.after(home.remove);
  const repository = home.path;
  const tracked = join(repository, "src");
  const data = join(repository, "data");
  const log = join(data, "log");
  mkdirSync(tracked);
  symlinkSync(tracked, data);
  const open = (path: string | null) => openJournal(path, [], { repository, vendor: "deepseek" });
  const refuseDefault = () => {
    let unexpected: ReturnType<typeof openJournal> | undefined;
    try {
      assert.throws(() => (unexpected = open(null)), UsageError);
    } finally {
      if (unexpected) {
        const journal: ReturnType<typeof openJournal> = unexpected;
        journal.close();
        unlinkSync(journal.path);
      }
    }
  };
  refuseDefault();
  unlinkSync(data);
  mkdirSync(data);
  symlinkSync(tracked, log);
  refuseDefault();
  assert.throws(() => open(join(log, "live-smoke-explicit.jsonl")), UsageError);
  assert.deepEqual(readdirSync(tracked), []);
});

test("explicit results can use a new private file outside the repository, and never contain a secret", (t) => {
  const home = tempDir();
  t.after(home.remove);
  const file = join(home.path, "result.jsonl");
  const journal = openJournal(file, ["the-secret-value"]);
  assert.equal(journal.write({ type: "case", outcome: "passed" }), true);
  assert.equal(journal.write({ type: "case", note: "has the-secret-value inside" }), false);
  journal.close();
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line)), [{ type: "case", outcome: "passed" }, { type: "withheld" }]);
  symlinkSync(join(home.path, "elsewhere"), join(home.path, "link"));
  symlinkSync(ROOT, join(home.path, "repository"));
  for (const refused of [file, join(home.path, "link"), join(home.path, "missing", "x"), join(ROOT, "x.jsonl"), join(import.meta.dirname, "x.jsonl"), join(home.path, "repository", "x.jsonl"), home.path]) assert.throws(() => openJournal(refused, []), UsageError, refused);
  assert.ok(!existsSync(join(home.path, "elsewhere")));
});

test("no regular check and no workflow finds or starts the live test", async () => {
  const { scripts } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
  for (const [name, command] of Object.entries(scripts)) if (name !== "check:live") assert.ok(!command.includes("live"), name);
  assert.ok(!scripts["check:live"]!.includes("live-smoke") && !scripts["check:live"]!.includes("rehearsal"));
  for (const entry of readdirSync(join(ROOT, ".github", "workflows"))) assert.doesNotMatch(readFileSync(join(ROOT, ".github", "workflows", entry), "utf8"), /live/i);
  const eslint = new ESLint({ cwd: ROOT });
  assert.equal(await eslint.isPathIgnored(join(import.meta.dirname, "run.ts")), true);
  assert.equal(await eslint.isPathIgnored(join(ROOT, "tests", "support", "ting.ts")), false);
  const { config } = ts.readConfigFile(join(ROOT, "tsconfig.json"), ts.sys.readFile.bind(ts.sys)) as { config: Json };
  const { fileNames } = ts.parseJsonConfigFileContent(config, ts.sys, ROOT);
  assert.ok(fileNames.length > 100);
  assert.deepEqual(fileNames.filter((name) => relative(ROOT, name).startsWith(join("tests", "live"))), []);
});

test("a directory is no place for a client", async (t) => {
  const home = tempDir();
  t.after(home.remove);
  mkdirSync(join(home.path, "claude"));
  const { code, reached } = await attempt(t, ["deepseek", "--execute", "--case", "claude-messages-short"], { env: { ...KEYS, TING_CLAUDE: join(home.path, "claude") } });
  assert.deepEqual([code, reached], [2, []]);
});
