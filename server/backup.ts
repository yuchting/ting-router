import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { renewAccessRevision } from "./access-state.ts";
import { check } from "./content.ts";
import { APPLICATION_ID, EPHEMERAL_TABLES, migrate, openDatabase, pragma, RESTORED_TABLES, STRIP_SIGN_INS, validateDatabase } from "./database.ts";
import { isSealed } from "./secret-store.ts";
import { isPasswordHash } from "./secrets.ts";
import { parseProxyUrl, parseUpstreamUrl } from "./upstream-url.ts";
import { InvalidPublicUrlError, parsePublicBaseUrl } from "../shared/mount.ts";
import { isModelAlias, isUpstreamModel } from "../shared/provider-types.ts";

export interface RestoreOptions {
  /** The operator accepts that revoked keys and an older admin password can become valid again. */
  acceptCredentialRollback: boolean;
}

export interface RestoreResult {
  /** Where the replaced data was saved. */
  previous: string | null;
  /** The proxy in use before and after. Null means that requests go out directly. */
  proxy: { before: string | null; after: string | null };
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
export async function restoreDatabase(source: string, databasePath: string, options: RestoreOptions): Promise<RestoreResult> {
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
      const before = activeProxy(live);
      for (const table of [...EPHEMERAL_TABLES, ...RESTORED_TABLES.toReversed()]) live.exec(`DELETE FROM main.${table}`);
      for (const table of RESTORED_TABLES) live.exec(`INSERT INTO main.${table} SELECT * FROM snapshot.${table}`);
      // Requests that began before the restore must not count the restored revision as theirs.
      renewAccessRevision(live, Date.now());
      validateDatabase(live);
      const after = activeProxy(live);
      live.exec("COMMIT");
      return { previous, proxy: { before, after } };
    } finally {
      // Closing rolls back an unfinished transaction.
      live.close();
    }
  });
}

/** Copies, verifies, upgrades and strips sign-in state in a private directory before use. */
function withSnapshot<T>(source: string, directory: string, use: (path: string) => T | Promise<T>): Promise<T> {
  return inPrivateDirectory(directory, async (path) => {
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
      copy.exec(STRIP_SIGN_INS);
      copy.exec("VACUUM");
    } finally {
      copy.close();
    }
    return use(path);
  });
}

/** Gives a path for one database file, in a directory that is removed afterwards. */
export async function inPrivateDirectory<T>(parent: string, use: (path: string) => Promise<T>): Promise<T> {
  const workspace = mkdtempSync(join(parent, ".ting-snapshot-"));
  try {
    return await use(join(workspace, "snapshot.db"));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

/** A hard link publishes the finished file atomically and never overwrites. */
export function publish(snapshot: string, destination: string): void {
  if (existsSync(destination)) throw new Error(`Backup destination already exists: ${destination}`);
  linkSync(snapshot, destination);
}

/** The prompt packs that every new database has are no content. */
const SEEDED: Partial<Record<string, string>> = { prompt_packs: "source_kind = 'custom'", prompt_pack_versions: "version > 1" };

function hasContent(db: DatabaseSync): boolean {
  return RESTORED_TABLES.some((table) => db.prepare(`SELECT 1 FROM main.${table} WHERE ${SEEDED[table] ?? "true"} LIMIT 1`).get() !== undefined);
}

function activeProxy(db: DatabaseSync): string | null {
  const row = db.prepare("SELECT proxy_url FROM main.egress WHERE enabled = 1").get();
  return row ? String(row.proxy_url) : null;
}

/**
 * Values that would break sign-in, keys, providers or the mount. A server that
 * finds one of them in its own database still starts, so that the console can
 * repair it. What validateDatabase() checks was checked with the snapshot.
 */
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
    assertProviderContent(db);
  } catch (error) {
    if (error instanceof InvalidPublicUrlError) throw new Error("The database content is invalid: public base URL.", { cause: error });
    throw error;
  } finally {
    db.close();
  }
}

/** Whether credentials can be decrypted is not checked: the key file is kept apart from backups. */
function assertProviderContent(db: DatabaseSync): void {
  for (const row of db.prepare("SELECT base_url, secret, headers FROM providers").iterate()) {
    check("provider base URL", () => parseUpstreamUrl(row.base_url).href === row.base_url);
    check("provider credential", () => [row.secret, row.headers].every((value) => value === null || isSealed(value)));
  }
  for (const { secret } of db.prepare("SELECT secret FROM provider_connections WHERE secret IS NOT NULL").iterate()) {
    check("provider connection credential", () => isSealed(secret));
  }
  for (const { secret } of db.prepare("SELECT secret FROM vendor_apps WHERE secret IS NOT NULL").iterate()) check("secret of a registered application", () => isSealed(secret));
  for (const row of db.prepare("SELECT alias, upstream_model FROM provider_models").iterate()) {
    check("model alias", () => isModelAlias(row.alias));
    check("provider model name", () => isUpstreamModel(String(row.upstream_model)));
  }
  const egress = db.prepare("SELECT enabled, proxy_url, credential, credential_required, test_url FROM egress").get();
  if (!egress) return;
  check("egress proxy", () => egress.proxy_url === null || parseProxyUrl(egress.proxy_url).href === egress.proxy_url);
  check("egress credential", () => egress.credential === null || isSealed(egress.credential));
  // A credential, or the note that one is missing, belongs to a proxy address, and both exclude each other.
  check("egress credential without a proxy", () => egress.proxy_url !== null || (egress.credential === null && egress.credential_required === 0));
  check("egress credential state", () => egress.credential === null || egress.credential_required === 0);
  check("egress test URL", () => parseUpstreamUrl(egress.test_url).href === egress.test_url);
}
