import assert from "node:assert/strict";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { HEADROOM_MODE_DESCRIPTIONS, PINNED_HEADROOM_VERSION } from "../../shared/sidecar-types.ts";
import { Client, startTing, type TestInstance } from "../support/ting.ts";

let ting: TestInstance | null = null;
const helperDirs: string[] = [];
afterEach(async () => {
  await ting?.stop();
  ting = null;
  for (const dir of helperDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Writes a tiny fake Headroom launcher that serves /livez, /v1/compress, and /v1/retrieve over UDS. */
function writeFakeHeadroomLauncher(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const script = join(dir, "fake-headroom.py");
  writeFileSync(
    script,
    `#!/usr/bin/env python3
import argparse, json, os, signal, socket, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

parser = argparse.ArgumentParser()
parser.add_argument("--uds", required=True)
parser.add_argument("--watch-stdin", action="store_true")
args, _ = parser.parse_known_args()

STORE = {}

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
            if h not in STORE:
                self._send(404, {"error": "not_found"})
                return
            self._send(200, {"hash": h, "original_content": STORE[h], "original_tokens": 100, "original_item_count": 10, "compressed_item_count": 1, "tool_name": "read_logs"})
            return
        self._send(404, {"error": "not_found"})
    def do_POST(self):
        if self.path == "/v1/compress":
            length = int(self.headers.get("content-length", "0"))
            req = json.loads(self.rfile.read(length).decode("utf-8"))
            msgs = req.get("messages", [])
            frozen = int(req.get("config", {}).get("frozen_message_count", 0))
            out = list(msgs[:frozen])
            hashes = []
            for idx, m in enumerate(msgs[frozen:]):
                if m.get("role") == "tool" and isinstance(m.get("content"), str) and len(m["content"]) > 100:
                    h = f"fakehash{idx:04d}0000"
                    STORE[h] = m["content"]
                    hashes.append(h)
                    out.append({**m, "content": f"[10 items compressed to 1. Retrieve more: hash={h}]"})
                else:
                    out.append(m)
            self._send(200, {"messages": out, "ccr_hashes": hashes, "tokens_before": 500, "tokens_after": 50, "transforms_applied": ["fake"]})
            return
        self._send(404, {"error": "not_found"})

class UnixServer(ThreadingHTTPServer):
    address_family = socket.AF_UNIX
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

async function pollOp(admin: Client, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await admin.send("GET", "/api/sidecars/headroom");
    assert.equal(res.status, 200);
    if (res.json.operation && res.json.operation.status !== "running") return res.json;
    await delay(30);
  }
  throw new Error("Timed out waiting for Headroom operation.");
}

test("sidecar admin routes require admin session, valid Origin, and are excluded from /setup", async () => {
  ting = await startTing();
  const admin = new Client(ting.origin);
  await admin.login();
  const anon = new Client(ting.origin);
  const recovery = new Client(`${ting.origin}/setup`);
  await recovery.login();
  const { secret } = (await admin.send("POST", "/api/keys", { name: "k" })).json;

  const routes: [string, string, object?][] = [
    ["GET", "/api/sidecars/headroom"],
    ["GET", "/api/sidecars/headroom/health"],
    ["POST", "/api/sidecars/headroom/install", {}],
    ["POST", "/api/sidecars/headroom/upgrade", {}],
    ["POST", "/api/sidecars/headroom/start", {}],
    ["POST", "/api/sidecars/headroom/stop", {}],
    ["POST", "/api/sidecars/headroom/restart", {}],
  ];
  for (const [method, path, body] of routes) {
    assert.equal((await anon.send(method, path, body)).status, 401, `${method} ${path}`);
    assert.equal((await anon.send(method, path, body, { authorization: `Bearer ${secret}` })).status, 401, `${method} ${path} bearer`);
    assert.equal((await recovery.send(method, path, body)).status, 404, `${method} /setup${path}`);
    if (method !== "GET") {
      assert.equal((await admin.send(method, path, body, { origin: "https://evil.example" })).status, 403, `${method} ${path} origin`);
    }
  }
});

test("sidecar admin routes return sanitized status, modes data, 202 non-blocking lifecycle ops, 409 conflicts, and validation errors", async () => {
  let releaseInstall!: () => void;
  const installGate = new Promise<void>((resolve) => (releaseInstall = resolve));
  let launcherPath = "";
  const installBackend = async (ctx: { venvDir: string; version: string }) => {
    await installGate;
    const pyBinDir = join(ctx.venvDir, "bin");
    mkdirSync(pyBinDir, { recursive: true });
    writeFileSync(join(pyBinDir, "python"), `#!/bin/sh\nexec /usr/bin/python3.12 "$@"\n`, { mode: 0o700 });
    return { version: ctx.version };
  };

  ting = await startTing({
    headroomOptions: {
      launcherPath: "/placeholder",
      installBackend,
    },
  });
  // Wait — rebuild with launcher pointing inside ting.dataDir? Even simpler, restart with a temp dir outside dataDir:
  const firstDir = ting.dataDir;
  await ting.stop();
  const helperRoot = join(firstDir, "..", `hr-launcher-${Date.now()}`);
  helperDirs.push(helperRoot);
  launcherPath = writeFakeHeadroomLauncher(helperRoot);
  ting = await startTing({
    headroomOptions: {
      launcherPath,
      installBackend,
    },
  });
  const admin = new Client(ting.origin);
  await admin.login();

  // Initial status: not installed, modes match shared descriptions, no dataDir leakage.
  const initial = await admin.send("GET", "/api/sidecars/headroom");
  assert.equal(initial.status, 200);
  assert.equal(initial.json.sidecar.pinnedVersion, PINNED_HEADROOM_VERSION);
  assert.equal(initial.json.sidecar.installedVersion, null);
  assert.equal(initial.json.sidecar.socketPath, "run/headroom.sock");
  assert.deepEqual(initial.json.modes, HEADROOM_MODE_DESCRIPTIONS);
  assert.equal(initial.text.includes(ting.dataDir), false, "dataDir must never leak");
  assert.equal(initial.json.operation, null);

  // Starting/restarting before install returns 409 headroom_not_installed.
  for (const op of ["start", "restart"]) {
    const res = await admin.send("POST", `/api/sidecars/headroom/${op}`, {});
    assert.deepEqual([res.status, res.json.error.code], [409, "headroom_not_installed"], op);
  }

  // Invalid version / unknown field rejected with 400.
  assert.deepEqual(
    [(await admin.send("POST", "/api/sidecars/headroom/install", { version: "../bad" })).status, (await admin.send("POST", "/api/sidecars/headroom/install", { version: "../bad" })).json.error.code],
    [400, "invalid_version"],
  );
  assert.deepEqual(
    [(await admin.send("POST", "/api/sidecars/headroom/install", { extra: true })).status, (await admin.send("POST", "/api/sidecars/headroom/stop", { extra: true })).status],
    [400, 400],
  );

  // Non-blocking install returns 202 immediately while backend is still gated.
  const startedAt = performance.now();
  const installRes = await admin.send("POST", "/api/sidecars/headroom/install", { version: PINNED_HEADROOM_VERSION });
  assert.equal(installRes.status, 202);
  assert.equal(installRes.json.accepted, true);
  assert.equal(installRes.json.operation.action, "install");
  assert.equal(installRes.json.operation.status, "running");
  assert.ok(performance.now() - startedAt < 2_000, "install must not block HTTP request");

  // Concurrent operation returns 409 headroom_operation_running.
  const conflict = await admin.send("POST", "/api/sidecars/headroom/stop", {});
  assert.deepEqual([conflict.status, conflict.json.error.code], [409, "headroom_operation_running"]);

  // Release install and wait for completion.
  releaseInstall();
  const installed = await pollOp(admin);
  assert.equal(installed.operation.status, "succeeded", JSON.stringify(installed.operation));
  assert.equal(installed.sidecar.installedVersion, PINNED_HEADROOM_VERSION);
  assert.equal(installed.text?.includes?.(ting.dataDir) ?? false, false);

  // Start -> 202, wait for running, check health.
  const startRes = await admin.send("POST", "/api/sidecars/headroom/start", {});
  assert.equal(startRes.status, 202);
  const started = await pollOp(admin);
  assert.equal(started.operation.status, "succeeded", JSON.stringify(started.operation));
  assert.equal(started.sidecar.state, "running");
  const firstPid = started.sidecar.pid;
  assert.ok(typeof firstPid === "number" && firstPid > 0);

  const healthRes = await admin.send("GET", "/api/sidecars/headroom/health");
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.json.health.healthy, true);

  // Restart -> 202, new PID.
  const restartRes = await admin.send("POST", "/api/sidecars/headroom/restart", {});
  assert.equal(restartRes.status, 202);
  const restarted = await pollOp(admin);
  assert.equal(restarted.operation.status, "succeeded", JSON.stringify(restarted.operation));
  assert.equal(restarted.sidecar.state, "running");
  assert.notEqual(restarted.sidecar.pid, firstPid);

  // Stop -> 200 synchronous.
  const stopRes = await admin.send("POST", "/api/sidecars/headroom/stop", {});
  assert.equal(stopRes.status, 200);
  assert.equal(stopRes.json.operation.status, "succeeded");
  assert.equal(stopRes.json.sidecar.state, "stopped");
  assert.equal(stopRes.json.sidecar.desiredState, "stopped");
  assert.equal(stopRes.text.includes(ting.dataDir), false);
});
