// Explicit, offline-only production gate. Run via phase2-headroom-gate.sh.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { isObject, type JsonObject } from "../../server/inference/json.ts";
import type { Renderer } from "../../server/ting-server.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { comparePrefix } from "../support/referees.ts";
import { createGateClient } from "./phase2-headroom-clients.ts";
import { startGateRouter, type GateRouter, type Inbound } from "./phase2-headroom-router.ts";
import { gateCcrHashes, gateContentText, gatePrompt, gateRequestRole, startGateUpstream, type GateScenario } from "./phase2-headroom-upstream.ts";

const FIXTURE = Array.from({ length: 132 }, (_, i) =>
  `2027-01-01T00:00:${String(i % 60).padStart(2, "0")}Z ${i === 42 ? "ERROR" : "INFO"} request=${i} module=phase2-gate worker=main status=${i === 42 ? "phase2_alert_seven" : "handled normally"}`
).join("\n");
const INSPECT = "phase2 inspect logs";
const CONTINUE = "phase2 continue";
const RECALL = "phase2 recall previous";
const ROOT = join(import.meta.dirname, "..", "..");

type CheckResult = "PASS" | "FAIL" | "BLOCKED";
class Report {
  failed = false;
  check(label: string, passed: boolean, details: Record<string, unknown> = {}) {
    this.line(label, passed ? "PASS" : "FAIL", details);
  }
  line(label: string, result: CheckResult, details: Record<string, unknown> = {}) {
    this.failed ||= result !== "PASS";
    console.log("gate-check", JSON.stringify({ label, result, ...details }));
  }
}

function matchesContent(value: unknown, original: string): boolean {
  if (typeof value === "string") {
    if (value.includes(original)) return true;
    try {
      const decoded: unknown = JSON.parse(value);
      return typeof decoded !== "string" && matchesContent(decoded, original);
    } catch {
      return false;
    }
  }
  if (Array.isArray(value)) return value.some((item) => matchesContent(item, original));
  return isObject(value) && Object.values(value).some((item) => matchesContent(item, original));
}

function strictPrefix(protocol: Protocol, earlier: JsonObject | null, later: JsonObject | null) {
  if (!earlier || !later) return "missing-body";
  const field = protocol === "openai-responses" ? "input" : "messages";
  const oldItems = earlier[field];
  const newItems = later[field];
  if (!Array.isArray(oldItems) || !Array.isArray(newItems)) return field;
  for (const head of ["tools", protocol === "openai-responses" ? "instructions" : "system"]) {
    if (JSON.stringify(earlier[head]) !== JSON.stringify(later[head])) return head;
  }
  const bad = oldItems.findIndex((item, i) => JSON.stringify(item) !== JSON.stringify(newItems[i]));
  return bad < 0 ? null : `${field}.${bad}`;
}

function cacheMarkers(value: unknown, path = ""): string[] {
  if (Array.isArray(value)) return value.flatMap((item, i) => cacheMarkers(item, `${path}.${i}`));
  if (!isObject(value)) return [];
  return Object.entries(value).flatMap(([key, child]) => key === "cache_control" ? [`${path}=${JSON.stringify(child)}`] : cacheMarkers(child, `${path}.${key}`));
}

function rule(entry: Inbound | undefined) {
  return entry?.telemetry?.modifier?.rules.find((record) => record.type === "headroom-compress");
}

function resultOf(entry: Inbound) {
  const result = entry.mcp?.result;
  if (!isObject(result) || result.isError === true || !Array.isArray(result.content)) return null;
  const text = result.content.find((block) => isObject(block) && block.type === "text");
  return isObject(text) && typeof text.text === "string" ? text.text : null;
}

function sameCounts(a: Record<string, number>, b: Record<string, number>) {
  return new Set([...Object.keys(a), ...Object.keys(b)]).size === 0 ||
    [...new Set([...Object.keys(a), ...Object.keys(b)])].every((key) => (a[key] ?? 0) === (b[key] ?? 0));
}

function printSessionRows(router: GateRouter) {
  for (const [index, entry] of router.seen.entries()) {
    const { telemetry, path, method, step, status, body } = entry;
    const source = telemetry?.session ?? null;
    const sessionField = source === null ? null : entry.sessionFields.join(" + ");
    const rpc = path === "/mcp" && typeof body?.method === "string"
      ? body.method === "tools/call" && isObject(body.params) && body.params.name === "ting_router_retrieve_context" ? "tools/call retrieve_context" : body.method
      : null;
    const pipeline = telemetry?.modifierSkipReason ? `skipped:${telemetry.modifierSkipReason}`
      : telemetry?.modifier && telemetry.modifier.rules.length > 0 ? "ran" : telemetry?.mcpCheck ? "MCP-check-only"
      : telemetry ? "not run" : "not on inference route";
    console.log("gate-request", JSON.stringify({ index: index + 1, step, method, path,
      protocol: telemetry?.protocol ?? (path === "/mcp" ? "mcp" : path.startsWith("/v1/messages") ? "anthropic-messages" : path.startsWith("/v1/responses") ? "openai-responses" : null),
      role: rpc ?? requestRole(entry), status, recognized: source !== null,
      source: sessionField || null, pipeline: telemetry?.code === "ting_router_mcp_required" ? "MCP check rejected before rules" : pipeline,
      modifierPipeline: telemetry?.modifierPipeline ?? null,
      code: telemetry?.code ?? null, attempts: telemetry?.attempts ?? 0, storeFalse: body?.store === false,
      toolCount: Array.isArray(body?.tools) ? body.tools.length : 0, headroomFailure: rule(entry)?.failure ?? null,
      degradedReason: rule(entry)?.degradedReason ?? null, frozen: rule(entry)?.frozenItems ?? null,
    }));
  }
}

function requestRole(entry: Inbound): string {
  if (entry.path.endsWith("/count_tokens")) return "token count";
  if (entry.path.endsWith("/compact")) return "compact";
  if (entry.method === "GET") return "probe";
  if (!entry.body) return "non-model";
  return gateRequestRole(entry.path, entry.body);
}

// Include actual client tool results (not just successful MCP responses) in the evidence.
function toolSlot(protocol: Protocol, body: JsonObject | null | undefined): unknown {
  const items = body?.[protocol === "openai-responses" ? "input" : "messages"];
  const item: unknown = Array.isArray(items) ? items.at(-1) : null;
  if (!isObject(item)) return null;
  if (protocol === "openai-responses") return item.type === "function_call_output" ? item.output : null;
  if (protocol === "openai-chat") return item.role === "tool" ? item.content : null;
  const result = Array.isArray(item.content) ? item.content.find((block) => isObject(block) && block.type === "tool_result") : null;
  return isObject(result) ? result.content : null;
}

function ccrMarker(value: unknown): boolean {
  const text = gateContentText(value);
  return gateCcrHashes(text).length > 0 || /<<ccr:|Retrieve more:\s*hash=/i.test(text);
}

function requireOffline() {
  assert.deepEqual(readdirSync("/sys/class/net").sort(), ["lo"], "offline network namespace required; use the launcher");
}

test("synthetic binding fixture accepts canonical replay and detects all three mismatch outcomes", async (t) => {
  requireOffline();
  const fake = await startGateUpstream();
  t.after(() => fake.close());
  const send = (body: JsonObject) => fetch(`${fake.origin}/v1/messages`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(5_000),
  });
  for (const mode of ["error", "drop_block", "accept_mismatched"] as const) {
    fake.setScenario({ id: mode, action: "bash", prefixBinding: mode });
    const prompt = `${gatePrompt(mode)}\n${INSPECT}`;
    const original = { model: "binding-fixture-only", system: [{ type: "text", text: "local fixture" }], tools: [{ name: "Bash", input_schema: { type: "object" } }],
      messages: [{ role: "user", content: [{ type: "text", text: prompt }] }] };
    const issued = await send(original);
    assert.equal(issued.status, 200);
    const content: unknown = (await issued.json() as { content: unknown }).content;
    assert.ok(Array.isArray(content) && fake.calls.at(-1)?.issuedThinking, "fixture issued synthetic thinking");
    const replay = (text: string) => ({ ...original,
      system: [{ text: "local fixture", type: "text", cache_control: { type: "ephemeral" } }],
      messages: [{ content: [{ text, type: "text" }], role: "user" }, { content, role: "assistant" },
        { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_phase2_${mode}_bash`, content: "synthetic tool result" }] }],
    });
    const valid = await send(replay(prompt));
    await valid.arrayBuffer();
    assert.equal(valid.status, 200);
    assert.deepEqual(fake.calls.at(-1)?.prefixBinding, [{ path: "messages.1.content.0", state: "matches" }]);
    const wrong = await send(replay(`${prompt} changed`));
    const result: unknown = await wrong.json();
    assert.equal(wrong.status, mode === "error" ? 400 : 200);
    assert.deepEqual(fake.calls.at(-1)?.prefixBinding, [{ path: "messages.1.content.0", state: "differs" }]);
    assert.equal(isObject(result) && Array.isArray(result.input_transformations), mode === "drop_block");
  }
});

test("Phase 2 exit: real clients, real MCP and managed Headroom (offline only)", async (t) => {
  requireOffline();
  const data = process.env.TING_GATE_DATA;
  assert.ok(data, "launcher must provide its disposable data directory");
  assert.ok(existsSync(join(ROOT, ".next", "BUILD_ID")), "build production Next.js before running");
  const root = mkdtempSync(join(data, "clients-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const nextModule = "../../server/next-renderer.ts";
  const { createNextRenderer } = (await import(nextModule)) as { createNextRenderer: () => Promise<Renderer & { close(): Promise<void> }> };
  const renderer = await createNextRenderer();
  t.after(() => renderer.close());
  const report = new Report();
  // One fake upstream and router at a time, each on a data directory of its own.
  let upstream!: Awaited<ReturnType<typeof startGateUpstream>>;
  let router!: GateRouter;
  const nothing = async (): Promise<unknown> => undefined;
  let closeSite = nothing;
  t.after(async () => void await closeSite());
  async function startSite(dir: string) {
    upstream = await startGateUpstream();
    const fake = upstream;
    closeSite = () => fake.close();
    router = await startGateRouter(dir, fake.origin, renderer);
    const own = router;
    closeSite = async () => {
      closeSite = nothing;
      await own.close();
      await fake.close();
    };
    return router.sidecar("start");
  }

  let scenarioOrdinal = 0;
  async function open(label: string, client: "claude" | "opencode", protocol: Protocol, mode: "ccr" | "lossy_inline", failOpen = false, providerKey: string | null = "sk-synthetic-phase2-gate-upstream", manageStep = true) {
    const home = mkdtempSync(join(root, `${label}-`));
    const key = router.profile(label, protocol, mode, failOpen, providerKey);
    const driver = await createGateClient(home, { client, protocol, base: router.base, model: label, key });
    writeFileSync(join(home, "noisy.log"), FIXTURE, { mode: 0o600 });
    return async (phase: string, prompt: string, resume = false, recallHash?: string) => {
      const step = manageStep ? `${label}/${phase}` : "parallel";
      const from = upstream.calls.length;
      const id = `gate-${++scenarioOrdinal}`;
      const scenario: GateScenario = recallHash ? { id, action: "retrieve", hash: recallHash } : {
        id, action: prompt !== INSPECT ? "finish" : mode === "ccr" && !failOpen ? "compress" : "bash",
        prefixBinding: label === "claude-ccr" && prompt === INSPECT,
      };
      upstream.setScenario(scenario);
      if (manageStep) router.step(step);
      try {
        const input = prompt.startsWith("/") ? prompt : `${gatePrompt(id)}\n${prompt}`;
        const result = await driver.run(input, { resume });
        const calls = manageStep ? upstream.calls.slice(from) : upstream.calls.filter((call) => call.scenario === id || call.body?.model === label);
        for (const blocked of result.deniedProxyRequests) console.log("gate-proxy", JSON.stringify({ step: `${label}/${phase}`, ...blocked, status: 403 }));
        console.log("gate-turn", JSON.stringify({ step: `${label}/${phase}`, status: result.status, sessionReported: result.session !== null,
          compactEvent: /"subtype":"compact_boundary"/.test(result.stdout),
          upstream: calls.map((call) => ({ role: call.role, status: call.status, error: call.error, tool: call.replyTool?.kind ?? null,
            ...(call.role === "auxiliary" || call.role === "summary" || call.role === "compaction"
              ? { messages: Array.isArray(call.body?.messages) ? call.body.messages.length : 0, tools: Array.isArray(call.body?.tools) ? call.body.tools.length : 0 } : {}) })) }));
        return {
          result, calls,
          seen: manageStep
            ? router.seen.filter((entry) => entry.step === step)
            : router.seen.filter((entry) => entry.step === "parallel" && entry.body?.model === label),
        };
      } finally {
        if (manageStep) router.step(null);
      }
    };
  }

  type Run = Awaited<ReturnType<Awaited<ReturnType<typeof open>>>>;
  function checkBash(label: string, protocol: Protocol, run: Run, mode: "ccr" | "lossy_inline") {
    const inbound = run.seen.find((entry) => matchesContent(toolSlot(protocol, entry.body), FIXTURE));
    const bash = run.calls.find((call) => call.role === "bash-result");
    const before = toolSlot(protocol, inbound?.body);
    const after = toolSlot(protocol, bash?.body);
    const compressed = inbound !== undefined && bash !== undefined && typeof after !== "undefined" && after !== null &&
      JSON.stringify(after).length < JSON.stringify(before).length && rule(inbound)?.changed === true;
    report.check(`${label}: real Bash tool output compressed`, compressed,
      { status: inbound?.status ?? null, code: inbound?.telemetry?.code ?? null, captured: rule(inbound)?.ccrCapturedCount ?? 0 });
    const prompt = run.calls.find((call) => call.role === "prompt");
    const header = protocol === "openai-responses" ? prompt?.body?.instructions : protocol === "openai-chat" ? prompt?.body?.messages : prompt?.body?.system;
    report.check(`${label}: system and MCP injection`, matchesContent(header, "<ting-router-system>") && matchesContent(header, "<ting-router-mcp>"));
    const marker = ccrMarker(after);
    report.check(`${label}: ${mode} output`, compressed && marker === (mode === "ccr"));
    return { inbound, bash, before, after };
  }

  function checkRecall(label: string, protocol: Protocol, run: Run, original: unknown) {
    const rpc = run.seen.filter((entry) => entry.path === "/mcp" && entry.body?.method === "tools/call");
    const reply = rpc.map(resultOf).find((value) => value !== null) ?? null;
    // Headroom captures the full tool payload, which may include a client wrapper around stdout.
    const originalText = typeof original === "string" ? original : Array.isArray(original) && original.length === 1 &&
      isObject(original[0]) && original[0].type === "text" && typeof original[0].text === "string" ? original[0].text : null;
    const sent = run.calls.find((call) => call.role === "recall-result");
    const forwarded = toolSlot(protocol, sent?.body);
    const matchingInbound = run.seen.find((entry) => (rule(entry)?.exemptToolResults ?? 0) > 0);
    const unmodified = forwarded !== null && JSON.stringify(forwarded) === JSON.stringify(toolSlot(protocol, matchingInbound?.body));
    report.check(`${label}: real MCP retrieved exact original`, reply !== null && reply === originalText && reply.includes(FIXTURE), { calls: rpc.length });
    report.check(`${label}: recall result exempt and forwarded unchanged`, unmodified && matchesContent(forwarded, FIXTURE));
  }

  // Cache markers are the client's: it moves them between turns, and the router must forward them where the client put them.
  // Exclude concurrent OpenCode title requests so index pairing stays aligned.
  function markersMirrored(run: Run) {
    const forwarded = run.seen.filter((entry) => entry.telemetry?.attempts === 1 && requestRole(entry) !== "title");
    const calls = run.calls.filter((call) => call.role !== "title");
    return forwarded.length === calls.length && calls.every((call, i) => {
      const inbound = forwarded[i]!.body;
      return JSON.stringify(cacheMarkers(inbound?.messages)) === JSON.stringify(cacheMarkers(call.body?.messages)) &&
        cacheMarkers(inbound).length === cacheMarkers(call.body).length;
    });
  }

  function checkTitles(label: string, protocol: Protocol, ...runs: Run[]) {
    const titleEntries = runs.flatMap((run) => run.seen).filter((entry) => entry.telemetry && requestRole(entry) === "title");
    const titleCalls = runs.flatMap((run) => run.calls).filter((call) => call.role === "title");
    const fields = protocol === "openai-responses" ? ["instructions", "input"] : protocol === "openai-chat" ? ["messages"] : ["system", "messages"];
    const entriesOk = titleEntries.length > 0 && titleEntries.every((entry) =>
      entry.status === 200 &&
      entry.telemetry?.attempts === 1 &&
      entry.telemetry?.modifierSkipReason === "no_tools" &&
      entry.telemetry?.modifierPipeline === "no_tools" &&
      entry.telemetry?.modifier?.binding === "skipped" &&
      entry.telemetry?.modifier?.profileId === null &&
      entry.telemetry?.modifier?.rules.length === 0,
    );
    const callsOk = titleCalls.length === titleEntries.length && titleCalls.every((call, i) => {
      const inbound = titleEntries[i]!.body;
      return call.status === 200 &&
        call.body !== null &&
        inbound !== null &&
        !matchesContent(call.body, "<ting-router-system>") &&
        !matchesContent(call.body, "<ting-router-mcp>") &&
        fields.every((field) => JSON.stringify(inbound[field]) === JSON.stringify(call.body![field]));
    });
    report.check(`${label}: title requests pass unmodified via no_tools`, entriesOk && callsOk,
      { titleRequests: titleEntries.length, titleCalls: titleCalls.length, statuses: titleEntries.map((e) => e.status) });
  }

  // The repository's referee (tests/support/referees.ts): same text and key order for every earlier item; only cache markers do not count.
  function checkPrefix(label: string, protocol: Protocol, ...runs: Run[]) {
    const calls = runs.flatMap((run) => run.calls).filter((call) => ["prompt", "bash-result", "recall-result", "recall-prompt", "continue"].includes(call.role));
    const pairs = calls.slice(1).map((call, i) => [calls[i]!, call] as const);
    const changed = pairs.findIndex(([earlier, later]) => !earlier.body || !later.body || comparePrefix(protocol, earlier.body, later.body) !== null);
    const mirrored = runs.every(markersMirrored);
    report.check(`${label}: stable upstream prefix`, runs.every((run) => run.calls.some((call) => calls.includes(call))) && pairs.length > 0 && changed === -1 && mirrored,
      { compared: pairs.length, cacheMarkersMatchClient: mirrored,
        identicalIncludingMarkers: pairs.every(([earlier, later]) => strictPrefix(protocol, earlier.body, later.body) === null),
        ...(changed >= 0 ? { changedPair: `${pairs[changed]![0].role}->${pairs[changed]![1].role}` } : {}) });
  }

  async function checkAccounting(label: string, expected: readonly Protocol[]) {
    const rows = await router.accounting();
    const traced = new Map(router.seen.flatMap((entry) => entry.telemetry ? [[entry.telemetry.traceId, entry] as const] : []));
    const contacted = rows.filter((row) => row.contacted === 1);
    const count = (protocol: Protocol) => {
      const own = contacted.filter((row) => row.protocol === protocol);
      return { protocol, attempts: own.length, upstream: upstream.calls.filter((call) => call.protocol === protocol).length,
        inputKnown: own.filter((row) => row.input !== null).length, outputKnown: own.filter((row) => row.output !== null).length };
    };
    const protocols = expected.map(count);
    const joined = upstream.calls.filter((call) => call.reportedModel !== null && rows.filter((row) =>
      row.reported_model === call.reportedModel && row.protocol === call.protocol).length === 1);
    report.check(label, rows.length === upstream.calls.length &&
      contacted.length === rows.length && rows.length > 0 && protocols.every((entry) => entry.attempts > 0 && entry.attempts === entry.upstream) &&
      joined.length === upstream.calls.length &&
      rows.every((row) => typeof row.trace_id === "string" && traced.get(row.trace_id)?.telemetry?.attempts === 1 && row.position === 0 &&
        router.attempts.some((attempt) => attempt.traceId === row.trace_id && attempt.contacted && attempt.format === row.protocol)),
      { rows: rows.length, contacted: contacted.length, upstream: upstream.calls.length, uniqueJoins: joined.length,
        protocols });
  }

  // First, and on a site of its own: no credential was ever stored there, so there is no key file. The other cases start with empty databases.
  const bareData = join(data, "k"); // A short name: the socket of the sidecar is below it.
  const slots = join(data, "sidecars", "headroom");
  mkdirSync(join(bareData, "sidecars", "headroom"), { recursive: true });
  symlinkSync(readlinkSync(join(slots, "current")), join(bareData, "sidecars", "headroom", "current"));
  symlinkSync(join(slots, "versions"), join(bareData, "sidecars", "headroom", "versions"));
  await startSite(bareData);
  try {
    const keyless = await open("claude-keyless", "claude", "anthropic-messages", "ccr", false, null);
    assert.ok(!router.hasProviderKey(), "keyless case needs a data directory without a provider key");
    const bare = await keyless("inspect", INSPECT);
    const bareRequest = bare.seen.find((entry) => entry.telemetry);
    report.check("Keyless provider on a fresh data directory: CCR profile serves the first request", bareRequest?.status === 200,
      { status: bareRequest?.status ?? null, code: bareRequest?.telemetry?.code ?? null, upstreamCalls: bare.calls.length, providerKeyFile: router.hasProviderKey() });
    const { before } = checkBash("Claude keyless", "anthropic-messages", bare, "ccr");
    checkRecall("Claude keyless", "anthropic-messages", bare, before);
    const written = router.contextCounts();
    report.check("Keyless: the context writes created the key file", bare.result.status === 0 && router.hasProviderKey() &&
      (written.prefix_snapshots ?? 0) > 0 && (written.ccr_entries ?? 0) > 0,
      { prefixSnapshots: written.prefix_snapshots ?? 0, ccrEntries: written.ccr_entries ?? 0 });
  } finally {
    printSessionRows(router);
    await checkAccounting("Keyless history.db: attempts match outbound model requests, no hidden calls", ["anthropic-messages"]);
    await closeSite();
  }

  let installed = await startSite(data);
  console.log("gate-runtime", JSON.stringify({ node: process.version, headroom: installed.installedVersion, ipc: installed.ipc, python: installed.python.version, bytes: Buffer.byteLength(FIXTURE) }));

  try {
    // Every case here uses a provider with a synthetic upstream credential.
    // Volatile Responses first; the context store must still be empty before persistent cases.
    for (const protocol of ["openai-responses", "openai-chat", "anthropic-messages"] as const) {
      for (const mode of ["ccr", "lossy_inline"] as const) {
        const label = `oc-${protocol}-${mode}`;
        try {
          const countsBefore = router.contextCounts();
          const run = await open(label, "opencode", protocol, mode);
          const first = await run("inspect", INSPECT);
          const next = first.result.session ? await run("continue", CONTINUE, true) : null;
          const { before } = checkBash(label, protocol, first, mode);
          if (mode === "ccr") checkRecall(label, protocol, first, before);
          report.check(`${label}: real client completed both turns`, first.result.status === 0 && next?.result.status === 0);
          if (next) {
            checkPrefix(label, protocol, first, next);
            checkTitles(label, protocol, first, next);
          } else {
            report.line(`${label}: byte-identical upstream prefix`, "BLOCKED");
            report.line(`${label}: title requests pass unmodified via no_tools`, "BLOCKED");
          }
          if (protocol === "openai-responses" && mode === "ccr") {
            const modelRequests = [...first.seen, ...(next?.seen ?? [])].filter((entry) => entry.path === "/v1/responses" && entry.body !== null);
            const countsAfter = router.contextCounts();
            assert.ok(router.hasProviderKey(), "the context store must be writable, or zero rows would prove nothing");
            report.check("Responses: real client sent store:false and wrote zero context rows",
              modelRequests.length > 0 && modelRequests.every((entry) => entry.body?.store === false) &&
              Object.values(countsBefore).every((count) => count === 0) && sameCounts(countsBefore, countsAfter) &&
              first.seen.some((entry) => resultOf(entry) !== null) && first.seen.some((entry) => (rule(entry)?.ccrCapturedCount ?? 0) > 0),
              { requests: modelRequests.length, storeFalse: modelRequests.filter((entry) => entry.body?.store === false).length,
                contextTablesBefore: Object.keys(countsBefore).length, contextTablesAfter: Object.keys(countsAfter).length,
                contextRowsAfter: Object.values(countsAfter).reduce((sum, n) => sum + n, 0) });
          }
        } catch (error) {
          report.line(`${label}: scenario`, "BLOCKED", { error: error instanceof Error ? error.name : "unknown" });
        }
      }
    }

    const protocol = "anthropic-messages";
    const persisted = router.contextCounts();
    report.check("Positive control: the same context store accepts rows from non-volatile requests",
      (persisted.prefix_snapshots ?? 0) > 0 && (persisted.ccr_entries ?? 0) > 0,
      { prefixSnapshots: persisted.prefix_snapshots ?? 0, ccrEntries: persisted.ccr_entries ?? 0 });
    const run = await open("claude-ccr", "claude", protocol, "ccr");
    const first = await run("inspect", INSPECT);
    const { before, bash } = checkBash("Claude CCR", protocol, first, "ccr");
    checkRecall("Claude CCR", protocol, first, before);
    const bound = bash?.prefixBinding ?? [];
    const issuance = first.calls.find((call) => call.replyTool?.kind === "bash");
    const issuancePrefix = issuance?.body?.messages;
    report.check("Claude: simulated binding verifies returned thinking at its position", bound.length === 1 &&
      Array.isArray(issuancePrefix) && bound[0]?.path === `messages.${issuancePrefix.length}.content.0` && bound[0]?.state === "matches",
      { findings: bound.map(({ path, state }) => ({ path, state })) });
    const next = first.result.session ? await run("continue", CONTINUE, true) : null;
    const oldPid = installed.pid;
    installed = await router.sidecar("restart");
    report.check("Claude: managed restart replaced sidecar PID", oldPid !== null && installed.pid !== null && oldPid !== installed.pid && installed.state === "running");
    const restarted = next?.result.session && bash?.ccrHash ? await run("restart-recall", RECALL, true, bash.ccrHash) : null;
    if (next && restarted) {
      checkRecall("Claude after restart", protocol, restarted, before);
      checkPrefix("Claude including mid-session restart", protocol, first, next, restarted);
      report.check("Claude CCR: three client turns completed", [first, next, restarted].every(({ result }) => result.status === 0));
    } else {
      report.line("Claude: post-restart recall and prefix stability", "BLOCKED");
    }
    if (next?.result.session) {
      const lineages = router.contextCounts().prefix_lineages ?? 0;
      const compact = await run("compact", "/compact", true);
      const afterCompact = await run("post-compact", CONTINUE, true);
      const replayed = [next, ...(restarted ? [restarted] : [])].flatMap((turn) => turn.calls.flatMap((call) => call.prefixBinding));
      report.check("Claude: simulated binding still matches on later turns", replayed.length > 0 && replayed.every(({ state }) => state === "matches"),
        { findings: replayed.length });
      report.check("Claude: headless /compact opens cold lineage in same session", compact.result.status === 0 &&
        /"subtype":"compact_boundary"/.test(compact.result.stdout) &&
        afterCompact.result.status === 0 && afterCompact.result.session === first.result.session &&
        afterCompact.seen.some((entry) => rule(entry)?.frozenItems === 0) && (router.contextCounts().prefix_lineages ?? 0) > lineages,
        { compactRequests: compact.seen.filter((entry) => entry.telemetry).length, postCompactRequests: afterCompact.calls.length });
    } else {
      report.line("Claude: headless /compact without a resumable session", "BLOCKED");
    }

    await router.sidecar("stop");
    const closed = await open("claude-closed", "claude", protocol, "ccr");
    const denied = await closed("sidecar-stop", INSPECT);
    const deniedRequest = denied.seen.find((entry) => entry.telemetry?.code === "context_modifier_failed");
    report.check("Claude: default fail-closed stops the Bash-result request at 503 without attempt", deniedRequest?.status === 503 && deniedRequest.noRetry &&
      deniedRequest.telemetry?.attempts === 0 && requestRole(deniedRequest) === "bash-result" && matchesContent(toolSlot(protocol, deniedRequest.body), FIXTURE),
      { observed503: denied.seen.filter((entry) => entry.status === 503).length, deniedRole: deniedRequest ? requestRole(deniedRequest) : null,
        noRetryHeader: deniedRequest?.noRetry ?? null, attempts: deniedRequest?.telemetry?.attempts ?? null });
    const openClient = await open("claude-open", "claude", protocol, "ccr", true);
    const degraded = await openClient("sidecar-stop", INSPECT);
    const degradedEntry = degraded.seen.find((entry) => matchesContent(toolSlot(protocol, entry.body), FIXTURE));
    const raw = toolSlot(protocol, degradedEntry?.body);
    const degradedUpstream = degraded.calls.find((call) => call.role === "bash-result");
    report.check("Claude: opt-in fail-open forwards exact uncompressed output", !!degradedUpstream && !!raw && rule(degradedEntry)?.degraded === true &&
      JSON.stringify(raw) === JSON.stringify(toolSlot(protocol, degradedUpstream.body)));
    await router.sidecar("start");
    if (degraded.result.session) {
      const recovered = await openClient("sidecar-recovered", CONTINUE, true);
      checkPrefix("Claude recovered fail-open lineage", protocol, degraded, recovered);
      const again = recovered.calls.find((call) => call.role === "continue");
      const unchanged = !!degradedUpstream?.body && !!again?.body && comparePrefix(protocol, degradedUpstream.body, again.body) === null;
      const rawKept = matchesContent(again?.body?.messages, FIXTURE);
      const frozen = Math.max(0, ...recovered.seen.map((entry) => rule(entry)?.frozenItems ?? 0));
      report.check("Claude: recovered sidecar retains raw fallback", !!raw && unchanged && rawKept && frozen > 0, { prefixUnchanged: unchanged, rawOutputKept: rawKept, frozen });
    } else {
      report.line("Claude: recovered sidecar retains raw fallback", "BLOCKED");
    }

    // Parallel real-client run against the managed Headroom sidecar: 4 concurrent clients across independent homes.
    const parallelSpecs = [
      { label: "par-claude-1", client: "claude", protocol: "anthropic-messages" },
      { label: "par-claude-2", client: "claude", protocol: "anthropic-messages" },
      { label: "par-oc-anth", client: "opencode", protocol: "anthropic-messages" },
      { label: "par-oc-chat", client: "opencode", protocol: "openai-chat" },
    ] as const;
    const parallelDrivers = await Promise.all(
      parallelSpecs.map(async (spec) => ({ spec, run: await open(spec.label, spec.client, spec.protocol, "ccr", false, "sk-synthetic-phase2-gate-upstream", false) })),
    );
    router.resetConcurrency();
    router.step("parallel");
    let parallelRuns: { spec: (typeof parallelSpecs)[number]; run: Run }[];
    try {
      parallelRuns = await Promise.all(
        parallelDrivers.map(async ({ spec, run }) => ({ spec, run: await run("inspect", INSPECT) })),
      );
    } finally {
      router.step(null);
    }
    const maxConcurrent = router.maxConcurrency();
    const parallelSeen = router.seen.filter((entry) => entry.step === "parallel");
    const busyOr503 = parallelSeen.filter((entry) => entry.status === 503 || entry.telemetry?.code === "context_busy");
    const parallelMcpCalls = parallelSeen.filter((entry) => entry.path === "/mcp" && entry.body?.method === "tools/call");
    const clientsOk = parallelRuns.every(({ spec, run }) => {
      const inbound = run.seen.find((entry) => matchesContent(toolSlot(spec.protocol, entry.body), FIXTURE));
      const bash = run.calls.find((call) => call.role === "bash-result");
      const before = toolSlot(spec.protocol, inbound?.body);
      const after = toolSlot(spec.protocol, bash?.body);
      const compressed = inbound !== undefined && bash !== undefined && typeof after !== "undefined" && after !== null &&
        JSON.stringify(after).length < JSON.stringify(before).length && rule(inbound)?.changed === true && ccrMarker(after);
      const originalText = typeof before === "string" ? before : Array.isArray(before) && before.length === 1 &&
        isObject(before[0]) && before[0].type === "text" && typeof before[0].text === "string" ? before[0].text : null;
      const hash = bash?.ccrHash ?? null;
      const reply = hash === null ? null : parallelMcpCalls
        .filter((entry) => JSON.stringify(entry.body?.params ?? "").includes(hash))
        .map(resultOf)
        .find((value) => value !== null) ?? null;
      return run.result.status === 0 && compressed && reply !== null && reply === originalText && reply.includes(FIXTURE);
    });
    report.check("Parallel real clients: 4 concurrent sessions compress and recall without 503/context_busy",
      clientsOk && busyOr503.length === 0 && maxConcurrent >= 2,
      { clients: parallelRuns.length, maxConcurrentInference: maxConcurrent, busyOr503: busyOr503.length, mcpCalls: parallelMcpCalls.length,
        statuses: parallelRuns.map(({ spec, run }) => ({ label: spec.label, exit: run.result.status })) });
  } finally {
    printSessionRows(router);
    await checkAccounting("history.db: attempts match outbound model requests, no hidden calls", ["anthropic-messages", "openai-chat", "openai-responses"]);
  }
  assert.ok(!report.failed, "one or more exit conditions were not proven; see gate-check lines");
});
