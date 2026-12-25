import type { DatabaseSync } from "node:sqlite";
import { InvalidPublicUrlError, parsePublicBaseUrl, type PublicBaseUrl } from "../shared/mount.ts";
import { PUBLIC_URL_SETTING, readAccessState, renewAccessRevision } from "./access-state.ts";
import { transaction } from "./database.ts";
import { AppError } from "./errors.ts";

export class PublicUrlSetting {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(db: DatabaseSync, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  /** Read per request, so CLI changes and restores apply to a running server. */
  get(): PublicBaseUrl | null {
    return readAccessState(this.db).publicUrl;
  }

  /** Null resets to the loopback default. A change signs every admin session out. `check` runs first, in the same transaction. */
  set(input: unknown, check: () => void = () => undefined): { changed: boolean; value: PublicBaseUrl | null } {
    const value = input === null ? null : parsePublicUrl(input);
    return transaction(this.db, () => {
      check();
      return { changed: this.store(value), value };
    });
  }

  /** The part of set() that writes, for a caller with a transaction of its own. Returns whether anything changed. */
  store(value: PublicBaseUrl | null): boolean {
    if ((this.get()?.href ?? null) === (value?.href ?? null)) return false;
    if (value === null) {
      this.db.prepare("DELETE FROM settings WHERE name = ?").run(PUBLIC_URL_SETTING);
    } else {
      this.db
        .prepare("INSERT OR REPLACE INTO settings (name, value, updated_at) VALUES (?, ?, ?)")
        .run(PUBLIC_URL_SETTING, JSON.stringify(value.href), this.now());
    }
    this.db.exec("DELETE FROM sessions");
    renewAccessRevision(this.db, this.now());
    return true;
  }
}

/** Turns a refusal into an answer for the admin API. */
export function parsePublicUrl(input: unknown): PublicBaseUrl {
  try {
    return parsePublicBaseUrl(input);
  } catch (error) {
    if (error instanceof InvalidPublicUrlError) throw new AppError(422, "invalid_public_url", error.message);
    throw error;
  }
}
