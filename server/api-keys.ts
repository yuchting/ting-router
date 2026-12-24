import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { transaction } from "./database.ts";
import { AppError } from "./errors.ts";
import { purgeArchived } from "./modifiers.ts";
import { digest, randomToken } from "./secrets.ts";
import { KEY_LIMITS, type ApiKey } from "../shared/api-types.ts";

const COLUMNS = "id, name, hint, status, created_at AS createdAt, updated_at AS updatedAt";

export class ApiKeys {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(db: DatabaseSync, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  list(): ApiKey[] {
    return this.db.prepare(`SELECT ${COLUMNS} FROM api_keys ORDER BY created_at DESC, id`).all() as unknown as ApiKey[];
  }

  /** The secret leaves this method once; only its digest and last characters are kept. */
  create(name: unknown): { secret: string; key: ApiKey } {
    const cleanName = parseName(name);
    const secret = `tr_${randomToken()}`;
    const id = randomUUID();
    const now = this.now();
    return transaction(this.db, () => {
      if (Number(this.db.prepare("SELECT count(*) AS total FROM api_keys WHERE status <> 'revoked'").get()?.total) >= KEY_LIMITS.usable) {
        throw new AppError(409, "too_many_keys", `At most ${KEY_LIMITS.usable} active or disabled keys can exist. Revoke one first.`);
      }
      this.db
        .prepare("INSERT INTO api_keys (id, name, digest, hint, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)")
        .run(id, cleanName, digest(secret), secret.slice(-4), now, now);
      return { secret, key: this.get(id) };
    });
  }

  update(id: string, change: { name?: unknown; enabled?: boolean }): ApiKey {
    return transaction(this.db, () => {
      const key = this.get(id);
      if (key.status === "revoked") throw new AppError(409, "key_revoked", "A revoked key cannot be changed.");
      const name = change.name === undefined ? key.name : parseName(change.name);
      const status = change.enabled === undefined ? key.status : change.enabled ? "active" : "disabled";
      this.db.prepare("UPDATE api_keys SET name = ?, status = ?, updated_at = ? WHERE id = ?").run(name, status, this.now(), id);
      return this.get(id);
    });
  }

  /**
   * Permanent, so the sessions pinned for the key can never be used again and
   * are deleted, and with them the archived profiles that only they used. The oldest revoked entries beyond the history limit go too;
   * an unknown digest is refused exactly like a revoked one.
   */
  revoke(id: string): ApiKey {
    return transaction(this.db, () => {
      const key = this.get(id);
      if (key.status === "revoked") return key;
      this.db.prepare("UPDATE api_keys SET status = 'revoked', updated_at = ? WHERE id = ?").run(this.now(), id);
      this.db.prepare("DELETE FROM session_bindings WHERE key_id = ?").run(id);
      purgeArchived(this.db);
      this.db
        .prepare(
          `DELETE FROM api_keys WHERE id IN (
            SELECT id FROM api_keys WHERE status = 'revoked' AND id <> ? ORDER BY updated_at DESC, id LIMIT -1 OFFSET ?)`,
        )
        .run(id, KEY_LIMITS.revoked - 1);
      return this.get(id);
    });
  }

  /** Resolves an inference credential. It never grants admin access. */
  authenticate(secret: string): ApiKey | null {
    const row = this.db.prepare(`SELECT ${COLUMNS} FROM api_keys WHERE digest = ? AND status = 'active'`).get(digest(secret));
    return (row as unknown as ApiKey | undefined) ?? null;
  }

  private get(id: string): ApiKey {
    const row = this.db.prepare(`SELECT ${COLUMNS} FROM api_keys WHERE id = ?`).get(id);
    if (!row) throw new AppError(404, "not_found", "Key not found.");
    return row as unknown as ApiKey;
  }
}

function parseName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (name.length < 1 || name.length > 80 || /\p{Cc}/u.test(name)) {
    throw new AppError(422, "invalid_name", "Enter a key name of 1 to 80 characters.");
  }
  return name;
}
