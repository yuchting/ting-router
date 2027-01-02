// The real Claude Code and the real OpenCode through the whole test, with a recording fixture as the provider. It needs both
// programs, and it is best run where there is no network but loopback:
//
//   TING_CLAUDE=/path/claude TING_OPENCODE=/path/opencode node --test tests/live/rehearsal.test.ts
//
// It shows that the test itself works and finds failures. It says nothing about a real provider.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { tempDir } from "../support/temp.ts";
import { findClient, runClient, type Client } from "./clients.ts";
import { startFixture, type Fault, type Fixture } from "./fixture.ts";
import type { HeadroomFault } from "./headroom.ts";
import { listeners, unsettledListeners } from "./listener-check.ts";
import { contractOf, parseCommand, VENDORS, type CaseSpec, type ClientName, type Json, type Plan, type Vendor } from "./plan.ts";
import type { RehearsalOutput, RehearsalWork } from "./rehearsal-worker.ts";

const clients = new Map<ClientName, Client>(await Promise.all((["claude", "opencode"] as const).map(async (name) => [name, await findClient(name, process.env)] as const)));
const vendors = ["deepseek", "openrouter"] as const;

// Bound client starts even when independent tests each enqueue several plans.
// A slot lasts until the client or worker has finished, including its cleanup.
const waiters: (() => void)[] = [];
let active = 0;
async function clientSlot<T>(run: () => Promise<T>): Promise<T> {
  if (active >= 4) await new Promise<void>((resolve) => waiters.push(resolve));
  else active += 1;
  try {
    return await run();
  } finally {
    const next = waiters.shift();
    if (next) next();
    else active -= 1;
  }
}
async function together<T>(items: readonly T[], run: (item: T) => Promise<void>): Promise<void> {
  // Wait for cleanup even if an assertion in one lane fails.
  const settled = await Promise.allSettled(items.map(run));
  const errors = settled.flatMap((result) => result.status === "rejected" ? [result.reason as unknown] : []);
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, "Independent fixture checks failed.");
}

const allCases = (vendor: Vendor["id"]) => parseCommand(vendor, []).plan.cases;
const LOW = allCases("openrouter").filter(({ reasoning }) => reasoning === "low");
const ORIGINAL_TASKS = new Set(["short", "read"]);
const REASONING_PAYLOADS = ["I will read the file.", "Zml4dHVyZS1zaWduYXR1cmU=", "Zml4dHVyZS1lbmNyeXB0ZWQ="] as const;
const READS = ["claude-messages-read", "opencode-chat-read", "opencode-responses-read", "opencode-messages-read"];
const SHORTS = ["claude-messages-short", "opencode-chat-short", "opencode-responses-short", "opencode-messages-short"];

async function probeDirectClient(spec: CaseSpec, read: boolean): Promise<Json> {
  return clientSlot(async () => {
    const directory = tempDir();
    try {
      const fixture = await startFixture();
      try {
        const prompt = read ? `Please read the file ${join(directory.path, "work", "note.txt")}. Reply with the file's marker only.` : "Reply with AABBCC-DDEEFF.";
        const contract = contractOf(VENDORS.openrouter, spec);
        const run = await runClient({ client: clients.get(spec.client)!, spec, contract, gateway: { origin: fixture.origin, secret: "sk-synthetic-loopback" }, directory: directory.path, prompt, files: read ? [{ name: "note.txt", text: "AABBCC-DDEEFF" }] : [], timeoutMs: 30_000, signal: new AbortController().signal });
        assert.equal(run.status, 0, spec.id);
        assert.equal(fixture.requests.length, read ? 2 : 1);
        return fixture.requests.at(-1)!.body as Json;
      } finally {
        await fixture.close();
      }
    } finally {
      directory.remove();
    }
  });
}

function checkDirectClientShapes(): void {
  test("the real clients request low reasoning at its own cap and Claude Code retains its cache markers", async () => {
    await together(LOW.filter(({ task }) => task === "short"), async (spec) => {
      const body = await probeDirectClient(spec, false);
      const { cap, settings } = contractOf(VENDORS.openrouter, spec);
      assert.deepEqual([body[cap], ...Object.keys(settings).map((name) => body[name])], [2048, ...Object.values(settings)], spec.id);
      if (spec.client === "claude") assert.match(JSON.stringify(body), /"cache_control":\{"type":"ephemeral"/);
    });
  });

  test("the real clients replay provider reasoning before the Read result", { concurrency: true }, async (t) => {
    await Promise.all(LOW.filter(({ task }) => task === "read").map((spec) => t.test(spec.id, async () => {
      const body = await probeDirectClient(spec, true);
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
    })));
  });
}

const rowsOf = (file: string): Json[] => readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Json);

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
  fixture: Pick<Fixture, "requests">;
  credential: string;
}

function runWorker(work: RehearsalWork): Promise<RehearsalOutput> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./rehearsal-worker.ts", import.meta.url), { workerData: work });
    let result: RehearsalOutput | undefined;
    let error: Error | undefined;
    worker.once("message", (value: RehearsalOutput) => { result = value; });
    worker.once("error", (failure) => { error = failure; });
    worker.once("exit", (code) => {
      if (error || code !== 0 || !result) reject(error ?? new Error("The fixture worker exited without a result."));
      else resolve(result);
    });
  });
}

async function rehearse(ids: string[], { vendor = "deepseek" as Vendor["id"], fault = null as Fault | null, headroomFault = null as HeadroomFault | null, headroomCache = process.env.TING_HEADROOM_CACHE ?? null, timeoutMs = 60_000 } = {}): Promise<Rehearsal> {
  return clientSlot(async () => {
    const home = tempDir();
    try {
      const fixture = await startFixture();
      try {
        fixture.fault = fault;
        const file = join(home.path, "result.jsonl");
        const { said, credential } = await runWorker({ vendor, ids, origin: fixture.origin, file, timeoutMs, clients, headroomCache, headroomFault });
        const rows = rowsOf(file);
        return { rows, cases: rows.filter(({ type }) => type === "case"), text: readFileSync(file, "utf8"), said, fixture, credential };
      } finally {
        await fixture.close();
      }
    } finally {
      home.remove();
    }
  });
}

/** Runs a launcher as an operator does. */
function launch(vendor: Vendor["id"], args: string[], env: Record<string, string>, cwd: string, launchers = import.meta.dirname): { child: ChildProcess; done: Promise<{ code: number | null; output: string }> } {
  const cacheEnv = process.env.TING_HEADROOM_CACHE ? { TING_HEADROOM_CACHE: process.env.TING_HEADROOM_CACHE } : {};
  const child = spawn(join(launchers, `${vendor}-live-smoke.sh`), args, {
    cwd, env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, TING_CLAUDE: clients.get("claude")!.path, TING_OPENCODE: clients.get("opencode")!.path, ...cacheEnv, ...env } as unknown as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout!, child.stderr!]) stream.setEncoding("utf8").on("data", (chunk) => (output += chunk));
  return { child, done: new Promise((resolve) => child.on("close", (code) => resolve({ code, output }))) };
}

const SECRETS = { DEEPSEEK_API_KEY: `sk-of-the-operator-${"d".repeat(16)}`, OPENROUTER_API_KEY: `sk-or-v1-${"e".repeat(64)}` };

// Use the second DeepSeek launcher run to prove isolation against the operator's
// environment as well as fresh state and explicit journal selection.
function hostileProfile(home: string): Record<string, string> {
  mkdirSync(join(home, ".claude"));
  return { ANTHROPIC_API_KEY: "sk-ant-of-the-operator", ANTHROPIC_BASE_URL: "http://127.0.0.1:9", ANTHROPIC_MODEL: "of-the-operator", HTTPS_PROXY: "http://127.0.0.1:9", OPENCODE_CONFIG_CONTENT: '{"providers":{}}', XDG_CONFIG_HOME: home, TING_DATA_DIR: join(home, "data") };
}

// Launcher accounting and exit status. Focused tests below prove the reasons and outcomes in detail.
const FIXTURE_NON_PASSES = new Map([
  ["deepseek:reasoning-opencode-responses", ["known_client_limitation", "known_client_limitation"]],
  ["deepseek:failover-claude-messages", ["opaque_unverified", "opaque_unverified"]],
  ["deepseek:failover-opencode-messages", ["opaque_unverified", "opaque_unverified"]],
]);

const expectedPosts = ({ task, maxPosts }: CaseSpec) => task === "headroom-compress" || task === "headroom-restart" ? 4 : maxPosts;

function assertLauncherOutcomes(plan: Plan, rows: Json[], code: number | null, output: string): void {
  const cases = rows.filter(({ type }) => type === "case");
  assert.deepEqual(cases.map((row) => [row.case, row.posts, row.blocked, row.clientOutsideAttempts, row.clientLeftovers, row.injectedFailures ?? 0]),
    plan.cases.map((spec) => [spec.id, expectedPosts(spec), 0, 0, 0, Number(spec.task === "failover")]));
  for (const row of cases) {
    assert.deepEqual([row.outcome, row.category], row.outcome === "passed" ? ["passed", "none"] : FIXTURE_NON_PASSES.get(`${plan.vendor.id}:${row.case}`), row.case);
  }
  const passed = cases.filter(({ outcome }) => outcome === "passed").length;
  const failed = cases.filter(({ outcome }) => outcome === "failed").length;
  const known = cases.filter(({ outcome }) => outcome === "known_client_limitation").length;
  const modelWrong = cases.filter(({ outcome }) => outcome === "model_wrong_answer").length;
  const summary = rows.at(-1)!;
  const unverified = Number(summary.backlogUnverified?.reasoning_unverified ?? 0) + Number(summary.backlogUnverified?.opaque_unverified ?? 0) + Number(summary.headroom?.headroom_unverified ?? 0);
  const totalPosts = plan.cases.reduce((sum, spec) => sum + expectedPosts(spec), 0);
  assert.equal(code, failed + unverified === 0 ? 0 : 1, output);
  assert.deepEqual([summary.passed, summary.failed, summary.nonBlocking], [passed, failed, { model_wrong_answer: modelWrong, known_client_limitation: known }]);
  const local = plan.maxInjections ? `; ${plan.maxInjections} of at most ${plan.maxInjections} local injected failures (not sent)` : "";
  assert.ok(output.includes(`NOT a live result: ${passed} passed, ${failed} failed, 0 unsupported, 0 not run, ${totalPosts} of at most ${plan.maxPosts} requests used${local}. Non-blocking (not passed): ${modelWrong} model wrong answer, ${known} known client limitation.`));
  assert.equal(summary.usage.requests, totalPosts);
  assert.equal(summary.injectedFailures ?? 0, plan.maxInjections);
}

function checkLaunchers(): void {
  test("both launchers cover the full matrix once and start a fresh basic run with an explicit journal", { concurrency: 2 }, async (t) => {
    await Promise.all(vendors.map((vendor) => t.test(vendor, (own) => clientSlot(async () => {
      const home = tempDir();
      own.after(home.remove);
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
        const selection = round === 1 ? [] : ["--tier", "basic"];
        const plan = parseCommand(vendor, selection).plan;
        const options = round === 1 ? selection : [...selection, "--log", join(home.path, "explicit.jsonl")];
        const checkProfile = round === 2 && vendor === "deepseek";
        const env = { ...SECRETS, CI: "1", ...(checkProfile ? hostileProfile(home.path) : {}) };
        const { code, output } = await launch(vendor, ["--rehearse", ...options], env, home.path, launchers).done;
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
        assertLauncherOutcomes(plan, rows, code, output);
        for (const row of rows.filter(({ type }) => type === "case")) assert.equal(typeof row.usage.tokens.output.known, "number");
        const models = new Map<string, number>();
        for (const spec of plan.cases) {
          const { model, backupModel } = spec;
          models.set(model, (models.get(model) ?? 0) + expectedPosts(spec) - Number(!!backupModel));
          if (backupModel) models.set(backupModel, (models.get(backupModel) ?? 0) + 1);
        }
        assert.deepEqual(rows.filter(({ type }) => type === "model").map(({ model, usage }) => [model, usage.requests]), [...models]);
        assert.ok(output.includes("rehearsal amounts are not real"));
        assert.equal(statSync(file).mode & 0o777, 0o600);
        for (const secret of Object.values(SECRETS)) assert.ok(!output.includes(secret) && !JSON.stringify(rows).includes(secret));
        assert.deepEqual(readdirSync(logDirectory), [defaultLog]);
        assert.deepEqual(readdirSync(join(repository, "data")), ["log"]);
        const kept = round === 1 ? ["repo"] : [...(checkProfile ? [".claude"] : []), "explicit.jsonl", "repo"];
        assert.deepEqual(readdirSync(home.path).sort(), kept, "no temporary directory or operator data is left");
        if (checkProfile) assert.deepEqual(readdirSync(join(home.path, ".claude")), []);
      }
    }))));
  });
}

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

void describe("independent real-client fixture checks", { concurrency: true }, () => {
  // Enclose the entire group: global observations cannot distinguish one lane
  // from another, but still detect listeners and processes any lane leaves behind.
  let priorListeners: string[];
  before(() => { priorListeners = listeners(); });
  after(async () => {
    assert.deepEqual(programs(), []);
    assert.deepEqual(await unsettledListeners(priorListeners), []);
  });
  checkLaunchers();
  checkDirectClientShapes();

  test("the provider gets each request at its documented path, in its documented form", { concurrency: 2 }, async (t) => {
    await Promise.all(vendors.map((vendor) => t.test(vendor, async () => {
      const specs = allCases(vendor).filter(({ task }) => ORIGINAL_TASKS.has(task));
      const { fixture, cases, rows, credential, text, said } = await rehearse(specs.map(({ id }) => id), { vendor });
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
    })));
  });

  test("both real clients send three chained cache requests on every native matrix row", async () => {
    await together(vendors, async (vendor) => {
      const specs = parseCommand(vendor, ["--tier", "cache"]).plan.cases;
      const { cases, fixture, text, said } = await rehearse(specs.map(({ id }) => id), { vendor });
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
    });
  });

  test("a low but nonzero cache read and an unreported cache read are separate non-passes", async () => {
    await together([["cache-miss", "upstream_cache_miss"], ["cache-unverified", "cache_unverified"]] as const, async ([fault, category]) => {
      const { cases: [row], rows } = await rehearse(["opencode-chat-cache"], { fault });
      assert.equal(row?.outcome, category, JSON.stringify(row));
      assert.equal(row?.posts, 3);
      assert.deepEqual(row?.cache?.checks.map(({ prefix, upstream }: Json) => [prefix, upstream]), [["preserved", category], ["preserved", category]]);
      const read = row?.cache?.requests[1].usage.tokens.cacheRead.known;
      if (fault === "cache-miss") assert.ok(read > 0);
      else assert.equal(read, null);
      assert.deepEqual([rows.at(-1)?.passed, rows.at(-1)?.failed, rows.at(-1)?.cache?.[category], rows.at(-1)?.cacheRequests?.[category]], [0, 0, 1, 2]);
    });
  });

  test("cross-protocol Combo uses the real client's tool result and the other target", async () => {
    await together(vendors, async (vendor) => {
      const specs = parseCommand(vendor, ["--tier", "cross"]).plan.cases;
      const run = await rehearse(specs.map(({ id }) => id), { vendor });
      assert.equal(run.fixture.requests.length, 12);
      for (const [index, row] of run.cases.entries()) {
        assert.deepEqual([row.outcome, row.posts, row.checks.protocol, row.checks.toolResultSent], ["passed", 2, true, true], specs[index]?.id);
      }
      assert.ok(run.cases[0]?.cross.dropped.includes("metadata"));
    });
  });

  test("reasoning puzzle requires replay; absent reasoning is not a pass", async () => {
    await together([[null, "passed", "verified"], ["no-reasoning", "reasoning_unverified", "not_produced"]] as const, async ([fault, outcome, replay]) => {
      const { cases } = await rehearse(["reasoning-claude-messages"], { vendor: "openrouter", fault });
      assert.deepEqual(cases.map((row) => [row.outcome, row.reasoningReplay, row.posts]), [[outcome, replay, 2]]);
    });
  });

  test("route mistakes are model non-passes, distinct from replay or routing", async () => {
    await together([
      ["reasoning-claude-messages", "wrong-file", "model_wrong_file", 2],
      ["reasoning-claude-messages", "wrong-final", "model_wrong_answer", 2],
      ["failover-opencode-messages", "wrong-file", "model_wrong_file", 3],
    ] as const, async ([id, fault, category, posts]) => {
      const { cases, fixture } = await rehearse([id], { vendor: "openrouter", fault });
      assert.deepEqual(cases.map((row) => [row.outcome, row.category, row.posts]), [["failed", category, posts]]);
      assert.equal(fixture.requests.length, posts);
    });
  });

  test("routed answer diagnostics accept wrapping but reject extra text without exposing parts", async () => {
    await together([
      ["reasoning-claude-messages", "wrapped-final", "wrapped", "passed", "none", 2],
      ["reasoning-claude-messages", "extra-final", "other", "model_wrong_answer", "model_wrong_answer", 2],
      ["failover-opencode-messages", "extra-final", "other", "model_wrong_answer", "model_wrong_answer", 3],
    ] as const, async ([id, fault, format, outcome, category, posts]) => {
      const { cases, fixture, said, text, rows } = await rehearse([id], { vendor: "openrouter", fault });
      assert.deepEqual(cases.map((row) => [row.outcome, row.category, row.posts, row.routedAnswer]), [[outcome, category, posts, {
        format, exactWithExtras: true, matches: { order: true, balance: true, left: true, right: true },
      }]]);
      assert.deepEqual([rows.at(-1)?.passed, rows.at(-1)?.failed, rows.at(-1)?.nonBlocking], [Number(outcome === "passed"), 0, { model_wrong_answer: Number(outcome === "model_wrong_answer"), known_client_limitation: 0 }]);
      const row = cases[0]!;
      if (id.startsWith("reasoning")) assert.equal(row.reasoningReplay, "verified");
      else assert.equal(row.failover.opaque.outcome, "verified");
      assert.match(said, new RegExp(`Routed answer: ${format}; order match, balance match, LEFT match, RIGHT match; exact answer with extras: yes`));
      const continuation = JSON.stringify(fixture.requests.at(-1)?.body);
      for (const label of ["LEFT", "RIGHT"]) {
        const value = new RegExp(`${label}: ([0-9A-F]{10})`).exec(continuation)?.[1];
        assert.ok(value);
        assert.ok(!said.includes(value) && !text.includes(value));
      }
      assert.ok(!said.includes("The result is") && !text.includes("The result is"));
    });
  });

  test("a wrong tool value or wrong answer without verified replay remains a failure", async () => {
    await together([
      ["openrouter", "reasoning-claude-messages", "wrong-left", 2],
      ["deepseek", "failover-claude-messages", "extra-final", 3],
      ["deepseek", "reasoning-opencode-responses", "wrong-left", 2],
    ] as const, async ([vendor, id, fault, posts]) => {
      const { cases, rows } = await rehearse([id], { vendor, fault });
      const row = cases[0]!;
      assert.deepEqual([row.outcome, row.posts, row.checks.toolResultSent, row.checks.toolUsed], ["failed", posts, true, true]);
      assert.equal(row.routedAnswer.matches.left, fault !== "wrong-left");
      assert.equal(row.routedAnswer.matches.right, true);
      if (id.startsWith("failover")) assert.equal(row.failover.opaque.outcome, "not_produced");
      assert.deepEqual(rows.at(-1)?.nonBlocking, { model_wrong_answer: 0, known_client_limitation: 0 });
    });
  });

  test("empty and signature-only Messages tool turns report shape without content", async () => {
    await together([
      ["deepseek", "empty-thinking", "reasoning_unverified", "not_produced", 0],
      ["openrouter", "signature-only", "passed", "verified", 1],
    ] as const, async ([vendor, fault, outcome, replay, withSignature]) => {
      const { cases, said, text } = await rehearse(["reasoning-claude-messages"], { vendor, fault });
      const shape = { blocks: 1, withText: 0, withSignature };
      assert.deepEqual(cases.map((row) => [row.outcome, row.reasoningReplay, row.posts, row.reasoningObservation]), [[outcome, replay, 2, { issue: null, shape }]]);
      assert.ok(said.includes(`1 blocks, 0 with text, ${withSignature} with signature/data`));
      assert.ok(!text.includes("Zml4dHVyZS1zaWduYXR1cmU="));
    });
  });

  test("every DeepSeek reasoning wire format replays the exact tool-turn history", { concurrency: true }, async (t) => {
    await Promise.all(parseCommand("deepseek", ["--tier", "reasoning"]).plan.cases.map(({ id }) =>
      t.test(id, async () => {
        const { cases, fixture, rows, said } = await rehearse([id]);
        assert.equal(fixture.requests.length, 2);
        const row = cases[0]!;
        if (id !== "reasoning-opencode-responses" || row.reasoningReplay === "verified") {
          assert.deepEqual([row.outcome, row.category, row.reasoningReplay], ["passed", "none", "verified"]);
          return;
        }
        assert.deepEqual([row.outcome, row.category, row.reasoningReplay, row.reasoningBoundary], ["known_client_limitation", "known_client_limitation", "not_replayed", "client_missing"]);
        assert.equal(row.reasoningObservation.shape.withText, 1);
        assert.equal(row.checks.marker, true);
        // This client replays at most an empty/summary shell, never the native reasoning_text content.
        const replayReasoning = (fixture.requests[1]?.body.input as Json[]).filter(({ type }) => type === "reasoning");
        assert.ok(replayReasoning.every((item) => !(Array.isArray(item.content) && (item.content as Json[]).some(({ type }) => type === "reasoning_text"))));
        assert.deepEqual([rows.at(-1)?.passed, rows.at(-1)?.failed, rows.at(-1)?.nonBlocking], [0, 0, { model_wrong_answer: 0, known_client_limitation: 1 }]);
        assert.match(said, /known_client_limitation[^\n]+reasoning replay NOT verified/);
      })));
  });

  test("cross cannot pass without the tool, correct marker, or acceptance of the translated continuation", async () => {
    await together([["no-tool", "tool_not_used", 1], ["wrong", "marker_missing", 2], ["reject-continuation", "provider_request_rejected", 2]] as const, async ([fault, expected, posts]) => {
      // A wrong answer only after a successful tool call exercises the marker separately.
      const { cases } = await rehearse(["cross-claude-messages-to-chat"], { fault: fault === "wrong" ? "wrong-final" : fault });
      assert.deepEqual(cases.map((row) => [row.outcome, row.category, row.posts]), [["failed", expected, posts]]);
    });
  });

  test("Messages Combo isolates two issuers and the real client retains A", async () => {
    const run = await rehearse(["failover-claude-messages", "failover-opencode-messages"], { vendor: "openrouter" });
    assert.equal(run.fixture.requests.length, 6);
    for (const row of run.cases) {
      assert.deepEqual([row.outcome, row.posts, row.injectedFailures], ["passed", 3, 1]);
      assert.deepEqual(row.failover.opaque, { outcome: "verified", a: "produced", b: "produced", replay: "client_retained" });
      for (const shape of [row.failover.thinking.a, row.failover.thinking.b]) assert.deepEqual([shape.blocks, shape.withSignature], [1, 1]);
      assert.equal(row.failover.session.bindings, 1);
      assert.deepEqual(row.answers.map((answer: Json) => answer.outcome), ["completed", "injected_failure", "completed", "completed"]);
    }
  });

  test("failover with no issued opaque data is unverified, not a pass", async () => {
    const { cases, rows, fixture } = await rehearse(["failover-opencode-messages"], { vendor: "openrouter", fault: "no-reasoning" });
    assert.equal(fixture.requests.length, 3);
    const row = cases[0]!;
    assert.deepEqual([row.outcome, row.usage.requests, row.injectedFailures, row.failover.sequence], ["opaque_unverified", 3, 1, true]);
    assert.deepEqual(row.failover.opaque, { outcome: "not_produced", a: "none", b: "none", replay: "unverified" });
    const empty = { blocks: 0, withText: 0, withSignature: 0 };
    assert.deepEqual(row.failover.thinking, { a: empty, b: empty });
    assert.equal(rows.at(-1)?.backlogUnverified.opaque_unverified, 1);
    assert.deepEqual(rows.filter(({ type }) => type === "model").map(({ usage }) => usage.requests), [2, 1]);
  });

  test("Responses Combo retains A's unchanged encrypted block with OpenCode HTTP store:false", async () => {
    const run = await rehearse(["failover-opencode-responses"], { vendor: "openrouter" });
    const row = run.cases[0]!;
    assert.equal(run.fixture.requests.length, 3);
    assert.deepEqual([row.posts, row.injectedFailures, row.failover.session.bindings], [3, 1, 1]);
    assert.deepEqual(row.failover.opaque, { outcome: "verified", a: "produced", b: "produced", replay: "client_retained" });
    assert.equal(row.outcome, "passed");
    // The fixture issues the item with completed status, but OpenCode omits it.
    const { input, store } = run.fixture.requests[2]!.body as Json;
    const reasoning = (input as Json[]).filter(({ type }) => type === "reasoning");
    assert.equal(store, false);
    assert.deepEqual(reasoning.map((item) => Object.hasOwn(item, "status")), [false]);
  });

  test("no reasoning before the Read call may pass without verifying replay", async () => {
    const reads = LOW.filter(({ task }) => task === "read");
    const { cases, rows, fixture, text, said } = await rehearse(reads.map(({ id }) => id), { vendor: "openrouter", fault: "no-reasoning" });
    assert.deepEqual(cases.map((row) => [row.case, row.outcome, row.category, row.posts, row.reasoningReplay, row.checks?.reasoningReplayed]), reads.map(({ id }) => [id, "passed", "none", 2, "not_produced", null]));
    assert.equal(rows.at(-1)?.reasoningReplay?.not_produced, reads.length);
    assert.equal(rows.at(-1)?.reasoningReplay?.verified, 0);
    const caseLines = said.split("\n").filter((line) => line.startsWith("FIXTURE "));
    assert.equal(caseLines.length, reads.length);
    assert.ok(caseLines.every((line) => line.includes("reasoning replay NOT verified (not produced)")));
    assert.equal(fixture.requests.length, 2 * reads.length);
    for (const payload of REASONING_PAYLOADS) assert.ok(!text.includes(payload) && !said.includes(payload));
  });

  test("reasoning that the client does not return cannot pass replay", async () => {
    const spec = LOW.find(({ protocol, task }) => protocol === "openai-responses" && task === "read")!;
    const { cases, fixture, text, said } = await rehearse([spec.id], { vendor: "openrouter", fault: "late-reasoning" });
    const row = cases[0]!;
    // The fixture issues encrypted data without text. OpenCode takes reasoning from the item events, not the final output.
    assert.deepEqual(row.reasoningObservation, { issue: null, shape: { blocks: 1, withText: 0, withSignature: 1 } });
    assert.deepEqual((fixture.requests[1]?.body.input as Json[]).filter(({ type }) => type === "reasoning"), []);
    assert.deepEqual([row.outcome, row.category, row.posts, row.reasoningReplay, row.checks?.reasoningReplayed], ["failed", "reasoning_not_replayed", 2, "not_replayed", false]);
    assert.equal(row.checks?.toolResultSent, true);
    assert.equal(row.checks?.marker, true);
    assert.equal(fixture.requests.length, 2);
    for (const payload of REASONING_PAYLOADS) assert.ok(!text.includes(payload) && !said.includes(payload));
  });

  test("Headroom tier passes all four tracks green against real Headroom 0.47.0 and real /mcp without leaking content", async () => {
    await together(vendors, async (vendor) => {
      const specs = parseCommand(vendor, ["--tier", "headroom"]).plan.cases;
      const run = await rehearse(specs.map(({ id }) => id), { vendor, timeoutMs: 90_000 });
      assert.equal(run.cases.length, 8);
      for (const [index, row] of run.cases.entries()) {
        const spec = specs[index]!;
        assert.deepEqual([row.outcome, row.category], ["passed", "none"], `${vendor}:${spec.id} ${JSON.stringify(row.headroom)}`);
        if (spec.task === "headroom-compress") {
          assert.equal(row.posts, 4, spec.id);
          assert.deepEqual([row.headroom.systemInjected, row.headroom.mcpInjected, row.headroom.compressed, row.headroom.secretRemovedBeforeUpstream, row.headroom.ccrMarkerObserved], [true, true, true, true, true], spec.id);
          assert.deepEqual([row.headroom.retrieved, row.headroom.retrievedContentMatched, row.headroom.retrievedRecompressed, row.headroom.prefixPreserved], [true, true, false, true], spec.id);
          assert.ok(row.headroom.continueCacheRead > 0, spec.id);
        } else {
          assert.equal(row.posts, 1, spec.id);
          assert.deepEqual([row.headroom.untouched, row.headroom.modifierPipeline, row.headroom.modifierSkipReason, row.headroom.sessionBindings], [true, "no_tools", "no_tools", 0], spec.id);
        }
      }
      for (const raw of run.fixture.requests) {
        const secret = /audit_code=(HR-[0-9A-F]{10})/.exec(JSON.stringify(raw.body))?.[1];
        if (secret) {
          assert.ok(!run.text.includes(secret) && !run.said.includes(secret));
        }
      }
    });
  });

  test("Headroom tier distinguishes every new non-pass and failure verdict with real clients and fixture faults", async () => {
    await together([
      ["headroom-claude-messages-compress", { fault: "headroom-skip-retrieve" as Fault }, "headroom_unverified", "headroom_unverified"],
      ["headroom-claude-messages-compress", { fault: "headroom-wrong-answer" as Fault }, "model_wrong_answer", "model_wrong_answer"],
      ["headroom-claude-messages-compress", { headroomFault: "headroom-no-compress" as HeadroomFault }, "failed", "headroom_compression_missing"],
      ["headroom-claude-messages-compress", { headroomFault: "headroom-retrieve-corrupt" as HeadroomFault }, "failed", "headroom_retrieve_mismatch"],
      ["headroom-claude-messages-compress", { headroomFault: "headroom-prefix-drift" as HeadroomFault }, "failed", "headroom_prefix_changed"],
      ["headroom-opencode-chat-passthrough", { headroomFault: "headroom-passthrough-inject" as HeadroomFault }, "failed", "headroom_passthrough_modified"],
      ["headroom-opencode-chat-compress", { fault: "reject-continuation" as Fault }, "failed", "provider_request_rejected"],
    ] as const, async ([id, opts, expectedOutcome, expectedCategory]) => {
      const { cases: [row] } = await rehearse([id], { ...opts, timeoutMs: 90_000 });
      assert.deepEqual([row?.outcome, row?.category], [expectedOutcome, expectedCategory], `${id} ${JSON.stringify(opts)} -> ${JSON.stringify(row)}`);
    });
    const looped = await rehearse(["headroom-opencode-chat-compress"], { fault: "loop", timeoutMs: 90_000 });
    assert.deepEqual([looped.cases[0]?.outcome, looped.cases[0]?.posts], ["failed", 5]);
    assert.equal(looped.fixture.requests.length, 5);
  });

  test("Headroom-ext tier passes both tracks green against real Headroom 0.47.0 and real /mcp without leaking content", async () => {
    await together(vendors, async (vendor) => {
      const specs = parseCommand(vendor, ["--tier", "headroom-ext"]).plan.cases;
      const run = await rehearse(specs.map(({ id }) => id), { vendor, timeoutMs: 90_000 });
      assert.equal(run.cases.length, 8);
      for (const [index, row] of run.cases.entries()) {
        const spec = specs[index]!;
        assert.deepEqual([row.outcome, row.category], ["passed", "none"], `${vendor}:${spec.id} ${JSON.stringify(row.headroom)}`);
        if (spec.task === "headroom-lossless") {
          assert.equal(row.posts, 3, spec.id);
          assert.deepEqual([row.headroom.systemInjected, row.headroom.mcpCheckPassed, row.headroom.ruleRan, row.headroom.degraded, row.headroom.markerAbsent, row.headroom.prefixPreserved], [true, true, true, false, true, true], spec.id);
          assert.equal(typeof row.headroom.inboundToolBytes, "number", spec.id);
          assert.equal(typeof row.headroom.outboundToolBytes, "number", spec.id);
        } else if (spec.task === "headroom-lossy") {
          assert.equal(row.posts, 3, spec.id);
          assert.deepEqual([row.headroom.systemInjected, row.headroom.mcpCheckPassed, row.headroom.compressed, row.headroom.surviveValueRetained, row.headroom.secretRemovedBeforeUpstream, row.headroom.markerAbsent, row.headroom.prefixPreserved], [true, true, true, true, true, true, true], spec.id);
          assert.ok(row.headroom.outboundToolBytes < row.headroom.inboundToolBytes, spec.id);
        } else if (spec.task === "headroom-restart") {
          assert.equal(row.posts, 4, spec.id);
          assert.deepEqual([row.headroom.systemInjected, row.headroom.mcpInjected, row.headroom.compressed, row.headroom.surviveValueRetained, row.headroom.secretRemovedBeforeUpstream, row.headroom.ccrMarkerObserved], [true, true, true, true, true, true], spec.id);
          assert.deepEqual([row.headroom.sidecarRestarted, row.headroom.pidChanged, row.headroom.turn1Retrieved, row.headroom.turn2Retrieved, row.headroom.retrievedExactOriginal, row.headroom.retrievedRecompressed, row.headroom.prefixPreserved], [true, true, false, true, true, false, true], spec.id);
        } else if (spec.task === "headroom-failopen") {
          assert.equal(row.posts, 3, spec.id);
          assert.deepEqual([row.headroom.systemInjected, row.headroom.mcpInjected, row.headroom.sidecarStoppedBeforeTurn1, row.headroom.sidecarRestoredBeforeTurn2, row.headroom.degradedMarked, row.headroom.turn1ForwardedUncompressed, row.headroom.markerAbsent, row.headroom.frozenHistoryCompressed, row.headroom.prefixPreserved], [true, true, true, true, true, true, true, false, true], spec.id);
          assert.equal(row.headroom.turn2ToolBytes, row.headroom.inboundToolBytes, spec.id);
        }
      }
      for (const raw of run.fixture.requests) {
        const serialized = JSON.stringify(raw.body);
        for (const match of serialized.matchAll(/(?:audit_code|error_code)=((?:HR|ERR)-[0-9A-F]{10})/g)) {
          assert.ok(!run.text.includes(match[1]!) && !run.said.includes(match[1]!));
        }
        const cont = /Reply with only the exact token (CONT-[0-9A-F]{10})\b/.exec(serialized)?.[1];
        if (cont) assert.ok(!run.text.includes(cont) && !run.said.includes(cont));
      }
    });
  });

  test("Headroom-ext tier distinguishes every new non-pass and failure verdict with real clients and fixture faults", async () => {
    await together([
      ["headroom-ext-claude-messages-lossless", { headroomFault: "headroom-inject-marker" as HeadroomFault }, "failed", "headroom_unexpected_marker"],
      ["headroom-ext-claude-messages-lossless", { headroomFault: "headroom-force-degraded" as HeadroomFault }, "failed", "headroom_rule_not_applied"],
      ["headroom-ext-claude-messages-lossless", { headroomFault: "headroom-prefix-drift" as HeadroomFault }, "failed", "headroom_prefix_changed"],
      ["headroom-ext-claude-messages-lossless", { fault: "no-tool" as Fault }, "headroom_unverified", "headroom_unverified"],
      ["headroom-ext-opencode-responses-lossy", { headroomFault: "headroom-no-compress" as HeadroomFault }, "failed", "headroom_compression_missing"],
      ["headroom-ext-opencode-responses-lossy", { headroomFault: "headroom-inject-marker" as HeadroomFault }, "failed", "headroom_unexpected_marker"],
      ["headroom-ext-opencode-responses-lossy", { fault: "headroom-wrong-answer" as Fault }, "model_wrong_answer", "model_wrong_answer"],
      ["headroom-ext-opencode-responses-lossy", { fault: "reject-continuation" as Fault }, "failed", "provider_request_rejected"],
      ["headroom-ext-claude-messages-restart", { fault: "headroom-early-retrieve" as Fault }, "headroom_unverified", "headroom_unverified"],
      ["headroom-ext-claude-messages-restart", { fault: "headroom-skip-retrieve" as Fault }, "headroom_unverified", "headroom_unverified"],
      ["headroom-ext-claude-messages-restart", { headroomFault: "headroom-lost-original" as HeadroomFault }, "failed", "headroom_retrieve_mismatch"],
      ["headroom-ext-claude-messages-restart", { fault: "headroom-wrong-answer" as Fault }, "model_wrong_answer", "model_wrong_answer"],
      ["headroom-ext-claude-messages-restart", { headroomFault: "headroom-prefix-drift" as HeadroomFault }, "failed", "headroom_prefix_changed"],
      ["headroom-ext-opencode-responses-failopen", { headroomFault: "headroom-no-compress" as HeadroomFault }, "failed", "headroom_degraded_missing"],
      ["headroom-ext-opencode-responses-failopen", { headroomFault: "headroom-compress-frozen" as HeadroomFault }, "failed", "headroom_frozen_history_compressed"],
    ] as const, async ([id, opts, expectedOutcome, expectedCategory]) => {
      const { cases: [row] } = await rehearse([id], { ...opts, timeoutMs: 90_000 });
      assert.deepEqual([row?.outcome, row?.category], [expectedOutcome, expectedCategory], `${id} ${JSON.stringify(opts)} -> ${JSON.stringify(row)}`);
    });
    const looped = await rehearse(["headroom-ext-opencode-responses-lossless"], { fault: "loop", timeoutMs: 90_000 });
    assert.deepEqual([looped.cases[0]?.outcome, looped.cases[0]?.posts], ["failed", 3]);
    assert.equal(looped.fixture.requests.length, 3);
  });

  test("Headroom rehearsal refuses cleanly when TING_HEADROOM_CACHE is missing", async (t) => {
    const home = tempDir();
    t.after(home.remove);
    const { code, output } = await launch("deepseek", ["--rehearse", "--tier", "headroom", "--log", join(home.path, "result.jsonl")], { TING_HEADROOM_CACHE: join(home.path, "missing") }, home.path).done;
    assert.equal(code, 2);
    assert.match(output, /Refused: Headroom 0\.47\.0 cache is missing/);
    assert.deepEqual(readdirSync(home.path), []);
  });

  test("a client that wants more requests than its case has is stopped before the provider gets them", async () => {
    const { cases, fixture } = await rehearse(READS, { fault: "loop" });
    for (const row of cases) {
      // Claude Code obeys its own limit of turns, so that its third request is not even made.
      const isClaude = row.client === "claude";
      assert.deepEqual([row.case, row.outcome, row.category, row.posts], [row.case, "failed", isClaude ? "tool_not_used" : "budget_exhausted", 2]);
      assert.equal(row.blocked > 0, !isClaude);
    }
    assert.equal(fixture.requests.length, 8);
  });

  test("no failure of a provider passes, whatever the client makes of it", { concurrency: true }, async (t) => {
    const expected: [name: string, fault: Fault, ids: string[], outcome: string, categories: string[]][] = [
      ["another answer", "wrong", SHORTS, "failed", ["marker_missing"]],
      ["the tool was never called", "no-tool", READS, "failed", ["tool_not_used"]],
      ["the answer breaks off after its text", "cut", SHORTS, "failed", ["provider_stream_incomplete"]],
      ["the answer ends for lack of tokens", "endless", SHORTS, "failed", ["answer_incomplete"]],
      ["an error of the provider", { status: 500 }, SHORTS, "failed", ["provider_server_error"]],
      ["too many requests", { status: 429 }, SHORTS, "failed", ["provider_rate_limited"]],
      ["an unknown model or path", { status: 404 }, SHORTS, "unsupported", ["provider_not_found"]],
    ];
    await Promise.all(expected.map(([name, fault, ids, outcome, categories]) => t.test(name, async () => {
      const { cases, fixture } = await rehearse(ids, { fault });
      assert.equal(cases.length, ids.length);
      for (const row of cases) {
        assert.equal(row.outcome, outcome, JSON.stringify(row));
        assert.ok(categories.includes(row.category), `${row.case}: ${row.category}`);
        assert.ok(row.posts <= row.maxPosts);
      }
      assert.equal(fixture.requests.length, cases.reduce((sum, { posts }) => sum + posts, 0));
    })));
  });

  test("a refused key ends the run, and the rest is reported as not run", async () => {
    const { cases, fixture, rows } = await rehearse(SHORTS, { fault: { status: 401 } });
    assert.deepEqual(cases.map(({ outcome, category, posts }) => [outcome, category, posts]), [["failed", "provider_auth_failed", 1], ...SHORTS.slice(1).map(() => ["not_run", "access_refused_before", 0])]);
    assert.equal(fixture.requests.length, 1);
    assert.deepEqual([rows.at(-1)!.failed, rows.at(-1)!.notRun, rows.at(-1)!.posts], [1, 3, 1]);
  });

  test("a provider that repeats the key cannot get it into the results", async () => {
    await together([["echo-error", "provider_request_rejected"], ["echo-answer", "provider_credential_echo"]] as const, async ([fault, category]) => {
      const { cases, text, said, credential } = await rehearse(SHORTS, { fault });
      assert.deepEqual(cases.map((row) => [row.outcome, row.category]), SHORTS.map(() => ["failed", category]));
      assert.ok(!text.includes(credential) && !said.includes(credential));
      assert.ok(!text.includes("welcome") && !text.includes("Your key"));
    });
  });
});

// Keep the real deadline and the global process/port assertions away from the
// concurrent client group. Run the process-wide snapshots only while idle.
test("a provider that never answers costs one request, and the client is ended", async () => {
  const { cases, fixture } = await rehearse(SHORTS, { fault: "hang", timeoutMs: 6_000 });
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
    assert.deepEqual([readdirSync(home.path), programs(), await unsettledListeners(before)], [["result.jsonl"], [], []]);
  }
});

test("a live run without a network fails as such, and does not turn to a fixture", { skip: Object.keys(networkInterfaces()).join() !== "lo" && "only where there is no network but loopback" }, async (t) => {
  await together(vendors, async (vendor) => {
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
  });
});

test("the clients neither get the environment of the operator nor read a configuration around them", async (t) => {
  const home = tempDir();
  t.after(home.remove);
  mkdirSync(join(home.path, ".claude"));
  const file = join(home.path, "result.jsonl");
  const env = { ...SECRETS, ANTHROPIC_API_KEY: "sk-ant-of-the-operator", ANTHROPIC_BASE_URL: "http://127.0.0.1:9", ANTHROPIC_MODEL: "of-the-operator", HTTPS_PROXY: "http://127.0.0.1:9", OPENCODE_CONFIG_CONTENT: '{"providers":{}}', XDG_CONFIG_HOME: home.path, TING_DATA_DIR: join(home.path, "data") };
  const selection = ["--tier", "basic"];
  const { code, output } = await launch("deepseek", ["--rehearse", ...selection, "--log", file], env, home.path).done;
  assertLauncherOutcomes(parseCommand("deepseek", selection).plan, rowsOf(file), code, output);
  assert.deepEqual(readdirSync(home.path).sort(), [".claude", "result.jsonl"]);
  assert.deepEqual(readdirSync(join(home.path, ".claude")), []);
});
