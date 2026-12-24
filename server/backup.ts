import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { APPLICATION_ID, EPHEMERAL_TABLES, migrate, openDatabase, pragma, RESTORED_TABLES, validateDatabase } from "./database.ts";
import { isPasswordHash } from "./secrets.ts";
import { InvalidPublicUrlError, parsePublicBaseUrl } from "../shared/mount.ts";

export interface RestoreOptions {
  /** The operator accepts that revoked keys and an older admin password can become valid again. */
  acceptCredentialRollback: boolean;
}

/** Writes a consistent single-file copy of a live database through SQLite's online backup API. */
export async function backupDatabase(databasePath: string, destination: string): Promise<void> {
  await withSnapshot(databasePath, dirname(destination), (snapshot) => {
    assertContent(snapshot);
    publish(snapshot, destination);
  });
}

/**
 * Replaces the live contents in one write transaction. SQLite's write lock is
 * taken before the safety copy and held until the replacement commits, so no
 * process can commit a write between the two. A running server sees either the
 * old or the new state; its writes wait and then apply to the new state.
 */
export async function restoreDatabase(source: string, databasePath: string, options: RestoreOptions): Promise<{ previous: string | null }> {
  if (!options.acceptCredentialRollback) {
    throw new Error(
      "Restore also rolls back credentials: revoked API keys can become active again and an older admin password can return.\n" +
        "Nothing was changed. To accept this, repeat the command with --accept-credential-rollback.",
    );
  }
  const directory = dirname(databasePath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return withSnapshot(source, directory, async (snapshot) => {
    assertContent(snapshot);
    const live = openDatabase(databasePath);
    try {
      live.prepare("ATTACH DATABASE ? AS snapshot").run(snapshot);
      live.exec("BEGIN IMMEDIATE");
      const previous = hasContent(live) ? join(directory, `${basename(databasePath)}.before-restore-${Date.now()}`) : null;
      if (previous) {
        // Unlike a requested backup, this copy must succeed even when a stored value is unusable.
        await withSnapshot(databasePath, directory, (copy) => publish(copy, previous));
      }
      for (const table of [...EPHEMERAL_TABLES, ...RESTORED_TABLES]) live.exec(`DELETE FROM main.${table}`);
      for (const table of RESTORED_TABLES) live.exec(`INSERT INTO main.${table} SELECT * FROM snapshot.${table}`);
      validateDatabase(live);
      live.exec("COMMIT");
      return { previous };
    } finally {
      // Closing rolls back an unfinished transaction.
      live.close();
    }
  });
}

/** Copies, verifies, upgrades and strips sign-in state in a private directory before use. */
async function withSnapshot<T>(source: string, directory: string, use: (path: string) => T | Promise<T>): Promise<T> {
  const workspace = mkdtempSync(join(directory, ".ting-snapshot-"));
  try {
    const path = join(workspace, "snapshot.db");
    const original = new DatabaseSync(source, { readOnly: true, timeout: 5_000 });
    try {
      if (pragma(original, "application_id") !== APPLICATION_ID) throw new Error("The file is not a ting-router database.");
      await backup(original, path);
    } finally {
      original.close();
    }
    chmodSync(path, 0o600);
    const copy = new DatabaseSync(path);
    try {
      copy.exec("PRAGMA journal_mode = DELETE");
      migrate(copy);
      for (const table of EPHEMERAL_TABLES) copy.exec(`DELETE FROM ${table}`);
      copy.exec("VACUUM");
    } finally {
      copy.close();
    }
    return await use(path);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

/** A hard link publishes the finished file atomically and never overwrites. */
function publish(snapshot: string, destination: string): void {
  if (existsSync(destination)) throw new Error(`Backup destination already exists: ${destination}`);
  linkSync(snapshot, destination);
}

function hasContent(db: DatabaseSync): boolean {
  return RESTORED_TABLES.some((table) => db.prepare(`SELECT 1 FROM main.${table} LIMIT 1`).get() !== undefined);
}

/** Rules the SQL schema cannot express: values that would break sign-in, keys or the mount. */
function assertContent(path: string): void {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const admin = db.prepare("SELECT password_hash FROM admin").get();
    if (admin && !isPasswordHash(String(admin.password_hash))) throw new Error("The database content is invalid: password hash.");
    if (db.prepare("SELECT 1 FROM api_keys WHERE length(digest) <> 32 LIMIT 1").get()) {
      throw new Error("The database content is invalid: API key digest.");
    }
    const url = db.prepare("SELECT value FROM settings WHERE name = 'public_base_url'").get();
    if (url) parsePublicBaseUrl(JSON.parse(String(url.value)));
  } catch (error) {
    if (error instanceof InvalidPublicUrlError) throw new Error("The database content is invalid: public base URL.", { cause: error });
    throw error;
  } finally {
    db.close();
  }
}
