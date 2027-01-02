import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import {
  HEADROOM_MODE_DESCRIPTIONS,
  type HeadroomAdminResponse,
  type HeadroomHealthResult,
  type HeadroomOperationAction,
  type HeadroomOperationState,
  type HeadroomSidecarStatus,
} from "../shared/sidecar-types.ts";
import type { Services } from "./admin-api.ts";
import { AppError } from "./errors.ts";
import { sendJson, type RequestContext } from "./http-boundary.ts";
import { readJsonObject } from "./request-guards.ts";

const BODY_BYTES = 4 * 1024;
const VERSION_PATTERN = /^[0-9]+(?:\.[0-9]+){1,3}(?:(?:a|b|rc)[0-9]+)?$/;

function scrubText(text: string | null, dataDir: string): string | null {
  if (text === null) return null;
  let cleaned = dataDir.length > 0 ? text.replaceAll(dataDir, "<data>") : text;
  cleaned = cleaned.replace(/((?:https?|socks5h?):\/\/)[^\s/@]+@/gi, "$1[REDACTED]@");
  if (cleaned.length > 512) cleaned = `${cleaned.slice(0, 512)}...`;
  return cleaned;
}

function sanitizeStatus(status: HeadroomSidecarStatus, dataDir: string): HeadroomSidecarStatus {
  const health: HeadroomHealthResult | null = status.health
    ? { ...status.health, error: scrubText(status.health.error, dataDir) }
    : null;
  return {
    ...status,
    socketPath: "run/headroom.sock",
    python: {
      ...status.python,
      executable: status.python.executable ? basename(status.python.executable) : null,
      reason: scrubText(status.python.reason, dataDir),
    },
    health,
    lastError: scrubText(status.lastError, dataDir),
  };
}

function cloneOp(op: HeadroomOperationState | null): HeadroomOperationState | null {
  if (!op) return null;
  return {
    ...op,
    error: op.error ? { ...op.error } : null,
  };
}

function errorOf(error: unknown, dataDir: string): { code: string; message: string } {
  if (error instanceof AppError) {
    return { code: error.code, message: scrubText(error.message, dataDir) ?? error.code };
  }
  const message = error instanceof Error ? error.message : "Sidecar operation failed.";
  return { code: "headroom_operation_failed", message: scrubText(message, dataDir) ?? "Sidecar operation failed." };
}

/**
 * Coordinates long-running Headroom sidecar lifecycle operations so admin HTTP
 * requests can return `202 Accepted` immediately without hitting Node's 60s
 * request timeout, while preventing concurrent conflicting operations.
 */
export class HeadroomOperations {
  readonly dataDir: string;
  private current: HeadroomOperationState | null = null;
  private inFlight: Promise<void> | null = null;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  state(): HeadroomOperationState | null {
    return cloneOp(this.current);
  }

  isRunning(): boolean {
    return this.inFlight !== null;
  }

  startAsync(
    action: Exclude<HeadroomOperationAction, "stop">,
    requestedVersion: string | null,
    run: () => Promise<unknown>,
  ): HeadroomOperationState {
    if (this.inFlight !== null) {
      throw new AppError(409, "headroom_operation_running", "A Headroom sidecar operation is already in progress.");
    }
    const op: HeadroomOperationState = {
      id: randomUUID(),
      action,
      status: "running",
      requestedVersion,
      startedAt: Date.now(),
      finishedAt: null,
      error: null,
    };
    this.current = op;
    this.inFlight = (async () => {
      try {
        await run();
        op.status = "succeeded";
      } catch (error) {
        op.status = "failed";
        op.error = errorOf(error, this.dataDir);
      } finally {
        op.finishedAt = Date.now();
        this.inFlight = null;
      }
    })();
    return cloneOp(op)!;
  }

  async runSync(action: "stop", run: () => Promise<unknown>): Promise<HeadroomOperationState> {
    if (this.inFlight !== null) {
      throw new AppError(409, "headroom_operation_running", "A Headroom sidecar operation is already in progress.");
    }
    const op: HeadroomOperationState = {
      id: randomUUID(),
      action,
      status: "running",
      requestedVersion: null,
      startedAt: Date.now(),
      finishedAt: null,
      error: null,
    };
    this.current = op;
    const task = (async () => {
      try {
        await run();
        op.status = "succeeded";
      } catch (error) {
        op.status = "failed";
        op.error = errorOf(error, this.dataDir);
      } finally {
        op.finishedAt = Date.now();
        this.inFlight = null;
      }
    })();
    this.inFlight = task;
    await task;
    return cloneOp(op)!;
  }
}

function parseVersionBody(body: Record<string, unknown>): string | undefined {
  const { version, ...rest } = body;
  if (Object.keys(rest).length > 0) {
    throw new AppError(400, "invalid_field", "Only an optional \"version\" field is accepted.");
  }
  if (version === undefined) return undefined;
  if (typeof version !== "string" || !VERSION_PATTERN.test(version.trim())) {
    throw new AppError(400, "invalid_version", "Invalid Headroom version format.");
  }
  return version.trim();
}

function assertEmptyBody(body: Record<string, unknown>): void {
  if (Object.keys(body).length > 0) {
    throw new AppError(400, "invalid_field", "This endpoint does not accept request fields.");
  }
}

/**
 * Admin HTTP routes for managing the local Headroom sidecar. The caller has
 * already verified transport, Origin, and admin session.
 */
export async function routeHeadroomSidecar(
  { headroom, headroomOps }: Services,
  { req, res, path }: RequestContext,
  recheck: () => void,
): Promise<boolean> {
  const route = `${req.method ?? ""} ${path}`;
  switch (route) {
    case "GET /api/sidecars/headroom": {
      const sidecar = sanitizeStatus(await headroom.status(), headroomOps.dataDir);
      sendJson(res, 200, {
        sidecar,
        operation: headroomOps.state(),
        modes: HEADROOM_MODE_DESCRIPTIONS,
      } satisfies HeadroomAdminResponse);
      return true;
    }
    case "GET /api/sidecars/headroom/health": {
      const rawHealth = await headroom.health();
      const health: HeadroomHealthResult = {
        ...rawHealth,
        error: scrubText(rawHealth.error, headroomOps.dataDir),
      };
      const sidecar = sanitizeStatus(await headroom.status(), headroomOps.dataDir);
      sendJson(res, 200, { health, sidecar, operation: headroomOps.state() });
      return true;
    }
    case "POST /api/sidecars/headroom/install":
    case "POST /api/sidecars/headroom/upgrade": {
      const body = await readJsonObject(req, BODY_BYTES);
      recheck();
      const version = parseVersionBody(body);
      const action = path.endsWith("/upgrade") ? "upgrade" : "install";
      const operation = headroomOps.startAsync(action, version ?? null, () =>
        action === "upgrade"
          ? headroom.upgrade(version === undefined ? undefined : { version })
          : headroom.install(version === undefined ? undefined : { version }),
      );
      const sidecar = sanitizeStatus(await headroom.status(), headroomOps.dataDir);
      sendJson(res, 202, { accepted: true, operation, sidecar });
      return true;
    }
    case "POST /api/sidecars/headroom/start":
    case "POST /api/sidecars/headroom/restart": {
      const body = await readJsonObject(req, BODY_BYTES);
      recheck();
      assertEmptyBody(body);
      if (headroomOps.isRunning()) {
        throw new AppError(409, "headroom_operation_running", "A Headroom sidecar operation is already in progress.");
      }
      const current = await headroom.status();
      if (current.installedVersion === null) {
        throw new AppError(409, "headroom_not_installed", "Headroom sidecar is not installed.");
      }
      const action = path.endsWith("/restart") ? "restart" : "start";
      const operation = headroomOps.startAsync(action, null, () =>
        action === "restart" ? headroom.restart() : headroom.start(),
      );
      const sidecar = sanitizeStatus(await headroom.status(), headroomOps.dataDir);
      sendJson(res, 202, { accepted: true, operation, sidecar });
      return true;
    }
    case "POST /api/sidecars/headroom/stop": {
      const body = await readJsonObject(req, BODY_BYTES);
      recheck();
      assertEmptyBody(body);
      const operation = await headroomOps.runSync("stop", () => headroom.stop());
      const sidecar = sanitizeStatus(await headroom.status(), headroomOps.dataDir);
      sendJson(res, 200, { sidecar, operation });
      return true;
    }
  }
  return false;
}
