// Runs the cases one after the other and judges them by three witnesses: the client, the server, and what left the server.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { AttemptRecord } from "../../server/inference/telemetry.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { TOKEN_CLASSES } from "../../shared/usage-types.ts";
import { cacheCategory, cacheChecks, cachePrefix, type CacheCategory } from "./cache.ts";
import { NOTE, runClient, TOOL, workspaceOf, type Client, type Ran } from "./clients.ts";
import { Gate, type CaseGate, type Transport } from "./gate.ts";
import { ALIAS, startGateway, type Gateway } from "./gateway.ts";
import type { Journal } from "./journal.ts";
import { contractOf, type CaseSpec, type ClientName, type Json, type Plan } from "./plan.ts";
import type { ReasoningReplay } from "./reasoning.ts";
import { caseUsage, formatUsage, totalUsage, type UsageReport } from "./usage.ts";

/** What the server says about a failed attempt if the provider was the reason. Nothing that happens here can cause one of these. */
const PROVIDER = [
  "provider_auth_failed", "provider_canceled", "provider_credential_echo", "provider_error", "provider_invalid_response", "provider_not_found", "provider_overloaded", "provider_policy_refusal", "provider_quota_exhausted", "provider_rate_limited",
  "provider_redirect", "provider_request_rejected", "provider_request_too_large", "provider_response_too_large", "provider_server_error", "provider_stream_incomplete", "provider_timeout",
] as const;
/** These can also follow from the end of the client or of the case. */
const TRANSPORT = ["timeout", "connect_timeout", "connect_failed", "connection_failed", "dns_failed", "tls_failed"] as const;
type Category =
  | (typeof PROVIDER)[number] | (typeof TRANSPORT)[number] | "none" | "attempt_failed" | "answer_incomplete" | "budget_exhausted" | "request_blocked" | "client_timeout" | "client_failed" | "wrong_protocol" | "tool_not_used" | "tool_result_missing"
  | "reasoning_observation_failed" | "reasoning_not_replayed" | "marker_missing" | "harness_error" | "interrupted" | "access_refused_before" | CacheCategory;
const NON_PASSES = ["client_changed_prefix", "client_cache_markers_missing", "upstream_cache_miss", "cache_unverified"] as const;
type CacheNonPass = typeof NON_PASSES[number];
type Outcome = "passed" | "failed" | "unsupported" | "not_run" | CacheNonPass;

const nonPass = (category: Category | Outcome): category is CacheNonPass => NON_PASSES.some((name) => name === category);

/** Each has to be true. One that could not be judged is false. */
interface Checks {
  clientFinished: boolean;
  /** Null for a client that does not report its tools. The gate has checked them in every request of both clients. */
  clientConfined: boolean | null;
  protocol: boolean;
  answersComplete: boolean;
  requestCount: boolean;
  toolUsed: boolean;
  toolResultSent: boolean;
  /** Null when reasoning replay does not apply or could not be observed. */
  reasoningReplayed: boolean | null;
  marker: boolean;
}

interface CacheTallies {
  hit: number;
  upstream_cache_miss: number;
  cache_unverified: number;
  gateway_changed_prefix: number;
  client_changed_prefix: number;
  cache_observation_failed: number;
  client_cache_markers_missing: number;
}

const cacheTallies = (): CacheTallies => ({ hit: 0, upstream_cache_miss: 0, cache_unverified: 0, gateway_changed_prefix: 0, client_changed_prefix: 0, cache_observation_failed: 0, client_cache_markers_missing: 0 });

export interface Summary {
  passed: number;
  failed: number;
  unsupported: number;
  notRun: number;
  posts: number;
  cache?: Record<CacheNonPass, number>;
}

export interface RunCasesOptions {
  transport: Transport;
  clients: ReadonlyMap<ClientName, Client>;
  journal: Journal;
  signal: AbortSignal;
  say(line: string): void;
  caseTimeoutMs?: number;
}

const random = () => randomBytes(5).toString("hex").toUpperCase();
const needsReplay = ({ task, reasoning }: CaseSpec) => task === "read" && reasoning === "low";
const REPLAY_LABEL: Record<ReasoningReplay, string> = {
  verified: "reasoning replay verified",
  not_produced: "reasoning replay NOT verified (not produced)",
  not_replayed: "reasoning replay NOT verified (missing or altered history)",
  observation_failed: "reasoning replay NOT verified (observation failed)",
  not_observed: "reasoning replay NOT verified (tool turn not observed)",
  not_applicable: "reasoning replay not applicable",
};

/** Directories that still exist, for a process that ends in an unforeseen way. */
const directories = new Set<string>();
process.on("exit", () => directories.forEach((path) => rmSync(path, { recursive: true, force: true })));

export async function runCases(plan: Plan, options: RunCasesOptions): Promise<Summary> {
  const { transport, clients, journal, signal, say } = options;
  const gate = new Gate(plan, transport);
  const summary: Summary = { passed: 0, failed: 0, unsupported: 0, notRun: 0, posts: 0 };
  const replayTotals: Record<ReasoningReplay, number> = { verified: 0, not_produced: 0, not_replayed: 0, observation_failed: 0, not_observed: 0, not_applicable: 0 };
  const head = { mode: transport.mode, provider: plan.vendor.id };
  const byModel = new Map([...new Set(plan.cases.map(({ model }) => model))].map((model) => [model, [] as UsageReport[]]));
  const emptyNonPasses = () => ({ client_changed_prefix: 0, client_cache_markers_missing: 0, upstream_cache_miss: 0, cache_unverified: 0 });
  const cacheByModel = new Map([...new Set(plan.cases.filter(({ task }) => task === "cache").map(({ model }) => model))]
    .map((model) => [model, { passed: 0, failed: 0, unsupported: 0, not_run: 0, ...emptyNonPasses() }]));
  const cacheRequests = cacheTallies();
  if (cacheByModel.size) summary.cache = emptyNonPasses();
  journal.write({ type: "run", ...head, models: [...byModel.keys()], startedAt: new Date().toISOString(), node: process.versions.node, cases: plan.cases.map(({ id }) => id), maxPosts: plan.maxPosts });
  const uninstall = gate.install();
  try {
    let stop: Category | null = null;
    for (const spec of plan.cases) {
      const client = clients.get(spec.client)!;
      const reason = signal.aborted ? "interrupted" : stop;
      const { outcome, category, row, usage, reasoningReplay } = reason === null ? await runCase(plan, spec, gate, client, options) : {
        outcome: "not_run" as const, category: reason, row: { posts: 0, cache: null }, usage: caseUsage(plan.vendor.id, spec.model, 0, []),
        reasoningReplay: needsReplay(spec) ? "not_observed" as const : "not_applicable" as const,
      };
      byModel.get(spec.model)!.push(usage);
      replayTotals[reasoningReplay] += 1;
      const isClean = journal.write({ type: "case", ...head, model: spec.model, case: spec.id, client: client.name, clientVersion: client.version, clientTested: client.isTested, protocol: spec.protocol, outcome, category, maxPosts: spec.maxPosts, ...row, reasoningReplay, usage });
      if (spec.task === "cache") cacheByModel.get(spec.model)![isClean ? outcome : "failed"] += 1;
      if (!isClean) summary.failed += 1;
      else if (nonPass(outcome)) summary.cache![outcome] += 1;
      else summary[outcome === "not_run" ? "notRun" : outcome] += 1;
      say(`${transport.mode === "live" ? "LIVE   " : "FIXTURE"} ${spec.id} ${outcome}${category === "none" || category === outcome ? "" : ` (${category})`}: ${formatUsage(usage, transport.mode)}; ${REPLAY_LABEL[reasoningReplay]}`);
      if (spec.task === "cache" && row.cache) {
        say(`  Case cache read/input: ${formatHitRatio(row.cache.hitRatio)}`);
        for (const { request, usage: own, hitRatio, check } of row.cache.requests as CacheRequest[]) {
          if (check) {
            cacheRequests[check.upstream] += 1;
            if (check.prefix !== "preserved") cacheRequests[check.prefix] += 1;
            if (check.clientMarkers === false) cacheRequests.client_cache_markers_missing += 1;
          }
          say(`  Request ${request}: ${formatUsage(own, transport.mode)}; cache read/input ${formatHitRatio(hitRatio)}${check ? `; ${check.prefix}, ${check.upstream}, read/previous input ${formatHitRatio(check.previousInputHitRatio)}${check.clientMarkers === false ? ", missing client cache markers" : ""}` : ""}`);
        }
      }
      // The next case would only be refused as well.
      if (category === "provider_auth_failed" || category === "provider_quota_exhausted") stop = "access_refused_before";
    }
  } finally {
    uninstall();
    summary.posts = gate.posts;
    const models = [...byModel].map(([model, reports]) => ({ model, usage: totalUsage(plan.vendor.id, reports) }));
    for (const row of models) {
      journal.write({ type: "model", ...head, ...row, ...(cacheByModel.has(row.model) ? { cache: cacheByModel.get(row.model) } : {}) });
      say(`Model total ${row.model}: ${formatUsage(row.usage, transport.mode)}`);
    }
    const usage = totalUsage(plan.vendor.id, models.map((row) => row.usage));
    journal.write({ type: "summary", ...head, ...summary, maxPosts: plan.maxPosts, usage, reasoningReplay: replayTotals, ...(cacheByModel.size ? { cacheRequests } : {}) });
    say(`Run total: ${formatUsage(usage, transport.mode)}`);
    if (cacheByModel.size) {
      say("Cache cases by model (hit | failed | client changed | markers missing | upstream miss | unverified | unsupported | not run):");
      for (const [model, row] of cacheByModel) {
        say(`  ${model}: ${[row.passed, row.failed, row.client_changed_prefix, row.client_cache_markers_missing, row.upstream_cache_miss, row.cache_unverified, row.unsupported, row.not_run].join(" | ")}`);
      }
    }
    say(`Reasoning replay: ${replayTotals.verified} verified; NOT verified: ${replayTotals.not_produced} not produced, ${replayTotals.not_replayed} missing or altered history, ${replayTotals.observation_failed} observation failed, ${replayTotals.not_observed} tool turn not observed; ${replayTotals.not_applicable} not applicable.`);
  }
  return summary;
}

interface CacheRequest {
  request: number;
  usage: UsageReport;
  hitRatio: number | null;
  check: ReturnType<typeof cacheChecks>[number] | null;
}

function hitRatio({ tokens: { input, cacheRead } }: UsageReport): number | null {
  return input.known && !input.unknownRequests && cacheRead.known !== null && !cacheRead.unknownRequests ? cacheRead.known / input.known : null;
}

const formatHitRatio = (ratio: number | null) => ratio === null ? "unknown" : `${(ratio * 100).toFixed(2)}%`;

async function runCase(plan: Plan, spec: CaseSpec, gate: Gate, client: Client, { transport, signal, caseTimeoutMs = 240_000 }: RunCasesOptions): Promise<{ outcome: Outcome; category: Category; row: Json; usage: UsageReport; reasoningReplay: ReasoningReplay }> {
  const root = mkdtempSync(join(tmpdir(), "ting-live-smoke-"));
  directories.add(root);
  const [state, home] = [join(root, "state"), join(root, "home")];
  for (const path of [state, home]) mkdirSync(path);
  // The answer is nowhere in the prompt as it has to be given, so that no repetition of the prompt can pass for it.
  const [left, right] = [random(), random()];
  const marker = `${left}-${right}`;
  const isRead = spec.task === "read";
  const lowRead = needsReplay(spec);
  const isCache = spec.task === "cache";
  const expectedPrefix = isCache ? cachePrefix(randomBytes(12).toString("hex")) : "";
  const parts = `RIGHT: ${right}\nLEFT: ${left}\n`;
  const next = isCache ? { name: `next-${random()}.txt`, text: parts } : undefined;
  const nextPath = next ? join(workspaceOf(home), next.name) : null;
  const note = nextPath ? `NEXT: ${nextPath}\n` : isRead ? lowRead ? parts : `${marker}\n` : null;
  const useRead = `Use the ${TOOL[spec.client]} tool once to read the file ${join(workspaceOf(home), NOTE)}. `;
  const joinParts = "Take the value labelled LEFT and then the value labelled RIGHT, preserving every character. Join them with one hyphen and reply with only that result.";
  const prompt = isCache ? `${expectedPrefix}Ignore the synthetic text above. ${useRead}Wait for its result: it contains a NEXT path. Call the same tool once to read only that path. After the second result, ${joinParts}` : isRead
    ? useRead + (lowRead ? joinParts : "Then reply with only the token that the file contains.")
    : `Join these two parts with a hyphen and reply with only the result: "${left}" and "${right}"`;
  const hasResult = (value: unknown): boolean => {
    const text = JSON.stringify(value ?? null);
    return lowRead || isCache ? text.includes(`LEFT: ${left}`) && text.includes(`RIGHT: ${right}`) : text.includes(marker);
  };
  const leakedResult = (value: unknown): boolean => {
    const text = JSON.stringify(value);
    return lowRead || isCache ? text.includes(left) || text.includes(right) : text.includes(marker);
  };

  // Whatever goes wrong first ends the client, before it can repeat anything.
  const over = new AbortController();
  const begun = performance.now();
  let gateway: Gateway | null = null;
  let entry: CaseGate | null = null;
  let ran: Ran | null = null;
  let isBroken = false;
  /** The attempt that failed before anything else did. */
  let first: AttemptRecord | null = null;
  const onAttempt = (record: AttemptRecord) => {
    if (record.outcome === "completed") return;
    if (!over.signal.aborted) first = record;
    over.abort();
  };
  try {
    gateway = await startGateway(plan, spec, transport, state, onAttempt);
    entry = gate.open(spec, () => over.abort(), gateway.markSent);
    ran = await runClient({ client, spec, contract: contractOf(plan.vendor, spec), gateway, directory: home, prompt, note, ...(next ? { next } : {}), timeoutMs: caseTimeoutMs, signal: AbortSignal.any([signal, over.signal]) });
  } catch {
    // The error could name anything, so only the fact is recorded.
    isBroken = true;
  } finally {
    entry?.close();
    // Ends the connections to the provider as well, and waits for the records.
    if (gateway) await Promise.race([gateway.stop().catch(() => void (isBroken = true)), delay(20_000, undefined, { ref: false })]);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    directories.delete(root);
  }

  const latencyMs = Math.round(performance.now() - begun);
  const { requests = [], attempts = [] } = gateway ?? {};
  const { posts = 0, refused = [], bodies = [] } = entry ?? {};
  const seen = ran?.events ? READERS[spec.client](ran.events, spec, client) : null;
  const call = seen?.calls.length === 1 ? seen.calls[0]! : null;
  const [firstRead, secondRead] = seen?.calls ?? [];
  const pointsToNext = (value: unknown) => nextPath !== null && JSON.stringify(value ?? null).includes(`NEXT: ${nextPath}`);
  const chainSent = isCache && firstRead && secondRead && bodies.length === 3 &&
    !JSON.stringify(bodies[0]).includes(nextPath!) && !bodies.slice(0, 2).some(leakedResult) &&
    returnsResult(spec.protocol, bodies[1]!, firstRead, pointsToNext) && returnsResult(spec.protocol, bodies[2]!, secondRead, hasResult);
  const reasoningReplay = entry?.reasoningReplay(call?.id ?? null) ?? (lowRead ? "not_observed" : "not_applicable");
  const checks: Checks = {
    clientFinished: ran?.end === "exit" && ran.status === 0 && seen?.finished === true,
    clientConfined: seen ? seen.confined : false,
    protocol: requests.length > 0 && requests.every(({ protocol, stream, alias, route }) => protocol === spec.protocol && stream && alias === ALIAS && route?.kind === "model") && attempts.every(({ format }) => format === spec.protocol),
    answersComplete: attempts.length > 0 && attempts.every(({ outcome, contacted }) => outcome === "completed" && contacted) && requests.every(({ outcome }) => outcome === "completed"),
    requestCount: refused.length === 0 && [posts, requests.length, attempts.length].every((count) => count === spec.maxPosts),
    toolUsed: isCache ? seen?.calls.length === 2 && seen.calls.every(({ name, succeeded }) => name === TOOL[spec.client] && succeeded) && pointsToNext(firstRead?.output) && hasResult(secondRead?.output) :
      isRead ? call !== null && call.name === TOOL[spec.client] && call.succeeded && hasResult(call.output) : seen?.calls.length === 0,
    toolResultSent: isCache ? !!chainSent : isRead ? call !== null && bodies.length === 2 && !leakedResult(bodies[0]) && returnsResult(spec.protocol, bodies[1]!, call, hasResult) : bodies.length === 1 && !leakedResult(bodies[0]),
    reasoningReplayed: reasoningReplay === "verified" ? true : reasoningReplay === "not_replayed" ? false : null,
    // The file of a low-effort case has the two values apart and in the other order, so only the model can have joined them.
    marker: seen?.text.includes(marker) === true,
  };
  const usage = caseUsage(plan.vendor.id, spec.model, posts, attempts, gateway?.sentAtByTrace, entry?.reportedCosts);
  const requestsUsage = isCache ? Array.from({ length: posts }, (_, index) => {
    const trace = gateway?.admittedTraces[index];
    const at = trace ? gateway?.sentAtByTrace.get(trace) : undefined;
    return caseUsage(plan.vendor.id, spec.model, 1, attempts, trace && at !== undefined ? new Map([[trace, at]]) : undefined, [entry?.reportedCosts[index] ?? null]);
  }) : [];
  const cacheWitness = isCache ? cacheChecks(spec.protocol, plan.vendor.id === "openrouter" && spec.protocol === "anthropic-messages", expectedPrefix,
    gateway?.inbound ?? [], bodies, requestsUsage.map(({ tokens }) => ({ input: tokens.input.known, cacheRead: tokens.cacheRead.known }))) : [];
  const cache = isCache ? {
    hitRatio: hitRatio(usage), checks: cacheWitness,
    requests: requestsUsage.map((usage, index): CacheRequest => ({ request: index + 1, usage, hitRatio: hitRatio(usage), check: cacheWitness[index - 1] ?? null })),
  } : null;
  const baseCategory = isBroken ? "harness_error" : signal.aborted ? "interrupted" : judge(checks, attempts, refused, ran, first, reasoningReplay);
  const category = baseCategory === "none" && isCache ? cacheCategory(cacheWitness) : baseCategory;
  const outcome: Outcome = category === "none" ? "passed" : category === "provider_not_found" ? "unsupported" : nonPass(category) ? category : "failed";
  return {
    outcome, category, reasoningReplay, usage,
    row: { posts, blocked: refused.length, blockedFor: [...new Set(refused)], latencyMs, clientOutsideAttempts: ran?.outside ?? null, clientLeftovers: ran?.leftovers ?? null, checks, answers: attempts.slice(0, spec.maxPosts).map((attempt) => describe(attempt, spec.model)), ...(cache ? { cache } : {}) },
  };
}

/** The first cause, not its consequences: the end of a case cancels whatever still runs. */
function judge(checks: Checks, attempts: readonly AttemptRecord[], refused: readonly string[], ran: Ran | null, first: AttemptRecord | null, reasoningReplay: ReasoningReplay): Category {
  const codeOf = (known: readonly Category[], attempt: AttemptRecord | null | undefined) => known.find((code) => code === attempt?.failure?.code);
  if (attempts.some(({ outcome }) => outcome === "incomplete")) return "answer_incomplete";
  const reported = attempts.map((attempt) => codeOf(PROVIDER, attempt)).find((code) => code !== undefined);
  if (reported) return reported;
  // A failed attempt ends the client at once, so it did not fail before the time was over.
  if (ran?.end === "timeout") return "client_timeout";
  const transport = codeOf(TRANSPORT, first);
  if (transport) return transport;
  if (refused.length > 0) return refused.every((reason) => reason === "case_budget" || reason === "run_budget") ? "budget_exhausted" : "request_blocked";
  if (first) return "attempt_failed";
  if (!checks.protocol && attempts.length > 0) return "wrong_protocol";
  if (!checks.toolUsed) return "tool_not_used";
  if (!checks.toolResultSent) return "tool_result_missing";
  if (reasoningReplay === "observation_failed" || reasoningReplay === "not_observed") return "reasoning_observation_failed";
  if (reasoningReplay === "not_replayed") return "reasoning_not_replayed";
  if (!checks.marker) return "marker_missing";
  return Object.values(checks).includes(false) ? "client_failed" : "none";
}

/** Numbers and fixed words only. The provider chooses the name of its model freely, so only the comparison is kept. */
function describe({ outcome, usage, readyMs, durationMs, reportedModel }: AttemptRecord, model: string): Json {
  return {
    outcome, readyMs: readyMs === null ? null : Math.round(readyMs), durationMs: Math.round(durationMs), modelAsRequested: reportedModel === null ? null : reportedModel === model,
    usage: usage === null ? null : { state: usage.state, ...Object.fromEntries(TOKEN_CLASSES.map((name) => [name, usage[name]])) },
  };
}

// --- What the clients say ---

interface Call {
  id: string;
  name: string;
  succeeded: boolean;
  output: string;
}
interface Seen {
  finished: boolean;
  /** Whether it has only the tools that it was given, if the client reports that. */
  confined: boolean | null;
  /** The last text of the assistant. */
  text: string;
  calls: Call[];
}

const READERS: Record<ClientName, (events: Json[], spec: CaseSpec, client: Client) => Seen> = {
  claude(events, spec, client) {
    const blocks = (type: string): Json[] => events.filter((event) => event.type === type).flatMap(({ message }) => (Array.isArray(message?.content) ? (message.content as Json[]) : []));
    const [init, ...more] = events.filter(({ type, subtype }) => type === "system" && subtype === "init");
    const results = events.filter(({ type }) => type === "result");
    const returned = new Map(blocks("user").filter(({ type }) => type === "tool_result").map((block) => [block.tool_use_id as string, block]));
    return {
      finished: results.length === 1 && results[0]!.subtype === "success" && results[0]!.is_error === false && results[0]!.stop_reason === "end_turn",
      confined: more.length === 0 && init?.model === ALIAS && init.claude_code_version === client.version && isDeepStrictEqual([init.tools, init.mcp_servers], [spec.task === "short" ? [] : [TOOL.claude], []]),
      text: String(blocks("assistant").filter(({ type }) => type === "text").at(-1)?.text ?? ""),
      calls: blocks("assistant").filter(({ type }) => type === "tool_use").map(({ id, name }) => {
        const result = returned.get(id as string);
        return { id: String(id), name: String(name), succeeded: result !== undefined && result.is_error !== true, output: JSON.stringify(result?.content ?? null) };
      }),
    };
  },
  opencode(events) {
    const parts = (type: string): Json[] => events.filter((event) => event.type === type).map(({ part }) => (part ?? {}) as Json);
    return {
      finished: events.every(({ type }) => type !== "error") && parts("step_finish").at(-1)?.reason === "stop",
      confined: null,
      text: String(parts("text").at(-1)?.text ?? ""),
      calls: parts("tool_use").map(({ id, tool, state }) => ({ id: String(id), name: String(tool), succeeded: state?.status === "completed", output: String(state?.output ?? "") })),
    };
  },
};

/** The second request has the call as one of the assistant, and right after it the result in the role for results. */
function returnsResult(protocol: Protocol, body: Json, { id, name }: Call, holds: (value: unknown) => boolean): boolean {
  const list = (body.messages ?? body.input) as Json[];
  const contentOf = (entry: Json | undefined, role: string): Json[] => (entry?.role === role && Array.isArray(entry.content) ? (entry.content as Json[]) : []);
  switch (protocol) {
    case "openai-chat":
      return list.some((entry, at) => entry.role === "assistant" && (entry.tool_calls as Json[] | undefined)?.some((own) => own.id === id && own.function?.name === name) === true && list[at + 1]?.role === "tool" && list[at + 1]!.tool_call_id === id && holds(list[at + 1]!.content));
    case "openai-responses":
      return list.some((entry, at) => entry.type === "function_call" && entry.call_id === id && entry.name === name && list[at + 1]?.type === "function_call_output" && list[at + 1]!.call_id === id && holds(list[at + 1]!.output));
    case "anthropic-messages":
      return list.some((entry, at) => contentOf(entry, "assistant").some((own) => own.type === "tool_use" && own.id === id && own.name === name) && contentOf(list[at + 1], "user").some((own) => own.type === "tool_result" && own.tool_use_id === id && own.is_error !== true && holds(own.content)));
  }
}
