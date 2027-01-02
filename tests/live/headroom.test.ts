import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openDatabase } from "../../server/database.ts";
import type { RequestRecord } from "../../server/inference/telemetry.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { HeadroomSidecarManager } from "../../server/sidecars/headroom-manager.ts";
import { parseUpstreamUrl } from "../../server/upstream-url.ts";
import { tempDir } from "../support/temp.ts";
import {
  buildHeadroomLog,
  inspectHeadroomCompress,
  inspectHeadroomPassthrough,
  judgeHeadroomCompress,
  judgeHeadroomPassthrough,
  matchAnswerFormat,
  type InspectCompressInput,
} from "./headroom.ts";
import {
  HEADROOM_CACHE_ENV,
  HEADROOM_VERSION,
  inspectPreparedHeadroom,
  linkHeadroomCache,
  prepareHeadroomCache,
  PyPiOnlyEgress,
  resolveHeadroomCache,
} from "./headroom-cache.ts";
import { parseCommand, UsageError } from "./plan.ts";
import { planCost } from "./pricing.ts";

const SECRET = "HR-A1B2C3D4E5";
const CONT = "CONT-1122334455";
const HASH = "880f5401d282b727e56c184d";
const FULL_LOG = buildHeadroomLog(SECRET);
const COMPRESSED_LOG = `[118 lines omitted: 118 INFO]\n[132 lines compressed to 14. Retrieve more: hash=${HASH}]`;

function makePreparedCache(t: TestContext, version = HEADROOM_VERSION): string {
  const dir = tempDir();
  t.after(dir.remove);
  const slot = join(dir.path, "sidecars", "headroom", "versions", `${version}-test`);
  mkdirSync(join(slot, "venv", "bin"), { recursive: true });
  writeFileSync(join(slot, "meta.json"), JSON.stringify({ version, installedAt: 1 }));
  writeFileSync(join(slot, "venv", "bin", "python"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  symlinkSync(slot, join(dir.path, "sidecars", "headroom", "current"));
  return dir.path;
}

function baseRecord(overrides: Partial<RequestRecord> = {}): RequestRecord {
  return {
    traceId: "t1",
    startedAt: 1,
    protocol: "anthropic-messages",
    stream: true,
    keyId: "k1",
    route: { kind: "combo", id: "c1" },
    alias: "live-smoke",
    session: "claude-code",
    modifier: {
      profileId: "p1",
      revision: 1,
      binding: "new",
      rules: [{ type: "headroom-compress", version: 1, changed: true, bytesBefore: 14000, bytesAfter: 1600, degraded: false }],
    },
    modifierPipeline: "applied",
    modifierSkipReason: null,
    mcpCheck: "passed",
    attempts: 1,
    outcome: "completed",
    status: 200,
    code: null,
    durationMs: 10,
    ...overrides,
  };
}

function baseCompressInput(): InspectCompressInput {
  const sys = [{ type: "text", text: "base" }, { type: "text", text: "<ting-router-system>p</ting-router-system>" }, { type: "text", text: "<ting-router-mcp>m</ting-router-mcp>" }];
  const tools = [{ name: "Bash" }, { name: "mcp__ting-router__ting_router_retrieve_context" }];
  const u1 = { role: "user", content: [{ type: "text", text: "find audit_code" }] };
  const a1 = { role: "assistant", content: [{ type: "tool_use", id: "call_sh", name: "Bash", input: { command: "cat service.log" } }] };
  const u2In = { role: "user", content: [{ type: "tool_result", tool_use_id: "call_sh", content: FULL_LOG }] };
  const u2Out = { role: "user", content: [{ type: "tool_result", tool_use_id: "call_sh", content: COMPRESSED_LOG }] };
  const a2 = { role: "assistant", content: [{ type: "tool_use", id: "call_ret", name: "mcp__ting-router__ting_router_retrieve_context", input: { hash: HASH } }] };
  const u3 = { role: "user", content: [{ type: "tool_result", tool_use_id: "call_ret", content: FULL_LOG }] };
  const a3 = { role: "assistant", content: [{ type: "text", text: SECRET }] };
  const u4 = { role: "user", content: [{ type: "text", text: `Reply ${CONT}` }] };

  const inbound = [
    { tools, messages: [u1] },
    { tools, messages: [u1, a1, u2In] },
    { tools, messages: [u1, a1, u2In, a2, u3] },
    { tools, messages: [u1, a1, u2In, a2, u3, a3, u4] },
  ];
  const outbound = [
    { system: sys, tools, messages: [u1] },
    { system: sys, tools, messages: [u1, a1, u2Out] },
    { system: sys, tools, messages: [u1, a1, u2Out, a2, u3] },
    { system: sys, tools, messages: [u1, a1, u2Out, a2, u3, a3, u4] },
  ];
  const requests = [
    baseRecord({ traceId: "t1", modifier: { profileId: "p1", revision: 1, binding: "new", rules: [{ type: "headroom-compress", version: 1, changed: false, bytesBefore: 100, bytesAfter: 100, degraded: false }] } }),
    baseRecord({ traceId: "t2" }),
    baseRecord({ traceId: "t3", modifier: { profileId: "p1", revision: 1, binding: "existing", rules: [{ type: "headroom-compress", version: 1, changed: false, bytesBefore: 100, bytesAfter: 100, degraded: false }] } }),
    baseRecord({ traceId: "t4", modifier: { profileId: "p1", revision: 1, binding: "existing", rules: [{ type: "headroom-compress", version: 1, changed: false, bytesBefore: 100, bytesAfter: 100, degraded: false }] } }),
  ];
  return {
    protocol: "anthropic-messages",
    secretCode: SECRET,
    continueToken: CONT,
    turn1Calls: [
      { id: "call_sh", name: "Bash", succeeded: true, output: COMPRESSED_LOG },
      { id: "call_ret", name: "mcp__ting-router__ting_router_retrieve_context", succeeded: true, output: FULL_LOG },
    ],
    turn1Text: SECRET,
    turn2Text: CONT,
    turn1Posts: 3,
    inbound,
    outbound,
    requests,
    perRequestUsage: [
      { input: 2000, cacheRead: 0 },
      { input: 2500, cacheRead: 1900 },
      { input: 6000, cacheRead: 2400 },
      { input: 6100, cacheRead: 5900 },
    ],
  };
}

function mutableCompressInput(): Omit<InspectCompressInput, "inbound" | "outbound" | "requests"> & {
  inbound: (Record<string, unknown> | undefined)[];
  outbound: (Record<string, unknown> | undefined)[];
  requests: (RequestRecord | undefined)[];
} {
  const base = baseCompressInput();
  return {
    ...base,
    inbound: [...base.inbound],
    outbound: [...base.outbound],
    requests: [...base.requests],
  };
}

const OK_CTX = { turn1Finished: true, turn2Finished: true, answersComplete: true, requestCount: true, clientConfined: true };

test("Headroom tier pricing matches approved estimates from pricing.ts", () => {
  const ds = parseCommand("deepseek", ["--tier", "headroom"]).plan.cases;
  const or = parseCommand("openrouter", ["--tier", "headroom"]).plan.cases;
  assert.equal(ds.length, 8);
  assert.equal(or.length, 8);
  assert.equal(planCost("deepseek", ds, 0), "CNY 0.289152 off-peak / 0.578304 peak");
  assert.equal(planCost("deepseek", ds, 0, true), "CNY 0.264576 off-peak / 0.529152 peak");
  assert.equal(planCost("openrouter", or, 0), "USD 0.030144");
  assert.equal(planCost("openrouter", or, 0, true), "USD 0.027072");
});

test("Headroom cache path resolution, validation, reuse, and offline missing refusal", async (t) => {
  const repo = tempDir();
  const outside = tempDir();
  t.after(() => { repo.remove(); outside.remove(); });

  assert.throws(() => resolveHeadroomCache({ [HEADROOM_CACHE_ENV]: "relative/cache" }, repo.path), UsageError);
  assert.throws(() => resolveHeadroomCache({ [HEADROOM_CACHE_ENV]: join(repo.path, "cache") }, repo.path), UsageError);
  symlinkSync(repo.path, join(outside.path, "link-to-repo"));
  assert.throws(() => resolveHeadroomCache({ [HEADROOM_CACHE_ENV]: join(outside.path, "link-to-repo", "sub") }, repo.path), UsageError);
  assert.equal(resolveHeadroomCache({ XDG_CACHE_HOME: outside.path }, repo.path), join(outside.path, "ting-router-live-smoke", "headroom"));

  const prepared = makePreparedCache(t);
  assert.equal(inspectPreparedHeadroom(prepared).ready, true);
  assert.equal(inspectPreparedHeadroom(outside.path).ready, false);
  const wrongVersion = makePreparedCache(t, "0.46.0");
  assert.equal(inspectPreparedHeadroom(wrongVersion).ready, false);

  const stateDir = tempDir();
  t.after(stateDir.remove);
  linkHeadroomCache(prepared, stateDir.path);
  assert.equal(inspectPreparedHeadroom(stateDir.path).ready, true);

  let installed = 0;
  let said = "";
  const reused = await prepareHeadroomCache({
    env: { [HEADROOM_CACHE_ENV]: prepared },
    rehearse: true,
    repository: repo.path,
    signal: new AbortController().signal,
    say: (text) => { said += `${text}\n`; },
    install: async () => { installed += 1; },
  });
  assert.equal(reused, prepared);
  assert.equal(installed, 0);
  assert.match(said, /reusing cache/);

  await assert.rejects(
    prepareHeadroomCache({
      env: { [HEADROOM_CACHE_ENV]: join(outside.path, "missing") },
      rehearse: true,
      repository: repo.path,
      signal: new AbortController().signal,
      say: () => undefined,
      install: async () => { installed += 1; },
    }),
    (err) => err instanceof UsageError && /missing/i.test(err.message) && /offline/i.test(err.message),
  );
  assert.equal(installed, 0);

  let installCalled = 0;
  let liveSaid = "";
  const liveCache = join(outside.path, "new-cache");
  await assert.rejects(
    prepareHeadroomCache({
      env: { [HEADROOM_CACHE_ENV]: liveCache },
      rehearse: false,
      repository: repo.path,
      signal: new AbortController().signal,
      say: (text) => { liveSaid += `${text}\n`; },
      install: async () => { installCalled += 1; },
    }),
    UsageError,
  );
  assert.equal(installCalled, 1);
  assert.match(liveSaid, /1 GB/);
  assert.match(liveSaid, /Python 3\.11\+/);
});

test("PyPiOnlyEgress refuses non-PyPI tunnels and all HTTP requests", async () => {
  const egress = new PyPiOnlyEgress({} as never, {} as never, new Set());
  await assert.rejects(egress.openTunnel({ host: "api.deepseek.com", port: 443 }, new AbortController().signal), { code: "upstream_not_allowed" });
  await assert.rejects(egress.openTunnel({ host: "pypi.org", port: 80 }, new AbortController().signal), { code: "upstream_not_allowed" });
  await assert.rejects(egress.request({ url: parseUpstreamUrl("https://api.deepseek.com/v1/messages"), method: "POST", headers: {}, signal: new AbortController().signal }), { code: "upstream_not_allowed" });
});

test("Headroom compression verdict branches cover green and every red category without leaking content", () => {
  assert.equal(matchAnswerFormat(SECRET, SECRET), "exact");
  assert.equal(matchAnswerFormat(`**\`${SECRET}\`**`, SECRET), "wrapped");
  assert.equal(matchAnswerFormat(`The code is ${SECRET}`, SECRET), "other");

  // Green
  const okInput = baseCompressInput();
  const okReport = inspectHeadroomCompress(okInput);
  assert.deepEqual(judgeHeadroomCompress(okReport, OK_CTX), { outcome: "passed", category: "none" });
  assert.equal(okReport.compressed, true);
  assert.equal(okReport.secretRemovedBeforeUpstream, true);
  assert.equal(okReport.ccrMarkerObserved, true);
  assert.equal(okReport.retrieved, true);
  assert.equal(okReport.retrievedContentMatched, true);
  assert.equal(okReport.retrievedRecompressed, false);
  assert.equal(okReport.prefixPreserved, true);
  assert.equal(okReport.continueCacheRead, 5900);
  assert.ok(okReport.continueHitRatio !== null && okReport.continueHitRatio > 0.9);
  const serialized = JSON.stringify(okReport);
  for (const forbidden of [SECRET, CONT, HASH, "transient timeout", "<ting-router-system>"]) {
    assert.ok(!serialized.includes(forbidden), `report leaked ${forbidden}`);
  }

  // cache_control move on Anthropic does NOT trigger headroom_prefix_changed
  const movedCache = mutableCompressInput();
  const movedOut3 = structuredClone(movedCache.outbound[3]!) as { messages: Array<{ content: Array<Record<string, unknown>> }> };
  movedOut3.messages[0]!.content[0]!.cache_control = { type: "ephemeral" };
  movedCache.outbound[3] = movedOut3;
  assert.equal(judgeHeadroomCompress(inspectHeadroomCompress(movedCache), OK_CTX).outcome, "passed");

  // headroom_unverified: no retrieve call
  const noRetrieve = mutableCompressInput();
  noRetrieve.turn1Calls = [noRetrieve.turn1Calls[0]!];
  noRetrieve.outbound = noRetrieve.outbound.slice(0, 3);
  noRetrieve.inbound = noRetrieve.inbound.slice(0, 3);
  noRetrieve.requests = noRetrieve.requests.slice(0, 3);
  noRetrieve.turn1Posts = 2;
  assert.deepEqual(judgeHeadroomCompress(inspectHeadroomCompress(noRetrieve), OK_CTX), { outcome: "headroom_unverified", category: "headroom_unverified" });

  // headroom_unverified: retrieve called with a wrong/unobserved hash only
  const wrongHash = mutableCompressInput();
  for (const idx of [2, 3]) {
    const outClone = structuredClone(wrongHash.outbound[idx]!) as { messages: Array<{ content: Array<{ input?: { hash?: string } }> }> };
    outClone.messages[3]!.content[0]!.input!.hash = "deadbeef0000000000000000";
    wrongHash.outbound[idx] = outClone;
    const inClone = structuredClone(wrongHash.inbound[idx]!) as { messages: Array<{ content: Array<{ input?: { hash?: string } }> }> };
    inClone.messages[3]!.content[0]!.input!.hash = "deadbeef0000000000000000";
    wrongHash.inbound[idx] = inClone;
  }
  assert.deepEqual(judgeHeadroomCompress(inspectHeadroomCompress(wrongHash), OK_CTX), { outcome: "headroom_unverified", category: "headroom_unverified" });

  // model_wrong_answer: retrieved cleanly but wrong answer text
  const wrongAnswer = mutableCompressInput();
  wrongAnswer.turn1Text = "HR-0000000000";
  assert.deepEqual(judgeHeadroomCompress(inspectHeadroomCompress(wrongAnswer), OK_CTX), { outcome: "model_wrong_answer", category: "model_wrong_answer" });

  // headroom_compression_missing: secret retained / uncompressed / degraded / missing injection
  const noCompress = mutableCompressInput();
  noCompress.outbound[1] = noCompress.inbound[1];
  assert.deepEqual(judgeHeadroomCompress(inspectHeadroomCompress(noCompress), OK_CTX), { outcome: "failed", category: "headroom_compression_missing" });
  const degraded = mutableCompressInput();
  degraded.requests[1] = baseRecord({ modifier: { profileId: "p1", revision: 1, binding: "existing", rules: [{ type: "headroom-compress", version: 1, changed: true, bytesBefore: 14000, bytesAfter: 1600, degraded: true }] } });
  assert.deepEqual(judgeHeadroomCompress(inspectHeadroomCompress(degraded), OK_CTX), { outcome: "failed", category: "headroom_compression_missing" });
  const noMcp = mutableCompressInput();
  noMcp.requests[0] = baseRecord({ mcpCheck: "warned" });
  assert.deepEqual(judgeHeadroomCompress(inspectHeadroomCompress(noMcp), OK_CTX), { outcome: "failed", category: "headroom_compression_missing" });

  // headroom_retrieve_mismatch: corrupted content or recompressed retrieve result
  const badRetrieve = mutableCompressInput();
  badRetrieve.turn1Calls = [badRetrieve.turn1Calls[0]!, { ...badRetrieve.turn1Calls[1]!, output: "corrupted" }];
  assert.deepEqual(judgeHeadroomCompress(inspectHeadroomCompress(badRetrieve), OK_CTX), { outcome: "failed", category: "headroom_retrieve_mismatch" });
  const recompressed = mutableCompressInput();
  const recompOut = structuredClone(recompressed.outbound[2]!) as { messages: Array<{ content: Array<{ content?: string }> }> };
  recompOut.messages[4]!.content[0]!.content = `${FULL_LOG}\n[10 lines compressed to 2. Retrieve more: hash=aaaaaaaaaaaaaaaaaaaaaaaa]`;
  recompressed.outbound[2] = recompOut;
  assert.deepEqual(judgeHeadroomCompress(inspectHeadroomCompress(recompressed), OK_CTX), { outcome: "failed", category: "headroom_retrieve_mismatch" });

  // headroom_prefix_changed: mutated message on Turn 2
  const drift = mutableCompressInput();
  const driftOut = structuredClone(drift.outbound[3]!) as { messages: Array<{ content: Array<{ text?: string }> }> };
  driftOut.messages[0]!.content[0]!.text = "changed prompt";
  drift.outbound[3] = driftOut;
  const driftReport = inspectHeadroomCompress(drift);
  assert.equal(driftReport.prefixChangedBy, "gateway");
  assert.deepEqual(judgeHeadroomCompress(driftReport, OK_CTX), { outcome: "failed", category: "headroom_prefix_changed" });
});

test("Headroom passthrough verdict branches cover green and modified/injected failures", () => {
  const inbound = { model: "deepseek-flash", messages: [{ role: "user", content: "Join A and B" }] };
  const skipped = baseRecord({ modifier: null, modifierPipeline: "no_tools", modifierSkipReason: "no_tools", mcpCheck: null });

  const green = inspectHeadroomPassthrough({ client: "claude", protocol: "anthropic-messages", inbound, outbound: structuredClone(inbound), request: skipped, sessionBindings: 0 });
  assert.equal(green.untouched, true);
  assert.deepEqual(judgeHeadroomPassthrough(green, true), { outcome: "passed", category: "none" });
  assert.deepEqual(judgeHeadroomPassthrough(green, false), { outcome: "failed", category: "marker_missing" });

  const injected = inspectHeadroomPassthrough({
    client: "claude", protocol: "anthropic-messages", inbound,
    outbound: { ...inbound, system: [{ type: "text", text: "<ting-router-system>x</ting-router-system>" }] },
    request: skipped, sessionBindings: 0,
  });
  assert.equal(injected.injectionDetected, true);
  assert.deepEqual(judgeHeadroomPassthrough(injected, true), { outcome: "failed", category: "headroom_passthrough_modified" });

  const withMarker = inspectHeadroomPassthrough({
    client: "claude", protocol: "anthropic-messages", inbound,
    outbound: { ...inbound, messages: [{ role: "user", content: `<<ccr:${HASH}>>` }] },
    request: skipped, sessionBindings: 0,
  });
  assert.equal(withMarker.compressionMarkerDetected, true);
  assert.deepEqual(judgeHeadroomPassthrough(withMarker, true), { outcome: "failed", category: "headroom_passthrough_modified" });

  const withBinding = inspectHeadroomPassthrough({
    client: "claude", protocol: "anthropic-messages", inbound, outbound: structuredClone(inbound), request: skipped, sessionBindings: 1,
  });
  assert.deepEqual(judgeHeadroomPassthrough(withBinding, true), { outcome: "failed", category: "headroom_passthrough_modified" });

  const applied = inspectHeadroomPassthrough({
    client: "claude", protocol: "anthropic-messages", inbound, outbound: structuredClone(inbound),
    request: baseRecord({ modifierPipeline: "applied", modifierSkipReason: null }), sessionBindings: 0,
  });
  assert.deepEqual(judgeHeadroomPassthrough(applied, true), { outcome: "failed", category: "headroom_passthrough_modified" });
});

test("Headroom installer and sidecar environments exclude provider keys", async (t) => {
  const synthDs = "sk-synthetic-ds-isolation-check-12345";
  const synthOr = `sk-or-v1-${"f".repeat(64)}`;
  const prevDs = process.env.DEEPSEEK_API_KEY;
  const prevOr = process.env.OPENROUTER_API_KEY;
  process.env.DEEPSEEK_API_KEY = synthDs;
  process.env.OPENROUTER_API_KEY = synthOr;
  t.after(() => {
    if (prevDs === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = prevDs;
    if (prevOr === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prevOr;
  });

  const dir = tempDir();
  const scratch = tempDir();
  t.after(() => { dir.remove(); scratch.remove(); });
  const envDumpPath = join(scratch.path, "sidecar-env.txt");
  const runDir = join(scratch.path, "run");
  mkdirSync(runDir, { mode: 0o700 });
  const db = openDatabase(join(scratch.path, "install.db"));
  const secrets = new SecretStore(db, join(scratch.path, "install.key"));
  const egress = new PyPiOnlyEgress(db, secrets, new Set());
  let capturedInstallerEnv: NodeJS.ProcessEnv | null = null;
  const manager = new HeadroomSidecarManager({
    dataDir: dir.path,
    runDir,
    egress,
    pinnedVersion: HEADROOM_VERSION,
    onLog: () => undefined,
    installBackend: async (ctx) => {
      capturedInstallerEnv = { ...ctx.installerEnv };
      throw new Error("stop after capturing installerEnv");
    },
  });
  t.after(async () => {
    await manager.close();
    await egress.close();
    db.close();
  });

  await assert.rejects(manager.install({ version: HEADROOM_VERSION }));
  assert.ok(capturedInstallerEnv !== null);
  const installerText = JSON.stringify(capturedInstallerEnv);
  for (const forbidden of ["DEEPSEEK_API_KEY", "OPENROUTER_API_KEY", synthDs, synthOr]) {
    assert.ok(!installerText.includes(forbidden), `installerEnv leaked ${forbidden}`);
  }

  // Verify the spawned sidecar process environment also excludes provider keys.
  const slot = join(dir.path, "sidecars", "headroom", "versions", `${HEADROOM_VERSION}-envtest`);
  mkdirSync(join(slot, "venv", "bin"), { recursive: true });
  writeFileSync(join(slot, "meta.json"), JSON.stringify({ version: HEADROOM_VERSION, installedAt: 1 }));
  writeFileSync(join(slot, "venv", "bin", "python"), `#!/bin/sh\nenv > '${envDumpPath}'\nexit 1\n`, { mode: 0o755 });
  symlinkSync(slot, join(dir.path, "sidecars", "headroom", "current"));
  await assert.rejects(manager.start());
  const sidecarEnv = readFileSync(envDumpPath, "utf8");
  for (const forbidden of ["DEEPSEEK_API_KEY", "OPENROUTER_API_KEY", synthDs, synthOr]) {
    assert.ok(!sidecarEnv.includes(forbidden), `sidecar env leaked ${forbidden}`);
  }
});
