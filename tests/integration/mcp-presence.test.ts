import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { HISTORY, openHistory } from "../../server/history/format.ts";
import { HistoryStore } from "../../server/history/store.ts";
import { backupUsage, restoreUsage } from "../../server/history/transfer.ts";
import type { AttemptRecord, RequestRecord } from "../../server/inference/telemetry.ts";
import { renderSystemInjection } from "../../server/modifier-injection.ts";
import { PromptPacks } from "../../server/prompt-packs.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { startCombo, type ComboSetup } from "../support/combo.ts";
import { json, TOOL_ANSWER } from "../support/fake-upstream.ts";
import { PROTOCOLS, ROUTES } from "../support/inference.ts";
import { tempDir } from "../support/temp.ts";
import { INITIAL_PASSWORD } from "../../server/admin-auth.ts";
import { Client, PASSWORD } from "../support/ting.ts";

let setup: ComboSetup;
let admin: Client;
let requests: RequestRecord[];
let attempts: AttemptRecord[];
let profileId: string;
let expectedMcpContainer: string;

beforeEach(async () => {
  requests = [];
  attempts = [];
  setup = await startCombo(["openai-chat", "openai-responses", "anthropic-messages"], {
    hooks: {
      request: (r) => void requests.push(r),
      attempt: (a) => void attempts.push(a),
    },
  });
  await setup.ting.auth.bootstrap({ initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD });
  admin = new Client(setup.ting.origin);
  await admin.login();
  const packs = new PromptPacks(setup.ting.db);
  const snap = packs.snapshot("caveman", 1)!;
  expectedMcpContainer = renderSystemInjection({
    skills: [{ mode: "recallable", slug: "caveman", version: 1, description: snap.description, filesManifest: snap.filesManifest }],
  }).mcpContainer!;
  profileId = setup.modifiers.create({
    name: "RecallProfile",
    rules: [{ type: "prompt-pack", version: 1, options: { pack: "caveman", version: 1, mode: "recallable" } }],
  }).id;
  setup.combos.update(setup.combo.id, { profileId });
});

afterEach(() => setup.stop());

function mcpToolsFor(protocol: Protocol) {
  if (protocol === "openai-chat") {
    return [{ type: "function", function: { name: "ting-router_ting_router_read_skill", parameters: { type: "object", properties: {} } } }];
  }
  if (protocol === "openai-responses") {
    return [{ type: "namespace", name: "mcp__ting_router", tools: [{ type: "function", name: "ting_router_read_skill", parameters: { type: "object", properties: {} } }] }];
  }
  return [{ name: "mcp__ting-router__ting_router_read_skill", input_schema: { type: "object", properties: {} } }];
}

function nonMcpToolsFor(protocol: Protocol) {
  if (protocol === "openai-chat") {
    return [{ type: "function", function: { name: "read_logs", parameters: { type: "object", properties: {} } } }];
  }
  if (protocol === "openai-responses") {
    return [{ type: "function", name: "read_logs", parameters: { type: "object", properties: {} } }];
  }
  return [{ name: "read_logs", input_schema: { type: "object", properties: {} } }];
}

function bodyFor(protocol: Protocol, model: string, withMcp: boolean, withNonMcpTool = false) {
  const tools = withMcp ? mcpToolsFor(protocol) : withNonMcpTool ? nonMcpToolsFor(protocol) : undefined;
  if (protocol === "openai-chat") {
    return { model, messages: [{ role: "user", content: "hi" }], ...(tools ? { tools } : {}) };
  }
  if (protocol === "openai-responses") {
    return { model, input: [{ role: "user", content: "hi" }], ...(tools ? { tools } : {}) };
  }
  return { model, max_tokens: 64, messages: [{ role: "user", content: "hi" }], ...(tools ? { tools } : {}) };
}

async function sendInference(path: string, protocol: Protocol, body: unknown, sessionId?: string) {
  const res = await fetch(`${setup.ting.origin}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${setup.secret}`,
      ...(protocol === "anthropic-messages" ? { "anthropic-version": "2023-06-01" } : {}),
      ...(sessionId ? { "x-ting-session-id": sessionId } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, json: (await res.json()) as any };
}

test("strict mode rejects missing MCP tools with 400 ting_router_mcp_required, x-should-retry: false, zero failover, and <PublicUrl>/mcp hint across all 3 protocols", async () => {
  for (const protocol of PROTOCOLS) {
    setup.upstream.requests.length = 0;
    const res = await sendInference(ROUTES[protocol], protocol, bodyFor(protocol, "best", false, true), `strict-${protocol}`);
    assert.equal(res.status, 400, protocol);
    assert.equal(res.headers.get("x-should-retry"), "false", protocol);
    assert.equal(setup.upstream.requests.length, 0, `${protocol}: no candidate contacted, no failover`);
    const expectedUrl = `${setup.ting.origin}/mcp`;
    if (protocol === "anthropic-messages") {
      assert.equal(res.json.type, "error");
      assert.equal(res.json.error.type, "invalid_request_error");
      assert.equal(res.json.error.details?.error_code, "ting_router_mcp_required");
      assert.ok(String(res.json.error.message).includes(expectedUrl), res.json.error.message);
    } else {
      assert.equal(res.json.error.code, "ting_router_mcp_required");
      assert.equal(res.json.error.type, "invalid_request_error");
      assert.equal(res.json.error.param, "tools");
      assert.ok(String(res.json.error.message).includes(expectedUrl), res.json.error.message);
    }
  }

  // Normalized /v1/v1/... path also enforces strict MCP check.
  const norm = await sendInference("/v1/v1/chat/completions", "openai-chat", bodyFor("openai-chat", "best", false, true), "strict-norm");
  assert.equal(norm.status, 400);
  assert.equal(norm.json.error.code, "ting_router_mcp_required");

  // Configured prefixed PublicUrl appears verbatim in the error message.
  setup.ting.publicUrl.set("https://proxy.example.com/tools/ting");
  const prefixed = await sendInference("/tools/ting/v1/messages", "anthropic-messages", bodyFor("anthropic-messages", "best", false, true), "strict-prefixed");
  assert.equal(prefixed.status, 400);
  assert.ok(String(prefixed.json.error.message).includes("https://proxy.example.com/tools/ting/mcp"), prefixed.json.error.message);
  setup.ting.publicUrl.set(null);

  // Direct model (no Combo) is unaffected.
  setup.replies.a = json(TOOL_ANSWER["openai-chat"].body);
  const direct = await sendInference("/v1/chat/completions", "openai-chat", bodyFor("openai-chat", "direct-a", false));
  assert.equal(direct.status, 200);
});

test("sessionless request skips strictMcpCheck, MCP injection, and records no_session marker + console warning", async () => {
  setup.replies.a = json(TOOL_ANSWER["openai-chat"].body);
  const res = await sendInference("/v1/chat/completions", "openai-chat", bodyFor("openai-chat", "best", false));
  assert.equal(res.status, 200);
  const sent = setup.upstream.requests.at(-1)!.body as any;
  assert.equal(sent.messages.length, 1);
  assert.equal(sent.messages[0].content, "hi");
  assert.equal(requests.at(-1)!.modifierSkipReason, "no_session");
  assert.equal(requests.at(-1)!.modifier?.binding, "skipped");
  assert.equal(requests.at(-1)!.mcpCheck, undefined);

  await setup.ting.history.status();
  const listRes = await admin.send("GET", "/api/usage/requests");
  const row = (listRes.json.requests as any[]).find((r) => r.traceId === requests.at(-1)!.traceId);
  assert.ok(row);
  assert.equal(row.modifierSkipReason, "no_session");
  assert.equal(row.modifier.binding, "skipped");

  const consoleRes = await admin.send("GET", "/api/console?level=warn");
  const event = (consoleRes.json.events as any[]).find((e) => e.event === "request.modifier_skipped" && e.traceId === requests.at(-1)!.traceId);
  assert.ok(event);
  assert.match(event.summary, /no_session/);
  assert.match(event.summary, /openai-chat/);
});

test("session with no declared tools skips strictMcpCheck, MCP injection, session binding, and records no_tools marker + console warning", async () => {
  setup.replies.a = json(TOOL_ANSWER["openai-chat"].body);
  const res = await sendInference("/v1/chat/completions", "openai-chat", bodyFor("openai-chat", "best", false), "ses-no-tools");
  assert.equal(res.status, 200);
  const sent = setup.upstream.requests.at(-1)!.body as any;
  assert.equal(sent.messages.length, 1);
  assert.equal(sent.messages[0].content, "hi");
  assert.equal(requests.at(-1)!.modifierSkipReason, "no_tools");
  assert.equal(requests.at(-1)!.modifier?.binding, "skipped");
  assert.equal(requests.at(-1)!.mcpCheck, undefined);
  assert.equal(Number(setup.ting.db.prepare("SELECT count(*) n FROM session_bindings").get()?.n), 0);

  await setup.ting.history.status();
  const listRes = await admin.send("GET", "/api/usage/requests");
  const row = (listRes.json.requests as any[]).find((r) => r.traceId === requests.at(-1)!.traceId);
  assert.ok(row);
  assert.equal(row.modifierSkipReason, "no_tools");
  assert.equal(row.modifierPipeline, "no_tools");

  const consoleRes = await admin.send("GET", "/api/console?level=warn");
  const event = (consoleRes.json.events as any[]).find((e) => e.event === "request.modifier_skipped" && e.traceId === requests.at(-1)!.traceId);
  assert.ok(event);
  assert.match(event.summary, /no_tools/);
  assert.match(event.summary, /openai-chat/);
});

test("tool_choice: none with declared tools still enters path (c) and logs request.modifier_applied", async () => {
  setup.replies.a = json(TOOL_ANSWER["openai-chat"].body);
  const body = { ...bodyFor("openai-chat", "best", true), tool_choice: "none" };
  const res = await sendInference("/v1/chat/completions", "openai-chat", body, "ses-tool-choice-none");
  assert.equal(res.status, 200);
  const sent = setup.upstream.requests.at(-1)!.body as any;
  assert.equal(sent.messages[0].content, expectedMcpContainer);
  assert.equal(requests.at(-1)!.modifierSkipReason ?? null, null);
  assert.equal(requests.at(-1)!.mcpCheck, "passed");

  await setup.ting.history.status();
  const listRes = await admin.send("GET", "/api/usage/requests");
  const row = (listRes.json.requests as any[]).find((r) => r.traceId === requests.at(-1)!.traceId);
  assert.ok(row);
  assert.equal(row.modifierPipeline, "applied");

  const consoleRes = await admin.send("GET", "/api/console?level=info");
  const event = (consoleRes.json.events as any[]).find((e) => e.event === "request.modifier_applied" && e.traceId === requests.at(-1)!.traceId);
  assert.ok(event);
});

test("matching MCP tools pass with mcpCheck: passed; toggling strictMcpCheck: false unblocks pinned session with identical bytes and warned telemetry", async () => {
  setup.replies.a = json(TOOL_ANSWER["openai-chat"].body);
  const detailOn = await admin.send("PUT", "/api/history", { detailEnabled: true, detailDays: 7, consoleDays: 7 });
  assert.equal(detailOn.status, 200);

  // Request WITH MCP tool succeeds and records mcpCheck: "passed".
  const withMcp = await sendInference("/v1/chat/completions", "openai-chat", bodyFor("openai-chat", "best", true), "ses-pin");
  assert.equal(withMcp.status, 200);
  const injectedWith = String((setup.upstream.requests.at(-1)!.body as any).messages[0].content);
  assert.equal(injectedWith, expectedMcpContainer);
  assert.equal(requests.at(-1)!.mcpCheck, "passed");
  assert.equal(requests.at(-1)!.modifier?.rules[0]?.mcpCheck, "passed");
  assert.equal(attempts.at(-1)!.mcpCheck, "passed");

  // While strictMcpCheck is true, the pinned session with non-MCP tools but no MCP tool is blocked.
  const blocked = await sendInference("/v1/chat/completions", "openai-chat", bodyFor("openai-chat", "best", false, true), "ses-pin");
  assert.equal(blocked.status, 400);
  assert.equal(blocked.json.error.code, "ting_router_mcp_required");

  // Toggle strictMcpCheck: false -> unblocks immediately with NO new revision!
  const beforeRev = setup.modifiers.get(profileId).current.revision;
  setup.modifiers.update(profileId, { strictMcpCheck: false });
  assert.equal(setup.modifiers.get(profileId).current.revision, beforeRev);

  setup.replies.a = json(TOOL_ANSWER["openai-chat"].body);
  const warned = await sendInference("/v1/chat/completions", "openai-chat", bodyFor("openai-chat", "best", false, true), "ses-pin");
  assert.equal(warned.status, 200);
  const injectedWarned = String((setup.upstream.requests.at(-1)!.body as any).messages[0].content);
  assert.equal(injectedWarned, injectedWith, "injection bytes must be identical in non-strict mode");

  const warnedReq = requests.at(-1)!;
  const warnedAttempt = attempts.at(-1)!;
  assert.equal(warnedReq.mcpCheck, "warned");
  assert.equal(warnedReq.modifier?.rules[0]?.mcpCheck, "warned");
  assert.equal(warnedAttempt.mcpCheck, "warned");

  // Verify persistence in history.db via usage API, detail log, and console log.
  await setup.ting.history.status();
  const listRes = await admin.send("GET", "/api/usage/requests");
  const row = (listRes.json.requests as any[]).find((r) => r.traceId === warnedReq.traceId);
  assert.ok(row, "warned request persisted in history.db");
  assert.equal(row.mcpCheck, "warned");

  const detailRes = await admin.send("GET", `/api/usage/requests/${warnedReq.traceId}`);
  assert.equal(detailRes.json.request.mcpCheck, "warned");
  assert.equal(detailRes.json.attempts[0].mcpCheck, "warned");
  assert.equal(detailRes.json.detail.modifier.rules[0].mcpCheck, "warned");

  const consoleRes = await admin.send("GET", "/api/console?level=warn");
  const event = (consoleRes.json.events as any[]).find((e) => e.event === "request.mcp_warned" && e.traceId === warnedReq.traceId);
  assert.ok(event, "console log records content-free request.mcp_warned");
  assert.equal(event.source, "inference");
  assert.ok(!event.summary.includes("caveman"), "console warning must stay content-free");
});

test("history.db Migration 4 upgrades schema 1, 2, and 3 databases and preserves mcp_check, modifier_skip_reason, and modifier_pipeline across backup/restore", async () => {
  const dir = tempDir();
  try {
    assert.equal(HISTORY.migrations.length, 4);
    const oldDbPath = join(dir.path, "old-history.db");
    const raw = new DatabaseSync(oldDbPath);
    raw.exec(HISTORY.migrations[0]!);
    raw.exec("PRAGMA application_id = 1414090312; PRAGMA user_version = 1;");
    raw.prepare(
      `INSERT INTO requests (trace_id, at, duration_ms, protocol, stream, outcome, detail)
       VALUES ('00000000-0000-4000-8000-000000000001', 1000, 10, 'openai-chat', 0, 'completed', 'none')`,
    ).run();
    raw.prepare(
      `INSERT INTO attempts (request_id, position, at, duration_ms, model_id, contacted, outcome, cost_state)
       VALUES (1, 0, 1000, 10, 'm1', 1, 'completed', 'unknown')`,
    ).run();
    raw.close();

    // Backup from schema 1 remains restorable into a fresh schema 4 database.
    const v1Backup = join(dir.path, "v1-backup.db");
    await backupUsage(oldDbPath, v1Backup);
    const freshPath = join(dir.path, "fresh.db");
    assert.deepEqual(await restoreUsage(v1Backup, freshPath), { added: 1, skipped: 0 });
    const freshStore = new HistoryStore(freshPath);
    assert.equal(freshStore.find("00000000-0000-4000-8000-000000000001")!.request.mcpCheck, null);
    assert.equal(freshStore.find("00000000-0000-4000-8000-000000000001")!.request.modifierSkipReason, null);
    assert.equal(freshStore.find("00000000-0000-4000-8000-000000000001")!.request.modifierPipeline, null);
    assert.equal(freshStore.find("00000000-0000-4000-8000-000000000001")!.attempts[0]!.mcpCheck, null);

    // Schema 1 opens and upgrades cleanly to schema 4.
    const upgraded = openHistory(oldDbPath);
    assert.equal(upgraded.prepare("PRAGMA user_version").get()?.user_version, 4);
    assert.equal(upgraded.prepare("SELECT mcp_check, modifier_skip_reason, modifier_pipeline FROM requests WHERE id = 1").get()?.mcp_check, null);
    assert.equal(upgraded.prepare("SELECT mcp_check, modifier_skip_reason, modifier_pipeline FROM requests WHERE id = 1").get()?.modifier_skip_reason, null);
    assert.equal(upgraded.prepare("SELECT mcp_check, modifier_skip_reason, modifier_pipeline FROM requests WHERE id = 1").get()?.modifier_pipeline, null);
    upgraded.close();

    // Schema 2 opens and upgrades cleanly to schema 4.
    const v2DbPath = join(dir.path, "v2-history.db");
    const rawV2 = new DatabaseSync(v2DbPath);
    rawV2.exec(HISTORY.migrations[0]!);
    rawV2.exec(HISTORY.migrations[1]!);
    rawV2.exec("PRAGMA application_id = 1414090312; PRAGMA user_version = 2;");
    rawV2.prepare(
      `INSERT INTO requests (trace_id, at, duration_ms, protocol, stream, outcome, detail, mcp_check)
       VALUES ('00000000-0000-4000-8000-000000000003', 1500, 15, 'openai-chat', 0, 'completed', 'none', 'passed')`,
    ).run();
    rawV2.close();
    const upgradedV2 = openHistory(v2DbPath);
    assert.equal(upgradedV2.prepare("PRAGMA user_version").get()?.user_version, 4);
    assert.equal(upgradedV2.prepare("SELECT mcp_check, modifier_skip_reason, modifier_pipeline FROM requests WHERE id = 1").get()?.mcp_check, "passed");
    assert.equal(upgradedV2.prepare("SELECT mcp_check, modifier_skip_reason, modifier_pipeline FROM requests WHERE id = 1").get()?.modifier_skip_reason, null);
    assert.equal(upgradedV2.prepare("SELECT mcp_check, modifier_skip_reason, modifier_pipeline FROM requests WHERE id = 1").get()?.modifier_pipeline, null);
    upgradedV2.close();

    // Schema 3 opens and upgrades cleanly to schema 4, backfilling modifier_pipeline.
    const v3DbPath = join(dir.path, "v3-history.db");
    const rawV3 = new DatabaseSync(v3DbPath);
    rawV3.exec(HISTORY.migrations[0]!);
    rawV3.exec(HISTORY.migrations[1]!);
    rawV3.exec(HISTORY.migrations[2]!);
    rawV3.exec("PRAGMA application_id = 1414090312; PRAGMA user_version = 3;");
    rawV3.prepare(
      `INSERT INTO requests (trace_id, at, duration_ms, protocol, stream, outcome, detail, profile_id, modifier_skip_reason)
       VALUES ('00000000-0000-4000-8000-000000000004', 1600, 10, 'openai-chat', 0, 'completed', 'none', 'prof-1', NULL)`,
    ).run();
    rawV3.prepare(
      `INSERT INTO requests (trace_id, at, duration_ms, protocol, stream, outcome, detail, profile_id, modifier_skip_reason)
       VALUES ('00000000-0000-4000-8000-000000000005', 1700, 10, 'openai-chat', 0, 'completed', 'none', NULL, 'no_session')`,
    ).run();
    rawV3.close();
    const upgradedV3 = openHistory(v3DbPath);
    assert.equal(upgradedV3.prepare("PRAGMA user_version").get()?.user_version, 4);
    assert.equal(upgradedV3.prepare("SELECT modifier_pipeline FROM requests WHERE trace_id = '00000000-0000-4000-8000-000000000004'").get()?.modifier_pipeline, "applied");
    assert.equal(upgradedV3.prepare("SELECT modifier_pipeline FROM requests WHERE trace_id = '00000000-0000-4000-8000-000000000005'").get()?.modifier_pipeline, "no_session");
    upgradedV3.close();

    // Schema 4 records with applied, no_session, and no_tools round-trip through backupUsage + restoreUsage.
    const baseAttempt = {
      position: 0,
      at: 2000,
      durationMs: 20,
      readyMs: null,
      modelId: "m1",
      providerId: null,
      provider: null,
      upstreamModel: null,
      reportedModel: null,
      contacted: true,
      outcome: "completed" as const,
      status: null,
      code: null,
      usage: null,
      input: null,
      uncachedInput: null,
      cacheRead: null,
      cacheWrite: null,
      cacheWrite5m: null,
      cacheWrite1h: null,
      output: null,
      reasoning: null,
      price: null,
      costState: "unknown" as const,
      cost: null,
      mcpCheck: "warned" as const,
    };
    for (const [traceId, modifierPipeline, modifierSkipReason, profileIdVal] of [
      ["00000000-0000-4000-8000-000000000002", "no_session", "no_session", null],
      ["00000000-0000-4000-8000-000000000006", "no_tools", "no_tools", null],
      ["00000000-0000-4000-8000-000000000007", "applied", null, "prof-1"],
    ] as const) {
      freshStore.record({
        request: {
          traceId,
          at: 2000,
          durationMs: 20,
          protocol: "openai-chat",
          stream: false,
          keyId: null,
          keyName: null,
          route: null,
          session: null,
          modifier: { profileId: profileIdVal, revision: profileIdVal ? 1 : null, binding: profileIdVal ? "existing" : "skipped" },
          modifierPipeline,
          modifierSkipReason,
          mcpCheck: "warned",
          outcome: "completed",
          status: null,
          code: null,
        },
        attempts: [baseAttempt],
        detail: null,
      });
    }
    freshStore.close();

    const v4Backup = join(dir.path, "v4-backup.db");
    await backupUsage(freshPath, v4Backup);
    const restoredPath = join(dir.path, "restored.db");
    assert.deepEqual(await restoreUsage(v4Backup, restoredPath), { added: 4, skipped: 0 });
    const restoredStore = new HistoryStore(restoredPath);
    const rNoSes = restoredStore.find("00000000-0000-4000-8000-000000000002")!;
    assert.equal(rNoSes.request.mcpCheck, "warned");
    assert.equal(rNoSes.request.modifierSkipReason, "no_session");
    assert.equal(rNoSes.request.modifierPipeline, "no_session");
    const rNoTools = restoredStore.find("00000000-0000-4000-8000-000000000006")!;
    assert.equal(rNoTools.request.modifierSkipReason, "no_tools");
    assert.equal(rNoTools.request.modifierPipeline, "no_tools");
    const rApplied = restoredStore.find("00000000-0000-4000-8000-000000000007")!;
    assert.equal(rApplied.request.modifierSkipReason, null);
    assert.equal(rApplied.request.modifierPipeline, "applied");
    assert.equal(rNoSes.attempts[0]!.mcpCheck, "warned");
    restoredStore.close();
  } finally {
    dir.remove();
  }
});
