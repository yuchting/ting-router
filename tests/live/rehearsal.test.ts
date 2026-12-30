// The real Claude Code and the real OpenCode through the whole test, with a recording fixture as the provider. It needs both
// programs, and it is best run where there is no network but loopback:
//
//   TING_CLAUDE=/path/claude TING_OPENCODE=/path/opencode node --test --test-concurrency=1 tests/live/rehearsal.test.ts
//
// It shows that the test itself works and finds failures. It says nothing about a real provider.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Protocol } from "../../shared/provider-types.ts";
import { tempDir } from "../support/temp.ts";
import { runCases } from "./cases.ts";
import { findClient, type Client } from "./clients.ts";
import { startFixture, type Fault, type Fixture } from "./fixture.ts";
import { fixtureTransport } from "./gate.ts";
import { openJournal } from "./journal.ts";
import { CASES, planOf, VENDORS, type ClientName, type Json, type Vendor } from "./plan.ts";

const clients = new Map<ClientName, Client>([["claude", await findClient("claude", process.env)], ["opencode", await findClient("opencode", process.env)]]);
const MODELS: Record<Vendor["id"], string> = { deepseek: "deepseek-flash", openrouter: "author/model" };

const rowsOf = (file: string): Json[] => readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Json);

/** Sockets in the state LISTEN, by their inode. */
const listeners = () => ["/proc/net/tcp", "/proc/net/tcp6"].flatMap((file) => readFileSync(file, "utf8").split("\n").slice(1).map((line) => line.trim().split(/\s+/)).filter(([, , , state]) => state === "0A").map((fields) => fields[9]!)).sort();
const programs = () =>
  readdirSync("/proc").filter((entry) => {
    try {
      return /^\d+$/.test(entry) && readFileSync(`/proc/${entry}/environ`, "utf8").includes("TING_LIVE_SMOKE_PROCESS=");
    } catch {
      return false;
    }
  });

interface Rehearsal {
  rows: Json[];
  cases: Json[];
  text: string;
  said: string;
  fixture: Fixture;
  credential: string;
}

async function rehearse(t: TestContext, ids: string[], { vendor = "deepseek" as Vendor["id"], fault = null as Fault | null, timeoutMs = 60_000, signal = new AbortController().signal } = {}): Promise<Rehearsal> {
  const home = tempDir();
  const fixture = await startFixture();
  t.after(async () => {
    await fixture.close();
    home.remove();
  });
  fixture.fault = fault;
  const plan = planOf(VENDORS[vendor], MODELS[vendor], CASES.filter(({ id }) => ids.includes(id)));
  const transport = fixtureTransport(plan, fixture.origin, "c0de".repeat(16));
  const file = join(home.path, "result.jsonl");
  // Without the check of the journal, so that this test sees a secret that the journal would withhold.
  const journal = openJournal(file, []);
  let said = "";
  await runCases(plan, { transport, clients, journal, signal, say: (line) => void (said += `${line}\n`), caseTimeoutMs: timeoutMs });
  journal.close();
  const rows = rowsOf(file);
  return { rows, cases: rows.filter(({ type }) => type === "case"), text: readFileSync(file, "utf8"), said, fixture, credential: transport.credential };
}

/** Runs a launcher as an operator does. */
function launch(vendor: Vendor["id"], args: string[], env: Record<string, string>, cwd: string, launchers = import.meta.dirname): { child: ChildProcess; done: Promise<{ code: number | null; output: string }> } {
  const child = spawn(join(launchers, `${vendor}-live-smoke.sh`), args, {
    cwd, env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, TING_CLAUDE: clients.get("claude")!.path, TING_OPENCODE: clients.get("opencode")!.path, ...env } as unknown as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout!, child.stderr!]) stream.setEncoding("utf8").on("data", (chunk) => (output += chunk));
  return { child, done: new Promise((resolve) => child.on("close", (code) => resolve({ code, output }))) };
}

const SECRETS = { DEEPSEEK_API_KEY: `sk-of-the-operator-${"d".repeat(16)}`, OPENROUTER_API_KEY: `sk-or-v1-${"e".repeat(64)}` };

test("both launchers rehearse every case twice with fresh state, and leave nothing but their results", async (t) => {
  const before = listeners();
  for (const vendor of ["deepseek", "openrouter"] as const) {
    const home = tempDir();
    t.after(home.remove);
    // Only test the default inside a disposable checkout. Do not copy or link any existing data or configuration.
    const repository = join(home.path, "repo");
    const launchers = join(repository, "tests", "live");
    mkdirSync(join(repository, "tests"), { recursive: true });
    cpSync(import.meta.dirname, launchers, { recursive: true });
    for (const name of ["server", "shared", "node_modules", "package.json", "tests/support"]) {
      symlinkSync(join(import.meta.dirname, "..", "..", name), join(repository, name));
    }
    const logDirectory = join(repository, "data", "log");
    let defaultLog = "";
    for (const round of [1, 2]) {
      const model = vendor === "openrouter" ? ["--model", MODELS[vendor]] : [];
      const options = round === 1 ? [] : ["--tier", "full", "--log", join(home.path, "explicit.jsonl")];
      const { code, output } = await launch(vendor, ["--rehearse", ...model, ...options], { ...SECRETS, CI: "1" }, home.path, launchers).done;
      assert.equal(code, 0, output);
      assert.match(output, /NOT a live result: 8 passed, 0 failed, 0 unsupported, 0 not run, 12 of at most 12 requests used\./);
      const file = /^Results: (.+)$/m.exec(output)?.[1];
      assert.ok(file);
      assert.ok(output.indexOf(`Results: ${file}`) < output.search(/^FIXTURE /m));
      assert.equal(output.trimEnd().split("\n").at(-1), `Results: ${file}`);
      if (round === 1) {
        assert.equal(dirname(file), logDirectory);
        assert.ok(basename(file).startsWith(`live-smoke-${vendor}-`));
        defaultLog = basename(file);
      } else {
        assert.equal(file, join(home.path, "explicit.jsonl"));
      }
      const rows = rowsOf(file);
      assert.ok(rows.every((row) => (row.type === "run" || row.type === "case" || row.type === "summary") && row.mode === "fixture"));
      assert.ok(!/live/i.test(JSON.stringify(rows)) && !/^LIVE/m.test(output));
      assert.deepEqual(rows.filter(({ type }) => type === "case").map((row) => [row.case, row.outcome, row.posts, row.blocked, row.clientOutsideAttempts, row.clientLeftovers]), CASES.map(({ id, maxPosts }) => [id, "passed", maxPosts, 0, 0, 0]));
      assert.equal(statSync(file).mode & 0o777, 0o600);
      for (const secret of Object.values(SECRETS)) assert.ok(!output.includes(secret) && !JSON.stringify(rows).includes(secret));
    }
    assert.deepEqual(readdirSync(logDirectory), [defaultLog]);
    assert.deepEqual(readdirSync(join(repository, "data")), ["log"]);
    assert.deepEqual(readdirSync(home.path).sort(), ["explicit.jsonl", "repo"], "no temporary directory is left");
  }
  assert.deepEqual([listeners(), programs()], [before, []]);
});

test("the provider gets each request at its documented path, in its documented form", async (t) => {
  for (const vendor of ["deepseek", "openrouter"] as const) {
    const { fixture, cases, credential } = await rehearse(t, CASES.map(({ id }) => id), { vendor });
    assert.deepEqual(cases.map(({ outcome }) => outcome), CASES.map(() => "passed"));
    const { contracts } = VENDORS[vendor];
    const paths = CASES.flatMap(({ client, protocol, maxPosts }) => Array.from({ length: maxPosts }, () => new URL(contracts[protocol].url).pathname + (client === "claude" ? "?beta=true" : "")));
    assert.deepEqual(fixture.requests.map(({ url }) => url), paths);
    const protocols: Protocol[] = CASES.flatMap(({ protocol, maxPosts }) => Array.from({ length: maxPosts }, () => protocol));
    for (const [index, { headers, body }] of fixture.requests.entries()) {
      const { cap, settings } = contracts[protocols[index]!];
      assert.deepEqual([headers["x-api-key"], headers.authorization], protocols[index] === "anthropic-messages" ? [credential, undefined] : [undefined, `Bearer ${credential}`]);
      assert.deepEqual([body.model, body.stream, body[cap]], [MODELS[vendor], true, 512]);
      for (const [name, value] of Object.entries(settings)) assert.deepEqual(body[name], value);
    }
    for (const row of cases) {
      assert.deepEqual(row.checks, { clientFinished: true, clientConfined: row.client === "claude" ? true : null, protocol: true, answersComplete: true, requestCount: true, toolUsed: true, toolResultSent: true, marker: true });
      // The fixture reports nothing about a cache. In the Messages protocol the total is unknown then, and stays so.
      for (const { usage, modelAsRequested } of row.answers as Json[]) assert.deepEqual([row.protocol === "anthropic-messages" ? usage.uncachedInput : usage.input, usage.output, modelAsRequested], [50, 9, true]);
    }
  }
});

const READS = ["claude-messages-read", "opencode-chat-read", "opencode-responses-read", "opencode-messages-read"];
const SHORTS = ["claude-messages-short", "opencode-chat-short", "opencode-responses-short", "opencode-messages-short"];

test("a client that wants more requests than its case has is stopped before the provider gets them", async (t) => {
  const { cases, fixture } = await rehearse(t, READS, { fault: "loop" });
  for (const row of cases) {
    // Claude Code obeys its own limit of turns, so that its third request is not even made.
    const isClaude = row.client === "claude";
    assert.deepEqual([row.case, row.outcome, row.category, row.posts], [row.case, "failed", isClaude ? "tool_not_used" : "budget_exhausted", 2]);
    assert.equal(row.blocked > 0, !isClaude);
  }
  assert.equal(fixture.requests.length, 8);
});

test("no failure of a provider passes, whatever the client makes of it", async (t) => {
  const expected: [name: string, fault: Fault, ids: string[], outcome: string, categories: string[]][] = [
    ["another answer", "wrong", SHORTS, "failed", ["marker_missing"]],
    ["the tool was never called", "no-tool", READS, "failed", ["tool_not_used"]],
    ["the answer breaks off after its text", "cut", SHORTS, "failed", ["provider_stream_incomplete"]],
    ["the answer ends for lack of tokens", "endless", SHORTS, "failed", ["answer_incomplete"]],
    ["an error of the provider", { status: 500 }, SHORTS, "failed", ["provider_server_error"]],
    ["too many requests", { status: 429 }, SHORTS, "failed", ["provider_rate_limited"]],
    ["an unknown model or path", { status: 404 }, SHORTS, "unsupported", ["provider_not_found"]],
  ];
  for (const [name, fault, ids, outcome, categories] of expected) {
    await t.test(name, async (own) => {
      const { cases, fixture } = await rehearse(own, ids, { fault });
      assert.equal(cases.length, ids.length);
      for (const row of cases) {
        assert.equal(row.outcome, outcome, JSON.stringify(row));
        assert.ok(categories.includes(row.category), `${row.case}: ${row.category}`);
        assert.ok(row.posts <= row.maxPosts);
      }
      assert.equal(fixture.requests.length, cases.reduce((sum, { posts }) => sum + posts, 0));
    });
  }
});

test("a refused key ends the run, and the rest is reported as not run", async (t) => {
  const { cases, fixture, rows } = await rehearse(t, SHORTS, { fault: { status: 401 } });
  assert.deepEqual(cases.map(({ outcome, category, posts }) => [outcome, category, posts]), [["failed", "provider_auth_failed", 1], ...SHORTS.slice(1).map(() => ["not_run", "access_refused_before", 0])]);
  assert.equal(fixture.requests.length, 1);
  assert.deepEqual([rows.at(-1)!.failed, rows.at(-1)!.notRun, rows.at(-1)!.posts], [1, 3, 1]);
});

test("a provider that repeats the key cannot get it into the results", async (t) => {
  for (const [fault, category] of [["echo-error", "provider_request_rejected"], ["echo-answer", "provider_credential_echo"]] as const) {
    const { cases, text, said, credential } = await rehearse(t, SHORTS, { fault });
    assert.deepEqual(cases.map((row) => [row.outcome, row.category]), SHORTS.map(() => ["failed", category]));
    assert.ok(!text.includes(credential) && !said.includes(credential));
    assert.ok(!text.includes("welcome") && !text.includes("Your key"));
  }
});

test("a provider that never answers costs one request, and the client is ended", async (t) => {
  const { cases, fixture } = await rehearse(t, SHORTS, { fault: "hang", timeoutMs: 6_000 });
  assert.deepEqual(cases.map(({ outcome, category, posts }) => [outcome, category, posts]), SHORTS.map(() => ["failed", "client_timeout", 1]));
  assert.equal(fixture.requests.length, 4);
  assert.deepEqual(programs(), []);
});

test("SIGINT and SIGTERM end client and server, remove all state, and keep the results", async (t) => {
  for (const [signal, status] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
    const home = tempDir();
    t.after(home.remove);
    const before = listeners();
    const { child, done } = launch("deepseek", ["--rehearse", "--tier", "full", "--log", join(home.path, "result.jsonl")], {}, home.path);
    // While OpenCode, which is slow to start, is at work.
    for (let wait = 0; !readdirSync(home.path).some((name) => name.startsWith("ting-live-smoke-")) && wait < 200; wait += 1) await delay(20);
    await delay(1_200);
    child.kill(signal);
    const { code } = await done;
    assert.equal(code, status);
    const rows = rowsOf(join(home.path, "result.jsonl"));
    assert.equal(rows.at(-1)!.type, "summary");
    assert.ok(rows.some(({ outcome, category }) => outcome === "not_run" && category === "interrupted"));
    assert.deepEqual([readdirSync(home.path), programs(), listeners().filter((inode) => !before.includes(inode))], [["result.jsonl"], [], []]);
  }
});

test("a live run without a network fails as such, and does not turn to a fixture", { skip: Object.keys(networkInterfaces()).join() !== "lo" && "only where there is no network but loopback" }, async (t) => {
  for (const vendor of ["deepseek", "openrouter"] as const) {
    const home = tempDir();
    t.after(home.remove);
    const file = join(home.path, "result.jsonl");
    const { code, output } = await launch(vendor, ["--execute", "--case", "opencode-messages-read", "--model", MODELS[vendor], "--log", file], SECRETS, home.path).done;
    assert.equal(code, 1, output);
    const [run, row, summary] = rowsOf(file) as [Json, Json, Json];
    assert.deepEqual([run.mode, row.mode, row.outcome, row.category, row.posts, summary.posts], ["live", "live", "failed", "dns_failed", 1, 1]);
    assert.match(output, /^LIVE {4}opencode-messages-read/m);
    for (const secret of Object.values(SECRETS)) assert.ok(!output.includes(secret) && !readFileSync(file, "utf8").includes(secret));
    assert.deepEqual(readdirSync(home.path), ["result.jsonl"]);
  }
});

test("the clients neither get the environment of the operator nor read a configuration around them", async (t) => {
  const home = tempDir();
  t.after(home.remove);
  mkdirSync(join(home.path, ".claude"));
  const file = join(home.path, "result.jsonl");
  const env = { ...SECRETS, ANTHROPIC_API_KEY: "sk-ant-of-the-operator", ANTHROPIC_BASE_URL: "http://127.0.0.1:9", ANTHROPIC_MODEL: "of-the-operator", HTTPS_PROXY: "http://127.0.0.1:9", OPENCODE_CONFIG_CONTENT: '{"providers":{}}', XDG_CONFIG_HOME: home.path, TING_DATA_DIR: join(home.path, "data") };
  const { code, output } = await launch("deepseek", ["--rehearse", "--log", file], env, home.path).done;
  assert.equal(code, 0, output);
  assert.deepEqual(readdirSync(home.path).sort(), [".claude", "result.jsonl"]);
  assert.deepEqual(readdirSync(join(home.path, ".claude")), []);
});
