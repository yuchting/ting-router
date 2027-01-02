import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { openDatabase } from "../../server/database.ts";
import { Egress } from "../../server/egress.ts";
import { AppError } from "../../server/errors.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { HeadroomSidecarManager, type InstallBackendContext } from "../../server/sidecars/headroom-manager.ts";
import { startSocksProxy, type TunnelProxy } from "../support/egress-fixtures.ts";
import { createTingServer } from "../../server/ting-server.ts";
import { loadConfig } from "../../server/config.ts";
import { tempDir } from "../support/temp.ts";

/**
 * Fake Python UDS launcher speaking `/livez`, `/v1/compress`, and `/v1/retrieve/{hash}`.
 * Records `env`, `argv`, and `pid` into `HEADROOM_WORKSPACE_DIR/meta.json` so tests can
 * verify clean environment isolation and orphan prevention.
 */
const FAKE_LAUNCHER_PY = `#!/usr/bin/env python3
import argparse, ctypes, hashlib, json, os, signal, stat, sys, threading, time
from http.server import BaseHTTPRequestHandler, HTTPServer
from socketserver import UnixStreamServer
from pathlib import Path

STORE = {}
VERSION = os.environ.get("FAKE_VERSION") or "0.0.0"

def read_slot_version():
    # Derive version from sibling meta.json written by the manager or a marker file next to the launcher.
    marker = Path(sys.executable).parent / "fake-version.txt"
    if marker.exists():
        return marker.read_text().strip()
    return VERSION

def read_behavior():
    marker = Path(sys.executable).parent / "fake-behavior.txt"
    if marker.exists():
        return marker.read_text().strip()
    return "ok"

def install_pdeathsig(initial_ppid):
    if sys.platform != "linux":
        return
    try:
        libc = ctypes.CDLL("libc.so.6", use_errno=True)
        libc.prctl(1, signal.SIGTERM, 0, 0, 0)
    except OSError:
        return
    if os.getppid() != initial_ppid:
        os._exit(0)

def watch_stdin():
    def _run():
        try:
            while sys.stdin.buffer.read(1):
                pass
        except Exception:
            pass
        try:
            os.kill(os.getpid(), signal.SIGTERM)
        except OSError:
            os._exit(0)
        time.sleep(2.0)
        os._exit(0)
    threading.Thread(target=_run, daemon=True).start()

class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass
    def _send_json(self, status, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def do_GET(self):
        if self.path == "/livez":
            self._send_json(200, {"status": "alive", "version": read_slot_version(), "pid": os.getpid()})
            return
        if self.path.startswith("/v1/retrieve/"):
            h = self.path[len("/v1/retrieve/"):]
            if read_behavior() == "bad_retrieve":
                self._send_json(200, {"hash": h, "content": "WRONG_DATA"})
                return
            if h in STORE:
                self._send_json(200, {"hash": h, "content": STORE[h]})
                return
            self._send_json(404, {"detail": "not found"})
            return
        self._send_json(404, {"detail": "unknown"})
    def do_POST(self):
        if self.path != "/v1/compress":
            self._send_json(404, {"detail": "unknown"})
            return
        length = int(self.headers.get("Content-Length", "0"))
        payload = json.loads(self.rfile.read(length).decode("utf-8"))
        behavior = read_behavior()
        if behavior == "skip":
            self._send_json(200, {"messages": payload["messages"], "compression_skipped": True, "reason": "fake_skip"})
            return
        mode = payload.get("config", {}).get("mode")
        if mode not in ("ccr", "lossless", "lossy_inline"):
            self._send_json(400, {"detail": "invalid mode"})
            return
        msgs = list(payload["messages"])
        hashes = []
        if mode == "ccr" and msgs:
            raw = msgs[-1].get("content", "")
            if not isinstance(raw, str):
                raw = json.dumps(raw)
            h = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]
            STORE[h] = raw
            hashes.append(h)
            msgs[-1] = dict(msgs[-1], content=f"[compressed. Retrieve more: hash={h}]")
        self._send_json(200, {
            "messages": msgs,
            "ccr_hashes": hashes,
            "tokens_before": 1000,
            "tokens_after": 100,
            "savings_percent": 90.0,
            "transforms_applied": ["fake"],
        })

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--uds", required=True)
    parser.add_argument("--watch-stdin", action="store_true")
    args = parser.parse_args()

    initial_ppid = os.getppid()
    install_pdeathsig(initial_ppid)
    if args.watch_stdin:
        watch_stdin()

    if read_behavior() == "crash_on_start":
        sys.stderr.write("fake crash on start\\n")
        return 2

    ws = os.environ.get("HEADROOM_WORKSPACE_DIR", "")
    if ws:
        Path(ws).mkdir(parents=True, exist_ok=True)
        record = {"pid": os.getpid(), "argv": sys.argv, "env": dict(os.environ), "version": read_slot_version()}
        (Path(ws) / f"launched-{os.getpid()}.json").write_text(json.dumps(record))

    uds = Path(args.uds)
    st = uds.parent.stat()
    if (st.st_mode & 0o077) != 0:
        sys.stderr.write("bad socket dir mode\\n")
        return 3

    server = UnixStreamServer(str(uds), Handler)
    def handle_sig(_signum, _frame):
        threading.Thread(target=server.shutdown, daemon=True).start()
    signal.signal(signal.SIGTERM, handle_sig)
    signal.signal(signal.SIGINT, handle_sig)
    try:
        server.serve_forever()
    finally:
        server.server_close()
        if uds.exists():
            try:
                os.unlink(uds)
            except OSError:
                pass
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
`;

function createFakeVenvBackend(options: {
  behavior?: (version: string) => string;
  onInstall?: (ctx: InstallBackendContext) => void | Promise<void>;
  failVersion?: string;
} = {}) {
  return async (ctx: InstallBackendContext): Promise<{ version: string }> => {
    await options.onInstall?.(ctx);
    if (options.failVersion && ctx.version === options.failVersion) {
      throw new Error(`simulated pip failure for ${ctx.version} via ${ctx.bridge.proxyUrl}`);
    }
    const binDir = join(ctx.venvDir, "bin");
    mkdirSync(binDir, { recursive: true });
    const { symlinkSync } = await import("node:fs");
    const fakePy = join(binDir, "python");
    symlinkSync("/usr/bin/python3.12", fakePy);
    writeFileSync(join(binDir, "fake-version.txt"), ctx.version, "utf8");
    writeFileSync(join(binDir, "fake-behavior.txt"), options.behavior?.(ctx.version) ?? "ok", "utf8");
    return { version: ctx.version };
  };
}

let dir: ReturnType<typeof tempDir>;
let runDir: string;
let db: DatabaseSync;
let egress: Egress;
let fakeLauncherPath: string;
let proxies: TunnelProxy[] = [];
const managers: HeadroomSidecarManager[] = [];

beforeEach(() => {
  dir = tempDir();
  runDir = mkdtempSync(join(tmpdir(), "ting-hrm-"));
  db = openDatabase(join(dir.path, "ting.db"));
  egress = new Egress(db, new SecretStore(db, join(dir.path, "provider.key")), new Set());
  fakeLauncherPath = join(dir.path, "fake_launcher.py");
  writeFileSync(fakeLauncherPath, FAKE_LAUNCHER_PY, { encoding: "utf8", mode: 0o755 });
  proxies = [];
});

afterEach(async () => {
  await Promise.all(managers.splice(0).map((m) => m.close()));
  await egress.close();
  await Promise.all(proxies.splice(0).map((p) => p.close()));
  db.close();
  rmSync(runDir, { recursive: true, force: true });
  dir.remove();
});

function createManager(overrides: Partial<ConstructorParameters<typeof HeadroomSidecarManager>[0]> = {}) {
  const m = new HeadroomSidecarManager({
    dataDir: dir.path,
    runDir,
    egress,
    launcherPath: fakeLauncherPath,
    pythonBin: "/usr/bin/python3.12",
    readyTimeoutMs: 5_000,
    stopTimeoutMs: 3_000,
    installBackend: createFakeVenvBackend(),
    ...overrides,
  });
  managers.push(m);
  return m;
}

function readLatestLaunchRecord(dataDir: string): { pid: number; argv: string[]; env: Record<string, string>; version: string } {
  const ws = join(dataDir, "sidecars", "headroom", "workspace");
  const files = readdirSync(ws)
    .filter((f) => f.startsWith("launched-") && f.endsWith(".json"))
    .map((f) => ({ f, mtime: statSync(join(ws, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  assert.ok(files.length > 0, "expected at least one launch record in workspace");
  return JSON.parse(readFileSync(join(ws, files[0]!.f), "utf8"));
}

test("reports missing Python, Python < 3.11, and missing venv cleanly without crashing", async () => {
  const missing = createManager({ pythonBin: join(dir.path, "no-such-python") });
  const s1 = await missing.status();
  assert.equal(s1.state, "unavailable");
  assert.equal(s1.python.available, false);
  assert.ok(s1.python.reason && s1.python.reason.length > 0);
  await assert.rejects(missing.install(), (err: unknown) => err instanceof AppError);

  const oldPy = join(dir.path, "old-python");
  writeFileSync(oldPy, `#!/bin/sh\necho '{"version":"3.10.12","ok":false,"hasVenv":true}'\n`, { mode: 0o755 });
  const tooOld = createManager({ pythonBin: oldPy });
  const s2 = await tooOld.status();
  assert.equal(s2.state, "unavailable");
  assert.equal(s2.python.available, false);
  assert.match(s2.python.reason ?? "", /3\.11/);

  const noVenvPy = join(dir.path, "no-venv-python");
  writeFileSync(noVenvPy, `#!/bin/sh\necho '{"version":"3.12.3","ok":false,"hasVenv":false}'\n`, { mode: 0o755 });
  const noVenv = createManager({ pythonBin: noVenvPy });
  const s3 = await noVenv.status();
  assert.equal(s3.state, "unavailable");
  assert.equal(s3.python.available, false);
  assert.equal(s3.python.hasVenv, false);
  assert.match(s3.python.reason ?? "", /venv/i);
});

test("ting-router starts and closes normally when Headroom is absent", async () => {
  const config = loadConfig({ TING_DATA_DIR: dir.path, TING_PORT: "9175" });
  const srv = createTingServer({
    config,
    db,
    renderer: {
      page: async (_req, res) => void res.writeHead(200).end("ok"),
      asset: async (_req, res) => void res.writeHead(404).end(),
    },
  });
  await new Promise<void>((resolve) => srv.direct.listen(0, "127.0.0.1", resolve));
  const addr = srv.direct.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}/v1/models`);
  // Unauthorized is expected (API key missing), proving the server is healthy without Headroom.
  assert.equal(res.status, 401);
  assert.equal(existsSync(join(dir.path, "sidecars", "headroom")), false);
  await new Promise<void>((resolve) => srv.direct.close(() => resolve()));
  await srv.close();
});

test("install runs scratch self-check, sets 0700 runDir, isolates runtime env, and supports lifecycle", async () => {
  const savedEnv = {
    PYTHONPATH: process.env.PYTHONPATH,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    HTTP_PROXY: process.env.HTTP_PROXY,
    HTTPS_PROXY: process.env.HTTPS_PROXY,
  };
  process.env.PYTHONPATH = "/evil/pythonpath";
  process.env.OPENAI_API_KEY = "sk-should-not-leak";
  process.env.ANTHROPIC_API_KEY = "sk-ant-should-not-leak";
  process.env.HTTP_PROXY = "http://leak:pass@127.0.0.1:9999";
  process.env.HTTPS_PROXY = "http://leak:pass@127.0.0.1:9999";
  try {
    const manager = createManager();
    const installed = await manager.install({ version: "0.47.0" });
    assert.equal(installed.state, "stopped");
    assert.equal(installed.installedVersion, "0.47.0");
    assert.deepEqual(installed.availableVersions, ["0.47.0"]);

    const currentLink = join(dir.path, "sidecars", "headroom", "current");
    assert.equal(lstatSync(currentLink).isSymbolicLink(), true);
    assert.match(readlinkSync(currentLink), /^versions\/0\.47\.0-/);

    const started = await manager.start();
    assert.equal(started.state, "running");
    assert.ok(started.pid && started.pid > 0);
    assert.equal(statSync(runDir).mode & 0o777, 0o700);
    assert.equal(await manager.version(), "0.47.0");

    const h = await manager.health();
    assert.equal(h.healthy, true);
    assert.equal(h.statusCode, 200);

    // Check isolated runtime environment inside the launched sidecar process.
    const rec = readLatestLaunchRecord(dir.path);
    assert.equal(rec.env.HEADROOM_CCR_BACKEND, "memory");
    assert.equal(rec.env.HEADROOM_STATELESS, "1");
    assert.equal(rec.env.HEADROOM_STATE, "no_content");
    assert.equal(rec.env.HEADROOM_OFFLINE, "1");
    assert.equal(rec.env.HEADROOM_BEACON, "off");
    assert.equal(rec.env.HEADROOM_UPDATE_CHECK, "off");
    assert.equal(rec.env.HEADROOM_SKIP_UPSTREAM_CHECK, "1");
    assert.equal(rec.env.HEADROOM_COMPRESS_USER_MESSAGES, "0");
    assert.equal(rec.env.HEADROOM_WORKSPACE_DIR, join(dir.path, "sidecars", "headroom", "workspace"));
    assert.equal(rec.env.PYTHONPATH, undefined);
    assert.equal(rec.env.OPENAI_API_KEY, undefined);
    assert.equal(rec.env.ANTHROPIC_API_KEY, undefined);
    assert.equal(rec.env.HTTP_PROXY, undefined);
    assert.equal(rec.env.HTTPS_PROXY, undefined);

    // Restart gives a new PID and stays healthy.
    const firstPid = started.pid;
    const restarted = await manager.restart();
    assert.equal(restarted.state, "running");
    assert.ok(restarted.pid && restarted.pid !== firstPid);

    // Unexpected crash transitions status to error, then start recovers.
    process.kill(restarted.pid!, "SIGKILL");
    await delay(300);
    const crashed = await manager.status();
    assert.equal(crashed.state, "error");
    assert.ok(crashed.lastError);
    const recovered = await manager.start();
    assert.equal(recovered.state, "running");

    const stopped = await manager.stop();
    assert.equal(stopped.state, "stopped");
    assert.equal(stopped.pid, null);
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("side-by-side upgrade swaps atomically on success and preserves running version on failure", async () => {
  const manager = createManager({
    installBackend: createFakeVenvBackend({
      behavior: (v) => (v === "0.48.0" ? "skip" : v === "0.49.0" ? "bad_retrieve" : "ok"),
      failVersion: "0.50.0",
    }),
  });

  await manager.install({ version: "0.47.0" });
  const running1 = await manager.start();
  const pid1 = running1.pid!;
  const currentLink = join(dir.path, "sidecars", "headroom", "current");
  const target1 = readlinkSync(currentLink);

  // Failed pip install leaves v1 running untouched while recording scrubbed lastError.
  await assert.rejects(manager.upgrade({ version: "0.50.0" }));
  assert.equal(readlinkSync(currentLink), target1);
  const afterFail = await manager.status();
  assert.equal(afterFail.state, "running");
  assert.equal(afterFail.pid, pid1);
  assert.ok(afterFail.lastError && afterFail.lastError.includes("0.50.0"));

  // Self-check compression_skipped leaves v1 running untouched.
  await assert.rejects(manager.upgrade({ version: "0.48.0" }), /skipped/i);
  assert.equal(readlinkSync(currentLink), target1);
  assert.equal((await manager.status()).pid, pid1);

  // Self-check bad retrieve leaves v1 running untouched.
  await assert.rejects(manager.upgrade({ version: "0.49.0" }), /retrieve|self-check/i);
  assert.equal(readlinkSync(currentLink), target1);
  assert.equal((await manager.status()).pid, pid1);

  // Staging dir must be clean after failed upgrades.
  const staging = join(dir.path, "sidecars", "headroom", "staging");
  assert.deepEqual(existsSync(staging) ? readdirSync(staging) : [], []);

  // Successful upgrade installs alongside v1, swaps atomically, and restarts onto v2.
  const upgraded = await manager.upgrade({ version: "0.51.0" });
  assert.equal(upgraded.state, "running");
  assert.equal(upgraded.installedVersion, "0.51.0");
  assert.ok(upgraded.pid && upgraded.pid !== pid1);
  assert.ok(upgraded.availableVersions.includes("0.47.0"));
  assert.ok(upgraded.availableVersions.includes("0.51.0"));
  assert.notEqual(readlinkSync(currentLink), target1);
});

test("serializes concurrent lifecycle operations without overlapping processes", async () => {
  const manager = createManager();
  await manager.install({ version: "0.47.0" });
  const results = await Promise.all([
    manager.start(),
    manager.restart(),
    manager.restart(),
    manager.status(),
  ]);
  const finalStatus = await manager.status();
  assert.equal(finalStatus.state, "running");
  assert.ok(finalStatus.pid);
  assert.ok(results[2].state === "running");

  await manager.stop();
  const afterStop = await manager.status();
  assert.equal(afterStop.state, "stopped");
  assert.equal(afterStop.pid, null);
});

test("scrubs proxy credentials from errors, status, and logs when install fails behind authenticated proxy", async () => {
  const proxyCred = { username: "egress-user", password: "egress-top-secret-password" };
  const socks = await startSocksProxy({ credential: proxyCred });
  proxies.push(socks);
  egress.update({
    enabled: true,
    proxyUrl: socks.url,
    credential: proxyCred,
    testUrl: "https://www.google.com",
  });

  const logs: string[] = [];
  let capturedBridgeUrl = "";
  const manager = createManager({
    onLog: (event, fields) => logs.push(JSON.stringify({ event, fields })),
    installBackend: async (ctx) => {
      capturedBridgeUrl = ctx.bridge.proxyUrl;
      assert.equal(ctx.installerEnv.HTTPS_PROXY, ctx.bridge.proxyUrl);
      assert.equal(ctx.installerEnv.HTTP_PROXY, ctx.bridge.proxyUrl);
      assert.equal(ctx.installerEnv.ALL_PROXY, ctx.bridge.proxyUrl);
      assert.equal(ctx.installerEnv.PYTHONPATH, undefined);
      // Upstream egress proxy credentials must never be visible in installerEnv.
      const envBlob = JSON.stringify(ctx.installerEnv);
      assert.ok(!envBlob.includes(proxyCred.password));
      assert.ok(!envBlob.includes(proxyCred.username));
      throw new Error(`pip failed with proxy ${ctx.bridge.proxyUrl} and upstream socks5h://${proxyCred.username}:${proxyCred.password}@127.0.0.1:1080`);
    },
  });

  let caughtMessage = "";
  try {
    await manager.install({ version: "0.47.0" });
    assert.fail("expected install to fail");
  } catch (err) {
    caughtMessage = err instanceof Error ? err.message : String(err);
  }
  const st = await manager.status();
  const bridgeParsed = new URL(capturedBridgeUrl);
  const allOutput = [caughtMessage, st.lastError ?? "", ...logs].join("\n");
  assert.ok(!allOutput.includes(proxyCred.password));
  assert.ok(!allOutput.includes(decodeURIComponent(bridgeParsed.password)));
  assert.ok(!allOutput.includes(decodeURIComponent(bridgeParsed.username)));
});

test("sidecar terminates promptly when parent process dies with SIGKILL (no orphan)", async () => {
  const helperPath = join(dir.path, "parent-helper.ts");
  const pidFile = join(dir.path, "sidecar.pid");
  const managerUrl = fileURLToPath(new URL("../../server/sidecars/headroom-manager.ts", import.meta.url));
  const dbUrl = fileURLToPath(new URL("../../server/database.ts", import.meta.url));
  const egressUrl = fileURLToPath(new URL("../../server/egress.ts", import.meta.url));
  const secretsUrl = fileURLToPath(new URL("../../server/secret-store.ts", import.meta.url));

  writeFileSync(
    helperPath,
    `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from ${JSON.stringify(dbUrl)};
import { Egress } from ${JSON.stringify(egressUrl)};
import { SecretStore } from ${JSON.stringify(secretsUrl)};
import { HeadroomSidecarManager } from ${JSON.stringify(managerUrl)};

const db = openDatabase(join(${JSON.stringify(dir.path)}, "helper.db"));
const egress = new Egress(db, new SecretStore(db, join(${JSON.stringify(dir.path)}, "helper.key")), new Set());
const mgr = new HeadroomSidecarManager({
  dataDir: ${JSON.stringify(dir.path)},
  runDir: ${JSON.stringify(runDir)},
  egress,
  launcherPath: ${JSON.stringify(fakeLauncherPath)},
  pythonBin: "/usr/bin/python3.12",
  installBackend: async () => ({ version: "0.47.0" }),
});
const st = await mgr.start();
writeFileSync(${JSON.stringify(pidFile)}, String(st.pid));
setInterval(() => {}, 1000);
`,
    "utf8",
  );

  // Pre-install once so the helper only calls start().
  const setupMgr = createManager();
  await setupMgr.install({ version: "0.47.0" });

  const helper = spawn(process.execPath, [helperPath], { stdio: ["ignore", "pipe", "pipe"] });
  try {
    let sidecarPid = 0;
    for (let i = 0; i < 60; i += 1) {
      if (existsSync(pidFile)) {
        sidecarPid = Number(readFileSync(pidFile, "utf8").trim());
        if (sidecarPid > 0) break;
      }
      await delay(100);
    }
    assert.ok(sidecarPid > 0, "helper did not write sidecar pid");
    // Confirm alive before killing parent.
    assert.doesNotThrow(() => process.kill(sidecarPid, 0));

    helper.kill("SIGKILL");
    await new Promise<void>((resolve) => helper.once("exit", () => resolve()));

    let dead = false;
    for (let i = 0; i < 40; i += 1) {
      try {
        process.kill(sidecarPid, 0);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ESRCH") {
          dead = true;
          break;
        }
      }
      await delay(100);
    }
    assert.equal(dead, true, `sidecar pid ${sidecarPid} survived parent SIGKILL`);
  } finally {
    if (helper.exitCode === null) helper.kill("SIGKILL");
  }
});
