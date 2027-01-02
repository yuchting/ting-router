import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { openDatabase } from "../../server/database.ts";
import { loadConfig } from "../../server/config.ts";
import { Egress } from "../../server/egress.ts";
import { AppError } from "../../server/errors.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { createTingServer } from "../../server/ting-server.ts";
import { HeadroomClientError } from "../../server/sidecars/headroom-client.ts";
import {
  DEFAULT_INSTALL_TIMEOUT_MS,
  DEFAULT_READY_TIMEOUT_MS,
  HeadroomSidecarManager,
  type InstallBackendContext,
} from "../../server/sidecars/headroom-manager.ts";
import { readlinkSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { tempDir } from "../support/temp.ts";

const FAKE_LAUNCHER_PY = `#!/usr/bin/env python3
import argparse, ctypes, hashlib, json, os, signal, sys, threading, time
from http.server import BaseHTTPRequestHandler
from socketserver import UnixStreamServer
from pathlib import Path

STORE = {}

def read_marker(name, default=""):
    p = Path(sys.executable).parent / name
    return p.read_text().strip() if p.exists() else default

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
            self._send_json(200, {"status": "alive", "version": read_marker("fake-version.txt", "0.0.0"), "pid": os.getpid()})
            return
        if self.path.startswith("/v1/retrieve/"):
            h = self.path[len("/v1/retrieve/"):]
            if h in STORE:
                self._send_json(200, {"hash": h, "original_content": STORE[h]})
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
        msgs = list(payload["messages"])
        hashes = []
        if payload.get("config", {}).get("mode") == "ccr" and msgs:
            raw = msgs[-1].get("content", "")
            if not isinstance(raw, str):
                raw = json.dumps(raw)
            h = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]
            STORE[h] = raw
            hashes.append(h)
            msgs[-1] = dict(msgs[-1], content=f"[compressed. Retrieve more: hash={h}]")
        self._send_json(200, {"messages": msgs, "ccr_hashes": hashes, "tokens_before": 1000, "tokens_after": 100, "transforms_applied": ["fake"]})

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--uds", required=True)
    parser.add_argument("--watch-stdin", action="store_true")
    args = parser.parse_args()

    initial_ppid = os.getppid()
    install_pdeathsig(initial_ppid)
    if args.watch_stdin:
        watch_stdin()

    behavior = read_marker("fake-behavior.txt", "ok")
    if behavior == "crash_on_start":
        sys.stderr.write("fake crash on start\\n")
        return 2
    if behavior.startswith("slow_start:"):
        delay_sec = float(behavior.split(":", 1)[1])
        time.sleep(delay_sec)

    uds = Path(args.uds)
    ws = os.environ.get("HEADROOM_WORKSPACE_DIR", "")
    if ws:
        Path(ws).mkdir(parents=True, exist_ok=True)
        (Path(ws) / f"launched-{os.getpid()}.json").write_text(json.dumps({"pid": os.getpid(), "version": read_marker("fake-version.txt", "0.0.0")}))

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

function fakeVenvBackend(options: { behavior?: (version: string) => string } = {}) {
  return async (ctx: InstallBackendContext): Promise<{ version: string }> => {
    const binDir = join(ctx.venvDir, "bin");
    mkdirSync(binDir, { recursive: true });
    symlinkSync("/usr/bin/python3.12", join(binDir, "python"));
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
const managers: HeadroomSidecarManager[] = [];

beforeEach(() => {
  dir = tempDir();
  runDir = mkdtempSync(join(tmpdir(), "ting-hrr-"));
  db = openDatabase(join(dir.path, "ting.db"));
  egress = new Egress(db, new SecretStore(db, join(dir.path, "provider.key")), new Set());
  fakeLauncherPath = join(dir.path, "fake_launcher.py");
  writeFileSync(fakeLauncherPath, FAKE_LAUNCHER_PY, { encoding: "utf8", mode: 0o755 });
});

afterEach(async () => {
  await Promise.all(managers.splice(0).map((m) => m.close()));
  await egress.close();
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
    stopTimeoutMs: 3_000,
    installBackend: fakeVenvBackend(),
    ...overrides,
  });
  managers.push(m);
  return m;
}

test("item 1: readyTimeoutMs defaults to at least 90s and exited child fails immediately", async () => {
  assert.ok(
    DEFAULT_READY_TIMEOUT_MS >= 90_000,
    `expected DEFAULT_READY_TIMEOUT_MS >= 90000, got ${DEFAULT_READY_TIMEOUT_MS}`,
  );
  const defaults = createManager();
  assert.ok(
    defaults.readyTimeoutMs >= 90_000,
    `expected manager.readyTimeoutMs >= 90000, got ${defaults.readyTimeoutMs}`,
  );

  // A start that waits out this time for a child that has exited ends no earlier, and with the same error.
  const manager = createManager({ readyTimeoutMs: 30_000 });

  // Install a healthy version first, then flip it to crash_on_start before calling start().
  await manager.install({ version: "0.47.0" });
  const currentLink = join(dir.path, "sidecars", "headroom", "current");
  const { readlinkSync } = await import("node:fs");
  const slotDir = join(dir.path, "sidecars", "headroom", readlinkSync(currentLink));
  writeFileSync(join(slotDir, "venv", "bin", "fake-behavior.txt"), "crash_on_start", "utf8");

  const startedAt = Date.now();
  await assert.rejects(
    manager.start(),
    (err: unknown) => err instanceof AppError && err.code === "headroom_start_failed" && /exited before becoming ready/.test(err.message),
  );
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < manager.readyTimeoutMs, `an exited child must not wait for the ready timeout, took ${elapsed}ms`);
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidFile(pidFile: string, timeoutMs = 3_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(pidFile)) {
      const n = Number(readFileSync(pidFile, "utf8").trim());
      if (Number.isInteger(n) && n > 0) return n;
    }
    await delay(30);
  }
  throw new Error(`Timed out waiting for pid file ${pidFile}`);
}

async function waitForDead(pid: number, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await delay(50);
  }
  return !isAlive(pid);
}

test("item 2a: installTimeoutMs defaults to 30 minutes", () => {
  assert.equal(DEFAULT_INSTALL_TIMEOUT_MS, 30 * 60 * 1_000);
  const manager = createManager();
  assert.equal(manager.installTimeoutMs, 30 * 60 * 1_000);
});

test("item 2b: canceling install kills the entire installer process group including grandchildren", async () => {
  const pidFile = join(dir.path, "grandchild.pid");
  const manager = createManager({
    installBackend: async (ctx) => {
      await ctx.runCommand(
        "/bin/sh",
        ["-c", `sleep 60 & echo $! > ${JSON.stringify(pidFile)}; wait`],
        { env: ctx.installerEnv, signal: ctx.signal },
      );
      return { version: ctx.version };
    },
  });

  const controller = new AbortController();
  const installing = manager.install({ version: "0.47.0", signal: controller.signal });
  let grandchildPid = 0;
  try {
    grandchildPid = await waitForPidFile(pidFile);
    assert.equal(isAlive(grandchildPid), true);
    controller.abort();
    await assert.rejects(installing, (err: unknown) => err instanceof AppError);
    assert.equal(await waitForDead(grandchildPid, 3_000), true, `grandchild ${grandchildPid} survived cancel`);
  } finally {
    if (grandchildPid > 0 && isAlive(grandchildPid)) {
      try {
        process.kill(grandchildPid, "SIGKILL");
      } catch {
        // already exited
      }
    }
  }
});

test("item 2c: overall install deadline enforces timeout across steps and kills process group", async () => {
  const pidFile = join(dir.path, "timeout-grandchild.pid");
  const manager = createManager({
    installTimeoutMs: 600,
    installBackend: async (ctx) => {
      // Step 1 uses 350ms; step 2 hangs. Overall 600ms deadline must fire around 600ms, not 600+350ms.
      await ctx.runCommand("/bin/sh", ["-c", "sleep 0.35"], { env: ctx.installerEnv, signal: ctx.signal });
      await ctx.runCommand(
        "/bin/sh",
        ["-c", `sleep 60 & echo $! > ${JSON.stringify(pidFile)}; wait`],
        { env: ctx.installerEnv, signal: ctx.signal },
      );
      return { version: ctx.version };
    },
  });

  const t0 = Date.now();
  let grandchildPid = 0;
  try {
    await assert.rejects(
      manager.install({ version: "0.47.0" }),
      (err: unknown) => err instanceof AppError && err.code === "headroom_install_timeout" && err.status === 504,
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 4_000, `expected overall install timeout promptly, took ${elapsed}ms`);
    if (existsSync(pidFile)) {
      grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
      if (grandchildPid > 0) {
        assert.equal(await waitForDead(grandchildPid, 3_000), true, `grandchild ${grandchildPid} survived timeout`);
      }
    }
  } finally {
    if (grandchildPid > 0 && isAlive(grandchildPid)) {
      try {
        process.kill(grandchildPid, "SIGKILL");
      } catch {
        // already exited
      }
    }
  }
});

async function waitForStatus(
  manager: HeadroomSidecarManager,
  predicate: (st: Awaited<ReturnType<HeadroomSidecarManager["status"]>>) => boolean,
  timeoutMs = 6_000,
): Promise<Awaited<ReturnType<HeadroomSidecarManager["status"]>>> {
  const deadline = Date.now() + timeoutMs;
  let last = await manager.status();
  while (Date.now() < deadline) {
    if (predicate(last)) return last;
    await delay(50);
    last = await manager.status();
  }
  return last;
}

test("item 3a: persisted desired state auto-starts in background on server restart and stop() stays stopped", async () => {
  const mgr1 = createManager();
  await mgr1.install({ version: "0.47.0" });
  const started = await mgr1.start();
  assert.equal(started.state, "running");
  assert.equal(started.desiredState, "running");
  // Simulate ting-router shutdown/restart without calling stop().
  await mgr1.close();

  const statusLog: Array<{ event: string; fields?: Record<string, unknown> | undefined }> = [];
  const config = loadConfig({ TING_DATA_DIR: dir.path, TING_PORT: "9175" });
  const t0 = Date.now();
  const srv = createTingServer({
    config,
    db,
    renderer: {
      page: async (_req, res) => void res.writeHead(200).end("ok"),
      asset: async (_req, res) => void res.writeHead(404).end(),
    },
    headroomOptions: {
      runDir,
      launcherPath: fakeLauncherPath,
      pythonBin: "/usr/bin/python3.12",
      stopTimeoutMs: 3_000,
      onLog: (event, fields) => statusLog.push({ event, fields }),
    },
  });
  const createMs = Date.now() - t0;
  assert.ok(createMs < 500, `createTingServer should not block on Headroom start (took ${createMs}ms)`);
  try {
    await new Promise<void>((resolve) => srv.direct.listen(0, "127.0.0.1", resolve));
    const addr = srv.direct.address() as { port: number };
    const httpRes = await fetch(`http://127.0.0.1:${addr.port}/v1/models`);
    assert.equal(httpRes.status, 401);

    // Wait for background auto-start to reach running.
    const deadline = Date.now() + 6_000;
    while (Date.now() < deadline && !statusLog.some((e) => e.event === "headroom.started")) {
      await delay(50);
    }
    assert.ok(
      statusLog.some((e) => e.event === "headroom.started"),
      `expected background auto-start on server restart; logs=${JSON.stringify(statusLog)}`,
    );
  } finally {
    await new Promise<void>((resolve) => srv.direct.close(() => resolve()));
    await srv.close();
  }

  // Explicit stop() persists desiredState="stopped" across restarts.
  const mgr2 = createManager();
  const stopped = await mgr2.stop();
  assert.equal(stopped.desiredState, "stopped");
  assert.equal(stopped.state, "stopped");
  await mgr2.close();

  const mgr3 = createManager();
  mgr3.boot();
  await delay(400);
  const afterBoot = await mgr3.status();
  assert.equal(afterBoot.desiredState, "stopped");
  assert.equal(afterBoot.state, "stopped");
  assert.equal(afterBoot.pid, null);
});

test("item 3b: unexpected crash auto-restarts with capped exponential backoff and stops at error", async () => {
  const events: Array<{ event: string; fields?: Record<string, unknown> | undefined }> = [];
  const manager = createManager({
    restartBaseDelayMs: 60,
    restartMaxDelayMs: 120,
    maxRestartAttempts: 3,
    onLog: (event, fields) => events.push({ event, fields }),
  });
  await manager.install({ version: "0.47.0" });
  const initial = await manager.start();
  const pid1 = initial.pid!;

  // Crash once while healthy -> should auto-restart cleanly (attempt 1, delay 60ms).
  process.kill(pid1, "SIGKILL");
  const recovered = await waitForStatus(manager, (st) => st.state === "running" && st.pid !== null && st.pid !== pid1, 6_000);
  assert.equal(recovered.state, "running", `expected auto-restart after crash, got ${recovered.state}`);
  assert.ok(recovered.pid && recovered.pid !== pid1);
  assert.deepEqual(
    events.filter((e) => e.event === "headroom.restart_scheduled").map((e) => Number(e.fields?.delayMs)),
    [60],
  );

  // Now flip binary to crash_on_start and kill it -> retries with capped backoff (120, 120) then settles in error at attempt 3.
  events.length = 0;
  const currentLink = join(dir.path, "sidecars", "headroom", "current");
  const slotDir = join(dir.path, "sidecars", "headroom", readlinkSync(currentLink));
  writeFileSync(join(slotDir, "venv", "bin", "fake-behavior.txt"), "crash_on_start", "utf8");
  process.kill(recovered.pid!, "SIGKILL");

  const finalStatus = await waitForStatus(
    manager,
    () => events.some((e) => e.event === "headroom.restart_exhausted"),
    8_000,
  );
  assert.equal(finalStatus.state, "error");
  assert.equal(finalStatus.restartAttempts, 3);
  assert.ok(finalStatus.lastError);

  const scheduled = events
    .filter((e) => e.event === "headroom.restart_scheduled")
    .map((e) => Number(e.fields?.delayMs));
  assert.deepEqual(scheduled, [120, 120]);
  assert.ok(events.some((e) => e.event === "headroom.restart_exhausted"));
});

test("item 3c: compress never waits for a start in progress", async () => {
  const manager = createManager({
    installBackend: fakeVenvBackend({ behavior: () => "slow_start:2.5" }),
  });
  await manager.install({ version: "0.47.0" });

  const starting = manager.start();
  const t0 = Date.now();
  await assert.rejects(
    manager.client().compress({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }], config: { mode: "ccr" } }),
    (err: unknown) => err instanceof HeadroomClientError && err.code === "connection_failed",
  );
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 500, `compress waited for start (${elapsed}ms)`);

  const started = await starting;
  assert.equal(started.state, "running");
});

test("item 4a: keeps current and previous working slot and prunes older slots and leftover staging", async () => {
  const baseDir = join(dir.path, "sidecars", "headroom");
  const leftoverStaging = join(baseDir, "staging", "crashed-install-deadbeef");
  mkdirSync(leftoverStaging, { recursive: true });
  writeFileSync(join(leftoverStaging, "partial.bin"), "junk", "utf8");
  symlinkSync("versions/missing", join(baseDir, ".current.abcd1234"));

  const manager = createManager();
  await manager.install({ version: "0.47.0" });
  await manager.start();
  await manager.upgrade({ version: "0.48.0" });
  await manager.upgrade({ version: "0.49.0" });
  const finalStatus = await manager.upgrade({ version: "0.50.0" });
  assert.equal(finalStatus.state, "running");
  assert.equal(finalStatus.installedVersion, "0.50.0");

  const stagingEntries = existsSync(join(baseDir, "staging")) ? readdirSync(join(baseDir, "staging")) : [];
  assert.deepEqual(stagingEntries, []);
  assert.equal(existsSync(join(baseDir, ".current.abcd1234")), false);

  const versionDirs = readdirSync(join(baseDir, "versions")).sort();
  assert.equal(versionDirs.length, 2, `expected 2 version slots (current + previous), got ${JSON.stringify(versionDirs)}`);
  assert.ok(versionDirs.some((d) => d.startsWith("0.50.0-")));
  assert.ok(versionDirs.some((d) => d.startsWith("0.49.0-")));
  assert.deepEqual(finalStatus.availableVersions, ["0.49.0", "0.50.0"]);
});

test("item 4b: never removes the slot a running process uses", async () => {
  const baseDir = join(dir.path, "sidecars", "headroom");
  const manager = createManager();
  await manager.install({ version: "0.47.0" });
  const running1 = await manager.start();
  const pid1 = running1.pid!;

  // Install newer versions WITHOUT stopping the running 0.47.0 process.
  await manager.install({ version: "0.48.0" });
  await manager.install({ version: "0.49.0" });

  // Running 0.47.0 MUST still be kept alongside 0.49.0 (current) and 0.48.0 (previous).
  const dirsWhileRunning = readdirSync(join(baseDir, "versions")).sort();
  assert.ok(dirsWhileRunning.some((d) => d.startsWith("0.47.0-")), `running slot was deleted: ${JSON.stringify(dirsWhileRunning)}`);
  assert.ok(dirsWhileRunning.some((d) => d.startsWith("0.48.0-")));
  assert.ok(dirsWhileRunning.some((d) => d.startsWith("0.49.0-")));
  assert.equal((await manager.status()).pid, pid1);
  assert.equal((await manager.health()).healthy, true);

  // Restart onto 0.49.0, then upgrade to 0.50.0 -> 0.47.0 and 0.48.0 must now be pruned.
  await manager.restart();
  await manager.upgrade({ version: "0.50.0" });
  const dirsAfter = readdirSync(join(baseDir, "versions")).sort();
  assert.equal(dirsAfter.length, 2, `expected 2 slots after upgrade, got ${JSON.stringify(dirsAfter)}`);
  assert.ok(dirsAfter.some((d) => d.startsWith("0.49.0-")));
  assert.ok(dirsAfter.some((d) => d.startsWith("0.50.0-")));
});

test("item 4c: boot() cleans leftover staging from crashed install even when desiredState is stopped", async () => {
  const baseDir = join(dir.path, "sidecars", "headroom");
  const mgr1 = createManager();
  await mgr1.install({ version: "0.47.0" });
  await mgr1.stop();
  await mgr1.close();

  const leftover = join(baseDir, "staging", "stale-after-crash");
  mkdirSync(leftover, { recursive: true });
  writeFileSync(join(leftover, "partial.bin"), "stale", "utf8");

  const mgr2 = createManager();
  mgr2.boot();
  await delay(400);
  assert.equal(existsSync(leftover), false, "expected boot() to remove leftover staging dir");
  const st = await mgr2.status();
  assert.equal(st.state, "stopped");
  assert.equal(st.desiredState, "stopped");
});
