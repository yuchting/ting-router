import { execFile, spawn, type ChildProcessByStdio } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  unlinkSync,
} from "node:fs";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  PINNED_HEADROOM_VERSION,
  type HeadroomClientInterface,
  type HeadroomDesiredState,
  type HeadroomHealthResult,
  type HeadroomInstallOptions,
  type HeadroomLifecycleState,
  type HeadroomPythonStatus,
  type HeadroomSidecarService,
  type HeadroomSidecarStatus,
} from "../../shared/sidecar-types.ts";
import type { Egress } from "../egress.ts";
import { AppError } from "../errors.ts";
import { startEgressProxyBridge, type EgressProxyBridge } from "./egress-bridge.ts";
import { HeadroomClient, HeadroomClientError } from "./headroom-client.ts";

const execFileAsync = promisify(execFile);

const DEFAULT_LAUNCHER_PATH = fileURLToPath(new URL("./headroom-launcher.py", import.meta.url));
const MAX_SOCKET_PATH_BYTES = 104;
const VERSION_PATTERN = /^[0-9]+(?:\.[0-9]+){1,3}(?:(?:a|b|rc)[0-9]+)?$/;
const DEFAULT_PYTHON_CANDIDATES = [
  "python3.12",
  "python3.13",
  "python3.11",
  "/usr/bin/python3.12",
  "/usr/bin/python3.13",
  "/usr/bin/python3.11",
  "python3",
  "/usr/bin/python3",
];

const PYTHON_PROBE_SCRIPT = [
  "import json, sys",
  "ok_ver = sys.version_info >= (3, 11)",
  "has_venv = False",
  "try:",
  "    import venv, ensurepip",
  "    has_venv = True",
  "except Exception:",
  "    pass",
  "ver = '.'.join(str(x) for x in sys.version_info[:3])",
  "print(json.dumps({'version': ver, 'ok': ok_ver and has_venv, 'hasVenv': has_venv}))",
].join("\n");

export const DEFAULT_READY_TIMEOUT_MS = 90_000;
export const DEFAULT_INSTALL_TIMEOUT_MS = 30 * 60 * 1_000;
const DEFAULT_RESTART_BASE_DELAY_MS = 1_000;
const DEFAULT_RESTART_MAX_DELAY_MS = 30_000;
const DEFAULT_MAX_RESTART_ATTEMPTS = 5;
const DEFAULT_STABLE_UPTIME_MS = 60_000;
const STDERR_TAIL_LIMIT = 4_096;
const INSTALLER_GROUP_GRACE_MS = 2_000;

export interface InstallerCommandOptions {
  env: NodeJS.ProcessEnv;
  cwd?: string | undefined;
  signal: AbortSignal;
  maxOutputBytes?: number | undefined;
}

export interface InstallerCommandResult {
  stdout: string;
  stderr: string;
}

function isProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

function killProcessGroup(pgid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pgid, sig);
  } catch {
    // Process group already gone.
  }
}

/**
 * Runs an installer subprocess in its own process group (`detached: true`).
 * On cancel or timeout, kills the entire process group (SIGTERM, escalating
 * to SIGKILL) so grandchildren never survive.
 */
export async function runInstallerCommand(
  file: string,
  args: readonly string[],
  options: InstallerCommandOptions,
): Promise<InstallerCommandResult> {
  if (options.signal.aborted) {
    throw new AppError(499, "aborted", "Installer command was canceled.");
  }
  const maxOutput = options.maxOutputBytes ?? 16 * 1024 * 1024;
  const child = spawn(file, [...args], {
    env: options.env,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const pid = child.pid;
  if (!pid) {
    throw new AppError(500, "headroom_install_failed", `Failed to spawn installer command: ${file}`);
  }

  let stdout = "";
  let stderr = "";
  let stdoutBytes = 0;
  let aborted = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;

  const exitHook = () => killProcessGroup(pid, "SIGKILL");
  process.once("exit", exitHook);

  const onAbort = () => {
    aborted = true;
    killProcessGroup(pid, "SIGTERM");
    killTimer = setTimeout(() => {
      if (isProcessGroupAlive(pid)) killProcessGroup(pid, "SIGKILL");
    }, INSTALLER_GROUP_GRACE_MS);
    killTimer.unref();
  };
  options.signal.addEventListener("abort", onAbort, { once: true });

  child.stdout?.on("data", (chunk: Buffer) => {
    if (stdoutBytes >= maxOutput) return;
    const text = chunk.toString("utf8");
    stdoutBytes += chunk.length;
    stdout += text;
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = appendTail(stderr, chunk.toString("utf8"));
  });

  try {
    const code = await new Promise<number | null>((resolveExit, rejectExit) => {
      child.once("error", rejectExit);
      child.once("close", (exitCode) => resolveExit(exitCode));
    });
    if (aborted || options.signal.aborted) {
      if (isProcessGroupAlive(pid)) killProcessGroup(pid, "SIGKILL");
      throw new AppError(499, "aborted", "Installer command was canceled.");
    }
    if (code !== 0) {
      const detail = stderr.trim();
      throw new Error(
        detail
          ? `Command ${file} failed with exit code ${code}: ${detail}`
          : `Command ${file} failed with exit code ${code}.`,
      );
    }
    return { stdout, stderr };
  } finally {
    if (killTimer !== undefined) clearTimeout(killTimer);
    options.signal.removeEventListener("abort", onAbort);
    process.removeListener("exit", exitHook);
    if (aborted && isProcessGroupAlive(pid)) {
      killProcessGroup(pid, "SIGKILL");
    }
  }
}

export interface InstallBackendContext {
  stagingDir: string;
  venvDir: string;
  version: string;
  python: HeadroomPythonStatus;
  bridge: EgressProxyBridge;
  installerEnv: NodeJS.ProcessEnv;
  signal: AbortSignal;
  runCommand: typeof runInstallerCommand;
}

export type HeadroomInstallBackend = (ctx: InstallBackendContext) => Promise<{ version: string }>;

export interface HeadroomSidecarManagerOptions {
  dataDir: string;
  egress: Egress;
  runDir?: string | undefined;
  pythonBin?: string | undefined;
  launcherPath?: string | undefined;
  pinnedVersion?: string | undefined;
  readyTimeoutMs?: number | undefined;
  stopTimeoutMs?: number | undefined;
  callTimeoutMs?: number | undefined;
  installTimeoutMs?: number | undefined;
  restartBaseDelayMs?: number | undefined;
  restartMaxDelayMs?: number | undefined;
  maxRestartAttempts?: number | undefined;
  stableUptimeMs?: number | undefined;
  onLog?: ((event: string, fields?: Record<string, unknown>) => void) | undefined;
  installBackend?: HeadroomInstallBackend | undefined;
}

interface SlotMeta {
  version: string;
  installedAt: number;
}

interface PersistedSidecarState {
  desiredState: HeadroomDesiredState;
  previousSlot: string | null;
  updatedAt: number;
}

type SidecarChild = ChildProcessByStdio<Writable, Readable, Readable>;

interface RunningProcess {
  child: SidecarChild;
  pid: number;
  startedAt: number;
  socketPath: string;
  version: string | null;
  slotName: string | null;
  stderrTail: string;
  stopping: boolean;
  exitPromise: Promise<void>;
  exitHook: () => void;
}

function scrubCredentials(text: string, bridge?: EgressProxyBridge): string {
  let out = bridge ? bridge.scrub(text) : text;
  out = out.replace(/((?:https?|socks5h?):\/\/)[^\s/@]+@/gi, "$1[REDACTED]@");
  out = out.replace(/(Proxy-Authorization:\s*Basic\s+)[A-Za-z0-9+/=]+/gi, "$1[REDACTED]");
  if (out.length > 512) out = `${out.slice(0, 512)}...`;
  return out;
}

function buildProbeEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: tmpdir(),
    PYTHONNOUSERSITE: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  } as unknown as NodeJS.ProcessEnv;
}

function buildSidecarEnv(workspaceDir: string, tmpDir: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: workspaceDir,
    TMPDIR: tmpDir,
    PYTHONNOUSERSITE: "1",
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONUNBUFFERED: "1",
    HEADROOM_CCR_BACKEND: "memory",
    HEADROOM_STATELESS: "1",
    HEADROOM_STATE: "no_content",
    HEADROOM_OFFLINE: "1",
    HEADROOM_BEACON: "off",
    HEADROOM_UPDATE_CHECK: "off",
    HEADROOM_SKIP_UPSTREAM_CHECK: "1",
    HEADROOM_COMPRESS_USER_MESSAGES: "0",
    HEADROOM_WORKSPACE_DIR: workspaceDir,
    HF_HUB_OFFLINE: "1",
    TRANSFORMERS_OFFLINE: "1",
  } as unknown as NodeJS.ProcessEnv;
}

function buildInstallerEnv(tmpDir: string, bridgeUrl: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: tmpDir,
    TMPDIR: tmpDir,
    PYTHONNOUSERSITE: "1",
    PYTHONDONTWRITEBYTECODE: "1",
    PIP_NO_CACHE_DIR: "1",
    PIP_DISABLE_PIP_VERSION_CHECK: "1",
    HTTP_PROXY: bridgeUrl,
    HTTPS_PROXY: bridgeUrl,
    ALL_PROXY: bridgeUrl,
    NO_PROXY: "",
    http_proxy: bridgeUrl,
    https_proxy: bridgeUrl,
    all_proxy: bridgeUrl,
    no_proxy: "",
  } as unknown as NodeJS.ProcessEnv;
}

function appendTail(current: string, chunk: string): string {
  const combined = current + chunk;
  return combined.length <= STDERR_TAIL_LIMIT ? combined : combined.slice(-STDERR_TAIL_LIMIT);
}

function validateVersion(raw: string | undefined, fallback: string): string {
  const version = (raw ?? fallback).trim();
  if (!VERSION_PATTERN.test(version)) {
    throw new AppError(400, "invalid_version", `Invalid Headroom version "${version}".`);
  }
  return version;
}

function buildSyntheticSelfCheckSample(): { marker: string; model: string; messages: unknown[] } {
  const marker = "ting_self_check_marker_042";
  // Structured log output reliably triggers Headroom's log compressor + CCR storage
  // (unlike uniform JSON arrays, which SmartCrusher encodes losslessly as tabular text).
  const lines = Array.from({ length: 400 }, (_, i) => {
    const mins = String(Math.floor(i / 60)).padStart(2, "0");
    const secs = String(i % 60).padStart(2, "0");
    const isErr = i === 42 || i === 120;
    const level = isErr ? "ERROR" : "INFO";
    const status = isErr ? "500" : "200";
    const msg =
      i === 42
        ? `${marker} synthetic failure entry`
        : `handled route /api/v1/items/${i % 19}`;
    return `2027-01-01T00:${mins}:${secs}.123Z ${level} [worker-${i % 6}] request_id=req-${String(i).padStart(5, "0")} latency=${10 + (i % 50)}ms status=${status} msg=${msg}`;
  });
  return {
    marker,
    model: "gpt-4o",
    messages: [
      { role: "user", content: "Inspect the synthetic error logs." },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_selfcheck", type: "function", function: { name: "get_logs", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "call_selfcheck", content: lines.join("\n") },
    ],
  };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function unlinkIfExists(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function unlinkSyncSafe(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Best-effort cleanup
  }
}

function readSlotMetaSync(slotDir: string): SlotMeta | null {
  try {
    const raw = readFileSync(join(slotDir, "meta.json"), "utf8");
    const parsed = JSON.parse(raw) as Partial<SlotMeta>;
    if (typeof parsed.version === "string" && parsed.version.length > 0) {
      return {
        version: parsed.version,
        installedAt: typeof parsed.installedAt === "number" ? parsed.installedAt : 0,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Manages a local isolated `headroom-ai` sidecar installation and process lifecycle.
 *
 * - Installs versions side-by-side under `<dataDir>/sidecars/headroom/versions/`.
 * - Routes all package downloads strictly through `server/egress.ts` via a credentialed
 *   loopback HTTP CONNECT bridge (no direct fallback when a proxy is enabled).
 * - Serves the official Headroom app strictly on a Unix domain socket inside a `0700`
 *   run directory (no TCP listener, clean environment, orphan prevention via PDEATHSIG + stdin pipe).
 * - Performs ZERO disk I/O and spawns NO processes during construction so `ting-router`
 *   starts normally when Headroom is absent.
 */
export class HeadroomSidecarManager implements HeadroomSidecarService {
  readonly socketPath: string;
  readonly readyTimeoutMs: number;
  readonly installTimeoutMs: number;
  private readonly baseDir: string;
  private readonly versionsDir: string;
  private readonly stagingDir: string;
  private readonly workspaceDir: string;
  private readonly currentLink: string;
  private readonly statePath: string;
  private readonly runDir: string;
  private readonly egress: Egress;
  private readonly pythonBinOverride: string | undefined;
  private readonly launcherPath: string;
  private readonly pinnedVersion: string;
  private readonly stopTimeoutMs: number;
  private readonly callTimeoutMs: number;
  private readonly restartBaseDelayMs: number;
  private readonly restartMaxDelayMs: number;
  private readonly maxRestartAttempts: number;
  private readonly stableUptimeMs: number;
  private readonly onLog: ((event: string, fields?: Record<string, unknown>) => void) | undefined;
  private readonly installBackend: HeadroomInstallBackend;

  private readonly ipcClient: HeadroomClient;
  private queue: Promise<unknown> = Promise.resolve();
  private running: RunningProcess | null = null;
  private transientState: HeadroomLifecycleState | null = null;
  private lastHealth: HeadroomHealthResult | null = null;
  private lastError: string | null = null;
  private cachedPython: HeadroomPythonStatus | null = null;
  private activeInstallAbort: AbortController | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private restartAttempts = 0;
  private closed = false;

  constructor(options: HeadroomSidecarManagerOptions) {
    this.egress = options.egress;
    this.baseDir = resolve(options.dataDir, "sidecars", "headroom");
    this.versionsDir = join(this.baseDir, "versions");
    this.stagingDir = join(this.baseDir, "staging");
    this.workspaceDir = join(this.baseDir, "workspace");
    this.currentLink = join(this.baseDir, "current");
    this.statePath = join(this.baseDir, "state.json");
    this.runDir = resolve(options.runDir ?? join(options.dataDir, "run"));
    this.socketPath = join(this.runDir, "headroom.sock");
    this.pythonBinOverride = options.pythonBin;
    this.launcherPath = options.launcherPath ?? DEFAULT_LAUNCHER_PATH;
    this.pinnedVersion = options.pinnedVersion ?? PINNED_HEADROOM_VERSION;
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.stopTimeoutMs = options.stopTimeoutMs ?? 5_000;
    this.callTimeoutMs = options.callTimeoutMs ?? 10_000;
    this.installTimeoutMs = options.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS;
    this.restartBaseDelayMs = options.restartBaseDelayMs ?? DEFAULT_RESTART_BASE_DELAY_MS;
    this.restartMaxDelayMs = options.restartMaxDelayMs ?? DEFAULT_RESTART_MAX_DELAY_MS;
    this.maxRestartAttempts = options.maxRestartAttempts ?? DEFAULT_MAX_RESTART_ATTEMPTS;
    this.stableUptimeMs = options.stableUptimeMs ?? DEFAULT_STABLE_UPTIME_MS;
    this.onLog = options.onLog;
    this.installBackend = options.installBackend ?? ((ctx) => this.defaultInstallBackend(ctx));
    this.ipcClient = new HeadroomClient({ socketPath: this.socketPath, defaultTimeoutMs: this.callTimeoutMs });
  }

  client(): HeadroomClientInterface {
    return this.ipcClient;
  }

  /**
   * Non-blocking startup hook: returns immediately without delaying server startup.
   * When a version is installed and persisted desiredState is `"running"`, starts
   * Headroom in the background.
   */
  boot(): void {
    if (this.closed || !existsSync(this.baseDir)) return;
    void this.enqueue(async () => {
      if (this.closed) return;
      await this.pruneUnlocked().catch(() => undefined);
      if (!existsSync(this.currentLink)) return;
      if (this.getDesiredState() !== "running") return;
      if (this.running && isProcessAlive(this.running.pid)) return;
      try {
        await this.startUnlocked();
      } catch {
        this.scheduleCrashRestart(0);
      }
    }).catch(() => undefined);
  }

  async version(): Promise<string | null> {
    if (this.running?.version) return this.running.version;
    return this.readInstalledVersion();
  }

  async health(): Promise<HeadroomHealthResult> {
    const started = performance.now();
    try {
      const res = await this.ipcClient.livez({ timeoutMs: Math.min(this.callTimeoutMs, 3_000) });
      const result: HeadroomHealthResult = {
        healthy: res.ok,
        statusCode: res.statusCode,
        checkedAt: Date.now(),
        latencyMs: Math.round(performance.now() - started),
        error: null,
      };
      this.lastHealth = result;
      return result;
    } catch (error) {
      const statusCode = error instanceof HeadroomClientError ? (error.statusCode ?? null) : null;
      const result: HeadroomHealthResult = {
        healthy: false,
        statusCode,
        checkedAt: Date.now(),
        latencyMs: Math.round(performance.now() - started),
        error: error instanceof Error ? scrubCredentials(error.message) : "Sidecar health check failed.",
      };
      this.lastHealth = result;
      return result;
    }
  }

  async status(): Promise<HeadroomSidecarStatus> {
    const python = await this.getPythonStatus();
    const installedVersion = this.readInstalledVersion();
    const availableVersions = this.readAvailableVersions();
    const active = this.running;

    let state: HeadroomLifecycleState;
    if (this.transientState) {
      state = this.transientState;
    } else if (active && isProcessAlive(active.pid)) {
      state = "running";
    } else if (!python.available && !installedVersion) {
      state = "unavailable";
    } else if (!installedVersion) {
      state = "not_installed";
    } else if (this.lastError) {
      state = "error";
    } else {
      state = "stopped";
    }

    return {
      state,
      desiredState: this.getDesiredState(),
      restartAttempts: this.restartAttempts,
      pinnedVersion: this.pinnedVersion,
      installedVersion,
      availableVersions,
      pid: active && isProcessAlive(active.pid) ? active.pid : null,
      uptimeMs: active && isProcessAlive(active.pid) ? Math.max(0, Date.now() - active.startedAt) : null,
      socketPath: this.socketPath,
      ipc: "unix",
      backend: "memory",
      python,
      health: this.lastHealth,
      lastError: this.lastError,
    };
  }

  async install(options?: HeadroomInstallOptions): Promise<HeadroomSidecarStatus> {
    return await this.enqueue(() => this.installOrUpgrade("installing", false, options));
  }

  async upgrade(options?: HeadroomInstallOptions): Promise<HeadroomSidecarStatus> {
    return await this.enqueue(() => this.installOrUpgrade("upgrading", true, options));
  }

  async start(): Promise<HeadroomSidecarStatus> {
    return await this.enqueue(async () => {
      if (this.closed) throw new AppError(503, "sidecar_closed", "Headroom sidecar manager is closed.");
      this.clearRestartTimer();
      this.restartAttempts = 0;
      await this.persistState({ desiredState: "running" });
      if (this.running && isProcessAlive(this.running.pid)) return await this.status();
      await this.startUnlocked();
      return await this.status();
    });
  }

  async stop(): Promise<HeadroomSidecarStatus> {
    return await this.enqueue(async () => {
      this.clearRestartTimer();
      this.restartAttempts = 0;
      if (existsSync(this.baseDir) || existsSync(this.currentLink)) {
        await this.persistState({ desiredState: "stopped" });
      }
      await this.stopUnlocked();
      return await this.status();
    });
  }

  async restart(): Promise<HeadroomSidecarStatus> {
    return await this.enqueue(async () => {
      if (this.closed) throw new AppError(503, "sidecar_closed", "Headroom sidecar manager is closed.");
      this.clearRestartTimer();
      this.restartAttempts = 0;
      await this.persistState({ desiredState: "running" });
      await this.stopUnlocked();
      await this.startUnlocked();
      return await this.status();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.clearRestartTimer();
    this.activeInstallAbort?.abort();
    await this.enqueue(async () => {
      await this.stopUnlocked();
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation, operation);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private log(event: string, fields?: Record<string, unknown>): void {
    this.onLog?.(event, fields);
  }

  private assertSocketPathFits(path: string): void {
    if (Buffer.byteLength(path, "utf8") > MAX_SOCKET_PATH_BYTES) {
      throw new AppError(
        500,
        "socket_path_too_long",
        `Unix socket path exceeds ${MAX_SOCKET_PATH_BYTES} bytes.`,
      );
    }
  }

  private async ensurePrivateDir(dirPath: string): Promise<void> {
    await mkdir(dirPath, { recursive: true, mode: 0o700 });
    await chmod(dirPath, 0o700);
  }

  private async getPythonStatus(refresh = false): Promise<HeadroomPythonStatus> {
    if (this.cachedPython && !refresh) return this.cachedPython;
    const candidates = this.pythonBinOverride ? [this.pythonBinOverride] : DEFAULT_PYTHON_CANDIDATES;
    let bestPartial: HeadroomPythonStatus | null = null;

    for (const candidate of candidates) {
      try {
        const { stdout } = await execFileAsync(candidate, ["-c", PYTHON_PROBE_SCRIPT], {
          env: buildProbeEnv(),
          timeout: 5_000,
        });
        const parsed = JSON.parse(stdout.trim()) as { version?: string; ok?: boolean; hasVenv?: boolean };
        const version = typeof parsed.version === "string" ? parsed.version : null;
        const hasVenv = parsed.hasVenv === true;
        if (parsed.ok === true) {
          const result: HeadroomPythonStatus = {
            available: true,
            executable: candidate,
            version,
            hasVenv: true,
            reason: null,
          };
          this.cachedPython = result;
          return result;
        }
        const reason = !hasVenv
          ? `Python ${version ?? candidate} is missing the venv/ensurepip module.`
          : `Python ${version ?? candidate} is older than required version 3.11.`;
        bestPartial = {
          available: false,
          executable: candidate,
          version,
          hasVenv,
          reason,
        };
      } catch {
        // Try next candidate
      }
    }

    const result = bestPartial ?? {
      available: false,
      executable: null,
      version: null,
      hasVenv: false,
      reason: "Python >= 3.11 with venv support was not found.",
    };
    this.cachedPython = result;
    return result;
  }

  private clearRestartTimer(): void {
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  private readPersistedState(): PersistedSidecarState | null {
    try {
      const raw = readFileSync(this.statePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedSidecarState>;
      if (parsed.desiredState !== "running" && parsed.desiredState !== "stopped") return null;
      return {
        desiredState: parsed.desiredState,
        previousSlot: typeof parsed.previousSlot === "string" && parsed.previousSlot.length > 0 ? parsed.previousSlot : null,
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      };
    } catch {
      return null;
    }
  }

  private getDesiredState(): HeadroomDesiredState {
    const persisted = this.readPersistedState();
    if (persisted) return persisted.desiredState;
    return this.resolveCurrentSlotDir() !== null ? "running" : "stopped";
  }

  private async persistState(patch: Partial<Pick<PersistedSidecarState, "desiredState" | "previousSlot">>): Promise<void> {
    const current = this.readPersistedState();
    const next: PersistedSidecarState = {
      desiredState: patch.desiredState ?? current?.desiredState ?? (this.resolveCurrentSlotDir() !== null ? "running" : "stopped"),
      previousSlot: patch.previousSlot !== undefined ? patch.previousSlot : (current?.previousSlot ?? null),
      updatedAt: Date.now(),
    };
    await this.ensurePrivateDir(this.baseDir);
    const tmpPath = join(this.baseDir, `.state.${randomBytes(4).toString("hex")}`);
    await writeFile(tmpPath, JSON.stringify(next), { encoding: "utf8", mode: 0o600 });
    try {
      await rename(tmpPath, this.statePath);
    } catch (error) {
      await unlinkIfExists(tmpPath);
      throw error;
    }
  }

  private scheduleCrashRestart(uptimeMs: number): void {
    if (this.closed || this.getDesiredState() !== "running") return;
    if (uptimeMs >= this.stableUptimeMs) {
      this.restartAttempts = 0;
    }
    this.clearRestartTimer();
    if (this.restartAttempts >= this.maxRestartAttempts) {
      this.log("headroom.restart_exhausted", {
        attempts: this.restartAttempts,
        lastError: this.lastError,
      });
      return;
    }
    const delayMs = Math.min(this.restartBaseDelayMs * 2 ** this.restartAttempts, this.restartMaxDelayMs);
    this.restartAttempts += 1;
    const attempt = this.restartAttempts;
    this.log("headroom.restart_scheduled", {
      attempt,
      maxAttempts: this.maxRestartAttempts,
      delayMs,
    });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      void this.enqueue(async () => {
        if (this.closed || this.getDesiredState() !== "running") return;
        if (this.running && isProcessAlive(this.running.pid)) return;
        try {
          await this.startUnlocked();
        } catch {
          this.scheduleCrashRestart(0);
        }
      }).catch(() => undefined);
    }, delayMs);
    this.restartTimer.unref();
  }

  private readCurrentTarget(): string | null {
    try {
      if (!lstatSync(this.currentLink).isSymbolicLink()) return null;
      return readlinkSync(this.currentLink);
    } catch {
      return null;
    }
  }

  private resolveCurrentSlotDir(): string | null {
    const target = this.readCurrentTarget();
    if (!target) return null;
    const full = isAbsolute(target) ? target : resolve(this.baseDir, target);
    if (!existsSync(full)) return null;
    return full;
  }

  private readInstalledVersion(): string | null {
    const slotDir = this.resolveCurrentSlotDir();
    if (!slotDir) return null;
    return readSlotMetaSync(slotDir)?.version ?? null;
  }

  private readAvailableVersions(): string[] {
    if (!existsSync(this.versionsDir)) return [];
    const versions = new Set<string>();
    try {
      for (const entry of readdirSync(this.versionsDir)) {
        const meta = readSlotMetaSync(join(this.versionsDir, entry));
        if (meta) versions.add(meta.version);
      }
    } catch {
      return [];
    }
    return [...versions].sort();
  }

  private async pruneUnlocked(activeStagingName?: string): Promise<void> {
    if (existsSync(this.stagingDir)) {
      const stagingEntries = await readdir(this.stagingDir).catch(() => [] as string[]);
      for (const entry of stagingEntries) {
        if (entry === activeStagingName) continue;
        await rm(join(this.stagingDir, entry), { recursive: true, force: true }).catch(() => undefined);
      }
    }

    if (existsSync(this.baseDir)) {
      const baseEntries = await readdir(this.baseDir).catch(() => [] as string[]);
      for (const entry of baseEntries) {
        if (entry.startsWith(".current.") || entry.startsWith(".state.")) {
          await rm(join(this.baseDir, entry), { force: true }).catch(() => undefined);
        }
      }
    }

    if (!existsSync(this.versionsDir)) return;
    const versionEntries = await readdir(this.versionsDir).catch(() => [] as string[]);
    if (versionEntries.length === 0) return;

    const currentTarget = this.readCurrentTarget();
    const currentSlot = currentTarget && currentTarget.startsWith("versions/")
      ? currentTarget.slice("versions/".length)
      : null;

    const keep = new Set<string>();
    if (currentSlot && versionEntries.includes(currentSlot)) {
      keep.add(currentSlot);
    }
    if (this.running && isProcessAlive(this.running.pid) && this.running.slotName && versionEntries.includes(this.running.slotName)) {
      keep.add(this.running.slotName);
    }

    const persistedPrev = this.readPersistedState()?.previousSlot ?? null;
    if (
      persistedPrev &&
      persistedPrev !== currentSlot &&
      versionEntries.includes(persistedPrev) &&
      readSlotMetaSync(join(this.versionsDir, persistedPrev)) !== null
    ) {
      keep.add(persistedPrev);
    } else {
      const candidates: Array<{ name: string; score: number }> = [];
      for (const entry of versionEntries) {
        if (entry === currentSlot) continue;
        const slotPath = join(this.versionsDir, entry);
        const meta = readSlotMetaSync(slotPath);
        if (!meta) continue;
        let score = meta.installedAt;
        if (score <= 0) {
          try {
            score = (await stat(slotPath)).mtimeMs;
          } catch {
            score = 0;
          }
        }
        candidates.push({ name: entry, score });
      }
      candidates.sort((a, b) => b.score - a.score);
      if (candidates[0]) keep.add(candidates[0].name);
    }

    const pruned: string[] = [];
    for (const entry of versionEntries) {
      if (keep.has(entry)) continue;
      await rm(join(this.versionsDir, entry), { recursive: true, force: true }).catch(() => undefined);
      pruned.push(entry);
    }
    if (pruned.length > 0) {
      this.log("headroom.pruned", { removedCount: pruned.length });
    }
  }

  private async atomicSwapCurrent(relTarget: string): Promise<void> {
    await mkdir(this.baseDir, { recursive: true, mode: 0o700 });
    const tmpLink = join(this.baseDir, `.current.${randomBytes(4).toString("hex")}`);
    await symlink(relTarget, tmpLink);
    try {
      await rename(tmpLink, this.currentLink);
    } catch (error) {
      await unlinkIfExists(tmpLink);
      throw error;
    }
  }

  private async defaultInstallBackend(ctx: InstallBackendContext): Promise<{ version: string }> {
    if (!ctx.python.executable) {
      throw new AppError(503, "python_unavailable", ctx.python.reason ?? "Python >= 3.11 is unavailable.");
    }
    await ctx.runCommand(ctx.python.executable, ["-m", "venv", ctx.venvDir], {
      env: ctx.installerEnv,
      signal: ctx.signal,
    });
    const pipBin = join(ctx.venvDir, "bin", "pip");
    const pyBin = join(ctx.venvDir, "bin", "python");
    await ctx.runCommand(
      pipBin,
      ["install", "--no-input", "--retries", "1", "--timeout", "60", `headroom-ai[proxy]==${ctx.version}`],
      {
        env: ctx.installerEnv,
        signal: ctx.signal,
      },
    );
    const { stdout } = await ctx.runCommand(
      pyBin,
      ["-c", 'import importlib.metadata; print(importlib.metadata.version("headroom-ai"))'],
      {
        env: { ...buildProbeEnv(), TMPDIR: ctx.stagingDir },
        signal: ctx.signal,
      },
    );
    const installed = stdout.trim() || ctx.version;
    return { version: installed };
  }

  private async installOrUpgrade(
    mode: "installing" | "upgrading",
    restartIfRunning: boolean,
    options?: HeadroomInstallOptions,
  ): Promise<HeadroomSidecarStatus> {
    if (this.closed) throw new AppError(503, "sidecar_closed", "Headroom sidecar manager is closed.");
    const version = validateVersion(options?.version, this.pinnedVersion);
    const python = await this.getPythonStatus(true);
    if (!python.available) {
      const msg = python.reason ?? "Python >= 3.11 with venv support is required.";
      this.lastError = msg;
      throw new AppError(503, "python_unavailable", msg);
    }

    // Fail closed upfront if proxy is enabled with missing or unreadable credential.
    const egressState = this.egress.state();
    if (egressState.enabled && (egressState.credentialRequired || !egressState.credentialReadable)) {
      const msg = "Egress proxy credential is unavailable; refusing Headroom package download without direct fallback.";
      this.lastError = msg;
      throw new AppError(503, "proxy_credential_required", msg);
    }

    this.assertSocketPathFits(this.socketPath);
    const wasRunning = this.running !== null && isProcessAlive(this.running.pid);
    const previousTarget = this.readCurrentTarget();
    const slotName = `${version}-${randomBytes(4).toString("hex")}`;
    const slotStagingDir = join(this.stagingDir, slotName);
    const slotVenvDir = join(slotStagingDir, "venv");
    const slotFinalDir = join(this.versionsDir, slotName);
    const scratchTmpDir = join(slotStagingDir, "tmp");

    const controller = new AbortController();
    this.activeInstallAbort = controller;
    let timedOut = false;
    const deadlineTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.installTimeoutMs);
    deadlineTimer.unref();
    const onCallerAbort = () => controller.abort();
    options?.signal?.addEventListener("abort", onCallerAbort, { once: true });
    if (options?.signal?.aborted) controller.abort();

    let bridge: EgressProxyBridge | undefined;
    this.transientState = mode;
    this.log(mode === "upgrading" ? "headroom.upgrade_started" : "headroom.install_started", { version });

    try {
      await this.ensurePrivateDir(this.baseDir);
      await this.ensurePrivateDir(this.versionsDir);
      await this.ensurePrivateDir(this.stagingDir);
      await this.ensurePrivateDir(this.workspaceDir);
      await this.ensurePrivateDir(this.runDir);
      await this.pruneUnlocked(slotName).catch(() => undefined);
      await this.ensurePrivateDir(slotStagingDir);
      await this.ensurePrivateDir(scratchTmpDir);

      bridge = await startEgressProxyBridge(this.egress);
      const installerEnv = buildInstallerEnv(scratchTmpDir, bridge.proxyUrl);

      const installed = await this.installBackend({
        stagingDir: slotStagingDir,
        venvDir: slotVenvDir,
        version,
        python,
        bridge,
        installerEnv,
        signal: controller.signal,
        runCommand: runInstallerCommand,
      });

      await bridge.close();
      bridge = undefined;

      // Self-check staged version on a scratch socket before touching `current` or any running process.
      await this.selfCheckSlot(slotVenvDir, scratchTmpDir, controller.signal);

      const meta: SlotMeta = { version: installed.version, installedAt: Date.now() };
      await writeFile(join(slotStagingDir, "meta.json"), JSON.stringify(meta), { encoding: "utf8", mode: 0o600 });
      await rm(scratchTmpDir, { recursive: true, force: true });
      await rename(slotStagingDir, slotFinalDir);

      const newRelTarget = join("versions", slotName);
      const prevSlotName = previousTarget && previousTarget.startsWith("versions/")
        ? previousTarget.slice("versions/".length)
        : null;
      await this.atomicSwapCurrent(newRelTarget);

      if (restartIfRunning && wasRunning) {
        this.clearRestartTimer();
        await this.stopUnlocked();
        try {
          await this.startUnlocked();
        } catch (startError) {
          // Roll back to previous working version and drop the broken newly-moved slot.
          if (previousTarget) {
            await this.atomicSwapCurrent(previousTarget);
            await rm(slotFinalDir, { recursive: true, force: true }).catch(() => undefined);
            try {
              await this.startUnlocked();
            } catch {
              // Preserve the original start error.
            }
          }
          throw startError;
        }
      }

      const desiredState: HeadroomDesiredState = mode === "installing"
        ? (this.readPersistedState()?.desiredState ?? "running")
        : this.getDesiredState();
      await this.persistState({
        desiredState,
        ...(prevSlotName && prevSlotName !== slotName ? { previousSlot: prevSlotName } : {}),
      });
      await this.pruneUnlocked().catch(() => undefined);

      this.lastError = null;
      this.transientState = null;
      this.log(mode === "upgrading" ? "headroom.upgrade_completed" : "headroom.install_completed", {
        version: installed.version,
      });
      return await this.status();
    } catch (error) {
      const normalized = timedOut
        ? new AppError(
            504,
            "headroom_install_timeout",
            `Headroom ${mode === "upgrading" ? "upgrade" : "install"} exceeded overall deadline of ${this.installTimeoutMs}ms.`,
          )
        : controller.signal.aborted
          ? new AppError(499, "aborted", `Headroom ${mode === "upgrading" ? "upgrade" : "install"} was canceled.`)
          : error;
      const rawMessage = normalized instanceof Error ? normalized.message : String(normalized);
      const cleanMessage = scrubCredentials(rawMessage, bridge);
      this.lastError = cleanMessage;
      this.log(mode === "upgrading" ? "headroom.upgrade_failed" : "headroom.install_failed", {
        version,
        error: cleanMessage,
      });
      await rm(slotStagingDir, { recursive: true, force: true }).catch(() => undefined);
      if (normalized instanceof AppError) {
        throw new AppError(normalized.status, normalized.code, cleanMessage);
      }
      throw new AppError(500, mode === "upgrading" ? "headroom_upgrade_failed" : "headroom_install_failed", cleanMessage);
    } finally {
      clearTimeout(deadlineTimer);
      if (bridge) await bridge.close().catch(() => undefined);
      options?.signal?.removeEventListener("abort", onCallerAbort);
      if (this.activeInstallAbort === controller) this.activeInstallAbort = null;
      this.transientState = null;
    }
  }

  private async selfCheckSlot(venvDir: string, tmpDir: string, signal: AbortSignal): Promise<void> {
    const scratchSocket = join(this.runDir, `c-${randomBytes(2).toString("hex")}.sock`);
    this.assertSocketPathFits(scratchSocket);
    const scratchWorkspace = join(tmpDir, "ws");
    await this.ensurePrivateDir(scratchWorkspace);

    const proc = await this.spawnProcess(venvDir, scratchSocket, scratchWorkspace, tmpDir, null, null);
    try {
      await this.waitForReady(proc, signal);
      const client = new HeadroomClient({ socketPath: scratchSocket, defaultTimeoutMs: this.callTimeoutMs });
      const sample = buildSyntheticSelfCheckSample();
      const compressed = await client.compress(
        {
          model: sample.model,
          messages: sample.messages,
          config: { mode: "ccr", frozen_message_count: 2 },
        },
        { timeoutMs: this.callTimeoutMs, signal },
      );
      if (compressed.ccrHashes.length === 0) {
        throw new AppError(500, "headroom_self_check_failed", "Self-check failed: compress returned no CCR hashes.");
      }
      let verified = false;
      for (const hash of compressed.ccrHashes) {
        const retrieved = await client.retrieve(hash, { timeoutMs: this.callTimeoutMs, signal });
        if (retrieved && retrieved.originalContent.includes(sample.marker)) {
          verified = true;
          break;
        }
      }
      if (!verified) {
        throw new AppError(
          500,
          "headroom_self_check_failed",
          "Self-check failed: retrieved CCR payload did not match synthetic sample.",
        );
      }
    } catch (error) {
      if (error instanceof HeadroomClientError) {
        throw new AppError(500, "headroom_self_check_failed", `Self-check failed: ${error.message}`);
      }
      throw error;
    } finally {
      await this.terminateProcess(proc);
      await unlinkIfExists(scratchSocket);
    }
  }

  private async startUnlocked(): Promise<void> {
    const slotDir = this.resolveCurrentSlotDir();
    if (!slotDir) {
      throw new AppError(409, "headroom_not_installed", "Headroom sidecar is not installed.");
    }
    this.assertSocketPathFits(this.socketPath);
    await this.ensurePrivateDir(this.runDir);
    await this.ensurePrivateDir(this.workspaceDir);
    const runtimeTmp = join(this.workspaceDir, "tmp");
    await this.ensurePrivateDir(runtimeTmp);

    // Ensure no stale socket file blocks startup.
    await unlinkIfExists(this.socketPath);

    const version = readSlotMetaSync(slotDir)?.version ?? null;
    const target = this.readCurrentTarget();
    const slotName = target && target.startsWith("versions/") ? target.slice("versions/".length) : null;
    this.transientState = "starting";
    let proc: RunningProcess | null = null;
    try {
      proc = await this.spawnProcess(join(slotDir, "venv"), this.socketPath, this.workspaceDir, runtimeTmp, version, slotName);
      this.running = proc;
      await this.waitForReady(proc);
      this.lastError = null;
      this.lastHealth = {
        healthy: true,
        statusCode: 200,
        checkedAt: Date.now(),
        latencyMs: 0,
        error: null,
      };
      this.log("headroom.started", { pid: proc.pid, version });
    } catch (error) {
      if (proc) {
        await this.terminateProcess(proc);
        if (this.running === proc) this.running = null;
      }
      await unlinkIfExists(this.socketPath);
      const msg = error instanceof Error ? scrubCredentials(error.message) : "Headroom sidecar failed to start.";
      this.lastError = msg;
      this.log("headroom.start_failed", { version, error: msg });
      if (error instanceof AppError) throw error;
      throw new AppError(500, "headroom_start_failed", msg);
    } finally {
      this.transientState = null;
    }
  }

  private async stopUnlocked(): Promise<void> {
    const proc = this.running;
    if (!proc) {
      await unlinkIfExists(this.socketPath);
      return;
    }
    this.transientState = "stopping";
    try {
      await this.terminateProcess(proc);
      if (this.running === proc) this.running = null;
      await unlinkIfExists(this.socketPath);
      this.lastHealth = null;
      this.log("headroom.stopped", { pid: proc.pid, version: proc.version });
    } finally {
      this.transientState = null;
    }
  }

  private async spawnProcess(
    venvDir: string,
    socketPath: string,
    workspaceDir: string,
    tmpDir: string,
    version: string | null,
    slotName: string | null,
  ): Promise<RunningProcess> {
    const pythonExec = join(venvDir, "bin", "python");
    if (!existsSync(pythonExec)) {
      throw new AppError(500, "headroom_venv_broken", "Headroom Python executable is missing from virtualenv.");
    }
    await this.ensurePrivateDir(dirname(socketPath));
    chmodSync(dirname(socketPath), 0o700);
    if (existsSync(socketPath)) await unlinkIfExists(socketPath);

    const child = spawn(pythonExec, [this.launcherPath, "--uds", socketPath, "--watch-stdin"], {
      env: buildSidecarEnv(workspaceDir, tmpDir),
      cwd: workspaceDir,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const pid = child.pid;
    if (!pid) {
      throw new AppError(500, "headroom_spawn_failed", "Failed to spawn Headroom launcher process.");
    }

    const exitHook = () => {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // Already exited
      }
      unlinkSyncSafe(socketPath);
    };
    process.once("exit", exitHook);

    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((res) => {
      resolveExit = res;
    });

    const proc: RunningProcess = {
      child,
      pid,
      startedAt: Date.now(),
      socketPath,
      version,
      slotName,
      stderrTail: "",
      stopping: false,
      exitPromise,
      exitHook,
    };

    child.stdout.on("data", () => undefined);
    child.stderr.on("data", (chunk: Buffer) => {
      proc.stderrTail = appendTail(proc.stderrTail, chunk.toString("utf8"));
    });
    child.stdin.on("error", () => undefined);

    child.once("exit", (code, sig) => {
      process.removeListener("exit", exitHook);
      const uptimeMs = Math.max(0, Date.now() - proc.startedAt);
      if (this.running === proc) {
        this.running = null;
        if (!proc.stopping) {
          const detail = proc.stderrTail.trim();
          const reason = detail
            ? `Headroom exited unexpectedly (${sig ?? `code ${code}` }): ${scrubCredentials(detail)}`
            : `Headroom exited unexpectedly (${sig ?? `code ${code}`}).`;
          this.lastError = reason;
          this.lastHealth = {
            healthy: false,
            statusCode: null,
            checkedAt: Date.now(),
            latencyMs: null,
            error: reason,
          };
          this.log("headroom.crashed", { pid, version, code, signal: sig });
          this.scheduleCrashRestart(uptimeMs);
        }
      }
      resolveExit();
    });

    return proc;
  }

  private async waitForReady(proc: RunningProcess, signal?: AbortSignal): Promise<void> {
    const client = new HeadroomClient({ socketPath: proc.socketPath, defaultTimeoutMs: 1_000 });
    const deadline = Date.now() + this.readyTimeoutMs;
    const readyAbort = new AbortController();
    let exited = false;

    const onCallerAbort = () => readyAbort.abort();
    signal?.addEventListener("abort", onCallerAbort, { once: true });
    if (signal?.aborted) readyAbort.abort();

    const abortPromise = new Promise<void>((resolveAbort) => {
      if (readyAbort.signal.aborted) {
        resolveAbort();
        return;
      }
      readyAbort.signal.addEventListener("abort", () => resolveAbort(), { once: true });
    });

    const exitWatch = proc.exitPromise.then(() => {
      exited = true;
      readyAbort.abort();
    });

    const throwIfExited = () => {
      if (exited || !isProcessAlive(proc.pid)) {
        const detail = proc.stderrTail.trim();
        throw new AppError(
          500,
          "headroom_start_failed",
          detail
            ? `Headroom exited before becoming ready: ${scrubCredentials(detail)}`
            : "Headroom exited before becoming ready.",
        );
      }
    };

    try {
      while (Date.now() < deadline) {
        if (signal?.aborted) {
          throw new AppError(499, "aborted", "Headroom startup was canceled.");
        }
        throwIfExited();
        if (existsSync(proc.socketPath)) {
          try {
            await client.livez({ timeoutMs: 800, signal: readyAbort.signal });
            return;
          } catch {
            if (signal?.aborted) {
              throw new AppError(499, "aborted", "Headroom startup was canceled.");
            }
            throwIfExited();
            // Keep polling until ready deadline.
          }
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await Promise.race([
          delay(Math.min(100, remaining), undefined, { ref: false }),
          exitWatch,
          abortPromise,
        ]);
      }
      throwIfExited();
      if (signal?.aborted) {
        throw new AppError(499, "aborted", "Headroom startup was canceled.");
      }
      throw new AppError(504, "headroom_start_timeout", `Headroom did not become ready within ${this.readyTimeoutMs}ms.`);
    } finally {
      signal?.removeEventListener("abort", onCallerAbort);
    }
  }

  private async terminateProcess(proc: RunningProcess): Promise<void> {
    proc.stopping = true;
    try {
      proc.child.stdin.end();
    } catch {
      // Pipe already closed
    }
    if (isProcessAlive(proc.pid)) {
      try {
        proc.child.kill("SIGTERM");
      } catch {
        // Already exited
      }
      const graceful = await Promise.race([
        proc.exitPromise.then(() => true),
        delay(this.stopTimeoutMs, false, { ref: false }),
      ]);
      if (!graceful && isProcessAlive(proc.pid)) {
        try {
          proc.child.kill("SIGKILL");
        } catch {
          // Already exited
        }
        await Promise.race([proc.exitPromise, delay(2_000, undefined, { ref: false })]);
      }
    } else {
      await proc.exitPromise;
    }
    process.removeListener("exit", proc.exitHook);
  }
}

export async function readHeadroomSlotMetadata(slotDir: string): Promise<SlotMeta | null> {
  try {
    const raw = await readFile(join(slotDir, "meta.json"), "utf8");
    const parsed = JSON.parse(raw) as Partial<SlotMeta>;
    if (typeof parsed.version !== "string") return null;
    return {
      version: parsed.version,
      installedAt: typeof parsed.installedAt === "number" ? parsed.installedAt : 0,
    };
  } catch {
    return null;
  }
}

export async function inspectCurrentSymlink(baseDir: string): Promise<string | null> {
  try {
    const link = join(baseDir, "current");
    const st = await stat(link);
    if (!st.isDirectory()) return null;
    return await readlink(link);
  } catch {
    return null;
  }
}

export async function listHeadroomVersionDirs(baseDir: string): Promise<string[]> {
  try {
    return await readdir(join(baseDir, "versions"));
  } catch {
    return [];
  }
}
