// Entry point of both live smoke tests. The first argument is the provider and comes from the launcher.
import { randomBytes } from "node:crypto";
import { closeSync, fstatSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { runCases, type RunCasesOptions, type Summary } from "./cases.ts";
import { assertClientsPresent, findClient, type Client } from "./clients.ts";
import { startFixture } from "./fixture.ts";
import { fixtureTransport, liveTransport } from "./gate.ts";
import { openJournal } from "./journal.ts";
import { describePlan, parseCommand, usage, UsageError, VENDORS, type ClientName, type Plan } from "./plan.ts";

/** 0: every case has passed. 1: at least one has not. 2: refused, and nothing was sent. */
export type ExitCode = 0 | 1 | 2;

export interface Surroundings {
  env: NodeJS.ProcessEnv;
  /** The launcher passes the selected key separately from the environment and arguments. */
  key: string | undefined;
  /** Only tests override the checkout for results. */
  repository?: string;
  say(text: string): void;
  /** Asks the operator, or returns null if there is nobody to ask. */
  ask: ((question: string) => Promise<string>) | null;
  signal: AbortSignal;
  /** Replaced in tests, which have to see that a refused run gets nowhere near a provider. */
  run?: (plan: Plan, options: RunCasesOptions) => Promise<Summary>;
}

const CI = ["CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "JENKINS_URL", "TEAMCITY_VERSION", "TF_BUILD"];
/** Each could weaken TLS or show the key. The launchers remove them. */
const HAZARDS = ["NODE_OPTIONS", "NODE_DEBUG", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_USE_ENV_PROXY", "NODE_V8_COVERAGE"];

function checkLiveEnvironment(env: NodeJS.ProcessEnv): void {
  if (CI.some((name) => env[name])) throw new UsageError("A live run is not possible in CI.");
  if (HAZARDS.some((name) => env[name])) throw new UsageError(`Unset ${HAZARDS.join(", ")} first, or use the launcher, which does that.`);
}

const selectedClients = (plan: Plan): Set<ClientName> => new Set(plan.cases.map(({ client }) => client));
const refusal = (error: UsageError): string => `Refused: ${error.message}\nNothing was sent.`;

/** Read-only launcher preflight. No key, version probes, fixture, or result file. */
function launchMode(argv: string[], env: NodeJS.ProcessEnv): "live" | "keyless" {
  const command = parseCommand(argv[0], argv.slice(1));
  if (command.kind !== "run" || command.rehearse) return "keyless";
  checkLiveEnvironment(env);
  assertClientsPresent(selectedClients(command.plan), env);
  return "live";
}

export async function main(argv: string[], { env, key, repository, say, ask, signal, run = runCases }: Surroundings): Promise<ExitCode> {
  let journal = null;
  let fixture = null;
  try {
    const command = parseCommand(argv[0], argv.slice(1));
    const { plan, rehearse } = command;
    if (command.kind === "help") {
      say(usage(command));
      return 0;
    }
    say(describePlan(plan, rehearse));
    if (command.kind === "plan") return 0;

    const { vendor } = plan;
    if (!rehearse) {
      checkLiveEnvironment(env);
      if (!key) throw new UsageError(`Set ${vendor.keyVariable} in the environment of this command.`);
      if (!vendor.isKey(key)) throw new UsageError(`${vendor.keyVariable} does not have the form of a key of ${vendor.label}.`);
    }
    const clients = new Map<ClientName, Client>();
    const names = selectedClients(plan);
    assertClientsPresent(names, env);
    for (const name of names) {
      const client = await findClient(name, env);
      clients.set(name, client);
      say(`Client:   ${name} ${client.version}${client.isTested ? "" : " (newer than the version that this test was written for)"}`);
    }
    if (!rehearse && !command.execute) {
      if (ask === null) throw new UsageError("Nobody can be asked here. Add --execute to agree to the plan.");
      const answer = await ask(`Send up to ${plan.maxPosts} paid requests to ${vendor.label}? Type "yes": `);
      if (answer.trim() !== "yes") throw new UsageError("Not confirmed.");
    }
    if (signal.aborted) throw new UsageError("Interrupted.");

    if (rehearse) fixture = await startFixture();
    const transport = fixture ? fixtureTransport(plan, fixture.origin, randomBytes(32).toString("hex")) : liveTransport(plan, key!);
    journal = openJournal(command.log, [transport.credential], { vendor: vendor.id, repository });
    say(`Results: ${journal.path}`);
    const summary = await run(plan, { transport, clients, journal, signal, say });
    if (summary.cache) {
      const { client_changed_prefix, client_cache_markers_missing, upstream_cache_miss, cache_unverified } = summary.cache;
      say(`Cache non-passes (separate from failures): ${client_changed_prefix} client changed prefix, ${client_cache_markers_missing} missing client markers, ${upstream_cache_miss} upstream miss, ${cache_unverified} unverified.`);
    }
    say(`${transport.mode === "live" ? "Live run" : "Rehearsal with a fixture, NOT a live result"}: ${summary.passed} passed, ${summary.failed} failed, ${summary.unsupported} unsupported, ${summary.notRun} not run, ${summary.posts} of at most ${plan.maxPosts} requests used${plan.maxInjections ? `; ${summary.injectedFailures ?? 0} of at most ${plan.maxInjections} local injected failures (not sent)` : ""}.`);
    return summary.passed === plan.cases.length ? 0 : 1;
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    say(refusal(error));
    return 2;
  } finally {
    try {
      journal?.close();
      await fixture?.close();
    } finally {
      if (journal) say(`Results: ${journal.path}`);
    }
  }
}

/** No real file or stdin is read for the key. Close this pipe before starting even a version probe. */
function readLauncherKey(): string | undefined {
  const descriptor = 3;
  if (!fstatSync(descriptor, { throwIfNoEntry: false })?.isFIFO()) return undefined;
  try {
    // Refuse direct invocation with an exported key even if a pipe was also supplied.
    if (Object.values(VENDORS).some(({ keyVariable }) => process.env[keyVariable] !== undefined)) return undefined;
    return readFileSync(descriptor, "utf8");
  } finally {
    closeSync(descriptor);
  }
}

if (import.meta.main) {
  process.umask(0o077);
  const stopped = new AbortController();
  let code: number | null = null;
  for (const [name, status] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
    process.on(name, () => {
      code ??= status;
      stopped.abort();
    });
  }
  const ask = async (question: string) => {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    // Ctrl+C at the question is an answer, too.
    prompt.on("SIGINT", () => process.kill(process.pid, "SIGINT"));
    try {
      return await prompt.question(question, { signal: stopped.signal });
    } catch {
      return "";
    } finally {
      prompt.close();
    }
  };
  try {
    const argv = process.argv.slice(2);
    if (argv[0] === "--launch-check") {
      console.log(launchMode(argv.slice(1), process.env));
    } else {
      const key = readLauncherKey();
      const result = await main(argv, { env: process.env, key, say: (text) => console.log(text), ask: process.stdin.isTTY && process.stdout.isTTY ? ask : null, signal: stopped.signal });
      process.exitCode = code ?? result;
    }
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(refusal(error));
      process.exitCode = 2;
    } else {
      // Without its message, which could contain anything.
      console.error(`The test itself failed (${error instanceof Error ? error.name : "unknown error"}).`);
      process.exitCode = 1;
    }
  }
  // Nothing should be left that keeps this process alive. If there is something, it must not.
  setTimeout(() => process.exit(), 5_000).unref();
}
