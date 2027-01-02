// Entry point of both live smoke tests. The first argument is the provider and comes from the launcher.
import { randomBytes } from "node:crypto";
import { closeSync, fstatSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { runCases, type RunCasesOptions, type Summary } from "./cases.ts";
import { assertClientsPresent, findClient, type Client } from "./clients.ts";
import { startFixture } from "./fixture.ts";
import { fixtureTransport, liveTransport } from "./gate.ts";
import { prepareHeadroomCache, type PrepareHeadroomOptions } from "./headroom-cache.ts";
import { openJournal } from "./journal.ts";
import { describePlan, isHeadroom, parseCommand, usage, UsageError, VENDORS, type ClientName, type Plan, type Vendor } from "./plan.ts";

/** 0: all cases passed or had non-blocking outcomes. 1: another non-pass. 2: refused without sending. */
export type ExitCode = 0 | 1 | 2;

export interface Surroundings {
  env: NodeJS.ProcessEnv;
  /** The launcher passes the selected key separately from the environment and arguments. */
  key: string | undefined;
  /** Only tests override the checkout for results. */
  repository?: string;
  say(text: string): void;
  terminal: boolean;
  /** Launcher-only controls, neither of which applies to help, plans, or rehearsals. */
  keyFromEnvironment?: boolean;
  promptKey?: (vendor: Vendor["id"]) => Promise<string>;
  signal: AbortSignal;
  /** Replaced in tests, which have to see that a refused run gets nowhere near a provider. */
  run?: (plan: Plan, options: RunCasesOptions) => Promise<Summary>;
  /** Replaced in unit tests so guard checks never inspect or install real Headroom. */
  prepareHeadroom?: (options: PrepareHeadroomOptions) => Promise<string>;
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

function requireTerminal(terminal: boolean, execute: boolean): void {
  if (!terminal && !execute) throw new UsageError("A live run requires a terminal unless --execute is given.");
}

/** Read-only launcher preflight. No key, version probes, fixture, or result file. */
function launchMode(argv: string[], env: NodeJS.ProcessEnv, terminal: boolean): "live" | "keyless" {
  const command = parseCommand(argv[0], argv.slice(1));
  if (command.kind !== "run" || command.rehearse) return "keyless";
  checkLiveEnvironment(env);
  assertClientsPresent(selectedClients(command.plan), env);
  requireTerminal(terminal, command.execute);
  return "live";
}

export async function main(argv: string[], { env, key, repository, say, terminal, keyFromEnvironment, promptKey, signal, run = runCases, prepareHeadroom = prepareHeadroomCache }: Surroundings): Promise<ExitCode> {
  let journal = null;
  let fixture = null;
  try {
    const command = parseCommand(argv[0], argv.slice(1));
    const { plan, rehearse } = command;
    if (command.kind === "help") {
      say(usage(command));
      return 0;
    }
    say(describePlan(plan, rehearse, env));
    if (command.kind === "plan") return 0;

    const { vendor } = plan;
    if (!rehearse) {
      checkLiveEnvironment(env);
      requireTerminal(terminal, command.execute);
      if (signal.aborted) throw new UsageError("Interrupted.");
      if (keyFromEnvironment) say(`Using ${vendor.keyVariable} from the environment.`);
      else if (promptKey) {
        key = await promptKey(vendor.id);
        if (signal.aborted) throw new UsageError("Interrupted.");
        if (!key) throw new UsageError("No key entered.");
      }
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
    if (signal.aborted) throw new UsageError("Interrupted.");

    const headroomCache = plan.cases.some(isHeadroom)
      ? await prepareHeadroom({ env, rehearse, repository, signal, say })
      : null;
    if (signal.aborted) throw new UsageError("Interrupted.");

    if (rehearse) fixture = await startFixture();
    const transport = fixture ? fixtureTransport(plan, fixture.origin, randomBytes(32).toString("hex")) : liveTransport(plan, key!);
    journal = openJournal(command.log, [transport.credential], { vendor: vendor.id, repository });
    say(`Results: ${journal.path}`);
    const summary = await run(plan, { transport, clients, journal, signal, say, headroomCache });
    if (summary.cache) {
      const { client_changed_prefix, client_cache_markers_missing, upstream_cache_miss, cache_unverified } = summary.cache;
      say(`Cache non-passes (separate from failures): ${client_changed_prefix} client changed prefix, ${client_cache_markers_missing} missing client markers, ${upstream_cache_miss} upstream miss, ${cache_unverified} unverified.`);
    }
    if (summary.headroom) {
      say(`Headroom non-passes (separate from failures): ${summary.headroom.headroom_unverified} unverified.`);
    }
    const nonBlocking = summary.nonBlocking ?? { model_wrong_answer: 0, known_client_limitation: 0 };
    say(`${transport.mode === "live" ? "Live run" : "Rehearsal with a fixture, NOT a live result"}: ${summary.passed} passed, ${summary.failed} failed, ${summary.unsupported} unsupported, ${summary.notRun} not run, ${summary.posts} of at most ${plan.maxPosts} requests used${plan.maxInjections ? `; ${summary.injectedFailures ?? 0} of at most ${plan.maxInjections} local injected failures (not sent)` : ""}. Non-blocking (not passed): ${nonBlocking.model_wrong_answer} model wrong answer, ${nonBlocking.known_client_limitation} known client limitation.`);
    return summary.passed + nonBlocking.model_wrong_answer + nonBlocking.known_client_limitation === plan.cases.length ? 0 : 1;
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

/** Only the launcher's pipe may carry an environment key. Close it before key entry or client probes. */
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

async function readTerminalKey(vendor: Vendor["id"], signal: AbortSignal): Promise<string> {
  // Let the terminal driver echo the key and deliver Ctrl+C. Keep Node out of raw mode.
  const input = createInterface({ input: process.stdin, output: process.stderr, terminal: false });
  const closed = new AbortController();
  input.once("close", () => closed.abort());
  try {
    return await input.question(`input ${vendor} key: `, { signal: AbortSignal.any([signal, closed.signal]) });
  } catch {
    if (signal.aborted) process.stderr.write("\n");
    return "";
  } finally {
    input.close();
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
  try {
    const argv = process.argv.slice(2);
    if (argv[0] === "--launch-check") {
      // Stdout is captured by the launcher, which knows whether its own stdout is a terminal.
      console.log(launchMode(argv.slice(2), process.env, argv[1] === "terminal"));
    } else {
      const key = readLauncherKey();
      const launched = argv[0] === "--launch-key";
      const terminal = !!(process.stdin.isTTY && process.stdout.isTTY);
      const result = await main(launched ? argv.slice(2) : argv, {
        env: process.env, key, terminal, say: (text) => console.log(text), signal: stopped.signal,
        keyFromEnvironment: launched && argv[1] === "environment",
        ...(launched && argv[1] === "terminal" && terminal && process.stderr.isTTY ? { promptKey: (vendor: Vendor["id"]) => readTerminalKey(vendor, stopped.signal) } : {}),
      });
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
