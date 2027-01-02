// Runs the cases one after the other and judges them by three witnesses: the client, the server, and what left the server.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AttemptRecord } from "../../server/inference/telemetry.ts";
import { Egress } from "../../server/egress.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { TOKEN_CLASSES } from "../../shared/usage-types.ts";
import { cacheCategory, cacheChecks, cachePrefix, type CacheCategory } from "./cache.ts";
import { NOTE, runClient, TOOL, workspaceOf, type Client, type Ran } from "./clients.ts";
import { witnessCrossDrops } from "./combo-witness.ts";
import { Gate, type CaseGate, type Transport } from "./gate.ts";
import { ALIAS, startGateway, type Gateway } from "./gateway.ts";
import {
  buildHeadroomLog,
  HEADROOM_ALLOWED_TOOLS,
  HEADROOM_LOG_COMMAND,
  HEADROOM_LOG_FILE,
  HEADROOM_MCP_SERVER,
  HEADROOM_SHELL_TOOL,
  HEADROOM_SURVIVE_REQ_ID,
  HEADROOM_TARGET_REQ_ID,
  inspectHeadroomCompress,
  inspectHeadroomFailopen,
  inspectHeadroomLossless,
  inspectHeadroomLossy,
  inspectHeadroomPassthrough,
  inspectHeadroomRestart,
  judgeHeadroomCompress,
  judgeHeadroomFailopen,
  judgeHeadroomLossless,
  judgeHeadroomLossy,
  judgeHeadroomPassthrough,
  judgeHeadroomRestart,
  type HeadroomFailureCategory,
  type HeadroomFault,
  type HeadroomNonPass,
  type HeadroomReport,
} from "./headroom.ts";
import { HEADROOM_VERSION } from "./headroom-cache.ts";
import type { Journal } from "./journal.ts";
import { chained, contractOf, isHeadroom, isHeadroomToolTask, needsReplay, upstreamOf, UsageError, type CaseSpec, type ClientName, type Json, type Plan } from "./plan.ts";
import { diagnoseAnswer, matchesToolValues, newRoute, type AnswerDiagnosis } from "./puzzle.ts";
import { assessReplay, missingReasoning, type ReasoningReplay, type ReasoningShape } from "./reasoning.ts";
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
  | "reasoning_observation_failed" | "reasoning_not_replayed" | "reasoning_gateway_changed" | "marker_missing" | "harness_error" | "interrupted" | "access_refused_before" | CacheCategory
  | "model_wrong_file" | NonBlocking | "reasoning_unverified" | "opaque_unverified" | "opaque_observation_failed" | "opaque_isolation_failed" | "opaque_recovery_failed" | "failover_route_changed"
  | HeadroomFailureCategory | HeadroomNonPass;
const NON_PASSES = ["client_changed_prefix", "client_cache_markers_missing", "upstream_cache_miss", "cache_unverified"] as const;
type CacheNonPass = typeof NON_PASSES[number];
type BacklogNonPass = "reasoning_unverified" | "opaque_unverified";
const NON_BLOCKING = ["model_wrong_answer", "known_client_limitation"] as const;
type NonBlocking = typeof NON_BLOCKING[number];
type Outcome = "passed" | "failed" | "unsupported" | "not_run" | CacheNonPass | BacklogNonPass | HeadroomNonPass | NonBlocking;

const isNonBlocking = (outcome: Outcome | Category): outcome is NonBlocking => NON_BLOCKING.some((name) => name === outcome);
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
  injectedFailures?: number;
  nonBlocking?: Record<NonBlocking, number>;
  backlogUnverified?: Record<BacklogNonPass, number>;
  headroom?: Record<HeadroomNonPass, number>;
  cache?: Record<CacheNonPass, number>;
}

export interface RunCasesOptions {
  transport: Transport;
  clients: ReadonlyMap<ClientName, Client>;
  journal: Journal;
  signal: AbortSignal;
  say(line: string): void;
  caseTimeoutMs?: number;
  headroomCache?: string | null;
  /** Strictly fixture-only fault injection; refused whenever transport.mode !== "fixture". */
  headroomFault?: HeadroomFault | null;
}

const random = () => randomBytes(5).toString("hex").toUpperCase();
const hasRoutePuzzle = ({ task }: CaseSpec) => task === "reasoning" || task === "failover";
const formatShape = (shape: ReasoningShape | null) => shape === null ? "shape unknown" : `${shape.blocks} blocks, ${shape.withText} with text, ${shape.withSignature} with signature/data`;
const matchLabel = (matches: boolean) => matches ? "match" : "no match";
const formatAnswer = ({ format, exactWithExtras, matches }: AnswerDiagnosis) =>
  `Routed answer: ${format}; order ${matchLabel(matches.order)}, balance ${matchLabel(matches.balance)}, LEFT ${matchLabel(matches.left)}, RIGHT ${matchLabel(matches.right)}; exact answer with extras: ${exactWithExtras ? "yes" : "no"}.`;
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
  const summary: Summary = { passed: 0, failed: 0, unsupported: 0, notRun: 0, posts: 0, nonBlocking: { model_wrong_answer: 0, known_client_limitation: 0 } };
  const replayTotals: Record<ReasoningReplay, number> = { verified: 0, not_produced: 0, not_replayed: 0, observation_failed: 0, not_observed: 0, not_applicable: 0 };
  const head = { mode: transport.mode, provider: plan.vendor.id };
  const byModel = new Map([...new Set(plan.cases.flatMap(({ model, backupModel }) => backupModel ? [model, backupModel] : [model]))].map((model) => [model, [] as UsageReport[]]));
  if (plan.cases.some(({ task }) => task === "reasoning" || task === "failover")) summary.backlogUnverified = { reasoning_unverified: 0, opaque_unverified: 0 };
  if (plan.cases.some(isHeadroom)) summary.headroom = { headroom_unverified: 0 };
  const emptyNonPasses = () => ({ client_changed_prefix: 0, client_cache_markers_missing: 0, upstream_cache_miss: 0, cache_unverified: 0 });
  const cacheByModel = new Map([...new Set(plan.cases.filter(({ task }) => task === "cache").map(({ model }) => model))]
    .map((model) => [model, { passed: 0, failed: 0, unsupported: 0, not_run: 0, ...emptyNonPasses() }]));
  const cacheRequests = cacheTallies();
  if (cacheByModel.size) summary.cache = emptyNonPasses();
  journal.write({ type: "run", ...head, models: [...byModel.keys()], startedAt: new Date().toISOString(), node: process.versions.node, cases: plan.cases.map(({ id }) => id), maxPosts: plan.maxPosts, maxInjections: plan.maxInjections });
  const uninstall = gate.install();
  try {
    let stop: Category | null = null;
    for (const spec of plan.cases) {
      const client = clients.get(spec.client)!;
      const reason = signal.aborted ? "interrupted" : stop;
      const { outcome, category, row, usage, reasoningReplay, modelUsage } = reason === null ? await runCase(plan, spec, gate, client, options) : {
        outcome: "not_run" as const, category: reason, row: { posts: 0, cache: null, cross: null, failover: null, headroom: null, injectedFailures: 0, reasoningObservation: null, routedAnswer: null, reasoningBoundary: null }, usage: caseUsage(plan.vendor.id, spec.model, 0, []),
        reasoningReplay: needsReplay(spec) ? "not_observed" as const : "not_applicable" as const, modelUsage: [] as [string, UsageReport][],
      };
      for (const [model, report] of modelUsage) byModel.get(model)!.push(report);
      replayTotals[reasoningReplay] += 1;
      const isClean = journal.write({ type: "case", ...head, model: spec.model, case: spec.id, client: client.name, clientVersion: client.version, clientTested: client.isTested, protocol: spec.protocol, outcome, category, maxPosts: spec.maxPosts, ...row, reasoningReplay, usage });
      if (spec.task === "cache" && !isNonBlocking(outcome) && outcome !== "reasoning_unverified" && outcome !== "opaque_unverified" && outcome !== "headroom_unverified") cacheByModel.get(spec.model)![isClean ? outcome : "failed"] += 1;
      if (!isClean) summary.failed += 1;
      else if (isNonBlocking(outcome)) summary.nonBlocking![outcome] += 1;
      else if (nonPass(outcome)) summary.cache![outcome] += 1;
      else if (outcome === "reasoning_unverified" || outcome === "opaque_unverified") summary.backlogUnverified![outcome] += 1;
      else if (outcome === "headroom_unverified") summary.headroom![outcome] += 1;
      else summary[outcome === "not_run" ? "notRun" : outcome] += 1;
      const boundary = row.reasoningBoundary ? `; continuation boundary ${row.reasoningBoundary}` : "";
      const opaque = row.failover ? `; opaque ${row.failover.opaque.outcome}` : "";
      say(`${transport.mode === "live" ? "LIVE   " : "FIXTURE"} ${spec.id} ${outcome}${category === "none" || category === outcome ? "" : ` (${category})`}: ${formatUsage(usage, transport.mode)}; ${REPLAY_LABEL[reasoningReplay]}${boundary}${opaque}`);
      if (row.routedAnswer) say(`  ${formatAnswer(row.routedAnswer)}`);
      if (row.reasoningObservation) {
        const { issue, shape } = row.reasoningObservation;
        say(`  Tool-turn reasoning: ${formatShape(shape)}${issue ? `; ${issue}` : ""}.`);
      }
      if (row.cross) say(`  Translation: ${row.cross.upstreamProtocol}; dropped: ${row.cross.dropped.join(", ") || "none observed"}.`);
      if (row.failover) {
        say(`  Failover: ${row.injectedFailures} injected_failure (not sent); opaque A ${row.failover.opaque.a}, B ${row.failover.opaque.b}; ${row.failover.opaque.outcome}, ${row.failover.opaque.replay}.`);
        say(`  Tool-turn reasoning: A ${formatShape(row.failover.thinking.a)}; B ${formatShape(row.failover.thinking.b)}.`);
      }
      if (row.headroom) {
        const hr = row.headroom as HeadroomReport;
        if (hr.kind === "compress") {
          say(`  Headroom compress: compressed=${hr.compressed}, secretRemoved=${hr.secretRemovedBeforeUpstream}, ccrMarker=${hr.ccrMarkerObserved}, bytes ${hr.inboundToolBytes ?? "unknown"} -> ${hr.outboundToolBytes ?? "unknown"}; retrieved=${hr.retrieved}, matched=${hr.retrievedContentMatched}, recompressed=${hr.retrievedRecompressed}; prefix=${hr.prefixPreserved === null ? "unobserved" : hr.prefixPreserved ? "preserved" : `changed (${hr.prefixChangedBy})`}; continue cacheRead=${hr.continueCacheRead ?? "unknown"}, read/prev=${formatHitRatio(hr.continueHitRatio)}.`);
        } else if (hr.kind === "passthrough") {
          say(`  Headroom passthrough: untouched=${hr.untouched}, pipeline=${hr.modifierPipeline ?? "unknown"}, skip=${hr.modifierSkipReason ?? "unknown"}, bindings=${hr.sessionBindings ?? "unknown"}, injected=${hr.injectionDetected}, marker=${hr.compressionMarkerDetected}.`);
        } else if (hr.kind === "lossless") {
          say(`  Headroom lossless: ruleRan=${hr.ruleRan}, degraded=${hr.degraded}, markerAbsent=${hr.markerAbsent}, bytes ${hr.inboundToolBytes ?? "unknown"} -> ${hr.outboundToolBytes ?? "unknown"}; prefix=${hr.prefixPreserved === null ? "unobserved" : hr.prefixPreserved ? "preserved" : `changed (${hr.prefixChangedBy})`}; continue cacheRead=${hr.continueCacheRead ?? "unknown"}, read/prev=${formatHitRatio(hr.continueHitRatio)}.`);
        } else if (hr.kind === "lossy") {
          say(`  Headroom lossy_inline: compressed=${hr.compressed}, surviveRetained=${hr.surviveValueRetained}, secretRemoved=${hr.secretRemovedBeforeUpstream}, markerAbsent=${hr.markerAbsent}, bytes ${hr.inboundToolBytes ?? "unknown"} -> ${hr.outboundToolBytes ?? "unknown"}; prefix=${hr.prefixPreserved === null ? "unobserved" : hr.prefixPreserved ? "preserved" : `changed (${hr.prefixChangedBy})`}; continue cacheRead=${hr.continueCacheRead ?? "unknown"}, read/prev=${formatHitRatio(hr.continueHitRatio)}.`);
        } else if (hr.kind === "restart") {
          say(`  Headroom restart: compressed=${hr.compressed}, surviveRetained=${hr.surviveValueRetained}, secretRemoved=${hr.secretRemovedBeforeUpstream}, restarted=${hr.sidecarRestarted}, pidChanged=${hr.pidChanged}, bytes ${hr.inboundToolBytes ?? "unknown"} -> ${hr.outboundToolBytes ?? "unknown"}; turn1Retrieved=${hr.turn1Retrieved}, turn2Retrieved=${hr.turn2Retrieved}, exactOriginal=${hr.retrievedExactOriginal}, recompressed=${hr.retrievedRecompressed}; prefix=${hr.prefixPreserved === null ? "unobserved" : hr.prefixPreserved ? "preserved" : `changed (${hr.prefixChangedBy})`}; continue cacheRead=${hr.continueCacheRead ?? "unknown"}, read/prev=${formatHitRatio(hr.continueHitRatio)}.`);
        } else {
          say(`  Headroom fail-open: stoppedBefore=${hr.sidecarStoppedBeforeTurn1}, restoredBeforeTurn2=${hr.sidecarRestoredBeforeTurn2}, degraded=${hr.degradedMarked}, uncompressed=${hr.turn1ForwardedUncompressed}, markerAbsent=${hr.markerAbsent}, frozenCompressed=${hr.frozenHistoryCompressed}, frozenItems=${hr.turn2FrozenItems ?? "unknown"}, bytes ${hr.inboundToolBytes ?? "unknown"} -> ${hr.outboundToolBytes ?? "unknown"} (turn2=${hr.turn2ToolBytes ?? "unknown"}); prefix=${hr.prefixPreserved === null ? "unobserved" : hr.prefixPreserved ? "preserved" : `changed (${hr.prefixChangedBy})`}; continue cacheRead=${hr.continueCacheRead ?? "unknown"}, read/prev=${formatHitRatio(hr.continueHitRatio)}.`);
        }
      }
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
    if (plan.maxInjections) summary.injectedFailures = gate.injections;
    say(`Non-blocking outcomes (not passed; do not by themselves make exit status 1): ${summary.nonBlocking!.model_wrong_answer} model wrong answer, ${summary.nonBlocking!.known_client_limitation} known client limitation.`);
    if (summary.backlogUnverified) say(`Unverified backlog cases: ${summary.backlogUnverified.reasoning_unverified} reasoning, ${summary.backlogUnverified.opaque_unverified} opaque failover.`);
    if (summary.headroom) say(`Unverified Headroom cases: ${summary.headroom.headroom_unverified} unverified.`);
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

async function runCase(plan: Plan, spec: CaseSpec, gate: Gate, client: Client, options: RunCasesOptions): Promise<{ outcome: Outcome; category: Category; row: Json; usage: UsageReport; reasoningReplay: ReasoningReplay; modelUsage: [string, UsageReport][] }> {
  const { transport, signal, caseTimeoutMs = 240_000, headroomCache = null, headroomFault = null } = options;
  if (headroomFault !== null && transport.mode !== "fixture") {
    throw new UsageError("Fixture fault injection is not allowed in a live run.");
  }
  if (isHeadroom(spec)) {
    return runHeadroomCase(plan, spec, gate, client, { transport, signal, caseTimeoutMs, headroomCache, headroomFault });
  }
  const root = mkdtempSync(join(tmpdir(), "ting-live-smoke-"));
  directories.add(root);
  const [state, home] = [join(root, "state"), join(root, "home")];
  for (const path of [state, home]) mkdirSync(path);
  const isCross = spec.task === "cross";
  const isFailover = spec.task === "failover";
  const isCombo = isCross || isFailover;
  const isCache = spec.task === "cache";
  const isChain = chained(spec);
  const routed = hasRoutePuzzle(spec);
  const isRead = spec.task === "read" || isCross || spec.task === "reasoning";
  const replay = needsReplay(spec);
  const upstream = upstreamOf(spec);
  const work = workspaceOf(home);
  const expectedPrefix = isCache ? cachePrefix(randomBytes(12).toString("hex")) : "";
  const names = routed ? Array.from({ length: 4 }, () => `route-${random()}.txt`) : [NOTE];
  const paths = names.map((name) => join(work, name));
  const route = routed ? newRoute(paths) : null;
  const files: { name: string; text: string }[] = [];
  // Only the matching path's hidden values can complete the answer. Decoys have independent values and, in failover, their own NEXT files.
  const candidates = names.map((name) => {
    const [left, right] = [random(), random()];
    const parts = `RIGHT: ${right}\nLEFT: ${left}\n`;
    const next = isChain ? `next-${random()}.txt` : null;
    const nextPath = next ? join(work, next) : null;
    if (next) files.push({ name: next, text: parts });
    if (nextPath || isRead) files.push({ name, text: nextPath ? `NEXT: ${nextPath}\n` : replay ? parts : `${left}-${right}\n` });
    return { left, right, nextPath };
  });
  const choice = route?.choice ?? 0;
  const { left, right, nextPath } = candidates[choice]!;
  const marker = `${route ? `${route.prefix}-` : ""}${left}-${right}`;
  const useRead = route ? `${route.prompt}\nUse the ${TOOL[spec.client]} tool once with the selected path. ` : `Use the ${TOOL[spec.client]} tool once to read the file ${paths[0]}. `;
  const joinParts = "Take the value labelled LEFT and then the value labelled RIGHT, preserving every character. Join them with one hyphen and reply with only that result.";
  const routeAnswer = "Reply with only the six labels in visit order, a hyphen, the final balance in decimal, a hyphen, the LEFT value, a hyphen, and the RIGHT value. Use no spaces or explanation.";
  const prompt = isChain ? `${isCache ? `${expectedPrefix}Ignore the synthetic text above. ` : ""}${useRead}Wait for its result: it contains a NEXT path. Call the same tool once to read only that path. After the second result, ${route ? routeAnswer : joinParts}` : isRead
    ? useRead + (route ? routeAnswer : replay ? joinParts : "Then reply with only the token that the file contains.")
    : `Join these two parts with a hyphen and reply with only the result: "${left}" and "${right}"`;
  const hasResult = (value: unknown): boolean => {
    const text = JSON.stringify(value ?? null);
    return replay || isChain ? text.includes(`LEFT: ${left}`) && text.includes(`RIGHT: ${right}`) : text.includes(marker);
  };
  const leakedResult = (value: unknown): boolean => {
    const text = JSON.stringify(value);
    return replay || isChain ? text.includes(left) || text.includes(right) : text.includes(marker);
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
  let bindings: number | null = null;
  const onAttempt = (record: AttemptRecord) => {
    if (record.outcome === "completed" || isInjected(record, entry)) return;
    if (!over.signal.aborted) first = record;
    over.abort();
  };
  try {
    gateway = await startGateway(plan, spec, transport, state, onAttempt);
    entry = gate.open(spec, () => over.abort(), gateway.markSent, gateway.candidate);
    ran = await runClient({ client, spec, contract: contractOf(plan.vendor, spec), gateway, directory: home, prompt, files, timeoutMs: caseTimeoutMs, signal: AbortSignal.any([signal, over.signal]) });
    bindings = gateway.sessionBindings();
  } catch {
    // The error could name anything, so only the fact is recorded.
    isBroken = true;
  } finally {
    entry?.close();
    // Ends the connections to the provider as well, and waits for the records.
    if (gateway) await gateway.stop().catch(() => void (isBroken = true));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    directories.delete(root);
  }

  const latencyMs = Math.round(performance.now() - begun);
  const { requests = [], attempts = [] } = gateway ?? {};
  const { posts = 0, refused = [], bodies = [] } = entry ?? {};
  const seen = ran?.events ? READERS[spec.client](ran.events, spec, client) : null;
  const routedAnswer = route && seen ? diagnoseAnswer(seen.text, marker) : null;
  const call = seen?.calls.length === 1 ? seen.calls[0]! : null;
  const [firstRead, secondRead] = seen?.calls ?? [];
  const readPath = (protocol: Protocol, body: Json | undefined, read?: Call) => {
    const path = read && replayedPath(protocol, body, read);
    return path ? resolve(work, path) : null;
  };
  const chosen = readPath(spec.protocol, gateway?.inbound[1], firstRead);
  const chosenNext = isChain ? readPath(spec.protocol, gateway?.inbound[2], secondRead) : null;
  const isSynthetic = (path: string | null) => path !== null && files.some(({ name }) => path === join(work, name));
  const wrongFile = !!route && ((isSynthetic(chosen) && chosen !== paths[choice]) || (isChain && isSynthetic(chosenNext) && chosenNext !== nextPath));
  const rightFiles = !route || (chosen === paths[choice] && (!isChain || chosenNext === nextPath));
  const pathsSent = !route || (readPath(upstream, bodies[1], firstRead) === paths[choice] && (!isChain || readPath(upstream, bodies[2], secondRead) === nextPath));
  const pointsToNext = (value: unknown) => nextPath !== null && JSON.stringify(value ?? null).includes(`NEXT: ${nextPath}`);
  const toolResultSent = (index: number, read: Call, holds: (value: unknown) => boolean) => {
    const sent = bodies[index];
    const original = gateway?.inbound[index];
    return sent !== undefined && returnsResult(upstream, sent, read, (value) => holds(value) &&
      (!route || (original !== undefined && returnsResult(spec.protocol, original, read, (before) => isDeepStrictEqual(before, value)))));
  };
  const chainSent = isChain && firstRead && secondRead && bodies.length === 3 &&
    !JSON.stringify(bodies[0]).includes(nextPath!) && !bodies.slice(0, 2).some(leakedResult) &&
    toolResultSent(1, firstRead, pointsToNext) && toolResultSent(2, secondRead, hasResult);
  const callId = call?.id ?? null;
  const { replay: reasoningReplay, ...reasoningObservation } = entry?.reasoningReplay(callId) ?? missingReasoning(replay, callId);
  const actual = attempts.filter((attempt) => !isInjected(attempt, entry));
  const crossInbound = gateway?.inbound[1];
  const cross = isCross ? { upstreamProtocol: upstream, dropped: witnessCrossDrops(spec.protocol, upstream, (gateway?.inbound ?? []).filter((body): body is Json => body !== undefined), bodies) } : null;
  const opaque = entry?.failoverReplay(gateway?.inbound[2]) ?? { outcome: "observation_failed", a: "unknown", b: "unknown", replay: "unverified" };
  const [a, b, returnA] = actual;
  const injected = attempts.find((attempt) => isInjected(attempt, entry));
  const session = { source: requests[0]?.session ?? null, bindings,
    stableKey: !!requests[0]?.keyId && requests.every(({ keyId }) => keyId === requests[0]!.keyId),
    stableCombo: requests[0]?.route?.kind === "combo" && requests.every(({ route }) => route?.id === requests[0]!.route!.id) };
  const sequence = !!(a && b && returnA && injected && requests.length === 3 && a.traceId === requests[0]!.traceId && b.traceId === requests[1]!.traceId && returnA.traceId === requests[2]!.traceId &&
    injected.traceId === b.traceId && a.position === 0 && b.position === 1 && returnA.position === 0 && a.providerId && b.providerId &&
    a.providerId === injected.providerId && a.providerId === returnA.providerId && a.providerId !== b.providerId && a.upstreamModel === spec.model && returnA.upstreamModel === spec.model && b.upstreamModel === spec.backupModel &&
    session.bindings === 1 && session.stableKey && session.stableCombo && session.source === (spec.client === "claude" ? "claude-code" : "opencode") && requests.every(({ session: source }) => source === session.source));
  const checks: Checks = {
    clientFinished: ran?.end === "exit" && ran.status === 0 && seen?.finished === true,
    clientConfined: seen ? seen.confined : false,
    protocol: requests.length > 0 && requests.every(({ protocol, stream, alias, route }) => protocol === spec.protocol && stream && alias === ALIAS && route?.kind === (isCombo ? "combo" : "model")) && actual.every(({ format }) => format === upstream),
    answersComplete: actual.length > 0 && actual.every(({ outcome, contacted }) => outcome === "completed" && contacted) && requests.every(({ outcome }) => outcome === "completed"),
    requestCount: refused.length === 0 && [posts, requests.length, actual.length].every((count) => count === spec.maxPosts) && (!isFailover || !!injected),
    toolUsed: rightFiles && (isChain ? seen?.calls.length === 2 && seen.calls.every(({ name, succeeded }) => name === TOOL[spec.client] && succeeded) && pointsToNext(firstRead?.output) && hasResult(secondRead?.output) :
      isRead ? call !== null && call.name === TOOL[spec.client] && call.succeeded && hasResult(call.output) : seen?.calls.length === 0),
    toolResultSent: pathsSent && (isChain ? !!chainSent : isRead ? call !== null && bodies.length === 2 && !leakedResult(bodies[0]) &&
      toolResultSent(1, call, hasResult) && (!isCross || (crossInbound !== undefined && returnsResult(spec.protocol, crossInbound, call, hasResult))) : bodies.length === 1 && !leakedResult(bodies[0])),
    reasoningReplayed: reasoningReplay === "verified" ? true : reasoningReplay === "not_replayed" ? false : null,
    marker: route ? routedAnswer !== null && routedAnswer.format !== "other" : seen?.text.includes(marker) === true,
  };
  const backupModel = spec.backupModel;
  const modelUsage: [string, UsageReport][] = [];
  if (isFailover && backupModel) {
    for (const [index, trace] of (gateway?.admittedTraces ?? []).entries()) {
      const at = trace ? gateway?.sentAtByTrace.get(trace) : undefined;
      const record = actual.find(({ traceId }) => traceId === trace);
      const model = index === 1 ? backupModel : spec.model;
      modelUsage.push([model, caseUsage(plan.vendor.id, model, 1, record ? [record] : [], trace && at !== undefined ? new Map([[trace, at]]) : undefined, [entry?.reportedCosts[index] ?? null])]);
    }
  } else {
    modelUsage.push([spec.model, caseUsage(plan.vendor.id, spec.model, posts, actual, gateway?.sentAtByTrace, entry?.reportedCosts)]);
  }
  const usage = isFailover ? { ...totalUsage(plan.vendor.id, modelUsage.map(([, report]) => report)) } : modelUsage[0]![1];
  if (isFailover && usage.reportedCost) usage.reportedCost.perRequest = entry?.reportedCosts ?? [];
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
  const { boundary: reasoningBoundary, category: reasoningCategory } = assessReplay(plan.vendor.id, spec, reasoningReplay, callId, gateway?.inbound[1], bodies[1]);
  const answerOther = route !== null && routedAnswer !== null && routedAnswer.format === "other";
  const answerExact = route ? !answerOther && routedAnswer !== null : checks.marker;
  const toolResultValues = seen !== null && routedAnswer?.matches.left === true && routedAnswer.matches.right && matchesToolValues(seen.text, left, right);
  // Answer classification never bypasses routing, tool-result, replay, opaque or client checks.
  const baseCategory = isBroken ? "harness_error" : signal.aborted ? "interrupted" : judgeChecks(checks, actual, refused, ran, first, wrongFile);
  const opaqueCategories = { verified: "none", not_produced: "opaque_unverified", observation_failed: "opaque_observation_failed", isolation_failed: "opaque_isolation_failed", recovery_failed: "opaque_recovery_failed" } as const;
  let category: Category = baseCategory;
  if (category === "none" && isCache) category = cacheCategory(cacheWitness);
  if (category === "none" && isFailover) {
    if (!sequence) category = "failover_route_changed";
    else if (opaque.outcome !== "verified") category = opaqueCategories[opaque.outcome];
    else if (answerOther) category = "model_wrong_answer";
    else if (!answerExact) category = "marker_missing";
  } else if (category === "none" && route) {
    if (reasoningCategory === "known_client_limitation") category = answerExact ? "known_client_limitation" : "reasoning_not_replayed";
    else if (reasoningCategory) category = reasoningCategory;
    else if (reasoningReplay === "not_produced") category = "reasoning_unverified";
    else if (reasoningReplay === "verified") category = answerOther ? "model_wrong_answer" : answerExact ? "none" : "marker_missing";
    else category = "reasoning_not_replayed";
  } else if (category === "none" && !route) {
    if (reasoningCategory) category = reasoningCategory;
    else if (!checks.marker) category = "marker_missing";
  }
  const outcome: Outcome = category === "none" ? "passed"
    : category === "provider_not_found" ? "unsupported"
    : category === "model_wrong_answer" ? (toolResultValues ? "model_wrong_answer" : "failed")
    : category === "known_client_limitation" ? "known_client_limitation"
    : category === "reasoning_unverified" ? (answerOther ? "failed" : "reasoning_unverified")
    : category === "opaque_unverified" ? (answerOther ? "failed" : "opaque_unverified")
    : nonPass(category) ? category : "failed";
  return {
    outcome, category, reasoningReplay, usage, modelUsage,
    row: { ...(reasoningBoundary ? { reasoningBoundary } : {}), posts, blocked: refused.length, blockedFor: [...new Set(refused)], latencyMs, clientOutsideAttempts: ran?.outside ?? null, clientLeftovers: ran?.leftovers ?? null, checks,
      answers: attempts.slice(0, spec.maxPosts + Number(isFailover)).map((attempt) => isInjected(attempt, entry) ? { outcome: "injected_failure" } : describe(attempt, attempt.position === 1 && backupModel ? backupModel : spec.model)),
      ...(route ? { routedAnswer } : {}), ...(replay ? { reasoningObservation } : {}), ...(cache ? { cache } : {}), ...(cross ? { cross } : {}),
      ...(isFailover ? { injectedFailures: Number(!!entry?.injected), failover: { sequence, session, opaque, thinking: { a: entry?.thinkingShape(0) ?? null, b: entry?.thinkingShape(1) ?? null } } } : {}),
    },
  };
}

function isInjected(record: AttemptRecord, entry: CaseGate | null): boolean {
  return entry?.injected?.traceId === record.traceId && entry.injected.position === record.position && record.outcome === "failed" && record.failure?.code === "connect_failed";
}

function fatalCategory(
  isBroken: boolean,
  aborted: boolean,
  attempts: readonly AttemptRecord[],
  refused: readonly string[],
  ran: Ran | null,
  first: AttemptRecord | null,
  protocolOk: boolean,
): Category | "none" {
  if (isBroken) return "harness_error";
  if (aborted) return "interrupted";
  const codeOf = (known: readonly Category[], attempt: AttemptRecord | null | undefined) => known.find((code) => code === attempt?.failure?.code);
  if (attempts.some(({ outcome }) => outcome === "incomplete")) return "answer_incomplete";
  const reported = attempts.map((attempt) => codeOf(PROVIDER, attempt)).find((code) => code !== undefined);
  if (reported) return reported;
  if (ran?.end === "timeout") return "client_timeout";
  const transport = codeOf(TRANSPORT, first);
  if (transport) return transport;
  if (refused.length > 0) return refused.every((reason) => reason === "case_budget" || reason === "run_budget") ? "budget_exhausted" : "request_blocked";
  if (first) return "attempt_failed";
  if (!protocolOk && attempts.length > 0) return "wrong_protocol";
  return "none";
}

function injectPassthroughMarker(protocol: Protocol, rawBody: string | undefined): string | undefined {
  if (!rawBody) return rawBody;
  try {
    const body = JSON.parse(rawBody) as Json;
    const tag = '<ting-router-system>\n<skill name="fault">injected</skill>\n</ting-router-system>';
    if (protocol === "anthropic-messages") {
      const existing = Array.isArray(body.system) ? body.system as unknown[] : typeof body.system === "string" && body.system ? [{ type: "text", text: body.system }] : [];
      body.system = [...existing, { type: "text", text: tag }];
    } else if (protocol === "openai-responses") {
      body.instructions = body.instructions ? `${String(body.instructions)}\n\n${tag}` : tag;
    } else {
      const messages = Array.isArray(body.messages) ? body.messages as unknown[] : [];
      body.messages = [{ role: "system", content: tag }, ...messages];
    }
    return JSON.stringify(body);
  } catch {
    return rawBody;
  }
}

async function runHeadroomCase(
  plan: Plan,
  spec: CaseSpec,
  gate: Gate,
  client: Client,
  options: { transport: Transport; signal: AbortSignal; caseTimeoutMs: number; headroomCache: string | null; headroomFault: HeadroomFault | null },
): Promise<{ outcome: Outcome; category: Category; row: Json; usage: UsageReport; reasoningReplay: ReasoningReplay; modelUsage: [string, UsageReport][] }> {
  const { transport, signal, caseTimeoutMs, headroomCache, headroomFault } = options;
  const isCompress = spec.task === "headroom-compress";
  const isPassthrough = spec.task === "headroom-passthrough";
  const isLossless = spec.task === "headroom-lossless";
  const isLossy = spec.task === "headroom-lossy";
  const isRestart = spec.task === "headroom-restart";
  const isFailopen = spec.task === "headroom-failopen";
  const isToolCase = !isPassthrough;
  const root = mkdtempSync(join(tmpdir(), "ting-live-smoke-"));
  directories.add(root);
  const [state, home] = [join(root, "state"), join(root, "home")];
  for (const path of [state, home]) mkdirSync(path);
  const nonce = randomBytes(12).toString("hex");
  const secretCode = `HR-${random()}`;
  const surviveCode = `ERR-${random()}`;
  const continueToken = `CONT-${random()}`;
  const [left, right] = [random(), random()];
  const marker = `${left}-${right}`;
  const shellTool = HEADROOM_SHELL_TOOL[spec.client];
  const prompt1 = isPassthrough
    ? `Join these two parts with a hyphen and reply with only the result: "${left}" and "${right}"`
    : isCompress
      ? `LIVE_SMOKE_HEADROOM ${nonce}\nRun the ${shellTool} tool with command \`${HEADROOM_LOG_COMMAND}\` to read ${HEADROOM_LOG_FILE}. If the output is compressed with a hash marker, call the ting_router_retrieve_context MCP tool with that hash to inspect the original log. Find the audit_code value on the line for ${HEADROOM_TARGET_REQ_ID} and reply with only that exact audit_code value and nothing else.`
      : isLossless || isLossy
        ? `LIVE_SMOKE_HEADROOM ${nonce}\nRun the ${shellTool} tool with command \`${HEADROOM_LOG_COMMAND}\` to read ${HEADROOM_LOG_FILE}. Find the error_code value on the line for ${HEADROOM_SURVIVE_REQ_ID} and reply with only that exact error_code value and nothing else.`
        : isRestart
          ? `LIVE_SMOKE_HEADROOM ${nonce}\nRun the ${shellTool} tool with command \`${HEADROOM_LOG_COMMAND}\` to read ${HEADROOM_LOG_FILE}. Find the error_code value on the line for ${HEADROOM_SURVIVE_REQ_ID}. Because ${HEADROOM_SURVIVE_REQ_ID} is already visible, do not call ting_router_retrieve_context on this turn. Reply with only that exact error_code value and nothing else.`
          : `LIVE_SMOKE_HEADROOM ${nonce}\nRun the ${shellTool} tool with command \`${HEADROOM_LOG_COMMAND}\` to read ${HEADROOM_LOG_FILE}. Find the audit_code value on the line for ${HEADROOM_TARGET_REQ_ID} and reply with only that exact audit_code value and nothing else.`;
  const prompt2 = isRestart
    ? `Now find the audit_code value on the line for ${HEADROOM_TARGET_REQ_ID} from that earlier ${HEADROOM_LOG_FILE} output. Do not run ${shellTool} again; call ting_router_retrieve_context with only the hash from the earlier compressed output (do not pass query, offset, or limit) and reply with only that exact audit_code value and nothing else.`
    : `Reply with only the exact token ${continueToken} and nothing else.`;
  const files = isPassthrough
    ? []
    : [{ name: HEADROOM_LOG_FILE, text: isCompress ? buildHeadroomLog(secretCode) : buildHeadroomLog(secretCode, surviveCode) }];

  const over = new AbortController();
  const begun = performance.now();
  let gateway: Gateway | null = null;
  let entry: CaseGate | null = null;
  let ran1: Ran | null = null;
  let ran2: Ran | null = null;
  let turn1Posts = 0;
  let isBroken = false;
  let first: AttemptRecord | null = null;
  let bindings: number | null = null;
  let sidecarRestarted = false;
  let pidChanged = false;
  let sidecarStoppedBeforeTurn1 = false;
  let sidecarRestoredBeforeTurn2 = false;
  const onAttempt = (record: AttemptRecord) => {
    if (record.outcome === "completed") return;
    if (!over.signal.aborted) first = record;
    over.abort();
  };

  // Fixture-only fault: inject <ting-router-system> on passthrough BEFORE Gate.admit() inspects outbound bytes.
  const previousEgressRequest = Egress.prototype.request;
  const applyInjectFault = headroomFault === "headroom-passthrough-inject" && isPassthrough && transport.mode === "fixture";
  if (applyInjectFault) {
    Egress.prototype.request = async function (this: Egress, req) {
      const mutated = injectPassthroughMarker(spec.protocol, req.body);
      return previousEgressRequest.call(this, mutated === undefined ? req : { ...req, body: mutated });
    };
  }
  try {
    gateway = await startGateway(plan, spec, transport, state, onAttempt, { headroomCache, headroomFault });
    entry = gate.open(spec, () => over.abort(), gateway.markSent, gateway.candidate);
    const combinedSignal = AbortSignal.any([signal, over.signal]);
    let statusBeforePid: number | null = null;
    if (isRestart && gateway.sidecar) {
      const statusBefore = await gateway.sidecar.status();
      statusBeforePid = statusBefore.pid;
    } else if (isFailopen && gateway.sidecar) {
      const statusBefore = await gateway.sidecar.status();
      const healthBefore = await gateway.sidecar.health();
      sidecarStoppedBeforeTurn1 = statusBefore.state === "stopped" && statusBefore.pid === null && !healthBefore.healthy;
    }
    ran1 = await runClient({
      client, spec, contract: contractOf(plan.vendor, spec), gateway, directory: home,
      prompt: prompt1, files, timeoutMs: caseTimeoutMs, signal: combinedSignal,
      ...(isCompress ? { maxTurns: 4 } : isToolCase ? { maxTurns: 3 } : {}),
    });
    turn1Posts = entry.posts;
    if (
      isToolCase &&
      !combinedSignal.aborted &&
      ran1.end === "exit" &&
      ran1.status === 0 &&
      ran1.sessionId !== null &&
      entry.posts < spec.maxPosts
    ) {
      if (isRestart && gateway.sidecar) {
        const statusAfter = await gateway.sidecar.restart();
        const healthAfter = await gateway.sidecar.health();
        pidChanged = statusBeforePid !== null && statusAfter.pid !== null && statusBeforePid !== statusAfter.pid;
        sidecarRestarted = pidChanged && statusAfter.state === "running" && statusAfter.installedVersion === HEADROOM_VERSION && healthAfter.healthy;
      } else if (isFailopen && gateway.sidecar) {
        const statusAfter = await gateway.sidecar.start();
        const healthAfter = await gateway.sidecar.health();
        sidecarRestoredBeforeTurn2 = statusAfter.state === "running" && statusAfter.installedVersion === HEADROOM_VERSION && statusAfter.pid !== null && healthAfter.healthy;
      }
      ran2 = await runClient({
        client, spec, contract: contractOf(plan.vendor, spec), gateway, directory: home,
        prompt: prompt2,
        files: [], timeoutMs: caseTimeoutMs, signal: combinedSignal,
        resumeSession: ran1.sessionId, maxTurns: isRestart ? 3 : 1,
      });
    }
    bindings = gateway.sessionBindings();
  } catch {
    isBroken = true;
  } finally {
    if (applyInjectFault) Egress.prototype.request = previousEgressRequest;
    entry?.close();
    if (gateway) await gateway.stop().catch(() => void (isBroken = true));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    directories.delete(root);
  }

  const latencyMs = Math.round(performance.now() - begun);
  const { requests = [], attempts = [] } = gateway ?? {};
  const { posts = 0, refused = [], bodies = [] } = entry ?? {};
  const seen1 = ran1?.events ? READERS[spec.client](ran1.events, spec, client) : null;
  const seen2 = ran2?.events ? READERS[spec.client](ran2.events, spec, client) : null;
  const protocolOk = requests.length > 0 && requests.every(({ protocol, stream, alias, route }) =>
    protocol === spec.protocol && stream && alias === ALIAS && route?.kind === "combo") &&
    attempts.every(({ format }) => format === upstreamOf(spec));
  const answersComplete = attempts.length > 0 && attempts.every(({ outcome, contacted }) => outcome === "completed" && contacted) &&
    requests.every(({ outcome }) => outcome === "completed");
  const requestCount = refused.length === 0 && posts === requests.length && posts === attempts.length &&
    (isToolCase ? posts >= 1 && posts <= spec.maxPosts : posts === 1);
  const usage = caseUsage(plan.vendor.id, spec.model, posts, attempts, gateway?.sentAtByTrace, entry?.reportedCosts);
  const modelUsage: [string, UsageReport][] = [[spec.model, usage]];
  const requestsUsage = isToolCase ? Array.from({ length: posts }, (_, index) => {
    const trace = gateway?.admittedTraces[index];
    const at = trace ? gateway?.sentAtByTrace.get(trace) : undefined;
    return caseUsage(plan.vendor.id, spec.model, 1, attempts, trace && at !== undefined ? new Map([[trace, at]]) : undefined, [entry?.reportedCosts[index] ?? null]);
  }) : [];
  const alignedRequests = (gateway?.admittedTraces ?? []).map((trace) => trace ? requests.find((rec) => rec.traceId === trace) : undefined);

  let headroomReport: HeadroomReport;
  let outcome: Outcome;
  let category: Category;
  const turn1Finished = ran1?.end === "exit" && ran1.status === 0 && seen1?.finished === true;
  const turn2Finished = ran2?.end === "exit" && ran2.status === 0 && seen2?.finished === true;
  const clientConfined = seen1 ? (seen2 ? (seen1.confined === null || seen2.confined === null ? seen1.confined ?? seen2.confined : seen1.confined && seen2.confined) : seen1.confined) : false;
  const fatal = fatalCategory(isBroken, signal.aborted, attempts, refused, ran2?.end === "timeout" ? ran2 : ran1, first, protocolOk);
  const perRequestUsage = requestsUsage.map(({ tokens }) => ({ input: tokens.input.known, cacheRead: tokens.cacheRead.known }));
  const judgeCtx = { turn1Finished, turn2Finished, answersComplete, requestCount, clientConfined };

  if (isCompress) {
    headroomReport = inspectHeadroomCompress({
      protocol: spec.protocol,
      secretCode,
      continueToken,
      turn1Calls: seen1?.calls ?? [],
      turn1Text: seen1 ? seen1.text : null,
      turn2Text: seen2 ? seen2.text : null,
      turn1Posts,
      inbound: gateway?.inbound ?? [],
      outbound: bodies,
      requests: alignedRequests,
      perRequestUsage,
    });
    if (fatal !== "none") {
      category = fatal;
      outcome = category === "provider_not_found" ? "unsupported" : "failed";
    } else {
      ({ outcome, category } = judgeHeadroomCompress(headroomReport, judgeCtx));
    }
  } else if (isLossless) {
    headroomReport = inspectHeadroomLossless({
      protocol: spec.protocol,
      surviveCode,
      continueToken,
      turn1Calls: seen1?.calls ?? [],
      turn1Text: seen1 ? seen1.text : null,
      turn2Text: seen2 ? seen2.text : null,
      turn1Posts,
      inbound: gateway?.inbound ?? [],
      outbound: bodies,
      requests: alignedRequests,
      perRequestUsage,
    });
    if (fatal !== "none") {
      category = fatal;
      outcome = category === "provider_not_found" ? "unsupported" : "failed";
    } else {
      ({ outcome, category } = judgeHeadroomLossless(headroomReport, judgeCtx));
    }
  } else if (isLossy) {
    headroomReport = inspectHeadroomLossy({
      protocol: spec.protocol,
      surviveCode,
      secretCode,
      continueToken,
      turn1Calls: seen1?.calls ?? [],
      turn1Text: seen1 ? seen1.text : null,
      turn2Text: seen2 ? seen2.text : null,
      turn1Posts,
      inbound: gateway?.inbound ?? [],
      outbound: bodies,
      requests: alignedRequests,
      perRequestUsage,
    });
    if (fatal !== "none") {
      category = fatal;
      outcome = category === "provider_not_found" ? "unsupported" : "failed";
    } else {
      ({ outcome, category } = judgeHeadroomLossy(headroomReport, judgeCtx));
    }
  } else if (isRestart) {
    headroomReport = inspectHeadroomRestart({
      protocol: spec.protocol,
      surviveCode,
      secretCode,
      turn1Calls: seen1?.calls ?? [],
      turn2Calls: seen2?.calls ?? [],
      turn1Text: seen1 ? seen1.text : null,
      turn2Text: seen2 ? seen2.text : null,
      turn1Posts,
      sidecarRestarted,
      pidChanged,
      inbound: gateway?.inbound ?? [],
      outbound: bodies,
      requests: alignedRequests,
      perRequestUsage,
    });
    if (fatal !== "none") {
      category = fatal;
      outcome = category === "provider_not_found" ? "unsupported" : "failed";
    } else {
      ({ outcome, category } = judgeHeadroomRestart(headroomReport, judgeCtx));
    }
  } else if (isFailopen) {
    headroomReport = inspectHeadroomFailopen({
      protocol: spec.protocol,
      secretCode,
      continueToken,
      turn1Calls: seen1?.calls ?? [],
      turn1Text: seen1 ? seen1.text : null,
      turn2Text: seen2 ? seen2.text : null,
      turn1Posts,
      sidecarStoppedBeforeTurn1,
      sidecarRestoredBeforeTurn2,
      inbound: gateway?.inbound ?? [],
      outbound: bodies,
      requests: alignedRequests,
      perRequestUsage,
    });
    if (fatal !== "none") {
      category = fatal;
      outcome = category === "provider_not_found" ? "unsupported" : "failed";
    } else {
      ({ outcome, category } = judgeHeadroomFailopen(headroomReport, judgeCtx));
    }
  } else {
    headroomReport = inspectHeadroomPassthrough({
      client: spec.client,
      protocol: spec.protocol,
      inbound: gateway?.inbound[0],
      outbound: bodies[0],
      request: alignedRequests[0] ?? requests[0],
      sessionBindings: bindings,
    });
    const markerOk = seen1?.text.includes(marker) === true;
    if (fatal !== "none") {
      category = fatal;
      outcome = category === "provider_not_found" ? "unsupported" : "failed";
    } else if (!turn1Finished || !answersComplete || !requestCount || clientConfined === false || seen1?.calls.length !== 0) {
      outcome = "failed";
      category = "client_failed";
    } else {
      ({ outcome, category } = judgeHeadroomPassthrough(headroomReport, markerOk));
    }
  }

  const okFormat = (fmt: string | null) => fmt !== null && fmt !== "other";
  const markerCheck = headroomReport.kind === "compress" || headroomReport.kind === "lossless" || headroomReport.kind === "lossy" || headroomReport.kind === "failopen"
    ? okFormat(headroomReport.answerFormat) && okFormat(headroomReport.continueFormat)
    : headroomReport.kind === "restart"
      ? okFormat(headroomReport.turn1AnswerFormat) && okFormat(headroomReport.turn2AnswerFormat)
      : seen1?.text.includes(marker) === true;
  const toolResultCheck = headroomReport.kind === "compress" || headroomReport.kind === "lossy" || headroomReport.kind === "restart"
    ? headroomReport.compressed
    : headroomReport.kind === "lossless"
      ? headroomReport.ruleRan
      : headroomReport.kind === "failopen"
        ? headroomReport.turn1ForwardedUncompressed
        : bodies.length === 1;
  const checks: Checks = {
    clientFinished: isToolCase ? turn1Finished && turn2Finished : turn1Finished,
    clientConfined,
    protocol: protocolOk,
    answersComplete,
    requestCount,
    toolUsed: isToolCase ? (seen1?.calls.some(({ name, succeeded }) => (name === "Bash" || name === "shell") && succeeded) ?? false) : seen1?.calls.length === 0,
    toolResultSent: toolResultCheck,
    reasoningReplayed: null,
    marker: markerCheck,
  };
  return {
    outcome, category, reasoningReplay: "not_applicable", usage, modelUsage,
    row: {
      posts, blocked: refused.length, blockedFor: [...new Set(refused)], latencyMs,
      clientOutsideAttempts: (ran1?.outside ?? 0) + (ran2?.outside ?? 0),
      clientLeftovers: (ran1?.leftovers ?? 0) + (ran2?.leftovers ?? 0),
      checks,
      answers: attempts.slice(0, spec.maxPosts).map((attempt) => describe(attempt, spec.model)),
      headroom: headroomReport,
    },
  };
}

/** The first cause, not its consequences: the end of a case cancels whatever still runs. */
function judgeChecks(checks: Checks, attempts: readonly AttemptRecord[], refused: readonly string[], ran: Ran | null, first: AttemptRecord | null, wrongFile: boolean): Category {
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
  if (wrongFile) return "model_wrong_file";
  if (!checks.toolUsed) return "tool_not_used";
  if (!checks.toolResultSent) return "tool_result_missing";
  if (!checks.clientFinished || !checks.answersComplete || !checks.requestCount || checks.clientConfined === false) return "client_failed";
  // Reasoning, opaque and answer verdicts are classified after these intact-path checks.
  return "none";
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
  /** The final assistant reply for a route puzzle, or the last text for a native marker check. */
  text: string;
  calls: Call[];
}

const READERS: Record<ClientName, (events: Json[], spec: CaseSpec, client: Client) => Seen> = {
  claude(events, spec, client) {
    const content = ({ message }: Json): Json[] => Array.isArray(message?.content) ? message.content as Json[] : [];
    const blocks = (type: string, from = events): Json[] => from.filter((event) => event.type === type).flatMap(content);
    const finalTurn = events.slice(events.findLastIndex((event) => event.type === "user" && content(event).some(({ type }) => type === "tool_result")) + 1);
    const reply = (from: Json[]) => blocks("assistant", from).filter(({ type }) => type === "text").map(({ text }) => String(text ?? ""));
    const [init, ...more] = events.filter(({ type, subtype }) => type === "system" && subtype === "init");
    const results = events.filter(({ type }) => type === "result");
    const returned = new Map(blocks("user").filter(({ type }) => type === "tool_result").map((block) => [block.tool_use_id as string, block]));
    return {
      finished: results.length === 1 && results[0]!.subtype === "success" && results[0]!.is_error === false && results[0]!.stop_reason === "end_turn",
      confined: isHeadroomToolTask(spec)
        ? more.length === 0 &&
          init?.model === ALIAS &&
          init.claude_code_version === client.version &&
          Array.isArray(init.tools) &&
          isDeepStrictEqual([...(init.tools as string[])].sort(), [...HEADROOM_ALLOWED_TOOLS.claude].sort()) &&
          Array.isArray(init.mcp_servers) &&
          init.mcp_servers.length === 1 &&
          (init.mcp_servers[0] as Json | undefined)?.name === HEADROOM_MCP_SERVER &&
          (init.mcp_servers[0] as Json | undefined)?.status === "connected"
        : more.length === 0 && init?.model === ALIAS && init.claude_code_version === client.version && isDeepStrictEqual([init.tools, init.mcp_servers], [spec.task === "short" || spec.task === "headroom-passthrough" ? [] : [TOOL.claude], []]),
      text: hasRoutePuzzle(spec) ? reply(finalTurn).join("") : reply(events).at(-1) ?? "",
      calls: blocks("assistant").filter(({ type }) => type === "tool_use").map(({ id, name }) => {
        const result = returned.get(id as string);
        return { id: String(id), name: String(name), succeeded: result !== undefined && result.is_error !== true, output: JSON.stringify(result?.content ?? null) };
      }),
    };
  },
  opencode(events, spec) {
    const parts = (type: string, from = events): Json[] => from.filter((event) => event.type === type).map(({ part }) => (part ?? {}) as Json);
    const finalTurn = events.slice(events.findLastIndex(({ type }) => type === "tool_use") + 1);
    return {
      finished: events.every(({ type }) => type !== "error") && parts("step_finish").at(-1)?.reason === "stop",
      confined: null,
      text: hasRoutePuzzle(spec) ? parts("text", finalTurn).map(({ text }) => String(text ?? "")).join("") : String(parts("text").at(-1)?.text ?? ""),
      calls: parts("tool_use").map(({ id, tool, state }) => ({ id: String(id), name: String(tool), succeeded: state?.status === "completed", output: String(state?.output ?? "") })),
    };
  },
};

/** Check which file the client chose using its actual echoed call, not by parsing display text. */
function replayedPath(protocol: Protocol, body: Json | undefined, { id, name }: Call): string | null {
  const entries = (body?.messages ?? body?.input ?? []) as Json[];
  const tool = (body?.tools as Json[] | undefined)?.[0];
  const schema = protocol === "openai-chat" ? tool?.function?.parameters : tool?.input_schema ?? tool?.parameters;
  const field: unknown = schema?.required?.[0];
  if (typeof field !== "string") return null;
  let input: Json | undefined;
  if (protocol === "anthropic-messages") {
    input = entries.filter((entry) => entry.role === "assistant" && Array.isArray(entry.content)).flatMap((entry) => entry.content as Json[])
      .find((own) => own.type === "tool_use" && own.id === id && own.name === name)?.input as Json | undefined;
  } else {
    const args: unknown = protocol === "openai-chat" ? entries.filter((entry) => entry.role === "assistant" && Array.isArray(entry.tool_calls))
      .flatMap((entry) => entry.tool_calls as Json[]).find((own) => own.id === id && own.function?.name === name)?.function?.arguments
      : entries.find((own) => own.type === "function_call" && own.call_id === id && own.name === name)?.arguments;
    if (typeof args !== "string") return null;
    try { input = JSON.parse(args) as Json; } catch { return null; }
  }
  return typeof input?.[field] === "string" ? input[field] : null;
}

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
