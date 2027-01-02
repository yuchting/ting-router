"use client";

import { useEffect, useId, useState, type ReactNode } from "react";
import type { HeadroomAdminResponse, HeadroomLifecycleState, HeadroomOperationAction, HeadroomOperationState } from "../shared/sidecar-types.ts";
import { Badge, Button, Card, ErrorText, Notice } from "./ui.tsx";
import { request } from "./use-request.ts";

const PATH = "sidecars/headroom";
const STATE: Record<HeadroomLifecycleState, [string, "success" | "neutral" | "warning" | "danger"]> = {
  unavailable: ["Unavailable", "warning"],
  not_installed: ["Not installed", "neutral"],
  stopped: ["Stopped", "neutral"],
  starting: ["Starting", "warning"],
  running: ["Running", "success"],
  stopping: ["Stopping", "warning"],
  installing: ["Installing", "warning"],
  upgrading: ["Upgrading", "warning"],
  error: ["Error", "danger"],
};
const ACTIONS = { install: "Install", upgrade: "Upgrade", start: "Start", stop: "Stop", restart: "Restart" } as const;
type Snapshot = Pick<HeadroomAdminResponse, "sidecar" | "operation">;

export function HeadroomSidecarPanel() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<string | null>(null);
  const [operationLabel, setOperationLabel] = useState<{ id: string; label: string } | null>(null);
  const reinstallHelpId = useId();

  useEffect(() => {
    if (submitting !== null) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      let next: Snapshot | undefined;
      try {
        next = await request<Snapshot>("GET", PATH, undefined, controller.signal);
        if (next.sidecar.state === "running" && next.operation?.status !== "running") {
          next = await request<Snapshot>("GET", `${PATH}/health`, undefined, controller.signal);
        }
        if (controller.signal.aborted) return;
        setSnapshot(next);
        setStatusError(null);
      } catch (cause) {
        if (controller.signal.aborted) return;
        setStatusError(`Could not refresh Headroom status: ${(cause as Error).message} Retrying…`);
      }
      // Keep watching idle instances too, so external changes and automatic restarts are visible.
      timer = setTimeout(() => void load(), next?.operation?.status === "running" ? 1_000 : 5_000);
    };
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [submitting]);

  const act = async (action: HeadroomOperationAction, label: string) => {
    setSubmitting(label);
    setActionError(null);
    try {
      const next = await request<Snapshot>("POST", `${PATH}/${action}`, {});
      setOperationLabel(next.operation && { id: next.operation.id, label });
      setSnapshot(next);
    } catch (cause) {
      setActionError(`${label}: ${(cause as Error).message}`);
    } finally {
      setSubmitting(null);
    }
  };

  const sidecar = snapshot?.sidecar;
  const operation = snapshot?.operation ?? null;
  const state = sidecar?.state;
  const installed = Boolean(sidecar?.installedVersion);
  const reinstall = installed && sidecar?.installedVersion === sidecar?.pinnedVersion;
  const upgradeLabel = reinstall ? "Reinstall" : sidecar ? `Upgrade to ${sidecar.pinnedVersion}` : ACTIONS.upgrade;
  const running = state === "running";
  const active = running || sidecar?.desiredState === "running" || sidecar?.pid != null;
  const busy = submitting !== null || operation?.status === "running" || state === "starting" || state === "stopping" || state === "installing" || state === "upgrading";
  const disabled = sidecar === undefined || busy || statusError !== null;
  const allowed = {
    install: !installed && sidecar?.python.available,
    upgrade: installed && sidecar?.python.available,
    start: installed && !running,
    stop: installed && active,
    restart: installed && active,
  };
  const health = sidecar?.pid != null ? sidecar.health : null;

  return (
    <Card
      title="Headroom sidecar"
      description="Local compression for profiles that include the headroom-compress rule."
      action={state && <Badge tone={STATE[state][1]}>{STATE[state][0]}</Badge>}
    >
      <div className="space-y-150">
        {statusError && <ErrorText>{statusError}</ErrorText>}
        {actionError && <ErrorText>{actionError}</ErrorText>}
        {sidecar === undefined && !statusError && <p role="status" className="text-ink-subtle">Loading Headroom status…</p>}
        {sidecar && (
          <>
            <dl className="grid grid-cols-1 gap-x-200 gap-y-100 xs:grid-cols-2 md:grid-cols-3">
              <Fact label="Installed version">{sidecar.installedVersion ?? "None"}</Fact>
              <Fact label="Pinned version">{sidecar.pinnedVersion}</Fact>
              <Fact label="Desired state">{sidecar.desiredState === "running" ? "Running" : "Stopped"}</Fact>
              <Fact label="Health">
                {health ? <Badge tone={health.healthy ? "success" : "danger"}>{health.healthy ? "Healthy" : "Unhealthy"}</Badge> : sidecar.pid === null ? "Not running" : "Not checked"}
              </Fact>
              <Fact label="PID">{sidecar.pid ?? "—"}</Fact>
              <Fact label="Uptime">{sidecar.uptimeMs === null ? "—" : uptime(sidecar.uptimeMs)}</Fact>
              <Fact label="IPC">Unix socket <code className="break-all text-body-sm">{sidecar.socketPath}</code></Fact>
              <Fact label="Sidecar backend">Memory</Fact>
              <Fact label="Python">{sidecar.python.available ? `${sidecar.python.version ?? "Available"} · venv ready` : "Unavailable"}</Fact>
            </dl>
            {health?.error && <p className="break-words text-body-sm text-danger">Health check: {health.error}</p>}
            {sidecar.lastError && <p className="break-words text-body-sm text-danger"><strong>Last error:</strong> {sidecar.lastError}</p>}
            {state === "unavailable" && (
              <Notice>{sidecar.python.reason ?? "Python with venv is unavailable."} Make Python 3.11+ with venv available to ting-router, then restart ting-router to check again.</Notice>
            )}
            {state === "not_installed" && <p className="text-body-sm text-ink-subtle">Install the pinned version, then start it to enable Headroom compression.</p>}
            {state === "error" && <p className="text-body-sm text-ink-subtle">Headroom is installed but not running. Check the last error before starting or restarting it.</p>}
          </>
        )}
        <div className="space-y-100">
          <p className="text-body-sm text-ink-subtle">Package downloads are about 1 GB and use the configured egress proxy, if enabled. Python 3.11+ with venv is required.</p>
          <div className="flex flex-wrap gap-100">
            {(Object.keys(ACTIONS) as HeadroomOperationAction[]).map((action) => {
              const label = action === "upgrade" ? upgradeLabel : ACTIONS[action];
              return (
                <Button
                  key={action}
                  size="sm"
                  quiet={action !== (installed ? "start" : "install") || running}
                  disabled={disabled || !allowed[action]}
                  aria-describedby={action === "upgrade" && reinstall ? reinstallHelpId : undefined}
                  onClick={() => void act(action, label)}
                >
                  {label}
                </Button>
              );
            })}
          </div>
          {reinstall && <p id={reinstallHelpId} className="text-body-sm text-ink-subtle">Headroom is already on the pinned version. Reinstalling downloads the same version again to repair the installation.</p>}
        </div>
        {submitting ? <p role="status">Requesting {submitting.toLowerCase()}…</p> : operation && (
          <Operation operation={operation} actionLabel={operationLabel?.id === operation.id ? operationLabel.label : undefined} />
        )}
      </div>
    </Card>
  );
}

function Operation({ operation, actionLabel }: { operation: HeadroomOperationState; actionLabel: string | undefined }) {
  const label = actionLabel ?? `${ACTIONS[operation.action]}${operation.requestedVersion ? ` ${operation.requestedVersion}` : ""}`;
  if (operation.status === "failed") return <ErrorText>{`${label} failed: ${operation.error?.message ?? "Unknown error."}`}</ErrorText>;
  return <p role="status" className="text-body-sm text-ink-subtle">{label} {operation.status === "running" ? "in progress…" : "succeeded."}</p>;
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-body-sm font-medium text-ink-subtle">{label}</dt>
      <dd className="mt-025 break-words tabular-nums">{children}</dd>
    </div>
  );
}

function uptime(ms: number): string {
  const seconds = Math.floor(ms / 1_000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ${seconds % 60} s`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} h ${minutes % 60} min` : `${Math.floor(hours / 24)} d ${hours % 24} h`;
}
