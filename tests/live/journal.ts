// The only thing that a run leaves behind: one line of JSON for each case, without any content.
import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, realpathSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { UsageError, type Vendor } from "./plan.ts";

const REPOSITORY = realpathSync(join(import.meta.dirname, "..", ".."));
const PREFIX = "live-smoke-";

export interface Journal {
  readonly path: string;
  /** Returns false if the line was withheld, because it contained one of the secrets. */
  write(row: Record<string, unknown>): boolean;
  close(): void;
}

interface Location {
  vendor?: Vendor["id"];
  /** Injected only by tests, to keep the real checkout's data untouched. */
  repository?: string | undefined;
}

function inside(repository: string, directory: string): boolean {
  const path = relative(repository, directory);
  return path !== ".." && !path.startsWith("../") && !isAbsolute(path);
}

/** Create only these two directories, without following symlinks or changing existing modes. */
function prepareLogDirectory(directory: string): void {
  for (const path of [dirname(directory), directory]) {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new UsageError("Cannot create the checkout's data/log directory.");
    }
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new UsageError("The checkout's data and data/log must be directories, not symlinks.");
  }
}

function explicitDirectory(requested: string): string {
  try {
    return realpathSync(requested);
  } catch {
    throw new UsageError("The directory for --log does not exist.");
  }
}

/** Creates a private file only. It never replaces or extends one, and never follows a link in its place. */
export function openJournal(file: string | null, secrets: readonly string[], { vendor, repository = REPOSITORY }: Location = {}): Journal {
  const root = realpathSync(repository);
  const local = join(root, "data", "log");
  if (file === null && vendor === undefined) throw new UsageError("A default results file needs a provider.");
  const given = file === null ? join(local, `${PREFIX}${vendor}-${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${randomUUID()}.jsonl`) : resolve(file);
  const requested = dirname(given);
  const name = basename(given);
  const directory = requested === local ? local : explicitDirectory(requested);
  if ((inside(root, directory) || inside(root, requested)) && (directory !== local || requested !== local || !name.startsWith(PREFIX))) {
    throw new UsageError("Inside the repository, --log must name a new live-smoke-* file directly in data/log/.");
  }
  const path = join(directory, name);
  if (secrets.some((secret) => path.includes(secret))) throw new UsageError("The results path must not contain a provider key.");
  if (directory === local) prepareLogDirectory(directory);
  let handle: number;
  try {
    handle = openSync(path, "wx", 0o600);
  } catch {
    throw new UsageError("The results file exists already or cannot be created. Choose a new path with --log.");
  }
  return {
    path,
    write(row) {
      const line = JSON.stringify(row);
      const isClean = secrets.every((secret) => !line.includes(secret));
      writeSync(handle, `${isClean ? line : JSON.stringify({ type: "withheld" })}\n`);
      return isClean;
    },
    close: () => closeSync(handle),
  };
}
