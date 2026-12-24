import type { DatabaseSync } from "node:sqlite";
import { InvalidPublicUrlError, parsePublicBaseUrl, type PublicBaseUrl } from "../shared/mount.ts";
import { transaction } from "./database.ts";
import { AppError } from "./errors.ts";

const NAME = "public_base_url";

export class PublicUrlSetting {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(db: DatabaseSync, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  /** Read per request, so CLI changes and restores apply to a running server. */
  get(): PublicBaseUrl | null {
    const row = this.db.prepare("SELECT value FROM settings WHERE name = ?").get(NAME);
    if (!row) return null;
    try {
      return parsePublicBaseUrl(JSON.parse(String(row.value)));
    } catch (error) {
      // A value damaged outside the application must not take recovery down.
      if (error instanceof InvalidPublicUrlError) return null;
      throw error;
    }
  }

  /** Null resets to the loopback default. A change signs every admin session out. */
  set(input: unknown): { changed: boolean; value: PublicBaseUrl | null } {
    const value = input === null ? null : parse(input);
    return transaction(this.db, () => {
      if ((this.get()?.href ?? null) === (value?.href ?? null)) return { changed: false, value };
      if (value === null) {
        this.db.prepare("DELETE FROM settings WHERE name = ?").run(NAME);
      } else {
        this.db
          .prepare("INSERT OR REPLACE INTO settings (name, value, updated_at) VALUES (?, ?, ?)")
          .run(NAME, JSON.stringify(value.href), this.now());
      }
      this.db.exec("DELETE FROM sessions");
      return { changed: true, value };
    });
  }
}

function parse(input: unknown): PublicBaseUrl {
  try {
    return parsePublicBaseUrl(input);
  } catch (error) {
    if (error instanceof InvalidPublicUrlError) throw new AppError(422, "invalid_public_url", error.message);
    throw error;
  }
}
