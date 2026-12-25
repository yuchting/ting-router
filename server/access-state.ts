import type { DatabaseSync } from "node:sqlite";
import { InvalidPublicUrlError, parsePublicBaseUrl, type PublicBaseUrl } from "../shared/mount.ts";
import { AppError } from "./errors.ts";
import { randomToken } from "./secrets.ts";

export const PUBLIC_URL_SETTING = "public_base_url";
const REVISION_SETTING = "access_revision";

/** What decides who may sign in, and at which address. */
export interface AccessState {
  publicUrl: PublicBaseUrl | null;
  initialized: boolean;
  /**
   * Differs after every change of the public URL, reset of the password and
   * restore, also if the values are the same again. A request that waits for
   * anything must compare it in the transaction in which it commits.
   */
  revision: string;
}

/** One statement, so that a change by another process cannot fall between the values. */
export function readAccessState(db: DatabaseSync): AccessState {
  const row = db
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM main.admin WHERE id = 1) AS initialized, url.value AS url, url.updated_at AS changed, revision.value AS revision
      FROM (SELECT 1) LEFT JOIN main.settings AS url ON url.name = ? LEFT JOIN main.settings AS revision ON revision.name = ?`,
    )
    .get(PUBLIC_URL_SETTING, REVISION_SETTING)!;
  return {
    publicUrl: row.url === null ? null : parseStored(String(row.url)),
    initialized: row.initialized === 1,
    // With the URL itself, because earlier releases change it without a new revision.
    revision: JSON.stringify([row.revision, row.url, row.changed]),
  };
}

/** Call it in the transaction of the change. A random value cannot return, unlike a counter after a restore. */
export function renewAccessRevision(db: DatabaseSync, now: number): void {
  db.prepare("INSERT OR REPLACE INTO main.settings (name, value, updated_at) VALUES (?, ?, ?)").run(REVISION_SETTING, JSON.stringify(randomToken()), now);
}

export function assertAccessUnchanged(db: DatabaseSync, revision: string): void {
  if (readAccessState(db).revision !== revision) {
    throw new AppError(409, "access_changed", "The public URL or the admin password was changed or reset in the meantime. Reload the page and try again.");
  }
}

function parseStored(value: string): PublicBaseUrl | null {
  try {
    return parsePublicBaseUrl(JSON.parse(value));
  } catch (error) {
    // A value damaged outside the application must not take recovery down.
    if (error instanceof InvalidPublicUrlError) return null;
    throw error;
  }
}
