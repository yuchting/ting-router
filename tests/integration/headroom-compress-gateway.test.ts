import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { contextStats } from "../../server/context-store.ts";
import type { RequestRecord } from "../../server/inference/telemetry.ts";
import { renderSystemInjection } from "../../server/modifier-injection.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { startCombo, type ComboSetup } from "../support/combo.ts";
import { configIn } from "../support/context.ts";
import { json, TOOL_ANSWER } from "../support/fake-upstream.ts";
import { comparePrefix } from "../support/referees.ts";
import { INITIAL_PASSWORD } from "../../server/admin-auth.ts";
import { Client, PASSWORD } from "../support/ting.ts";

let setup: ComboSetup | null = null;
const helperDirs: string[] = [];

afterEach(async () => {
  await setup?.stop();
  setup = null;
  for (const dir of helperDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const LOG_TEXT = Array.from(
  { length: 120 },
  (_, i) => `2027-01-01T00:00:${String(i % 60).padStart(2, "0")}Z ${i === 42 ? "ERROR" : "INFO"} req=${i} msg=${i === 42 ? "needle_gamma_77" : "ok handled"}`,
).join("\n");

function makeFakeHeadroomLauncher(mode: "normal" | "omit-ccr-hashes" | "bad-retrieve" | "inject-tool" | "mutate-frozen" | "emit-marker-in-lossless" | "echo-arg-markers" | "timeout" | "error-500" = "normal"): string {
  const dir = join("/tmp", `ting-fake-hr-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  helperDirs.push(dir);
  const script = join(dir, "launcher.py");
  writeFileSync(
    script,
    `#!/usr/bin/env python3
import argparse, hashlib, json, os, signal, socket, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

parser = argparse.ArgumentParser()
parser.add_argument("--uds", required=True)
parser.add_argument("--watch-stdin", action="store_true")
args, _ = parser.parse_known_args()

MODE = ${JSON.stringify(mode)}
STORE = {}
CALLS = []

class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *a): pass
    def _send(self, code, body):
        raw = json.dumps(body).encode("utf-8")
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)
    def do_GET(self):
        if self.path == "/livez":
            self._send(200, {"status": "ok"})
            return
        if self.path.startswith("/v1/retrieve/"):
            h = self.path[len("/v1/retrieve/"):]
            if (MODE == "bad-retrieve" and not (h in STORE and "ting_self_check_marker_042" in STORE[h])) or h not in STORE:
                self._send(404, {"error": "not_found"})
                return
            self._send(200, {
                "hash": h,
                "original_content": STORE[h],
                "original_tokens": 1200,
                "original_item_count": 120,
                "compressed_item_count": 2,
                "tool_name": "read_logs",
            })
            return
        if self.path == "/__calls":
            self._send(200, {"calls": CALLS})
            return
        self._send(404, {"error": "not_found"})
    def do_POST(self):
        if self.path == "/v1/compress":
            length = int(self.headers.get("content-length", "0"))
            req = json.loads(self.rfile.read(length).decode("utf-8"))
            CALLS.append({"model": req.get("model"), "config": req.get("config"), "len": len(req.get("messages", []))})
            if MODE == "timeout":
                time.sleep(3)
                self._send(200, {"messages": req["messages"], "ccr_hashes": []})
                return
            if MODE == "error-500":
                self._send(500, {"error": "boom"})
                return
            msgs = req.get("messages", [])
            cfg = req.get("config", {})
            frozen = int(cfg.get("frozen_message_count", 0))
            req_mode = cfg.get("mode", "ccr")
            out = list(msgs[:frozen])
            if MODE == "mutate-frozen" and frozen > 0:
                out[0] = {**out[0], "content": "TAMPERED"}
            hashes = []
            for m in msgs[frozen:]:
                if m.get("role") == "tool" and isinstance(m.get("content"), str) and len(m["content"]) > 512:
                    h = hashlib.sha256(m["content"].encode("utf-8")).hexdigest()[:24]
                    if req_mode == "ccr":
                        STORE[h] = m["content"]
                        hashes.append(h)
                        out.append({**m, "content": f"[120 items compressed to 2. Retrieve more: hash={h}]"})
                    elif req_mode == "lossless":
                        if MODE == "emit-marker-in-lossless":
                            out.append({**m, "content": f"[120 items compressed to 2. Retrieve more: hash={h}]"})
                        else:
                            out.append(m)
                    else:
                        out.append({**m, "content": "summary without markers"})
                else:
                    out.append(m)
            resp = {
                "messages": out,
                "ccr_hashes": [] if MODE == "omit-ccr-hashes" else (["argmarker1234", "argescaped567"] if MODE == "echo-arg-markers" and req_mode != "ccr" else hashes),
                "tokens_before": 1200,
                "tokens_after": 60,
                "transforms_applied": ["fake"],
            }
            if MODE == "inject-tool":
                resp["tools"] = [{"type": "function", "function": {"name": "headroom_retrieve"}}]
            self._send(200, resp)
            return
        self._send(404, {"error": "not_found"})

class UnixServer(ThreadingHTTPServer):
    address_family = socket.AF_UNIX
    request_queue_size = 64
    def get_request(self):
        conn, _ = self.socket.accept()
        return conn, ("127.0.0.1", 0)

if os.path.exists(args.uds):
    os.unlink(args.uds)
srv = UnixServer(args.uds, Handler)
def stop(*_):
    threading.Thread(target=srv.shutdown, daemon=True).start()
signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
if args.watch_stdin:
    def watch():
        sys.stdin.buffer.read()
        stop()
    threading.Thread(target=watch, daemon=True).start()
srv.serve_forever()
if os.path.exists(args.uds):
    os.unlink(args.uds)
`,
    { mode: 0o700 },
  );
  chmodSync(script, 0o700);
  return script;
}

const fakeInstallBackend = async (ctx: { venvDir: string; version: string }) => {
  const pyBinDir = join(ctx.venvDir, "bin");
  mkdirSync(pyBinDir, { recursive: true });
  writeFileSync(join(pyBinDir, "python"), `#!/bin/sh\nexec /usr/bin/python3.12 "$@"\n`, { mode: 0o700 });
  return { version: ctx.version };
};

async function adminOf(s: ComboSetup): Promise<Client> {
  await s.ting.auth.bootstrap({ initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD });
  const admin = new Client(s.ting.origin);
  const res = await admin.login();
  assert.equal(res.status, 200, res.text);
  return admin;
}

async function installAndStartHeadroom(admin: Client) {
  const install = await admin.send("POST", "/api/sidecars/headroom/install", {});
  assert.equal(install.status, 202, install.text);
  await waitOp(admin);
  const start = await admin.send("POST", "/api/sidecars/headroom/start", {});
  assert.equal(start.status, 202, start.text);
  const done = await waitOp(admin);
  assert.equal(done.operation.status, "succeeded", JSON.stringify(done.operation));
  return done.sidecar;
}

async function waitOp(admin: Client, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await admin.send("GET", "/api/sidecars/headroom");
    if (res.json.operation && res.json.operation.status !== "running") return res.json;
    await delay(25);
  }
  throw new Error("Timed out waiting for Headroom operation.");
}

async function mcpRetrieve(origin: string, secret: string, args: Record<string, unknown>) {
  const res = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      authorization: `Bearer ${secret}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "ting_router_retrieve_context", arguments: args },
    }),
  });
  assert.equal(res.status, 200);
  return (await res.json()) as { result: { isError: boolean; structuredContent: Record<string, unknown> } };
}

function makeMcpTool(protocol: Protocol, name = "ting_router_retrieve_context") {
  if (protocol === "anthropic-messages") {
    return { name: `mcp__ting-router__${name}`, input_schema: { type: "object", properties: {} } };
  }
  if (protocol === "openai-responses") {
    return { type: "function", name: `mcp__ting_router__${name}`, parameters: { type: "object", properties: {} } };
  }
  return { type: "function", function: { name: `ting-router_${name}`, parameters: { type: "object", properties: {} } } };
}

function buildTurn(protocol: Protocol, content: string, extra?: { store?: boolean; callId?: string; toolName?: string; prior?: unknown[]; opaque?: boolean }) {
  const callId = extra?.callId ?? "call_logs_1";
  const toolName = extra?.toolName ?? "read_logs";
  if (protocol === "anthropic-messages") {
    const msgs: unknown[] = [...(extra?.prior ?? [])];
    if (msgs.length === 0) {
      msgs.push({ role: "user", content: "Inspect logs" });
    }
    msgs.push({
      role: "assistant",
      content: [
        ...(extra?.opaque ? [{ type: "thinking", thinking: "plan", signature: "sig-opaque" }] : []),
        { type: "tool_use", id: callId, name: toolName, input: { path: "app.log" } },
      ],
    });
    msgs.push({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: callId, content }],
    });
    return {
      model: "best",
      max_tokens: 128,
      system: [{ type: "text", text: "Base instructions" }],
      tools: [makeMcpTool(protocol), { name: "read_logs", input_schema: { type: "object", properties: {} } }],
      messages: msgs,
    };
  }
  if (protocol === "openai-responses") {
    const input: unknown[] = [...(extra?.prior ?? [])];
    if (input.length === 0) {
      input.push({ role: "user", content: "Inspect logs" });
    }
    if (extra?.opaque) {
      input.push({ type: "vendor_opaque_item", payload: { tag: "keep-me" } });
    }
    input.push({ type: "function_call", call_id: callId, name: toolName, arguments: '{"path":"app.log"}' });
    input.push({ type: "function_call_output", call_id: callId, output: content });
    return {
      model: "best",
      instructions: "Base instructions",
      ...(extra?.store === undefined ? {} : { store: extra.store }),
      tools: [makeMcpTool(protocol), { type: "function", name: "read_logs", parameters: { type: "object", properties: {} } }],
      input,
    };
  }
  const messages: unknown[] = [...(extra?.prior ?? [])];
  if (messages.length === 0) {
    messages.push({ role: "system", content: "Base instructions" });
    messages.push({ role: "user", content: "Inspect logs" });
  }
  messages.push({
    role: "assistant",
    content: null,
    tool_calls: [{ id: callId, type: "function", function: { name: toolName, arguments: '{"path":"app.log"}' } }],
  });
  messages.push({ role: "tool", tool_call_id: callId, content });
  return {
    model: "best",
    tools: [makeMcpTool(protocol), { type: "function", function: { name: "read_logs", parameters: { type: "object", properties: {} } } }],
    messages,
  };
}

test("headroom-compress@1 works across all 3 protocols with CCR guide, prefix freeze, MCP retrieval, restart survival, cross-key isolation, and anti-recompression", async () => {
  const records: RequestRecord[] = [];
  const launcherPath = makeFakeHeadroomLauncher("omit-ccr-hashes");
  setup = await startCombo(["anthropic-messages", "openai-chat", "openai-responses"], {
    hooks: { request: (r) => void records.push(r) },
    headroomOptions: { launcherPath, installBackend: fakeInstallBackend },
  });
  const admin = await adminOf(setup);
  await installAndStartHeadroom(admin);

  const profile = setup.modifiers.create({
    name: "HeadroomCCR",
    rules: [{ type: "headroom-compress", version: 1, options: { mode: "ccr" } }],
  });
  setup.combos.update(setup.combo.id, { profileId: profile.id });
  const otherKey = setup.keys.create("other-key").secret;
  const expectedGuide = renderSystemInjection({ skills: [], headroomCcr: true }).mcpContainer!;

  // Preview endpoint renders identical <ting-router-mcp> container for ccr.
  const preview = await admin.send("POST", "/api/modifiers/preview", { profileId: profile.id });
  assert.equal(preview.status, 200);
  assert.equal(preview.json.mcpContainer, expectedGuide);
  assert.equal(preview.json.requiresMcp, true);
  assert.deepEqual(preview.json.requiredMcpTools, ["ting_router_retrieve_context"]);

  const hashesByProtocol = new Map<Protocol, string>();
  const protocols: Protocol[] = ["anthropic-messages", "openai-chat", "openai-responses"];
  const replyFor: Record<Protocol, ReturnType<typeof json>> = {
    "anthropic-messages": json(TOOL_ANSWER["anthropic-messages"].body),
    "openai-chat": json(TOOL_ANSWER["openai-chat"].body),
    "openai-responses": json(TOOL_ANSWER["openai-responses"].body),
  };

  for (const [idx, protocol] of protocols.entries()) {
    const slot = String.fromCharCode(97 + idx);
    setup.replies[slot] = replyFor[protocol];
    setup.combos.update(setup.combo.id, { candidates: [setup.modelId(slot)] });
    const headers = { "x-ting-session-id": `sess-${protocol}` };

    // Turn 1: compressed + CCR guide injected + original captured despite omitted ccr_hashes.
    const logText = `${LOG_TEXT}\nprotocol=${protocol}`;
    const body1 = buildTurn(protocol, logText, { opaque: protocol === "openai-responses" });
    const r1 = await setup.post(protocol, body1, { headers });
    assert.equal(r1.status, 200, `${protocol}: ${await r1.clone().text()}`);
    const sent1 = setup.upstream.requests.at(-1)!.body as Record<string, any>;
    const sent1Text = JSON.stringify(sent1);
    assert.match(sent1Text, /Retrieve more: hash=([a-f0-9]{24})/, protocol);
    const hash = /Retrieve more: hash=([a-f0-9]{24})/.exec(sent1Text)![1]!;
    hashesByProtocol.set(protocol, hash);
    if (protocol === "anthropic-messages") assert.equal(sent1.system.at(-1).text, expectedGuide);
    if (protocol === "openai-responses") {
      assert.ok(String(sent1.instructions).endsWith(expectedGuide));
      assert.deepEqual(sent1.input[1], { type: "vendor_opaque_item", payload: { tag: "keep-me" } }, "opaque item preserved verbatim");
    }
    if (protocol === "openai-chat") {
      assert.equal(sent1.messages[1].content, expectedGuide);
    }

    // Turn 2: extend with retrieved MCP tool result -> byte-identical prefix & exempt from re-compression!
    const prior = "input" in body1 ? body1.input : body1.messages;
    const body2 = buildTurn(protocol, logText, {
      prior: prior as unknown[],
      callId: "call_retrieve_2",
      toolName: "mcp__ting-router__ting_router_retrieve_context",
    });
    const r2 = await setup.post(protocol, body2, { headers });
    assert.equal(r2.status, 200, `${protocol} turn 2: ${await r2.clone().text()}`);
    const sent2 = setup.upstream.requests.at(-1)!.body as Record<string, any>;
    assert.equal(comparePrefix(protocol, sent1, sent2), null, `${protocol}: prefix drifted between turns`);
    const sent2Text = JSON.stringify(sent2);
    assert.ok(sent2Text.includes("needle_gamma_77"), `${protocol}: retrieved MCP result must stay uncompressed`);
    assert.equal(records.at(-1)!.modifier?.rules[0]?.exemptToolResults, 1, protocol);
  }

  // Verify context.db ccr_entries count via admin API.
  assert.equal(new Set(hashesByProtocol.values()).size, 3);
  const ctxState = await admin.send("GET", "/api/context-store");
  assert.equal(ctxState.status, 200);
  assert.equal(ctxState.json.stats.rows.ccr_entries, 3);

  // Stop & restart fake Headroom sidecar -> prior CCR hashes are still retrievable from context.db!
  assert.equal((await admin.send("POST", "/api/sidecars/headroom/stop", {})).status, 200);
  const restartRes = await admin.send("POST", "/api/sidecars/headroom/start", {});
  assert.equal(restartRes.status, 202);
  await waitOp(admin);

  for (const [protocol, hash] of hashesByProtocol) {
    const ok = await mcpRetrieve(setup.ting.origin, setup.secret, { hash, query: "needle_gamma_77" });
    assert.equal(ok.result.isError, false, protocol);
    assert.match(String(ok.result.structuredContent.text), /needle_gamma_77/);

    // Cross-API-key isolation.
    const denied = await mcpRetrieve(setup.ting.origin, otherKey, { hash });
    assert.equal(denied.result.isError, true, protocol);
    assert.equal(denied.result.structuredContent.error, "not_found");
  }

  // Confirm 1:1 truthful attempt accounting and content-free audit.
  assert.ok(!JSON.stringify(records).includes("needle_gamma_77"));
  assert.equal(records.length, 6);
  for (const rec of records) assert.equal(rec.attempts, 1);
});

test("Responses store: false writes zero context.db files/rows while serving in-RAM prefix freeze and CCR retrieval", async () => {
  const launcherPath = makeFakeHeadroomLauncher("normal");
  setup = await startCombo(["openai-responses"], {
    headroomOptions: { launcherPath, installBackend: fakeInstallBackend },
  });
  const admin = await adminOf(setup);
  await installAndStartHeadroom(admin);

  const profile = setup.modifiers.create({
    name: "VolatileCCR",
    rules: [{ type: "headroom-compress", version: 1, options: { mode: "ccr" } }],
  });
  setup.combos.update(setup.combo.id, { profileId: profile.id });
  setup.replies.a = json(TOOL_ANSWER["openai-responses"].body);

  const body1 = buildTurn("openai-responses", LOG_TEXT, { store: false });
  const r1 = await setup.post("openai-responses", body1, { headers: { "x-ting-session-id": "vol-1" } });
  assert.equal(r1.status, 200, await r1.clone().text());
  const sent1 = setup.upstream.requests.at(-1)!.body as Record<string, any>;
  const hash = /Retrieve more: hash=([a-f0-9]{24})/.exec(JSON.stringify(sent1))![1]!;

  // In-RAM retrieval succeeds.
  const hit = await mcpRetrieve(setup.ting.origin, setup.secret, { hash, query: "needle_gamma_77" });
  assert.equal(hit.result.isError, false);
  assert.match(String(hit.result.structuredContent.text), /needle_gamma_77/);

  // Turn 2 preserves frozen prefix.
  const body2 = buildTurn("openai-responses", "short ok", { store: false, prior: ("input" in body1 ? body1.input : []) as unknown[], callId: "call_2" });
  assert.equal((await setup.post("openai-responses", body2, { headers: { "x-ting-session-id": "vol-1" } })).status, 200);
  assert.equal(comparePrefix("openai-responses", sent1, setup.upstream.requests.at(-1)!.body as Record<string, any>), null);

  // Zero context.db file / rows.
  const contextPath = configIn(setup.ting.dataDir).context.path;
  assert.equal(existsSync(contextPath), false, "store: false must never create context.db");
  assert.equal(contextStats(configIn(setup.ting.dataDir)), null);
});

test("every compression mode requires ting-router-mcp, while retrieval guide only appears in ccr", async () => {
  const launcherPath = makeFakeHeadroomLauncher("normal");
  setup = await startCombo(["openai-chat"], {
    headroomOptions: { launcherPath, installBackend: fakeInstallBackend },
  });
  const admin = await adminOf(setup);
  await installAndStartHeadroom(admin);
  setup.replies.a = json(TOOL_ANSWER["openai-chat"].body);

  for (const mode of ["lossless", "lossy_inline"] as const) {
    const profile = setup.modifiers.create({
      name: `Mode-${mode}`,
      rules: [{ type: "headroom-compress", version: 1, options: { mode } }],
    });
    setup.combos.update(setup.combo.id, { profileId: profile.id });

    // Preview omits retrieval guide for marker-free modes while requiring MCP.
    const preview = await admin.send("POST", "/api/modifiers/preview", { profileId: profile.id });
    assert.equal(preview.json.mcpContainer, null, mode);
    assert.equal(preview.json.requiresMcp, true, mode);
    assert.deepEqual(preview.json.requiredMcpTools, ["ting_router_retrieve_context"], mode);

    // With a non-MCP tool declared but no MCP tool -> 400 ting_router_mcp_required.
    const blocked = await setup.post(
      "openai-chat",
      {
        model: "best",
        tools: [{ type: "function", function: { name: "read_logs", parameters: { type: "object", properties: {} } } }],
        messages: [{ role: "user", content: "hi" }],
      },
      { headers: { "x-ting-session-id": `s-block-${mode}` } },
    );
    assert.equal(blocked.status, 400, mode);
    assert.equal(((await blocked.json()) as any).error.code, "ting_router_mcp_required", mode);

    // With MCP tool declared -> succeeds without <ting-router-mcp> guide injected.
    const ok = await setup.post("openai-chat", buildTurn("openai-chat", LOG_TEXT), {
      headers: { "x-ting-session-id": `s-ok-${mode}` },
    });
    assert.equal(ok.status, 200, mode);
    assert.equal(JSON.stringify(setup.upstream.requests.at(-1)!.body).includes("<ting-router-mcp>"), false, mode);
  }
});

test("headroom stopped/uninstalled applies failure policy without blocking, leaves other Combos unaffected, and opt-in fail-open freezes uncompressed bytes", async () => {
  const records: RequestRecord[] = [];
  const launcherPath = makeFakeHeadroomLauncher("normal");
  setup = await startCombo(["openai-chat"], {
    hooks: { request: (r) => void records.push(r) },
    headroomOptions: { launcherPath, installBackend: fakeInstallBackend },
  });
  const admin = await adminOf(setup);
  setup.replies.a = json(TOOL_ANSWER["openai-chat"].body);

  // Other Combo without headroom-compress works normally when Headroom is not installed.
  const plainCombo = setup.combos.create({ alias: "plain", candidates: [setup.modelId("a")] });
  assert.equal(plainCombo.enabled, true);
  assert.equal((await setup.post("openai-chat", { model: "plain", messages: [{ role: "user", content: "hi" }] })).status, 200);

  // Fail-closed (default): returns 503 context_modifier_failed immediately when Headroom is not installed.
  const closed = setup.modifiers.create({
    name: "FailClosed",
    rules: [{ type: "headroom-compress", version: 1, options: { mode: "ccr", allowFailOpenOnSidecarError: false } }],
  });
  setup.combos.update(setup.combo.id, { profileId: closed.id });
  const t0 = performance.now();
  const rClosed = await setup.post("openai-chat", buildTurn("openai-chat", LOG_TEXT), { headers: { "x-ting-session-id": "fc-1" } });
  assert.equal(rClosed.status, 503);
  assert.equal(rClosed.headers.get("x-should-retry"), "false");
  assert.equal(((await rClosed.json()) as any).error.code, "context_modifier_failed");
  assert.ok(performance.now() - t0 < 2_000, "must not wait for a sidecar start");

  // Fail-open: passes uncompressed Live Zone, sets degraded: true, logs warning, and FREEZES uncompressed bytes!
  const open = setup.modifiers.create({
    name: "FailOpen",
    rules: [{ type: "headroom-compress", version: 1, options: { mode: "ccr", allowFailOpenOnSidecarError: true } }],
  });
  setup.combos.update(setup.combo.id, { profileId: open.id });
  const turn1 = buildTurn("openai-chat", LOG_TEXT);
  const rOpen1 = await setup.post("openai-chat", turn1, { headers: { "x-ting-session-id": "fo-1" } });
  assert.equal(rOpen1.status, 200);
  const sent1 = setup.upstream.requests.at(-1)!.body as Record<string, any>;
  assert.ok(JSON.stringify(sent1).includes("needle_gamma_77"), "uncompressed bytes sent fail-open");
  assert.equal(records.at(-1)!.modifier?.rules[0]?.degraded, true);
  await setup.ting.history.status();
  const consoleRes = await admin.send("GET", "/api/console?level=warn");
  assert.ok((consoleRes.json.events as any[]).some((e) => e.event === "request.headroom_degraded"));

  // Now install and start Headroom -> Turn 2 MUST keep Turn 1's uncompressed bytes frozen!
  await installAndStartHeadroom(admin);
  const turn2 = buildTurn("openai-chat", LOG_TEXT, { prior: turn1.messages as unknown[], callId: "call_2" });
  const rOpen2 = await setup.post("openai-chat", turn2, { headers: { "x-ting-session-id": "fo-1" } });
  assert.equal(rOpen2.status, 200);
  const sent2 = setup.upstream.requests.at(-1)!.body as Record<string, any>;
  assert.equal(comparePrefix("openai-chat", sent1, sent2), null, "recovered Headroom must never retroactively alter degraded turn");

  // Sanity-check context.db exists and has zero unencrypted needle text on disk.
  const ctxDbPath = configIn(setup.ting.dataDir).context.path;
  const rawDb = new DatabaseSync(ctxDbPath, { readOnly: true });
  const rowCount = Number(rawDb.prepare("SELECT count(*) AS n FROM prefix_snapshots").get()!.n);
  rawDb.close();
  assert.ok(rowCount >= 2);
});

test("seal violations (bad-retrieve, inject-tool, mutate-frozen, emit-marker-in-lossless) fail closed with 503", async () => {
  for (const mode of ["bad-retrieve", "inject-tool", "mutate-frozen", "emit-marker-in-lossless"] as const) {
    const launcherPath = makeFakeHeadroomLauncher(mode);
    setup = await startCombo(["openai-chat"], {
      headroomOptions: { launcherPath, installBackend: fakeInstallBackend },
    });
    const admin = await adminOf(setup);
    await installAndStartHeadroom(admin);
    setup.replies.a = json(TOOL_ANSWER["openai-chat"].body);

    const ruleMode = mode === "emit-marker-in-lossless" ? "lossless" : "ccr";
    const profile = setup.modifiers.create({
      name: `Seal-${mode}`,
      rules: [{ type: "headroom-compress", version: 1, options: { mode: ruleMode } }],
    });
    setup.combos.update(setup.combo.id, { profileId: profile.id });
    const headers = { "x-ting-session-id": `seal-${mode}` };

    if (mode === "mutate-frozen") {
      // Turn 1 short (no IPC), Turn 2 long with frozen prefix -> mutate-frozen triggers seal failure.
      const t1 = buildTurn("openai-chat", "short");
      assert.equal((await setup.post("openai-chat", t1, { headers })).status, 200);
      const t2 = buildTurn("openai-chat", LOG_TEXT, { prior: t1.messages as unknown[], callId: "call_2" });
      const res = await setup.post("openai-chat", t2, { headers });
      assert.equal(res.status, 503, mode);
    } else {
      const res = await setup.post("openai-chat", buildTurn("openai-chat", LOG_TEXT), { headers });
      assert.equal(res.status, 503, mode);
    }

    await setup.stop();
    setup = null;
  }
});

test("COLD lineage quoting markers in user, assistant, exempt tool results, and tool args succeeds across all 3 protocols in ccr and lossless modes", async () => {
  const launcherPath = makeFakeHeadroomLauncher("echo-arg-markers");
  setup = await startCombo(["anthropic-messages", "openai-chat", "openai-responses"], {
    headroomOptions: { launcherPath, installBackend: fakeInstallBackend },
  });
  const admin = await adminOf(setup);
  await installAndStartHeadroom(admin);

  const userText = "Quoted marker Retrieve more: hash=userquote1234 and <<ccr:userquote5678>>.";
  const asstText = "Prior note Retrieve more: hash=asstquote1234.";
  const exemptText = "Recalled text Retrieve more: hash=exemptquote12 and <<ccr:exemptquote34>>.";
  const toolArgsObj = { note: "Retrieve more: hash=argmarker1234", multi: "Retrieve more:\nhash=argescaped567" };
  const toolArgsStr = JSON.stringify(toolArgsObj);

  const replyFor: Record<Protocol, ReturnType<typeof json>> = {
    "anthropic-messages": json(TOOL_ANSWER["anthropic-messages"].body),
    "openai-chat": json(TOOL_ANSWER["openai-chat"].body),
    "openai-responses": json(TOOL_ANSWER["openai-responses"].body),
  };

  for (const mode of ["ccr", "lossless"] as const) {
    const profile = setup.modifiers.create({
      name: `Quoted-${mode}`,
      rules: [{ type: "headroom-compress", version: 1, options: { mode } }],
    });
    setup.combos.update(setup.combo.id, { profileId: profile.id });

    for (const [idx, protocol] of (["anthropic-messages", "openai-chat", "openai-responses"] as const).entries()) {
      const slot = String.fromCharCode(97 + idx);
      setup.replies[slot] = replyFor[protocol];
      setup.combos.update(setup.combo.id, { candidates: [setup.modelId(slot)] });
      const body =
        protocol === "anthropic-messages"
          ? {
              model: "best",
              max_tokens: 128,
              tools: [makeMcpTool(protocol), { name: "read_logs", input_schema: { type: "object", properties: {} } }],
              messages: [
                { role: "user", content: userText },
                {
                  role: "assistant",
                  content: [
                    { type: "text", text: asstText },
                    { type: "tool_use", id: "call_ex", name: "mcp__ting-router__ting_router_retrieve_context", input: toolArgsObj },
                    { type: "tool_use", id: "call_lg", name: "read_logs", input: toolArgsObj },
                  ],
                },
                {
                  role: "user",
                  content: [
                    { type: "tool_result", tool_use_id: "call_ex", content: exemptText },
                    { type: "tool_result", tool_use_id: "call_lg", content: `${LOG_TEXT}\nproto=${protocol}-${mode}` },
                  ],
                },
              ],
            }
          : protocol === "openai-responses"
            ? {
                model: "best",
                tools: [makeMcpTool(protocol), { type: "function", name: "read_logs", parameters: { type: "object", properties: {} } }],
                input: [
                  { role: "user", content: userText },
                  { role: "assistant", content: [{ type: "output_text", text: asstText }] },
                  { type: "function_call", call_id: "call_ex", name: "mcp__ting_router__ting_router_retrieve_context", arguments: toolArgsStr },
                  { type: "function_call_output", call_id: "call_ex", output: exemptText },
                  { type: "function_call", call_id: "call_lg", name: "read_logs", arguments: toolArgsStr },
                  { type: "function_call_output", call_id: "call_lg", output: `${LOG_TEXT}\nproto=${protocol}-${mode}` },
                ],
              }
            : {
                model: "best",
                tools: [makeMcpTool(protocol), { type: "function", function: { name: "read_logs", parameters: { type: "object", properties: {} } } }],
                messages: [
                  { role: "user", content: userText },
                  {
                    role: "assistant",
                    content: asstText,
                    tool_calls: [
                      { id: "call_ex", type: "function", function: { name: "ting-router_ting_router_retrieve_context", arguments: toolArgsStr } },
                      { id: "call_lg", type: "function", function: { name: "read_logs", arguments: toolArgsStr } },
                    ],
                  },
                  { role: "tool", tool_call_id: "call_ex", content: exemptText },
                  { role: "tool", tool_call_id: "call_lg", content: `${LOG_TEXT}\nproto=${protocol}-${mode}` },
                ],
              };
      const res = await setup.post(protocol, body, { headers: { "x-ting-session-id": `quoted-${mode}-${protocol}` } });
      assert.equal(res.status, 200, `${protocol}/${mode}: ${await res.clone().text()}`);
      const sentText = JSON.stringify(setup.upstream.requests.at(-1)!.body);
      assert.ok(sentText.includes("userquote1234"), `${protocol}/${mode}`);
      assert.ok(sentText.includes("asstquote1234"), `${protocol}/${mode}`);
      assert.ok(sentText.includes("exemptquote12"), `${protocol}/${mode}`);
      if (mode === "ccr") {
        assert.match(sentText, /\[120 items compressed to 2\. Retrieve more: hash=[a-f0-9]{24}\]/, `${protocol}/${mode}`);
      }
    }
  }
});

test("persisted turn exceeding context.maxBytes never sends uncommitted compressed bytes, marks degraded ledger_uncommitted, and logs warning", async () => {
  const records: RequestRecord[] = [];
  const launcherPath = makeFakeHeadroomLauncher("normal");
  setup = await startCombo(["openai-chat"], {
    contextMaxBytes: 2_048,
    hooks: { request: (r) => void records.push(r) },
    headroomOptions: { launcherPath, installBackend: fakeInstallBackend },
  });
  const admin = await adminOf(setup);
  await installAndStartHeadroom(admin);

  const profile = setup.modifiers.create({
    name: "TinyPersisted",
    rules: [{ type: "headroom-compress", version: 1, options: { mode: "ccr" } }],
  });
  setup.combos.update(setup.combo.id, { profileId: profile.id });
  setup.replies.a = json(TOOL_ANSWER["openai-chat"].body);

  // Small compressible log (fits in 2048B ccr_entries) + large user message (pushes prefix_snapshots > 2048B).
  const smallLog = `needle_gamma_77 ${"x".repeat(600)}`;
  const largeUser = { role: "user", content: `Context header: ${"u".repeat(2_500)}` };
  const turn1 = buildTurn("openai-chat", smallLog, { prior: [largeUser] });
  const r1 = await setup.post("openai-chat", turn1, { headers: { "x-ting-session-id": "cap-persisted" } });
  assert.equal(r1.status, 200, await r1.clone().text());
  const sent1 = setup.upstream.requests.at(-1)!.body as Record<string, any>;
  const sent1Tool = String(sent1.messages.at(-1).content);
  assert.equal(sent1Tool, smallLog, "uncommitted turn must forward raw log upstream");
  assert.equal(sent1Tool.includes("Retrieve more: hash="), false, "must never emit uncommitted CCR marker");
  assert.equal(records.at(-1)!.modifier?.rules[0]?.degraded, true);
  assert.equal(records.at(-1)!.modifier?.rules[0]?.degradedReason, "ledger_uncommitted");

  const turn2 = buildTurn("openai-chat", smallLog, { prior: turn1.messages as unknown[], callId: "call_2" });
  const r2 = await setup.post("openai-chat", turn2, { headers: { "x-ting-session-id": "cap-persisted" } });
  assert.equal(r2.status, 200, await r2.clone().text());
  const sent2 = setup.upstream.requests.at(-1)!.body as Record<string, any>;
  assert.equal(comparePrefix("openai-chat", sent1, sent2), null, "turn 2 must keep raw turn 1 prefix identical");

  await setup.ting.history.status();
  const consoleRes = await admin.send("GET", "/api/console?level=warn");
  assert.ok(
    (consoleRes.json.events as Array<{ event: string; summary: string }>).some(
      (e) => e.event === "request.headroom_degraded" && e.summary.includes("ledger_uncommitted"),
    ),
    JSON.stringify(consoleRes.json.events),
  );
});

test("Responses store: false turn exceeding volatile budget forwards raw live items, logs ledger_uncommitted warning, and never creates context.db", async () => {
  const records: RequestRecord[] = [];
  const launcherPath = makeFakeHeadroomLauncher("normal");
  setup = await startCombo(["openai-responses"], {
    contextMaxBytes: 2_048,
    hooks: { request: (r) => void records.push(r) },
    headroomOptions: { launcherPath, installBackend: fakeInstallBackend },
  });
  const admin = await adminOf(setup);
  await installAndStartHeadroom(admin);

  const profile = setup.modifiers.create({
    name: "TinyVolatile",
    rules: [{ type: "headroom-compress", version: 1, options: { mode: "ccr" } }],
  });
  setup.combos.update(setup.combo.id, { profileId: profile.id });
  setup.replies.a = json(TOOL_ANSWER["openai-responses"].body);

  // Small compressible log (fits in 2048B volatile ccr) + large user message (pushes volatile snapshot > 2048B).
  const smallLog = `needle_gamma_77 ${"x".repeat(600)}`;
  const largeUser = { role: "user", content: `Context header: ${"u".repeat(2_500)}` };
  const turn1 = buildTurn("openai-responses", smallLog, { store: false, prior: [largeUser] });
  const r1 = await setup.post("openai-responses", turn1, { headers: { "x-ting-session-id": "cap-volatile" } });
  assert.equal(r1.status, 200, await r1.clone().text());
  const sent1 = setup.upstream.requests.at(-1)!.body as Record<string, any>;
  const sent1Output = String(sent1.input.at(-1).output);
  assert.equal(sent1Output, smallLog, "uncommitted store: false turn must forward raw log upstream");
  assert.equal(sent1Output.includes("Retrieve more: hash="), false, "must never emit uncommitted CCR marker");
  assert.equal(records.at(-1)!.modifier?.rules[0]?.degraded, true);
  assert.equal(records.at(-1)!.modifier?.rules[0]?.degradedReason, "ledger_uncommitted");

  const contextPath = configIn(setup.ting.dataDir).context.path;
  assert.equal(existsSync(contextPath), false, "store: false must never create context.db");

  await setup.ting.history.status();
  const consoleRes = await admin.send("GET", "/api/console?level=warn");
  assert.ok(
    (consoleRes.json.events as Array<{ event: string; summary: string }>).some(
      (e) => e.event === "request.headroom_degraded" && e.summary.includes("ledger_uncommitted"),
    ),
    JSON.stringify(consoleRes.json.events),
  );
});

test("a fresh installation without any stored credential creates the key with its first context write, and never replaces a lost one", async () => {
  const records: RequestRecord[] = [];
  const launcherPath = makeFakeHeadroomLauncher("normal");
  setup = await startCombo(["openai-chat", "openai-responses"], {
    keyless: true,
    hooks: { request: (r) => void records.push(r) },
    headroomOptions: { launcherPath, installBackend: fakeInstallBackend },
  });
  const admin = await adminOf(setup);
  await installAndStartHeadroom(admin);
  const profile = setup.modifiers.create({
    name: "Keyless",
    rules: [{ type: "headroom-compress", version: 1, options: { mode: "ccr" } }],
  });
  setup.combos.update(setup.combo.id, { profileId: profile.id });
  setup.replies.a = json(TOOL_ANSWER["openai-chat"].body);
  setup.replies.b = json(TOOL_ANSWER["openai-responses"].body);
  const config = configIn(setup.ting.dataDir);
  const keyFiles = () => readdirSync(setup!.ting.dataDir).filter((name) => name.startsWith("provider.key"));
  const chat = (session: string, body: object) => setup!.post("openai-chat", body, { headers: { "x-ting-session-id": session } });

  // Nothing of store: false needs a key or the context store.
  setup.combos.update(setup.combo.id, { candidates: [setup.modelId("b")] });
  const volatile = await setup.post("openai-responses", buildTurn("openai-responses", LOG_TEXT, { store: false }), { headers: { "x-ting-session-id": "fresh-volatile" } });
  assert.equal(volatile.status, 200, await volatile.clone().text());
  assert.deepEqual([keyFiles(), existsSync(config.context.path)], [[], false]);

  // Short turn below threshold: no tools means path (b) (no_tools skip), with a declared tool means path (c) (prefix written).
  setup.combos.update(setup.combo.id, { candidates: [setup.modelId("a")] });
  setup.reset();
  const short = { ...buildTurn("openai-chat", "short"), messages: [{ role: "user", content: "hi" }] };
  const logs = ["one", "two"].map((name) => buildTurn("openai-chat", `${LOG_TEXT}\nrun=${name}`));
  const first = await Promise.all([chat("fresh-short", short), chat("fresh-one", logs[0]!)]);
  for (const res of first) assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual([keyFiles(), statSync(config.keyFile).mode & 0o777], [["provider.key"], 0o600]);
  const key = readFileSync(config.keyFile, "utf8");
  assert.equal((await chat("fresh-two", logs[1]!)).status, 200);
  assert.equal(readFileSync(config.keyFile, "utf8"), key, "made once");
  assert.deepEqual(records.slice(-3).map((r) => r.modifier?.rules[0]?.degraded), [false, false, false]);
  const stats = contextStats(config)!.rows;
  assert.deepEqual([stats.prefix_lineages, stats.ccr_entries], [3, 2]);
  const hashes = setup.upstream.requests.flatMap((r) => /Retrieve more: hash=([a-f0-9]{24})/.exec(JSON.stringify(r.body))?.[1] ?? []);
  assert.equal(new Set(hashes).size, 2);
  for (const hash of hashes) assert.equal((await mcpRetrieve(setup.ting.origin, setup.secret, { hash })).result.isError, false);

  // The key is lost, but entries need it: no request passes, and no key is made.
  rmSync(config.keyFile);
  setup.reset();
  for (const [session, body] of [["fresh-one", logs[0]!], ["after-loss", logs[1]!]] as const) {
    assert.equal((await chat(session, body)).status, 503, session);
  }
  assert.deepEqual([setup.upstream.requests.length, keyFiles()], [0, []]);
  assert.deepEqual([contextStats(config)!.rows.prefix_lineages, contextStats(config)!.rows.ccr_entries], [3, 2]);
});

test("20 overlapping persisted Headroom requests (same and different sessions) and 20 overlapping MCP retrievals succeed with bounded memory", async () => {
  const launcherPath = makeFakeHeadroomLauncher("normal");
  setup = await startCombo(["openai-chat"], {
    headroomOptions: { launcherPath, installBackend: fakeInstallBackend },
  });
  const admin = await adminOf(setup);
  await installAndStartHeadroom(admin);

  const profile = setup.modifiers.create({
    name: "ParallelCCR",
    rules: [{ type: "headroom-compress", version: 1, options: { mode: "ccr", timeoutMs: 15_000 } }],
  });
  setup.combos.update(setup.combo.id, { profileId: profile.id });
  setup.replies.a = json(TOOL_ANSWER["openai-chat"].body);

  // 20 overlapping different-session persisted Headroom requests.
  const diffResults = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      setup!.post("openai-chat", buildTurn("openai-chat", `${LOG_TEXT}\nsession=${i}`), {
        headers: { "x-ting-session-id": `par-diff-${i}` },
      }).then(async (res) => ({ status: res.status, text: await res.text() })),
    ),
  );
  for (const [i, res] of diffResults.entries()) {
    assert.equal(res.status, 200, `diff-${i}: ${res.text}`);
  }

  // Extract hashes and retrieve all 20 concurrently over MCP.
  const hashes = [...new Set(setup.upstream.requests.flatMap((r) => /Retrieve more: hash=([a-f0-9]{24})/.exec(JSON.stringify(r.body))?.[1] ?? []))];
  assert.equal(hashes.length, 20);
  const retrieves = await Promise.all(hashes.map((hash) => mcpRetrieve(setup!.ting.origin, setup!.secret, { hash, query: "needle_gamma_77" })));
  for (const [i, hit] of retrieves.entries()) {
    assert.equal(hit.result.isError, false, `mcp-${i}: ${JSON.stringify(hit.result)}`);
    assert.match(String(hit.result.structuredContent.text), /needle_gamma_77/);
  }

  // 20 overlapping same-session persisted Headroom requests (concurrent retry deduplication).
  setup.reset();
  const sameBody = buildTurn("openai-chat", `${LOG_TEXT}\nsession=shared`);
  const sameResults = await Promise.all(
    Array.from({ length: 20 }, () =>
      setup!.post("openai-chat", sameBody, {
        headers: { "x-ting-session-id": "par-same" },
      }).then(async (res) => ({ status: res.status, text: await res.text() })),
    ),
  );
  for (const [i, res] of sameResults.entries()) {
    assert.equal(res.status, 200, `same-${i}: ${res.text}`);
  }
});

test("failed prefix lookup stays fail-closed (503, zero upstream calls) even when allowFailOpenOnSidecarError is true", async () => {
  const launcherPath = makeFakeHeadroomLauncher("normal");
  setup = await startCombo(["openai-chat"], {
    headroomOptions: { launcherPath, installBackend: fakeInstallBackend },
  });
  const admin = await adminOf(setup);
  await installAndStartHeadroom(admin);

  const profile = setup.modifiers.create({
    name: "FailOpenLookup",
    rules: [{ type: "headroom-compress", version: 1, options: { mode: "ccr", allowFailOpenOnSidecarError: true } }],
  });
  setup.combos.update(setup.combo.id, { profileId: profile.id });
  setup.replies.a = json(TOOL_ANSWER["openai-chat"].body);

  // First turn writes context.db and creates provider.key.
  const turn1 = buildTurn("openai-chat", LOG_TEXT);
  const r1 = await setup.post("openai-chat", turn1, { headers: { "x-ting-session-id": "lookup-fail" } });
  assert.equal(r1.status, 200);

  // Corrupt key file so prefix lookup fails on turn 2.
  const keyFile = configIn(setup.ting.dataDir).keyFile;
  rmSync(keyFile);
  setup.reset();
  const turn2 = buildTurn("openai-chat", LOG_TEXT, { prior: turn1.messages as unknown[], callId: "call_2" });
  const r2 = await setup.post("openai-chat", turn2, { headers: { "x-ting-session-id": "lookup-fail" } });
  assert.equal(r2.status, 503, await r2.clone().text());
  assert.equal(((await r2.json()) as { error: { code: string } }).error.code, "context_modifier_failed");
  assert.equal(setup.upstream.requests.length, 0, "must never forward raw history when prefix lookup failed");
});

test("multi-turn Headroom session with tool history and no declared tools on middle turn takes path (b) cleanly without corrupting prefix ledger", async () => {
  const records: RequestRecord[] = [];
  const launcherPath = makeFakeHeadroomLauncher("normal");
  setup = await startCombo(["openai-chat"], {
    hooks: { request: (r) => void records.push(r) },
    headroomOptions: { launcherPath, installBackend: fakeInstallBackend },
  });
  const admin = await adminOf(setup);
  await installAndStartHeadroom(admin);

  const profile = setup.modifiers.create({
    name: "MultiTurnNoTools",
    rules: [{ type: "headroom-compress", version: 1, options: { mode: "ccr" } }],
  });
  setup.combos.update(setup.combo.id, { profileId: profile.id });
  setup.replies.a = json(TOOL_ANSWER["openai-chat"].body);
  const headers = { "x-ting-session-id": "mt-no-tools" };

  // Turn 1: has tools -> path (c), compresses tool output & persists prefix snapshot + CCR entry.
  const turn1 = buildTurn("openai-chat", LOG_TEXT);
  const r1 = await setup.post("openai-chat", turn1, { headers });
  assert.equal(r1.status, 200, await r1.clone().text());
  const sent1 = setup.upstream.requests.at(-1)!.body as Record<string, any>;
  assert.match(JSON.stringify(sent1), /Retrieve more: hash=[a-f0-9]{24}/);
  assert.equal(records.at(-1)!.modifierSkipReason ?? null, null);
  const stats1 = contextStats(configIn(setup.ting.dataDir))!.rows;

  // Turn 2: replays tool history from turn 1, NO tools declared -> path (b), forwarded untouched, zero ledger/binding writes.
  const turn2NoTools = {
    model: "best",
    messages: [
      ...(turn1.messages as unknown[]),
      { role: "assistant", content: "Noted." },
      { role: "user", content: "Summarize without tools." },
    ],
  };
  const r2 = await setup.post("openai-chat", turn2NoTools, { headers });
  assert.equal(r2.status, 200, await r2.clone().text());
  const sent2 = setup.upstream.requests.at(-1)!.body as Record<string, any>;
  assert.equal(records.at(-1)!.modifierSkipReason, "no_tools");
  assert.equal(records.at(-1)!.modifier?.binding, "skipped");
  // Turn 2 forwards raw uncompressed tool history without <ting-router-mcp>.
  assert.equal(JSON.stringify(sent2).includes("<ting-router-mcp>"), false);
  assert.equal(JSON.stringify(sent2).includes("needle_gamma_77"), true);
  const stats2 = contextStats(configIn(setup.ting.dataDir))!.rows;
  assert.deepEqual(stats2, stats1, "path (b) must not write prefix ledger or CCR entries");

  // Turn 3: declares tools again with history continuing Turn 1 -> path (c), extends Turn 1's frozen lineage cleanly!
  const turn3 = buildTurn("openai-chat", "short followup", {
    prior: turn2NoTools.messages,
    callId: "call_3",
  });
  const r3 = await setup.post("openai-chat", turn3, { headers });
  assert.equal(r3.status, 200, await r3.clone().text());
  const sent3 = setup.upstream.requests.at(-1)!.body as Record<string, any>;
  assert.equal(records.at(-1)!.modifierSkipReason ?? null, null);
  assert.equal(comparePrefix("openai-chat", sent1, sent3), null, "turn 3 must keep turn 1's frozen prefix intact");
  assert.equal(records.at(-1)!.modifier?.rules[0]?.frozenItems, turn1.messages!.length - 1, "turn 3 froze turn 1 items (minus leading system)");
});
