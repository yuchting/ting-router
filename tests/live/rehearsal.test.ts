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
import { tempDir } from "../support/temp.ts";
import { runCases } from "./cases.ts";
import { findClient, runClient, type Client } from "./clients.ts";
import { startFixture, type Fault, type Fixture } from "./fixture.ts";
import { fixtureTransport } from "./gate.ts";
import { openJournal } from "./journal.ts";
import { contractOf, parseCommand, planOf, VENDORS, type CaseSpec, type ClientName, type Json, type Vendor } from "./plan.ts";

const clients = new Map<ClientName, Client>([["claude", await findClient("claude", process.env)], ["opencode", await findClient("opencode", process.env)]]);
const allCases = (vendor: Vendor["id"]) => parseCommand(vendor, []).plan.cases;
const LOW = allCases("openrouter").filter(({ reasoning }) => reasoning === "low");
const REASONING_PAYLOADS = ["I will read the file.", "Zml4dHVyZS1zaWduYXR1cmU=", "Zml4dHVyZS1lbmNyeXB0ZWQ="] as const;

test("the real clients request low reasoning at its own cap and Claude Code retains its cache markers", async () => {
  for (const spec of LOW.filter(({ task }) => task === "short")) {
    const directory = tempDir();
    const fixture = await startFixture();
    try {
      const contract = contractOf(VENDORS.openrouter, spec);
      const run = await runClient({ client: clients.get(spec.client)!, spec, contract, gateway: { origin: fixture.origin, secret: "sk-synthetic-loopback" }, directory: directory.path, prompt: "Reply with AABBCC-DDEEFF.", note: null, timeoutMs: 30_000, signal: new AbortController().signal });
      assert.equal(run.status, 0, spec.id);
      assert.equal(fixture.requests.length, 1);
      const { body } = fixture.requests[0]!;
      assert.deepEqual([body[contract.cap], ...Object.keys(contract.settings).map((name) => body[name])], [2048, ...Object.values(contract.settings)], spec.id);
      if (spec.client === "claude") assert.match(JSON.stringify(body), /"cache_control":\{"type":"ephemeral"/);
    } finally {
      await fixture.close();
      directory.remove();
    }
  }
});

test("the real clients replay provider reasoning before the Read result", async (t) => {
  for (const spec of LOW.filter(({ task }) => task === "read")) {
    await t.test(spec.id, async () => {
      const directory = tempDir();
      const fixture = await startFixture();
      try {
        const contract = contractOf(VENDORS.openrouter, spec);
        const run = await runClient({ client: clients.get(spec.client)!, spec, contract, gateway: { origin: fixture.origin, secret: "sk-synthetic-loopback" }, directory: directory.path, prompt: `Please read the file ${join(directory.path, "work", "note.txt")}. Reply with the file's marker only.`, note: "AABBCC-DDEEFF", timeoutMs: 30_000, signal: new AbortController().signal });
        assert.equal(run.status, 0, spec.id);
        assert.equal(fixture.requests.length, 2);
        const { body } = fixture.requests[1]!;
        if (spec.protocol === "anthropic-messages") {
          const assistant = (body.messages as Json[]).find(({ role }) => role === "assistant");
          const block = assistant?.content[0];
          assert.deepEqual(block, { type: "thinking", thinking: "", signature: "Zml4dHVyZS1zaWduYXR1cmU=" });
        } else if (spec.protocol === "openai-responses") {
          const reasoning = (body.input as Json[]).find(({ type }) => type === "reasoning");
          assert.equal(reasoning?.encrypted_content, "Zml4dHVyZS1lbmNyeXB0ZWQ=");
          assert.deepEqual(reasoning?.summary, []);
        } else {
          const assistant = (body.messages as Json[]).find(({ role }) => role === "assistant");
          assert.equal(assistant?.reasoning, "I will read the file.");
          const id = `rs_${assistant?.tool_calls?.[0]?.id}`;
          // The fixture streams the summary in two pieces. OpenCode returns the one detail that they make.
          assert.deepEqual(assistant?.reasoning_details, [
            { type: "reasoning.summary", summary: "I will read the file.", id, index: 0 },
            { type: "reasoning.encrypted", data: "Zml4dHVyZS1lbmNyeXB0ZWQ=", id, index: 1 },
          ]);
        }
      } finally {
        await fixture.close();
        directory.remove();
      }
    });
  }
});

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
  const plan = planOf(VENDORS[vendor], allCases(vendor).filter(({ id }) => ids.includes(id)));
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
    const plan = parseCommand(vendor, []).plan;
    for (const round of [1, 2]) {
      const options = round === 1 ? [] : ["--tier", "full", "--log", join(home.path, "explicit.jsonl")];
      const { code, output } = await launch(vendor, ["--rehearse", ...options], { ...SECRETS, CI: "1" }, home.path, launchers).done;
      assert.equal(code, 0, output);
      assert.ok(output.includes(`NOT a live result: ${plan.cases.length} passed, 0 failed, 0 unsupported, 0 not run, ${plan.maxPosts} of at most ${plan.maxPosts} requests used.`));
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
      assert.ok(rows.every((row) => (row.type === "run" || row.type === "case" || row.type === "model" || row.type === "summary") && row.mode === "fixture"));
      assert.ok(!/live/i.test(JSON.stringify(rows)) && !/^LIVE/m.test(output));
      const cases = rows.filter(({ type }) => type === "case");
      assert.deepEqual(cases.map((row) => [row.case, row.outcome, row.posts, row.blocked, row.clientOutsideAttempts, row.clientLeftovers]), plan.cases.map(({ id, maxPosts }) => [id, "passed", maxPosts, 0, 0, 0]));
      for (const row of cases) assert.equal(typeof row.usage.tokens.output.known, "number");
      const models = Map.groupBy(plan.cases, ({ model }) => model);
      assert.deepEqual(rows.filter(({ type }) => type === "model").map(({ model, usage }) => [model, usage.requests]), [...models].map(([model, own]) => [model, own.reduce((sum, spec) => sum + spec.maxPosts, 0)]));
      assert.equal(rows.at(-1)?.usage.requests, plan.maxPosts);
      assert.ok(output.includes("rehearsal amounts are not real"));
      assert.equal(statSync(file).mode & 0o777, 0o600);
      for (const secret of Object.values(SECRETS)) assert.ok(!output.includes(secret) && !JSON.stringify(rows).includes(secret));
    }
    assert.deepEqual(readdirSync(logDirectory), [defaultLog]);
    assert.deepEqual(readdirSync(join(repository, "data")), ["log"]);
    assert.deepEqual(readdirSync(home.path).sort(), ["explicit.jsonl", "repo"], "no temporary directory is left");
  }
  assert.deepEqual([listeners(), programs()], [before, []]);
});

const ESTIMATE_PICO_PER_REQUEST: Record<string, number> = {
  "deepseek-flash": 79_140_000, // 43 uncached, 7 cache reads, 9 output; peak is twice this.
  "anthropic/claude-haiku-5.5": 9_595_000, // 32 uncached, 7 reads, 5 writes (5m), 6 writes (1h), 9 output.
  "anthropic/claude-sonnet-5.6": 191_200_000,
  "openai/gpt-6-luna": 9_145_000, // 32 uncached, 7 reads, 11 writes at the general rate, 9 output.
  "openai/gpt-6.2-sol": 182_200_000,
};

const REPORTED_MICRO_USD = { "anthropic-messages": null, "openai-chat": 123, "openai-responses": 456 } as const;

function assertUsage(usage: Json, vendor: Vendor["id"], specs: readonly CaseSpec[], label: string, perCase = false): void {
  const count = (match: (spec: CaseSpec) => boolean = () => true) => specs.reduce((sum, spec) => sum + (match(spec) ? spec.maxPosts : 0), 0);
  const requests = count();
  const messages = count(({ protocol }) => protocol === "anthropic-messages");
  const responses = count(({ protocol }) => protocol === "openai-responses");
  const low = count(({ reasoning }) => reasoning === "low");
  const isDeepSeek = vendor === "deepseek";
  assert.equal(usage.requests, requests, label);
  assert.deepEqual(usage.tokens, {
    input: { known: 50 * requests, unknownRequests: 0 },
    cacheRead: { known: 7 * requests, unknownRequests: 0 },
    cacheWrite: isDeepSeek ? { known: messages > 0 ? 0 : null, unknownRequests: requests - messages } : { known: 11 * requests, unknownRequests: 0 },
    output: { known: 9 * requests, unknownRequests: 0 },
    reasoning: { known: isDeepSeek && responses === 0 ? null : 3 * low, unknownRequests: isDeepSeek ? requests - responses : 0 },
  }, label);
  const { amount, currency, unknownRequests, peakRequests, basis } = usage.cost;
  assert.deepEqual([currency, unknownRequests, basis], [isDeepSeek ? "CNY" : "USD", 0, "list_price_estimate"], label);
  assert.ok(Number.isInteger(peakRequests) && peakRequests >= 0 && peakRequests <= (isDeepSeek ? requests : 0), label);
  const expected = specs.reduce((sum, spec) => sum + ESTIMATE_PICO_PER_REQUEST[spec.model]! * spec.maxPosts, 0) + (isDeepSeek ? peakRequests * ESTIMATE_PICO_PER_REQUEST["deepseek-flash"]! : 0);
  assert.match(amount, /^0\.\d{1,12}$/, label);
  assert.equal(Number(amount.slice(2).padEnd(12, "0")), expected, label);
  if (isDeepSeek) {
    assert.equal(usage.reportedCost, undefined, label);
  } else {
    const reported = specs.reduce((sum, spec) => sum + spec.maxPosts * (REPORTED_MICRO_USD[spec.protocol] ?? 0), 0);
    const perRequest = specs.flatMap(({ protocol, maxPosts }) => Array.from({ length: maxPosts }, () => {
      const micro = REPORTED_MICRO_USD[protocol];
      return micro === null ? null : micro / 1_000_000;
    }));
    assert.deepEqual(usage.reportedCost, {
      basis: "openrouter_reported", currency: "USD", amount: messages === requests ? null : reported / 1_000_000,
      unknownRequests: messages, ...(perCase ? { perRequest } : {}),
    }, label);
  }
}

test("the provider gets each request at its documented path, in its documented form", async (t) => {
  for (const vendor of ["deepseek", "openrouter"] as const) {
    const specs = allCases(vendor).filter(({ task }) => task !== "cache");
    const { fixture, cases, rows, credential, text, said } = await rehearse(t, specs.map(({ id }) => id), { vendor });
    for (const payload of REASONING_PAYLOADS) assert.ok(!text.includes(payload) && !said.includes(payload));
    assert.deepEqual(cases.map(({ outcome }) => outcome), specs.map(() => "passed"), JSON.stringify(cases.filter(({ outcome }) => outcome !== "passed")));
    const requests = specs.flatMap((spec) => Array.from({ length: spec.maxPosts }, () => spec));
    assert.equal(fixture.requests.length, requests.length);
    for (const [index, { headers, body, url }] of fixture.requests.entries()) {
      const spec = requests[index]!;
      const { cap, settings, url: target } = contractOf(VENDORS[vendor], spec);
      assert.equal(url, new URL(target).pathname + (spec.client === "claude" ? "?beta=true" : ""));
      assert.deepEqual([headers["x-api-key"], headers.authorization], spec.protocol === "anthropic-messages" ? [credential, undefined] : [undefined, `Bearer ${credential}`]);
      assert.deepEqual([body.model, body.stream, body[cap]], [spec.model, true, spec.outputCap]);
      for (const [name, value] of Object.entries(settings)) assert.deepEqual(body[name], value);
      if (spec.client === "claude") assert.match(JSON.stringify(body), /"cache_control":\{"type":"ephemeral"/);
    }
    let firstPost = 0;
    for (const [index, row] of cases.entries()) {
      const spec = specs[index]!;
      const lowRead = spec.reasoning === "low" && spec.task === "read";
      const messages = spec.protocol === "anthropic-messages";
      const noWrites = vendor === "deepseek";
      assert.deepEqual(row.checks, { clientFinished: true, clientConfined: row.client === "claude" ? true : null, protocol: true, answersComplete: true, requestCount: true, toolUsed: true, toolResultSent: true, reasoningReplayed: lowRead ? true : null, marker: true });
      for (const { usage, modelAsRequested } of row.answers as Json[]) {
        assert.equal(modelAsRequested, true, spec.id);
        assert.deepEqual(usage, {
          state: "final", input: 50, uncachedInput: noWrites ? 43 : 32, cacheRead: 7,
          cacheWrite: noWrites ? (messages ? 0 : null) : 11,
          cacheWrite5m: !noWrites && messages ? 5 : null, cacheWrite1h: !noWrites && messages ? 6 : null,
          output: 9, reasoning: noWrites && spec.protocol !== "openai-responses" ? null : spec.reasoning === "low" ? 3 : 0,
        }, spec.id);
      }
      assertUsage(row.usage, vendor, [spec], spec.id, true);
      if (lowRead) {
        const first = fixture.requests[firstPost]!.body;
        const second = fixture.requests[firstPost + 1]!.body;
        const last = ((second.messages ?? second.input) as Json[]).at(-1)!;
        const result = JSON.stringify(last.content ?? last.output);
        const values = /RIGHT: ([0-9A-F]{10})[\s\S]*?LEFT: ([0-9A-F]{10})/.exec(result);
        assert.ok(values, spec.id);
        const [, right, left] = values;
        assert.ok(![right, left].some((value) => JSON.stringify(first).includes(value!)), spec.id);
        assert.equal(row.reasoningReplay, "verified", spec.id);
      }
      firstPost += spec.maxPosts;
    }
    const models = Map.groupBy(specs, ({ model }) => model);
    const byModel = rows.filter(({ type }) => type === "model");
    assert.deepEqual(byModel.map(({ model }) => model), [...models.keys()]);
    for (const { model, usage } of byModel) {
      assertUsage(usage, vendor, models.get(model)!, model);
      assert.equal(usage.cost.peakRequests, cases.filter((row) => row.model === model).reduce((sum, row) => sum + row.usage.cost.peakRequests, 0));
    }
    const total = rows.at(-1)!;
    assert.equal(total.type, "summary");
    assertUsage(total.usage, vendor, specs, vendor);
    assert.equal(total.usage.cost.peakRequests, byModel.reduce((sum, { usage }) => sum + usage.cost.peakRequests, 0));
    assert.doesNotMatch(said, /input unknown tokens/);
    if (vendor === "openrouter") {
      assert.match(said, /^Run total: .*simulated OpenRouter-reported cost USD 0\.003474 \(lower bound; 12 incomplete\); rehearsal amounts are not real/m);
    }
  }
});

test("both real clients send three chained cache requests on every native matrix row", async (t) => {
  for (const vendor of ["deepseek", "openrouter"] as const) {
    const specs = parseCommand(vendor, ["--tier", "cache"]).plan.cases;
    const { cases, fixture, text, said } = await rehearse(t, specs.map(({ id }) => id), { vendor });
    assert.equal(fixture.requests.length, specs.length * 3);
    const nonces = new Set<string>();
    for (const [index, row] of cases.entries()) {
      const own = fixture.requests.slice(index * 3, index * 3 + 3).map(({ body }) => JSON.stringify(body));
      const fresh = /LIVE_SMOKE_CACHE ([a-f0-9]{24})/.exec(own[0]!)?.[1];
      assert.ok(fresh && !nonces.has(fresh), row.case);
      nonces.add(fresh);
      assert.ok(own.every((body) => body.includes(fresh)), row.case);
      assert.ok(!text.includes(fresh) && !said.includes(fresh));
      assert.deepEqual([row.posts, row.blocked, row.checks?.toolResultSent], [3, 0, true], row.case);
      assert.deepEqual(row.cache?.checks.map(({ prefix }: Json) => prefix), ["preserved", "preserved"], row.case);
      assert.ok(row.cache?.requests[0].usage.tokens.input.known >= 8_000, row.case);
      assert.equal(row.cache?.requests[0].usage.tokens.cacheRead.known, 0, row.case);
      assert.equal(row.outcome, "passed", row.case);
      assert.deepEqual(row.cache?.checks.map(({ upstream }: Json) => upstream), ["hit", "hit"], row.case);
      assert.ok(row.cache?.checks.every(({ previousInputHitRatio }: Json) => previousInputHitRatio >= 0.8), row.case);
    }
    assert.match(said, /Cache cases by model/);
    assert.match(said, /Request 3: .*read\/previous input/);
  }
});

test("a low but nonzero cache read and an unreported cache read are separate non-passes", async (t) => {
  for (const [fault, category] of [["cache-miss", "upstream_cache_miss"], ["cache-unverified", "cache_unverified"]] as const) {
    const { cases: [row], rows } = await rehearse(t, ["opencode-chat-cache"], { fault });
    assert.equal(row?.outcome, category, JSON.stringify(row));
    assert.equal(row?.posts, 3);
    assert.deepEqual(row?.cache?.checks.map(({ prefix, upstream }: Json) => [prefix, upstream]), [["preserved", category], ["preserved", category]]);
    const read = row?.cache?.requests[1].usage.tokens.cacheRead.known;
    if (fault === "cache-miss") assert.ok(read > 0);
    else assert.equal(read, null);
    assert.deepEqual([rows.at(-1)?.passed, rows.at(-1)?.failed, rows.at(-1)?.cache?.[category], rows.at(-1)?.cacheRequests?.[category]], [0, 0, 1, 2]);
  }
});

const READS = ["claude-messages-read", "opencode-chat-read", "opencode-responses-read", "opencode-messages-read"];
const SHORTS = ["claude-messages-short", "opencode-chat-short", "opencode-responses-short", "opencode-messages-short"];

test("no reasoning before the Read call may pass without verifying replay", async (t) => {
  const reads = LOW.filter(({ task }) => task === "read");
  const { cases, rows, fixture, text, said } = await rehearse(t, reads.map(({ id }) => id), { vendor: "openrouter", fault: "no-reasoning" });
  assert.deepEqual(cases.map((row) => [row.case, row.outcome, row.category, row.posts, row.reasoningReplay, row.checks?.reasoningReplayed]), reads.map(({ id }) => [id, "passed", "none", 2, "not_produced", null]));
  assert.equal(rows.at(-1)?.reasoningReplay?.not_produced, reads.length);
  assert.equal(rows.at(-1)?.reasoningReplay?.verified, 0);
  const caseLines = said.split("\n").filter((line) => line.startsWith("FIXTURE "));
  assert.equal(caseLines.length, reads.length);
  assert.ok(caseLines.every((line) => line.includes("reasoning replay NOT verified (not produced)")));
  assert.equal(fixture.requests.length, 2 * reads.length);
  for (const payload of REASONING_PAYLOADS) assert.ok(!text.includes(payload) && !said.includes(payload));
});

test("reasoning that the client does not return cannot pass replay", async (t) => {
  const spec = LOW.find(({ protocol, task }) => protocol === "openai-responses" && task === "read")!;
  const { cases, fixture, text, said } = await rehearse(t, [spec.id], { vendor: "openrouter", fault: "late-reasoning" });
  const row = cases[0]!;
  // OpenCode takes reasoning from the events of its item, not from the final output.
  assert.deepEqual((fixture.requests[1]?.body.input as Json[]).filter(({ type }) => type === "reasoning"), []);
  assert.deepEqual([row.outcome, row.category, row.posts, row.reasoningReplay, row.checks?.reasoningReplayed], ["failed", "reasoning_not_replayed", 2, "not_replayed", false]);
  assert.equal(row.checks?.toolResultSent, true);
  assert.equal(row.checks?.marker, true);
  assert.equal(fixture.requests.length, 2);
  for (const payload of REASONING_PAYLOADS) assert.ok(!text.includes(payload) && !said.includes(payload));
});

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
    const spec = allCases(vendor).find(({ client, protocol, task, reasoning }) => client === "opencode" && protocol === "anthropic-messages" && task === "read" && reasoning === "off")!;
    const { code, output } = await launch(vendor, ["--execute", "--case", spec.id, "--log", file], SECRETS, home.path).done;
    assert.equal(code, 1, output);
    const [run, row, model, summary] = rowsOf(file) as [Json, Json, Json, Json];
    assert.deepEqual([run.mode, row.mode, row.outcome, row.category, row.posts, model.type, model.usage.requests, summary.type, summary.posts], ["live", "live", "failed", "dns_failed", 1, "model", 1, "summary", 1]);
    assert.deepEqual(row.usage.tokens.input, { known: null, unknownRequests: 1 });
    assert.ok(output.includes(`LIVE    ${spec.id}`));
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
