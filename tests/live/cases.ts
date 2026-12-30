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
import { NOTE, runClient, TOOL, workspaceOf, type Client, type Ran } from "./clients.ts";
import { Gate, type CaseGate, type Transport } from "./gate.ts";
import { ALIAS, startGateway, type Gateway } from "./gateway.ts";
import type { Journal } from "./journal.ts";
import type { CaseSpec, ClientName, Json, Plan } from "./plan.ts";

/** What the server says about a failed attempt if the provider was the reason. Nothing that happens here can cause one of these. */
const PROVIDER = [
  "provider_auth_failed", "provider_canceled", "provider_credential_echo", "provider_error", "provider_invalid_response", "provider_not_found", "provider_overloaded", "provider_policy_refusal", "provider_quota_exhausted", "provider_rate_limited",
  "provider_redirect", "provider_request_rejected", "provider_request_too_large", "provider_response_too_large", "provider_server_error", "provider_stream_incomplete", "provider_timeout",
] as const;
/** These can also follow from the end of the client or of the case. */
const TRANSPORT = ["timeout", "connect_timeout", "connect_failed", "connection_failed", "dns_failed", "tls_failed"] as const;
type Category =
  | (typeof PROVIDER)[number] | (typeof TRANSPORT)[number] | "none" | "attempt_failed" | "answer_incomplete" | "budget_exhausted" | "request_blocked" | "client_timeout" | "client_failed" | "wrong_protocol" | "tool_not_used" | "tool_result_missing"
  | "marker_missing" | "harness_error" | "interrupted" | "access_refused_before";
type Outcome = "passed" | "failed" | "unsupported" | "not_run";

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
  marker: boolean;
}

export interface Summary {
  passed: number;
  failed: number;
  unsupported: number;
  notRun: number;
  posts: number;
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

/** Directories that still exist, for a process that ends in an unforeseen way. */
const directories = new Set<string>();
process.on("exit", () => directories.forEach((path) => rmSync(path, { recursive: true, force: true })));

export async function runCases(plan: Plan, options: RunCasesOptions): Promise<Summary> {
  const { transport, clients, journal, signal, say } = options;
  const gate = new Gate(plan, transport);
  const summary: Summary = { passed: 0, failed: 0, unsupported: 0, notRun: 0, posts: 0 };
  const head = { mode: transport.mode, provider: plan.vendor.id, model: plan.model };
  journal.write({ type: "run", ...head, startedAt: new Date().toISOString(), node: process.versions.node, cases: plan.cases.map(({ id }) => id), maxPosts: plan.maxPosts });
  const uninstall = gate.install();
  try {
    let stop: Category | null = null;
    for (const spec of plan.cases) {
      const client = clients.get(spec.client)!;
      const reason = signal.aborted ? "interrupted" : stop;
      const { outcome, category, row } = reason === null ? await runCase(plan, spec, gate, client, options) : { outcome: "not_run" as const, category: reason, row: { posts: 0 } };
      const isClean = journal.write({ type: "case", ...head, case: spec.id, client: client.name, clientVersion: client.version, clientTested: client.isTested, protocol: spec.protocol, outcome, category, maxPosts: spec.maxPosts, ...row });
      summary[outcome === "not_run" ? "notRun" : isClean ? outcome : "failed"] += 1;
      say(`${transport.mode === "live" ? "LIVE   " : "FIXTURE"} ${spec.id.padEnd(26)} ${outcome}${category === "none" ? "" : ` (${category})`}`);
      // The next case would only be refused as well.
      if (category === "provider_auth_failed" || category === "provider_quota_exhausted") stop = "access_refused_before";
    }
  } finally {
    uninstall();
    summary.posts = gate.posts;
    journal.write({ type: "summary", ...head, ...summary, maxPosts: plan.maxPosts });
  }
  return summary;
}

async function runCase(plan: Plan, spec: CaseSpec, gate: Gate, client: Client, { transport, signal, caseTimeoutMs = 240_000 }: RunCasesOptions): Promise<{ outcome: Outcome; category: Category; row: Json }> {
  const root = mkdtempSync(join(tmpdir(), "ting-live-smoke-"));
  directories.add(root);
  const [state, home] = [join(root, "state"), join(root, "home")];
  for (const path of [state, home]) mkdirSync(path);
  // The answer is nowhere in the prompt as it has to be given, so that no repetition of the prompt can pass for it.
  const [left, right] = [random(), random()];
  const marker = `${left}-${right}`;
  const isRead = spec.task === "read";
  const prompt = isRead
    ? `Use the ${TOOL[spec.client]} tool once to read the file ${join(workspaceOf(home), NOTE)}. Then reply with only the token that the file contains.`
    : `Join these two parts with a hyphen and reply with only the result: "${left}" and "${right}"`;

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
    entry = gate.open(spec, () => over.abort());
    ran = await runClient({ client, spec, contract: plan.vendor.contracts[spec.protocol], gateway, directory: home, prompt, note: isRead ? `${marker}\n` : null, timeoutMs: caseTimeoutMs, signal: AbortSignal.any([signal, over.signal]) });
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
  const checks: Checks = {
    clientFinished: ran?.end === "exit" && ran.status === 0 && seen?.finished === true,
    clientConfined: seen ? seen.confined : false,
    protocol: requests.length > 0 && requests.every(({ protocol, stream, alias, route }) => protocol === spec.protocol && stream && alias === ALIAS && route?.kind === "model") && attempts.every(({ format }) => format === spec.protocol),
    answersComplete: attempts.length > 0 && attempts.every(({ outcome, contacted }) => outcome === "completed" && contacted) && requests.every(({ outcome }) => outcome === "completed"),
    requestCount: refused.length === 0 && [posts, requests.length, attempts.length].every((count) => count === spec.maxPosts),
    toolUsed: isRead ? call !== null && call.name === TOOL[spec.client] && call.succeeded && call.output.includes(marker) : seen?.calls.length === 0,
    toolResultSent: isRead ? call !== null && bodies.length === 2 && !JSON.stringify(bodies[0]).includes(marker) && returnsResult(spec.protocol, bodies[1]!, call, marker) : bodies.length === 1 && !JSON.stringify(bodies[0]).includes(marker),
    marker: seen?.text.includes(marker) === true,
  };
  const category = isBroken ? "harness_error" : signal.aborted ? "interrupted" : judge(checks, attempts, refused, ran, first);
  const outcome: Outcome = category === "none" ? "passed" : category === "provider_not_found" ? "unsupported" : "failed";
  return {
    outcome, category,
    row: { posts, blocked: refused.length, blockedFor: [...new Set(refused)], latencyMs, clientOutsideAttempts: ran?.outside ?? null, clientLeftovers: ran?.leftovers ?? null, checks, answers: attempts.slice(0, spec.maxPosts).map((attempt) => describe(attempt, plan)) },
  };
}

/** The first cause, not its consequences: the end of a case cancels whatever still runs. */
function judge(checks: Checks, attempts: readonly AttemptRecord[], refused: readonly string[], ran: Ran | null, first: AttemptRecord | null): Category {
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
  if (!checks.marker) return "marker_missing";
  return Object.values(checks).includes(false) ? "client_failed" : "none";
}

/** Numbers and fixed words only. The provider chooses the name of its model freely, so only the comparison is kept. */
function describe({ outcome, usage, readyMs, durationMs, reportedModel }: AttemptRecord, { model }: Plan): Json {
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
      confined: more.length === 0 && init?.model === ALIAS && init.claude_code_version === client.version && isDeepStrictEqual([init.tools, init.mcp_servers], [spec.task === "read" ? [TOOL.claude] : [], []]),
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
function returnsResult(protocol: Protocol, body: Json, { id, name }: Call, marker: string): boolean {
  const list = (body.messages ?? body.input) as Json[];
  const holds = (value: unknown) => JSON.stringify(value ?? null).includes(marker);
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
