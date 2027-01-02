import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { transaction } from "./database.ts";
import type { DownstreamSession } from "./inference/downstream-session.ts";
import { busy, GatewayError, NO_RETRY, unknownKey, unknownModel } from "./inference/errors.ts";
import { purgeArchived } from "./modifiers.ts";
import { SESSION_LIMITS, type RuleDescriptor } from "../shared/combo-types.ts";

/** The time of the last use is only for the operator, so one write per day is enough. */
const TOUCH_MS = 24 * 60 * 60 * 1000;

/** The rules for one request. Without a profile it is an explicit "change nothing". */
export interface ModifierSnapshot {
  profileId: string | null;
  revision: number | null;
  rules: RuleDescriptor[];
  /** Live profile-level setting; changing it applies immediately to pinned sessions without altering prompt bytes. */
  strictMcpCheck: boolean;
  /** "request": there is no usable session ID, so nothing was stored. */
  binding: "new" | "existing" | "request";
}

type Row = Record<string, SQLOutputValue>;

/**
 * Pins a downstream session to the profile revision that its Combo had at the
 * first request, or to none. Entries never expire and are never replaced. They
 * end with their Combo or API key, or when the operator calls forget().
 */
export class SessionBindings {
  private readonly db: DatabaseSync;
  private readonly limits: { perKey: number; total: number };
  private readonly now: () => number;

  constructor(db: DatabaseSync, limits: { perKey: number; total: number } = SESSION_LIMITS, now: () => number = Date.now) {
    this.db = db;
    this.limits = limits;
    this.now = now;
  }

  /** Read-only lookup of the session's pinned or current Combo profile without inserting or touching a binding. */
  peek(keyId: string, comboId: string, session: DownstreamSession | null): ModifierSnapshot {
    if (session !== null) {
      const known = this.find(keyId, comboId, session);
      if (known) return snapshot(known, "existing");
    }
    return snapshot(this.current(comboId), "request");
  }

  resolve(keyId: string, comboId: string, alias: string, session: DownstreamSession | null): ModifierSnapshot {
    if (session === null) return snapshot(this.current(comboId), "request");
    try {
      const known = this.find(keyId, comboId, session);
      if (known) {
        this.touch(keyId, comboId, session, Number(known.last_used_at));
        return snapshot(known, "existing");
      }
      return transaction(this.db, () => this.bind(keyId, comboId, alias, session));
    } catch (error) {
      // Another process, such as a restore, holds the database for longer than the timeout.
      if ((error as { code?: string }).code === "ERR_SQLITE_ERROR") throw busy();
      throw error;
    }
  }

  /** Deletes sessions that were not used for the given number of days. Returns how many. */
  forget(days: number): number {
    return transaction(this.db, () => {
      const { changes } = this.db.prepare("DELETE FROM session_bindings WHERE last_used_at < ?").run(this.now() - days * TOUCH_MS);
      purgeArchived(this.db);
      return Number(changes);
    });
  }

  /** Inside a write transaction, so of several first requests one decides and the others follow. */
  private bind(keyId: string, comboId: string, alias: string, session: DownstreamSession): ModifierSnapshot {
    const known = this.find(keyId, comboId, session);
    if (known) return snapshot(known, "existing");
    if (!this.db.prepare("SELECT 1 FROM api_keys WHERE id = ? AND status = 'active'").get(keyId)) throw unknownKey();
    if (!this.db.prepare("SELECT 1 FROM combos WHERE id = ? AND enabled = 1").get(comboId)) throw unknownModel(alias);
    const count = (where: string, ...values: string[]) => Number(this.db.prepare(`SELECT count(*) AS total FROM session_bindings ${where}`).get(...values)?.total);
    if (count("WHERE key_id = ?", keyId) >= this.limits.perKey || count("") >= this.limits.total) {
      throw new GatewayError(503, "session_storage_full", "No more sessions can be stored. Existing sessions keep working. The administrator has to remove unused ones.", { headers: NO_RETRY });
    }
    const row = this.current(comboId);
    const now = this.now();
    this.db
      .prepare("INSERT INTO session_bindings (key_id, combo_id, session, source, profile_id, revision, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(keyId, comboId, session.digest, session.source, row?.profile_id ?? null, row?.revision ?? null, now, now);
    return snapshot(row, "new");
  }

  private find(keyId: string, comboId: string, session: DownstreamSession): Row | undefined {
    return this.db
      .prepare(
        `SELECT b.profile_id, b.revision, b.last_used_at, r.rules, p.strict_mcp_check FROM session_bindings b
          LEFT JOIN modifier_profiles p ON p.id = b.profile_id
          LEFT JOIN modifier_revisions r ON r.profile_id = b.profile_id AND r.revision = b.revision
          WHERE b.key_id = ? AND b.combo_id = ? AND b.session = ?`,
      )
      .get(keyId, comboId, session.digest);
  }

  /** The newest revision of the Combo's profile, or undefined without an active one. */
  private current(comboId: string): Row | undefined {
    return this.db
      .prepare(
        `SELECT r.profile_id, r.revision, r.rules, p.strict_mcp_check FROM combos c
          JOIN modifier_profiles p ON p.id = c.profile_id AND p.status = 'active'
          JOIN modifier_revisions r ON r.profile_id = p.id
          WHERE c.id = ? ORDER BY r.revision DESC LIMIT 1`,
      )
      .get(comboId);
  }

  private touch(keyId: string, comboId: string, session: DownstreamSession, lastUsed: number): void {
    const now = this.now();
    if (now - lastUsed < TOUCH_MS) return;
    this.db.prepare("UPDATE session_bindings SET last_used_at = ? WHERE key_id = ? AND combo_id = ? AND session = ?").run(now, keyId, comboId, session.digest);
  }
}

function snapshot(row: Row | undefined, binding: ModifierSnapshot["binding"]): ModifierSnapshot {
  if (!row || row.profile_id === null) return { profileId: null, revision: null, rules: [], strictMcpCheck: true, binding };
  return { profileId: String(row.profile_id), revision: Number(row.revision), rules: JSON.parse(String(row.rules)) as RuleDescriptor[], strictMcpCheck: row.strict_mcp_check === 1, binding };
}
