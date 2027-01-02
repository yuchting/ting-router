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
  matchAnswerFormat,
  type InspectCompressInput,
  type InspectFailopenInput,
  type InspectLosslessInput,
  type InspectLossyInput,
  type InspectRestartInput,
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

test("Headroom-ext tier pricing matches approved estimates from pricing.ts", () => {
  const ds = parseCommand("deepseek", ["--tier", "headroom-ext"]).plan.cases;
  const or = parseCommand("openrouter", ["--tier", "headroom-ext"]).plan.cases;
  assert.equal(ds.length, 8);
  assert.equal(or.length, 8);
  assert.equal(planCost("deepseek", ds, 0), "CNY 0.337344 off-peak / 0.674688 peak");
  assert.equal(planCost("deepseek", ds, 0, true), "CNY 0.308672 off-peak / 0.617344 peak");
  assert.equal(planCost("openrouter", or, 0), "USD 0.035168");
  assert.equal(planCost("openrouter", or, 0, true), "USD 0.031584");
});

test("Headroom-ext lossless verdict branches cover 0-byte saving green and every red/unverified category", () => {
  const survive = "ERR-1122AABBCC";
  const fullLog = buildHeadroomLog(SECRET, survive);
  const sys = [{ type: "text", text: "base" }, { type: "text", text: "<ting-router-system>p</ting-router-system>" }];
  const tools = [{ name: "Bash" }, { name: "mcp__ting-router__ting_router_retrieve_context" }];
  const u1 = { role: "user", content: [{ type: "text", text: "find error_code" }] };
  const a1 = { role: "assistant", content: [{ type: "tool_use", id: "call_sh", name: "Bash", input: { command: "cat service.log" } }] };
  const u2 = { role: "user", content: [{ type: "tool_result", tool_use_id: "call_sh", content: fullLog }] };
  const a2 = { role: "assistant", content: [{ type: "text", text: survive }] };
  const u3 = { role: "user", content: [{ type: "text", text: `Reply ${CONT}` }] };
  const makeInput = (): InspectLosslessInput => ({
    protocol: "anthropic-messages",
    surviveCode: survive,
    continueToken: CONT,
    turn1Calls: [{ id: "call_sh", name: "Bash", succeeded: true, output: fullLog }],
    turn1Text: survive,
    turn2Text: CONT,
    turn1Posts: 2,
    inbound: [{ tools, messages: [u1] }, { tools, messages: [u1, a1, u2] }, { tools, messages: [u1, a1, u2, a2, u3] }],
    outbound: [{ system: sys, tools, messages: [u1] }, { system: sys, tools, messages: [u1, a1, u2] }, { system: sys, tools, messages: [u1, a1, u2, a2, u3] }],
    requests: [
      baseRecord({ traceId: "t1", modifier: { profileId: "p1", revision: 1, binding: "new", rules: [{ type: "headroom-compress", version: 1, changed: false, bytesBefore: 100, bytesAfter: 100, liveItems: 1, degraded: false }] } }),
      baseRecord({ traceId: "t2", modifier: { profileId: "p1", revision: 1, binding: "existing", rules: [{ type: "headroom-compress", version: 1, changed: false, bytesBefore: 14080, bytesAfter: 14080, liveItems: 2, degraded: false }] } }),
      baseRecord({ traceId: "t3", modifier: { profileId: "p1", revision: 1, binding: "existing", rules: [{ type: "headroom-compress", version: 1, changed: false, bytesBefore: 14200, bytesAfter: 14200, liveItems: 2, degraded: false }] } }),
    ],
    perRequestUsage: [{ input: 2000, cacheRead: 0 }, { input: 6000, cacheRead: 1900 }, { input: 6100, cacheRead: 5900 }],
  });

  // Green with 0-byte saving and no <ting-router-mcp> required
  const green = inspectHeadroomLossless(makeInput());
  assert.equal(green.inboundToolBytes, green.outboundToolBytes);
  assert.equal(green.ruleRan, true);
  assert.equal(green.markerAbsent, true);
  assert.deepEqual(judgeHeadroomLossless(green, OK_CTX), { outcome: "passed", category: "none" });
  const json = JSON.stringify(green);
  for (const forbidden of [survive, SECRET, CONT, HASH, "transient timeout"]) assert.ok(!json.includes(forbidden));

  // Anthropic cache_control move remains green
  const moved = makeInput();
  const movedOut = [...moved.outbound];
  const out2 = structuredClone(movedOut[2]!) as { messages: Array<{ content: Array<Record<string, unknown>> }> };
  out2.messages[0]!.content[0]!.cache_control = { type: "ephemeral" };
  movedOut[2] = out2;
  assert.deepEqual(judgeHeadroomLossless(inspectHeadroomLossless({ ...moved, outbound: movedOut }), OK_CTX), { outcome: "passed", category: "none" });

  // Unexpected marker in lossless mode
  const withMarker = makeInput();
  const markerOut = [...withMarker.outbound];
  const m1 = structuredClone(markerOut[1]!) as { messages: Array<{ content: Array<{ content?: string }> }> };
  m1.messages[2]!.content[0]!.content = `${fullLog}\n[132 lines compressed to 14. Retrieve more: hash=${HASH}]`;
  markerOut[1] = m1;
  assert.deepEqual(judgeHeadroomLossless(inspectHeadroomLossless({ ...withMarker, outbound: markerOut }), OK_CTX), { outcome: "failed", category: "headroom_unexpected_marker" });

  // Degraded rule -> headroom_rule_not_applied
  const degraded = makeInput();
  const degReq = [...degraded.requests];
  degReq[1] = baseRecord({ traceId: "t2", modifier: { profileId: "p1", revision: 1, binding: "existing", rules: [{ type: "headroom-compress", version: 1, changed: false, bytesBefore: 14080, bytesAfter: 14080, liveItems: 2, degraded: true, degradedReason: "sidecar_error" }] } });
  assert.deepEqual(judgeHeadroomLossless(inspectHeadroomLossless({ ...degraded, requests: degReq }), OK_CTX), { outcome: "failed", category: "headroom_rule_not_applied" });

  // Missing MCP check -> headroom_rule_not_applied
  const noMcp = makeInput();
  const noMcpReq = [...noMcp.requests];
  noMcpReq[0] = baseRecord({ traceId: "t1", mcpCheck: "warned" });
  assert.deepEqual(judgeHeadroomLossless(inspectHeadroomLossless({ ...noMcp, requests: noMcpReq }), OK_CTX), { outcome: "failed", category: "headroom_rule_not_applied" });

  // Missing audit rule -> headroom_rule_not_applied
  const noRule = makeInput();
  const noRuleReq = [...noRule.requests];
  noRuleReq[1] = baseRecord({ traceId: "t2", modifier: { profileId: "p1", revision: 1, binding: "existing", rules: [] } });
  assert.deepEqual(judgeHeadroomLossless(inspectHeadroomLossless({ ...noRule, requests: noRuleReq }), OK_CTX), { outcome: "failed", category: "headroom_rule_not_applied" });

  // Prefix changed
  const drift = makeInput();
  const driftOut = [...drift.outbound];
  const d2 = structuredClone(driftOut[2]!) as { messages: Array<{ content: Array<{ text?: string }> }> };
  d2.messages[0]!.content[0]!.text = "changed";
  driftOut[2] = d2;
  assert.deepEqual(judgeHeadroomLossless(inspectHeadroomLossless({ ...drift, outbound: driftOut }), OK_CTX), { outcome: "failed", category: "headroom_prefix_changed" });

  // Shell not used -> headroom_unverified
  const noShell = makeInput();
  assert.deepEqual(judgeHeadroomLossless(inspectHeadroomLossless({ ...noShell, turn1Calls: [], inbound: noShell.inbound.slice(0, 1), outbound: noShell.outbound.slice(0, 1), requests: noShell.requests.slice(0, 1), turn1Posts: 1 }), OK_CTX), { outcome: "headroom_unverified", category: "headroom_unverified" });

  // Wrong answer / wrong continue token -> model_wrong_answer
  assert.deepEqual(judgeHeadroomLossless(inspectHeadroomLossless({ ...makeInput(), turn1Text: "ERR-0000000000" }), OK_CTX), { outcome: "model_wrong_answer", category: "model_wrong_answer" });
  assert.deepEqual(judgeHeadroomLossless(inspectHeadroomLossless({ ...makeInput(), turn2Text: "CONT-0000000000" }), OK_CTX), { outcome: "model_wrong_answer", category: "model_wrong_answer" });
});

test("Headroom-ext lossy_inline verdict branches cover green and every red/unverified category", () => {
  const survive = "ERR-1122AABBCC";
  const fullLog = buildHeadroomLog(SECRET, survive);
  const lossyLog = `ERROR request_id=req-0010 msg=error_code=${survive} transient timeout\n[118 lines omitted: 118 INFO]`;
  const sys = [{ type: "text", text: "base" }, { type: "text", text: "<ting-router-system>p</ting-router-system>" }];
  const tools = [{ name: "Bash" }, { name: "mcp__ting-router__ting_router_retrieve_context" }];
  const u1 = { role: "user", content: [{ type: "text", text: "find error_code" }] };
  const a1 = { role: "assistant", content: [{ type: "tool_use", id: "call_sh", name: "Bash", input: { command: "cat service.log" } }] };
  const u2In = { role: "user", content: [{ type: "tool_result", tool_use_id: "call_sh", content: fullLog }] };
  const u2Out = { role: "user", content: [{ type: "tool_result", tool_use_id: "call_sh", content: lossyLog }] };
  const a2 = { role: "assistant", content: [{ type: "text", text: survive }] };
  const u3 = { role: "user", content: [{ type: "text", text: `Reply ${CONT}` }] };
  const makeInput = (): InspectLossyInput => ({
    protocol: "anthropic-messages",
    surviveCode: survive,
    secretCode: SECRET,
    continueToken: CONT,
    turn1Calls: [{ id: "call_sh", name: "Bash", succeeded: true, output: lossyLog }],
    turn1Text: survive,
    turn2Text: CONT,
    turn1Posts: 2,
    inbound: [{ tools, messages: [u1] }, { tools, messages: [u1, a1, u2In] }, { tools, messages: [u1, a1, u2In, a2, u3] }],
    outbound: [{ system: sys, tools, messages: [u1] }, { system: sys, tools, messages: [u1, a1, u2Out] }, { system: sys, tools, messages: [u1, a1, u2Out, a2, u3] }],
    requests: [baseRecord({ traceId: "t1" }), baseRecord({ traceId: "t2" }), baseRecord({ traceId: "t3" })],
    perRequestUsage: [{ input: 2000, cacheRead: 0 }, { input: 2500, cacheRead: 1900 }, { input: 2600, cacheRead: 2400 }],
  });

  const green = inspectHeadroomLossy(makeInput());
  assert.equal(green.compressed, true);
  assert.equal(green.surviveValueRetained, true);
  assert.equal(green.secretRemovedBeforeUpstream, true);
  assert.equal(green.markerAbsent, true);
  assert.deepEqual(judgeHeadroomLossy(green, OK_CTX), { outcome: "passed", category: "none" });
  for (const forbidden of [survive, SECRET, CONT, HASH, "transient timeout"]) assert.ok(!JSON.stringify(green).includes(forbidden));

  // Unexpected marker
  const markerIn = makeInput();
  const markerOut = [...markerIn.outbound];
  const m1 = structuredClone(markerOut[1]!) as { messages: Array<{ content: Array<{ content?: string }> }> };
  m1.messages[2]!.content[0]!.content = `${lossyLog}\n[132 lines compressed to 14. Retrieve more: hash=${HASH}]`;
  markerOut[1] = m1;
  assert.deepEqual(judgeHeadroomLossy(inspectHeadroomLossy({ ...markerIn, outbound: markerOut }), OK_CTX), { outcome: "failed", category: "headroom_unexpected_marker" });

  // Not smaller -> headroom_compression_missing
  const notSmaller = makeInput();
  assert.deepEqual(judgeHeadroomLossy(inspectHeadroomLossy({ ...notSmaller, outbound: [notSmaller.outbound[0], notSmaller.inbound[1], notSmaller.outbound[2]] }), OK_CTX), { outcome: "failed", category: "headroom_compression_missing" });

  // Surviving value dropped -> headroom_compression_missing
  const dropped = makeInput();
  const dropOut = [...dropped.outbound];
  const dr1 = structuredClone(dropOut[1]!) as { messages: Array<{ content: Array<{ content?: string }> }> };
  dr1.messages[2]!.content[0]!.content = "[118 lines omitted: 118 INFO]";
  dropOut[1] = dr1;
  assert.deepEqual(judgeHeadroomLossy(inspectHeadroomLossy({ ...dropped, outbound: dropOut }), OK_CTX), { outcome: "failed", category: "headroom_compression_missing" });

  // Prefix changed
  const drift = makeInput();
  const driftOut = [...drift.outbound];
  const d2 = structuredClone(driftOut[2]!) as { messages: Array<{ content: Array<{ text?: string }> }> };
  d2.messages[0]!.content[0]!.text = "changed";
  driftOut[2] = d2;
  assert.deepEqual(judgeHeadroomLossy(inspectHeadroomLossy({ ...drift, outbound: driftOut }), OK_CTX), { outcome: "failed", category: "headroom_prefix_changed" });

  // Shell not used -> headroom_unverified
  const noShell = makeInput();
  assert.deepEqual(judgeHeadroomLossy(inspectHeadroomLossy({ ...noShell, turn1Calls: [], inbound: noShell.inbound.slice(0, 1), outbound: noShell.outbound.slice(0, 1), requests: noShell.requests.slice(0, 1), turn1Posts: 1 }), OK_CTX), { outcome: "headroom_unverified", category: "headroom_unverified" });

  // Wrong answer -> model_wrong_answer
  assert.deepEqual(judgeHeadroomLossy(inspectHeadroomLossy({ ...makeInput(), turn1Text: "ERR-0000000000" }), OK_CTX), { outcome: "model_wrong_answer", category: "model_wrong_answer" });
  assert.deepEqual(judgeHeadroomLossy(inspectHeadroomLossy({ ...makeInput(), turn2Text: "CONT-0000000000" }), OK_CTX), { outcome: "model_wrong_answer", category: "model_wrong_answer" });
});

test("Headroom-ext restart verdict branches cover exact original, query slice, early retrieve, lost original, lifecycle", () => {
  const survive = "ERR-1122AABBCC";
  const fullLog = buildHeadroomLog(SECRET, survive);
  const ccrLog = `ERROR request_id=req-0010 msg=error_code=${survive} transient timeout\n[132 lines compressed to 14. Retrieve more: hash=${HASH}]`;
  const sys = [{ type: "text", text: "base" }, { type: "text", text: "<ting-router-system>p</ting-router-system>" }, { type: "text", text: "<ting-router-mcp>m</ting-router-mcp>" }];
  const tools = [{ name: "Bash" }, { name: "mcp__ting-router__ting_router_retrieve_context" }];
  const u1 = { role: "user", content: [{ type: "text", text: "find error_code" }] };
  const a1 = { role: "assistant", content: [{ type: "tool_use", id: "call_sh", name: "Bash", input: { command: "cat service.log" } }] };
  const u2In = { role: "user", content: [{ type: "tool_result", tool_use_id: "call_sh", content: fullLog }] };
  const u2Out = { role: "user", content: [{ type: "tool_result", tool_use_id: "call_sh", content: ccrLog }] };
  const a2 = { role: "assistant", content: [{ type: "text", text: survive }] };
  const u3 = { role: "user", content: [{ type: "text", text: "find audit_code from earlier output" }] };
  const a3 = { role: "assistant", content: [{ type: "tool_use", id: "call_ret", name: "mcp__ting-router__ting_router_retrieve_context", input: { hash: HASH } }] };
  const u4 = { role: "user", content: [{ type: "tool_result", tool_use_id: "call_ret", content: fullLog }] };
  const makeInput = (): InspectRestartInput => ({
    protocol: "anthropic-messages",
    surviveCode: survive,
    secretCode: SECRET,
    turn1Calls: [{ id: "call_sh", name: "Bash", succeeded: true, output: ccrLog }],
    turn2Calls: [{ id: "call_ret", name: "mcp__ting-router__ting_router_retrieve_context", succeeded: true, output: fullLog }],
    turn1Text: survive,
    turn2Text: SECRET,
    turn1Posts: 2,
    sidecarRestarted: true,
    pidChanged: true,
    inbound: [
      { tools, messages: [u1] },
      { tools, messages: [u1, a1, u2In] },
      { tools, messages: [u1, a1, u2In, a2, u3] },
      { tools, messages: [u1, a1, u2In, a2, u3, a3, u4] },
    ],
    outbound: [
      { system: sys, tools, messages: [u1] },
      { system: sys, tools, messages: [u1, a1, u2Out] },
      { system: sys, tools, messages: [u1, a1, u2Out, a2, u3] },
      { system: sys, tools, messages: [u1, a1, u2Out, a2, u3, a3, u4] },
    ],
    requests: [baseRecord({ traceId: "t1" }), baseRecord({ traceId: "t2" }), baseRecord({ traceId: "t3" }), baseRecord({ traceId: "t4" })],
    perRequestUsage: [{ input: 2000, cacheRead: 0 }, { input: 2500, cacheRead: 1900 }, { input: 2600, cacheRead: 2400 }, { input: 6000, cacheRead: 2500 }],
  });

  // Green exact original
  const green = inspectHeadroomRestart(makeInput());
  assert.equal(green.retrievedExactOriginal, true);
  assert.equal(green.turn1Retrieved, false);
  assert.equal(green.turn2Retrieved, true);
  assert.deepEqual(judgeHeadroomRestart(green, OK_CTX), { outcome: "passed", category: "none" });
  for (const forbidden of [survive, SECRET, HASH, "transient timeout"]) assert.ok(!JSON.stringify(green).includes(forbidden));

  // Green with Claude Code's structuredContent JSON envelope
  const enveloped = makeInput();
  const envelopeText = JSON.stringify({ ok: true, text: fullLog, totalBytes: Buffer.byteLength(fullLog, "utf8"), offset: 0, truncated: false });
  const u4env = { role: "user", content: [{ type: "tool_result", tool_use_id: "call_ret", content: envelopeText }] };
  enveloped.turn2Calls = [{ id: "call_ret", name: "mcp__ting-router__ting_router_retrieve_context", succeeded: true, output: envelopeText }];
  enveloped.inbound = [...enveloped.inbound.slice(0, 3), { tools, messages: [u1, a1, u2In, a2, u3, a3, u4env] }];
  enveloped.outbound = [...enveloped.outbound.slice(0, 3), { system: sys, tools, messages: [u1, a1, u2Out, a2, u3, a3, u4env] }];
  assert.deepEqual(judgeHeadroomRestart(inspectHeadroomRestart(enveloped), OK_CTX), { outcome: "passed", category: "none" });

  // Corrupted text inside structuredContent JSON envelope -> headroom_retrieve_mismatch
  const badEnvelope = makeInput();
  const badEnvelopeText = JSON.stringify({ ok: true, text: "corrupted", totalBytes: 9, offset: 0, truncated: false });
  const u4badEnv = { role: "user", content: [{ type: "tool_result", tool_use_id: "call_ret", content: badEnvelopeText }] };
  badEnvelope.turn2Calls = [{ id: "call_ret", name: "mcp__ting-router__ting_router_retrieve_context", succeeded: true, output: badEnvelopeText }];
  badEnvelope.inbound = [...badEnvelope.inbound.slice(0, 3), { tools, messages: [u1, a1, u2In, a2, u3, a3, u4badEnv] }];
  badEnvelope.outbound = [...badEnvelope.outbound.slice(0, 3), { system: sys, tools, messages: [u1, a1, u2Out, a2, u3, a3, u4badEnv] }];
  assert.deepEqual(judgeHeadroomRestart(inspectHeadroomRestart(badEnvelope), OK_CTX), { outcome: "failed", category: "headroom_retrieve_mismatch" });

  // Green with query="req-0066" slice
  const queryLine = fullLog.split("\n").find((line) => line.includes("req-0066"))!;
  const queried = makeInput();
  const a3q = { role: "assistant", content: [{ type: "tool_use", id: "call_ret", name: "mcp__ting-router__ting_router_retrieve_context", input: { hash: HASH, query: "req-0066" } }] };
  const u4q = { role: "user", content: [{ type: "tool_result", tool_use_id: "call_ret", content: queryLine }] };
  queried.turn2Calls = [{ id: "call_ret", name: "mcp__ting-router__ting_router_retrieve_context", succeeded: true, output: queryLine }];
  queried.inbound = [...queried.inbound.slice(0, 3), { tools, messages: [u1, a1, u2In, a2, u3, a3q, u4q] }];
  queried.outbound = [...queried.outbound.slice(0, 3), { system: sys, tools, messages: [u1, a1, u2Out, a2, u3, a3q, u4q] }];
  assert.deepEqual(judgeHeadroomRestart(inspectHeadroomRestart(queried), OK_CTX), { outcome: "passed", category: "none" });

  // PID unchanged -> headroom_sidecar_lifecycle_failed
  assert.deepEqual(judgeHeadroomRestart(inspectHeadroomRestart({ ...makeInput(), pidChanged: false }), OK_CTX), { outcome: "failed", category: "headroom_sidecar_lifecycle_failed" });
  assert.deepEqual(judgeHeadroomRestart(inspectHeadroomRestart({ ...makeInput(), sidecarRestarted: false }), OK_CTX), { outcome: "failed", category: "headroom_sidecar_lifecycle_failed" });

  // Retrieval already in turn 1 -> headroom_unverified
  const early = makeInput();
  early.turn1Calls = [...early.turn1Calls, { id: "call_early", name: "mcp__ting-router__ting_router_retrieve_context", succeeded: true, output: fullLog }];
  assert.deepEqual(judgeHeadroomRestart(inspectHeadroomRestart(early), OK_CTX), { outcome: "headroom_unverified", category: "headroom_unverified" });

  // Turn 2 skipped retrieval -> headroom_unverified
  const skipped = makeInput();
  skipped.turn2Calls = [];
  skipped.inbound = skipped.inbound.slice(0, 3);
  skipped.outbound = skipped.outbound.slice(0, 3);
  skipped.requests = skipped.requests.slice(0, 3);
  assert.deepEqual(judgeHeadroomRestart(inspectHeadroomRestart(skipped), OK_CTX), { outcome: "headroom_unverified", category: "headroom_unverified" });

  // Turn 2 wrong hash -> headroom_unverified
  const wrongHash = makeInput();
  const a3bad = { role: "assistant", content: [{ type: "tool_use", id: "call_ret", name: "mcp__ting-router__ting_router_retrieve_context", input: { hash: "deadbeef0000000000000000" } }] };
  wrongHash.inbound = [...wrongHash.inbound.slice(0, 3), { tools, messages: [u1, a1, u2In, a2, u3, a3bad, u4] }];
  wrongHash.outbound = [...wrongHash.outbound.slice(0, 3), { system: sys, tools, messages: [u1, a1, u2Out, a2, u3, a3bad, u4] }];
  assert.deepEqual(judgeHeadroomRestart(inspectHeadroomRestart(wrongHash), OK_CTX), { outcome: "headroom_unverified", category: "headroom_unverified" });

  // Lost original (call failed) -> headroom_retrieve_mismatch
  const lost = makeInput();
  lost.turn2Calls = [{ id: "call_ret", name: "mcp__ting-router__ting_router_retrieve_context", succeeded: false, output: "Context entry not found." }];
  assert.deepEqual(judgeHeadroomRestart(inspectHeadroomRestart(lost), OK_CTX), { outcome: "failed", category: "headroom_retrieve_mismatch" });

  // Partial / corrupted retrieve -> headroom_retrieve_mismatch
  const corrupt = makeInput();
  const u4bad = { role: "user", content: [{ type: "tool_result", tool_use_id: "call_ret", content: "corrupted" }] };
  corrupt.inbound = [...corrupt.inbound.slice(0, 3), { tools, messages: [u1, a1, u2In, a2, u3, a3, u4bad] }];
  corrupt.outbound = [...corrupt.outbound.slice(0, 3), { system: sys, tools, messages: [u1, a1, u2Out, a2, u3, a3, u4bad] }];
  assert.deepEqual(judgeHeadroomRestart(inspectHeadroomRestart(corrupt), OK_CTX), { outcome: "failed", category: "headroom_retrieve_mismatch" });

  // Recompressed retrieve -> headroom_retrieve_mismatch
  const recomp = makeInput();
  const u4rec = { role: "user", content: [{ type: "tool_result", tool_use_id: "call_ret", content: `${fullLog}\n[10 lines compressed to 2. Retrieve more: hash=bbbbbbbbbbbbbbbbbbbbbbbb]` }] };
  recomp.inbound = [...recomp.inbound.slice(0, 3), { tools, messages: [u1, a1, u2In, a2, u3, a3, u4rec] }];
  recomp.outbound = [...recomp.outbound.slice(0, 3), { system: sys, tools, messages: [u1, a1, u2Out, a2, u3, a3, u4rec] }];
  assert.deepEqual(judgeHeadroomRestart(inspectHeadroomRestart(recomp), OK_CTX), { outcome: "failed", category: "headroom_retrieve_mismatch" });

  // Prefix changed -> headroom_prefix_changed
  const drift = makeInput();
  const dOut = [...drift.outbound];
  const d2 = structuredClone(dOut[2]!) as { messages: Array<{ content: Array<{ text?: string }> }> };
  d2.messages[0]!.content[0]!.text = "changed";
  dOut[2] = d2;
  assert.deepEqual(judgeHeadroomRestart(inspectHeadroomRestart({ ...drift, outbound: dOut }), OK_CTX), { outcome: "failed", category: "headroom_prefix_changed" });

  // Wrong answer -> model_wrong_answer
  assert.deepEqual(judgeHeadroomRestart(inspectHeadroomRestart({ ...makeInput(), turn1Text: "ERR-0000000000" }), OK_CTX), { outcome: "model_wrong_answer", category: "model_wrong_answer" });
  assert.deepEqual(judgeHeadroomRestart(inspectHeadroomRestart({ ...makeInput(), turn2Text: "HR-0000000000" }), OK_CTX), { outcome: "model_wrong_answer", category: "model_wrong_answer" });
});

test("Headroom-ext fail-open verdict branches cover frozen history, degraded mark, and sidecar lifecycle", () => {
  const fullLog = buildHeadroomLog(SECRET, "ERR-1122AABBCC");
  const sys = [{ type: "text", text: "base" }, { type: "text", text: "<ting-router-system>p</ting-router-system>" }, { type: "text", text: "<ting-router-mcp>m</ting-router-mcp>" }];
  const tools = [{ name: "Bash" }, { name: "mcp__ting-router__ting_router_retrieve_context" }];
  const u1 = { role: "user", content: [{ type: "text", text: "find audit_code" }] };
  const a1 = { role: "assistant", content: [{ type: "tool_use", id: "call_sh", name: "Bash", input: { command: "cat service.log" } }] };
  const u2 = { role: "user", content: [{ type: "tool_result", tool_use_id: "call_sh", content: fullLog }] };
  const a2 = { role: "assistant", content: [{ type: "text", text: SECRET }] };
  const u3 = { role: "user", content: [{ type: "text", text: `Reply ${CONT}` }] };
  const makeInput = (): InspectFailopenInput => ({
    protocol: "anthropic-messages",
    secretCode: SECRET,
    continueToken: CONT,
    turn1Calls: [{ id: "call_sh", name: "Bash", succeeded: true, output: fullLog }],
    turn1Text: SECRET,
    turn2Text: CONT,
    turn1Posts: 2,
    sidecarStoppedBeforeTurn1: true,
    sidecarRestoredBeforeTurn2: true,
    inbound: [{ tools, messages: [u1] }, { tools, messages: [u1, a1, u2] }, { tools, messages: [u1, a1, u2, a2, u3] }],
    outbound: [{ system: sys, tools, messages: [u1] }, { system: sys, tools, messages: [u1, a1, u2] }, { system: sys, tools, messages: [u1, a1, u2, a2, u3] }],
    requests: [
      baseRecord({ traceId: "t1", modifier: { profileId: "p1", revision: 1, binding: "new", rules: [{ type: "headroom-compress", version: 1, changed: false, bytesBefore: 100, bytesAfter: 100, frozenItems: 0, liveItems: 1, degraded: false }] } }),
      baseRecord({ traceId: "t2", modifier: { profileId: "p1", revision: 1, binding: "existing", rules: [{ type: "headroom-compress", version: 1, changed: false, bytesBefore: 14080, bytesAfter: 14080, frozenItems: 1, liveItems: 2, degraded: true, degradedReason: "sidecar_error" }] } }),
      baseRecord({ traceId: "t3", modifier: { profileId: "p1", revision: 1, binding: "existing", rules: [{ type: "headroom-compress", version: 1, changed: false, bytesBefore: 14200, bytesAfter: 14200, frozenItems: 3, liveItems: 2, degraded: false }] } }),
    ],
    perRequestUsage: [{ input: 2000, cacheRead: 0 }, { input: 6000, cacheRead: 1900 }, { input: 6100, cacheRead: 5900 }],
  });

  // Green
  const green = inspectHeadroomFailopen(makeInput());
  assert.equal(green.degradedMarked, true);
  assert.equal(green.turn1ForwardedUncompressed, true);
  assert.equal(green.frozenHistoryCompressed, false);
  assert.deepEqual(judgeHeadroomFailopen(green, OK_CTX), { outcome: "passed", category: "none" });
  for (const forbidden of [SECRET, CONT, HASH, "transient timeout"]) assert.ok(!JSON.stringify(green).includes(forbidden));

  // Sidecar not stopped / not restored -> headroom_sidecar_lifecycle_failed
  assert.deepEqual(judgeHeadroomFailopen(inspectHeadroomFailopen({ ...makeInput(), sidecarStoppedBeforeTurn1: false }), OK_CTX), { outcome: "failed", category: "headroom_sidecar_lifecycle_failed" });
  assert.deepEqual(judgeHeadroomFailopen(inspectHeadroomFailopen({ ...makeInput(), sidecarRestoredBeforeTurn2: false }), OK_CTX), { outcome: "failed", category: "headroom_sidecar_lifecycle_failed" });

  // Missing degraded mark -> headroom_degraded_missing
  const noDeg = makeInput();
  const noDegReq = [...noDeg.requests];
  noDegReq[1] = baseRecord({ traceId: "t2", modifier: { profileId: "p1", revision: 1, binding: "existing", rules: [{ type: "headroom-compress", version: 1, changed: false, bytesBefore: 14080, bytesAfter: 14080, degraded: false }] } });
  assert.deepEqual(judgeHeadroomFailopen(inspectHeadroomFailopen({ ...noDeg, requests: noDegReq }), OK_CTX), { outcome: "failed", category: "headroom_degraded_missing" });

  // Turn 1 modified -> headroom_failopen_modified
  const mod1 = makeInput();
  const mod1Out = [...mod1.outbound];
  const m1 = structuredClone(mod1Out[1]!) as { messages: Array<{ content: Array<{ content?: string }> }> };
  m1.messages[2]!.content[0]!.content = "[118 lines omitted: 118 INFO]";
  mod1Out[1] = m1;
  assert.deepEqual(judgeHeadroomFailopen(inspectHeadroomFailopen({ ...mod1, outbound: mod1Out }), OK_CTX), { outcome: "failed", category: "headroom_failopen_modified" });

  // <ting-router-mcp> guide text mentioning `Retrieve more: hash=<id>` does NOT trigger markerAbsent: false
  const withGuide = makeInput();
  const guideSys = [{ type: "text", text: "<ting-router-system>p</ting-router-system>" }, { type: "text", text: "<ting-router-mcp>Retrieve more: hash=<id> or <<ccr:<id> ...>></ting-router-mcp>" }];
  withGuide.outbound = withGuide.outbound.map((msg) => ({ ...msg, system: guideSys }));
  const guideReport = inspectHeadroomFailopen(withGuide);
  assert.equal(guideReport.markerAbsent, true);
  assert.deepEqual(judgeHeadroomFailopen(guideReport, OK_CTX), { outcome: "passed", category: "none" });

  // Frozen history compressed on Turn 2 -> headroom_frozen_history_compressed (NOT headroom_prefix_changed)
  const froz = makeInput();
  const frozOut = [...froz.outbound];
  const f2 = structuredClone(frozOut[2]!) as { messages: Array<{ content: Array<{ content?: string }> }> };
  f2.messages[2]!.content[0]!.content = "[118 lines omitted: 118 INFO]";
  frozOut[2] = f2;
  assert.deepEqual(judgeHeadroomFailopen(inspectHeadroomFailopen({ ...froz, outbound: frozOut }), OK_CTX), { outcome: "failed", category: "headroom_frozen_history_compressed" });

  // Prefix changed (unrelated to frozen tool output) -> headroom_prefix_changed
  const drift = makeInput();
  const driftOut = [...drift.outbound];
  const d2 = structuredClone(driftOut[2]!) as { messages: Array<{ content: Array<{ text?: string }> }> };
  d2.messages[0]!.content[0]!.text = "changed";
  driftOut[2] = d2;
  assert.deepEqual(judgeHeadroomFailopen(inspectHeadroomFailopen({ ...drift, outbound: driftOut }), OK_CTX), { outcome: "failed", category: "headroom_prefix_changed" });

  // Wrong answer -> model_wrong_answer
  assert.deepEqual(judgeHeadroomFailopen(inspectHeadroomFailopen({ ...makeInput(), turn1Text: "HR-0000000000" }), OK_CTX), { outcome: "model_wrong_answer", category: "model_wrong_answer" });
  assert.deepEqual(judgeHeadroomFailopen(inspectHeadroomFailopen({ ...makeInput(), turn2Text: "CONT-0000000000" }), OK_CTX), { outcome: "model_wrong_answer", category: "model_wrong_answer" });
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
