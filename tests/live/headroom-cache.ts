// Reusable Headroom 0.47.0 cache management outside the repository.
// Rehearsal runs offline against an already prepared cache; live runs install
// through ting-router's own manager with PyPI-only egress and zero provider keys.
import { accessSync, constants, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Socket } from "node:net";
import { openDatabase } from "../../server/database.ts";
import { Egress, EgressError } from "../../server/egress.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { HeadroomSidecarManager } from "../../server/sidecars/headroom-manager.ts";
import { PINNED_HEADROOM_VERSION } from "../../shared/sidecar-types.ts";
import { UsageError } from "./plan.ts";

export const HEADROOM_VERSION = PINNED_HEADROOM_VERSION;
export const HEADROOM_CACHE_ENV = "TING_HEADROOM_CACHE";
export const HEADROOM_DEFAULT_CACHE_DISPLAY = "${XDG_CACHE_HOME:-~/.cache}/ting-router-live-smoke/headroom";
export const HEADROOM_FIRST_RUN_NOTE =
  "First run downloads about 1 GB from PyPI and needs Python 3.11+ with venv; later runs reuse the cache.";

const ALLOWED_PYPI_HOSTS = new Set(["pypi.org", "files.pythonhosted.org"]);
const REPO_ROOT = join(import.meta.dirname, "..", "..");

function realOrResolve(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function nearestExistingReal(path: string): string {
  let cursor = resolve(path);
  for (;;) {
    try {
      return realpathSync(cursor);
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return resolve(path);
      cursor = parent;
    }
  }
}

function isInside(target: string, root: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function assertOutsideRepo(candidate: string, repoRoot: string): void {
  const lexRoot = resolve(repoRoot);
  const realRoot = realOrResolve(repoRoot);
  const lexCandidate = resolve(candidate);
  const realCandidate = nearestExistingReal(candidate);
  if (isInside(lexCandidate, lexRoot) || isInside(lexCandidate, realRoot) || isInside(realCandidate, lexRoot) || isInside(realCandidate, realRoot)) {
    throw new UsageError(`${HEADROOM_CACHE_ENV} must point outside the repository.`);
  }
}

/** Resolves the reusable Headroom cache directory, refusing relative or in-repository paths. */
export function resolveHeadroomCache(env: NodeJS.ProcessEnv, repository: string = REPO_ROOT): string {
  const override = env[HEADROOM_CACHE_ENV];
  let resolved: string;
  if (override !== undefined && override !== "") {
    if (!isAbsolute(override)) {
      throw new UsageError(`${HEADROOM_CACHE_ENV} must be an absolute path outside the repository.`);
    }
    resolved = resolve(override);
  } else {
    const xdg = env.XDG_CACHE_HOME;
    const home = env.HOME;
    const base = xdg && isAbsolute(xdg)
      ? xdg
      : join(home && isAbsolute(home) ? home : homedir(), ".cache");
    resolved = resolve(base, "ting-router-live-smoke", "headroom");
  }
  assertOutsideRepo(resolved, repository);
  return resolved;
}

export interface PreparedHeadroom {
  ready: boolean;
  version: string | null;
  slotDir: string | null;
}

/** Inspects a Headroom cache directory without modifying it or executing Python. */
export function inspectPreparedHeadroom(cacheDir: string): PreparedHeadroom {
  const headroomDir = join(cacheDir, "sidecars", "headroom");
  const currentLink = join(headroomDir, "current");
  let target: string;
  try {
    if (!lstatSync(currentLink).isSymbolicLink()) return { ready: false, version: null, slotDir: null };
    target = readlinkSync(currentLink);
  } catch {
    return { ready: false, version: null, slotDir: null };
  }
  const slotDir = isAbsolute(target) ? target : resolve(headroomDir, target);
  let version: string | null = null;
  try {
    const meta = JSON.parse(readFileSync(join(slotDir, "meta.json"), "utf8")) as { version?: unknown };
    if (typeof meta.version === "string") version = meta.version;
  } catch {
    return { ready: false, version: null, slotDir: null };
  }
  if (version !== HEADROOM_VERSION) return { ready: false, version, slotDir };
  try {
    accessSync(join(slotDir, "venv", "bin", "python"), constants.X_OK);
  } catch {
    return { ready: false, version, slotDir };
  }
  return { ready: true, version, slotDir };
}

/** Links the prepared immutable Headroom slot into a disposable per-case router state directory. */
export function linkHeadroomCache(cacheDir: string, stateDir: string): void {
  const inspected = inspectPreparedHeadroom(cacheDir);
  if (!inspected.ready || !inspected.slotDir) {
    throw new UsageError(`Headroom ${HEADROOM_VERSION} is not prepared in ${cacheDir}.`);
  }
  const targetDir = join(stateDir, "sidecars", "headroom");
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  symlinkSync(inspected.slotDir, join(targetDir, "current"));
}

/** Egress subclass that allows only HTTPS tunnels to PyPI and refuses all HTTP requests. */
export class PyPiOnlyEgress extends Egress {
  override async openTunnel(target: { host: string; port: number }, signal: AbortSignal): Promise<Socket> {
    if (target.port !== 443 || !ALLOWED_PYPI_HOSTS.has(target.host)) {
      throw new EgressError("upstream_not_allowed", "Headroom installation permits only PyPI HTTPS.");
    }
    return super.openTunnel(target, signal);
  }

  override async request(request: Parameters<Egress["request"]>[0]): Promise<never> {
    void request;
    throw new EgressError("upstream_not_allowed", "Headroom installation permits only PyPI HTTPS.");
  }
}

/** Installs Headroom through ting-router's own manager into cacheDir with no provider credentials. */
export async function installHeadroomIntoCache(cacheDir: string, signal: AbortSignal): Promise<void> {
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const scratch = mkdtempSync(join(tmpdir(), "ting-hr-install-"));
  const runDir = join(scratch, "run");
  mkdirSync(runDir, { mode: 0o700 });
  const db = openDatabase(join(scratch, "install.db"));
  const secrets = new SecretStore(db, join(scratch, "install.key"));
  const egress = new PyPiOnlyEgress(db, secrets, new Set());
  const manager = new HeadroomSidecarManager({
    dataDir: cacheDir,
    runDir,
    egress,
    pinnedVersion: HEADROOM_VERSION,
    installTimeoutMs: 14 * 60_000,
    onLog: () => undefined,
  });
  try {
    const status = await manager.install({ version: HEADROOM_VERSION, signal });
    if (status.installedVersion !== HEADROOM_VERSION) {
      throw new UsageError(`Headroom ${HEADROOM_VERSION} installation did not produce the pinned version.`);
    }
  } catch (error) {
    if (error instanceof UsageError) throw error;
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "python_unavailable") {
      throw new UsageError("Headroom installation requires Python 3.11+ with venv and ensurepip.");
    }
    if (code === "aborted" || signal.aborted) {
      throw new UsageError("Headroom installation was canceled.");
    }
    throw new UsageError(`Headroom ${HEADROOM_VERSION} installation failed. Check Python 3.11+ with venv and PyPI access.`);
  } finally {
    try {
      await manager.close();
    } finally {
      try {
        await egress.close();
      } finally {
        db.close();
        rmSync(scratch, { recursive: true, force: true });
      }
    }
  }
}

export interface PrepareHeadroomOptions {
  env: NodeJS.ProcessEnv;
  rehearse: boolean;
  repository?: string | undefined;
  signal: AbortSignal;
  say(text: string): void;
  install?: (cacheDir: string, signal: AbortSignal) => Promise<void>;
}

/** Ensures the reusable Headroom cache is ready (offline refusal in rehearsal mode). */
export async function prepareHeadroomCache({
  env,
  rehearse,
  repository,
  signal,
  say,
  install = installHeadroomIntoCache,
}: PrepareHeadroomOptions): Promise<string> {
  const cacheDir = resolveHeadroomCache(env, repository);
  const inspected = inspectPreparedHeadroom(cacheDir);
  if (inspected.ready) {
    say(`Headroom: ${HEADROOM_VERSION} (reusing cache ${cacheDir})`);
    return cacheDir;
  }
  if (rehearse) {
    throw new UsageError(
      `Headroom ${HEADROOM_VERSION} cache is missing at ${cacheDir}. Rehearsal runs offline and never downloads from PyPI. Set ${HEADROOM_CACHE_ENV} to a prepared cache directory outside the repository.`,
    );
  }
  say(`Headroom: installing ${HEADROOM_VERSION} into ${cacheDir}. ${HEADROOM_FIRST_RUN_NOTE}`);
  await install(cacheDir, signal);
  if (!inspectPreparedHeadroom(cacheDir).ready) {
    throw new UsageError(`Headroom ${HEADROOM_VERSION} is not ready in ${cacheDir} after installation.`);
  }
  return cacheDir;
}
