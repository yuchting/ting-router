import {
  HEADROOM_MODE_DESCRIPTIONS, PINNED_HEADROOM_VERSION,
  type HeadroomAdminResponse, type HeadroomLifecycleState, type HeadroomOperationAction,
  type HeadroomOperationState, type HeadroomSidecarStatus,
} from "../../../../shared/sidecar-types.ts";

const AT = Date.UTC(2027, 0, 1, 12, 0);
const PREVIOUS_VERSION = "0.46.0";
const NO_PYTHON = "Python 3.11 or newer with venv is not available.";
const START_ERROR = "The process exited before its health check succeeded.";
const UPGRADE_ERROR = "The staged version failed its self-check; the installed version was kept.";
const HEALTH = { healthy: true, statusCode: 200, checkedAt: AT, latencyMs: 7, error: null };
const PROCESS = { pid: 4812, uptimeMs: 185_000, health: HEALTH };

function operation(action: HeadroomOperationAction, error?: string): HeadroomOperationState {
  return {
    id: `visual-headroom-${action}`, action, status: error ? "failed" : "running",
    requestedVersion: action === "install" || action === "upgrade" ? PINNED_HEADROOM_VERSION : null,
    startedAt: AT - 12_000, finishedAt: error ? AT : null,
    error: error ? { code: "headroom_install_failed", message: error } : null,
  };
}

interface Fixture extends HeadroomAdminResponse {
  name: string;
  label: string;
  visibleError?: string;
}

function fixture(
  state: HeadroomLifecycleState,
  label: string,
  status: Partial<HeadroomSidecarStatus> = {},
  current: HeadroomOperationState | null = null,
  visibleError?: string,
): Fixture {
  return {
    name: current?.status === "failed" ? "operation-failed" : state.replaceAll("_", "-"),
    label,
    ...(visibleError === undefined ? {} : { visibleError }),
    sidecar: {
      state, desiredState: "stopped", restartAttempts: 0,
      pinnedVersion: PINNED_HEADROOM_VERSION, installedVersion: PINNED_HEADROOM_VERSION, availableVersions: [PINNED_HEADROOM_VERSION],
      pid: null, uptimeMs: null, socketPath: "run/headroom.sock", ipc: "unix", backend: "memory",
      python: { available: true, executable: "python3.12", version: "3.12.9", hasVenv: true, reason: null },
      health: null, lastError: null,
      ...status,
    },
    operation: current,
    modes: HEADROOM_MODE_DESCRIPTIONS,
  };
}

const ABSENT = { installedVersion: null, availableVersions: [] };
const OLD = { installedVersion: PREVIOUS_VERSION, availableVersions: [PREVIOUS_VERSION] };
export const RUNNING_HEADROOM = fixture("running", "Running", { desiredState: "running", ...PROCESS });

/** The browser never starts a sidecar or calls a lifecycle mutation. These snapshots are stable while the card polls. */
export const HEADROOM_FIXTURES = [
  fixture("unavailable", "Unavailable", {
    ...ABSENT, python: { available: false, executable: null, version: null, hasVenv: false, reason: NO_PYTHON },
  }, null, NO_PYTHON),
  fixture("not_installed", "Not installed", ABSENT),
  fixture("stopped", "Stopped"),
  fixture("starting", "Starting", { desiredState: "running", pid: PROCESS.pid, uptimeMs: 4_000 }, operation("start")),
  RUNNING_HEADROOM,
  fixture("stopping", "Stopping", PROCESS, operation("stop")),
  fixture("installing", "Installing", ABSENT, operation("install")),
  fixture("upgrading", "Upgrading", OLD, operation("upgrade")),
  fixture("error", "Error", { desiredState: "running", restartAttempts: 5, lastError: START_ERROR }, null, START_ERROR),
  fixture("stopped", "Stopped", OLD, operation("upgrade", UPGRADE_ERROR), UPGRADE_ERROR),
] satisfies readonly Fixture[];
