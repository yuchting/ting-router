import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { transaction } from "./database.ts";
import { AppError } from "./errors.ts";
import { AVAILABLE_RULES, parseRules, type Rule } from "./modifier-rules.ts";
import { PromptPacks } from "./prompt-packs.ts";
import { isProfileName, MODIFIER_LIMITS, type ModifierProfile, type ModifierRevision, type RuleDescriptor, type RuleInfo } from "../shared/combo-types.ts";

type Row = Record<string, SQLOutputValue>;

/**
 * Context Modifier Profiles. The name and status can change; rules cannot:
 * every change of them adds a revision, and sessions keep the one they have.
 */
export class Modifiers {
  private readonly db: DatabaseSync;
  private readonly rules: readonly Rule[];
  private readonly packs: PromptPacks;
  private readonly now: () => number;

  constructor(db: DatabaseSync, rules: readonly Rule[] = AVAILABLE_RULES, now: () => number = Date.now) {
    this.db = db;
    this.rules = rules;
    this.packs = new PromptPacks(db);
    this.now = now;
  }

  available(): RuleInfo[] {
    return this.rules.map(({ type, version, description }) => ({ type, version, description }));
  }

  list(): ModifierProfile[] {
    return this.db.prepare("SELECT * FROM modifier_profiles ORDER BY status = 'archived', name COLLATE NOCASE, id").all().map((row) => this.view(row));
  }

  get(id: string): ModifierProfile {
    return this.view(this.row(id));
  }

  /** Newest first. */
  revisions(id: string): ModifierRevision[] {
    this.row(id);
    return this.db.prepare("SELECT * FROM modifier_revisions WHERE profile_id = ? ORDER BY revision DESC").all(id).map(revisionOf);
  }

  create(input: Record<string, unknown>): ModifierProfile {
    const name = parseName(input.name);
    const strictMcpCheck = parseStrictMcpCheck(input.strictMcpCheck, true);
    const id = randomUUID();
    const now = this.now();
    return transaction(this.db, () => {
      const rules = parseRules(input.rules ?? [], this.rules, this.packs);
      if (Number(this.db.prepare("SELECT count(*) AS total FROM modifier_profiles").get()?.total) >= MODIFIER_LIMITS.profiles) {
        throw new AppError(409, "too_many_profiles", `At most ${MODIFIER_LIMITS.profiles} profiles can exist. Archived ones count while a Combo or a session uses them.`);
      }
      this.assertNameFree(name, id);
      this.db.prepare("INSERT INTO modifier_profiles (id, name, status, strict_mcp_check, created_at, updated_at) VALUES (?, ?, 'active', ?, ?, ?)").run(id, name, strictMcpCheck ? 1 : 0, now, now);
      this.addRevision(id, 1, rules);
      return this.get(id);
    });
  }

  /** Omitted fields stay as they are. Rules that differ from the current ones become the next revision. */
  update(id: string, input: Record<string, unknown>): ModifierProfile {
    return transaction(this.db, () => {
      const profile = this.get(id);
      if (profile.status === "archived") throw new AppError(409, "profile_archived", "An archived profile cannot be changed.");
      const name = input.name === undefined ? profile.name : parseName(input.name);
      if (input.enabled !== undefined && typeof input.enabled !== "boolean") throw new AppError(400, "invalid_field", '"enabled" must be a boolean.');
      const status = input.enabled === undefined ? profile.status : input.enabled ? "active" : "disabled";
      const strictMcpCheck = parseStrictMcpCheck(input.strictMcpCheck, profile.strictMcpCheck);
      this.assertNameFree(name, id);
      if (input.rules !== undefined) {
        const rules = parseRules(input.rules, this.rules, this.packs);
        const { revision, rules: current } = profile.current;
        if (JSON.stringify(rules) !== JSON.stringify(current)) {
          if (revision >= MODIFIER_LIMITS.revisions) throw new AppError(409, "too_many_revisions", `A profile can have at most ${MODIFIER_LIMITS.revisions} revisions. Create a new profile.`);
          this.addRevision(id, revision + 1, rules);
        }
      }
      this.db.prepare("UPDATE modifier_profiles SET name = ?, status = ?, strict_mcp_check = ?, updated_at = ? WHERE id = ?").run(name, status, strictMcpCheck ? 1 : 0, this.now(), id);
      return this.get(id);
    });
  }

  /** Permanent. The data stays for as long as a session or a Combo refers to it. */
  archive(id: string): void {
    transaction(this.db, () => {
      this.row(id);
      this.db.prepare("UPDATE modifier_profiles SET status = 'archived', updated_at = ? WHERE id = ?").run(this.now(), id);
      purgeArchived(this.db);
    });
  }

  private addRevision(id: string, revision: number, rules: RuleDescriptor[]): void {
    this.db.prepare("INSERT INTO modifier_revisions (profile_id, revision, rules, created_at) VALUES (?, ?, ?, ?)").run(id, revision, JSON.stringify(rules), this.now());
  }

  private row(id: string): Row {
    const row = this.db.prepare("SELECT * FROM modifier_profiles WHERE id = ?").get(id);
    if (!row) throw new AppError(404, "not_found", "Profile not found.");
    return row;
  }

  private view(row: Row): ModifierProfile {
    const current = this.db.prepare("SELECT * FROM modifier_revisions WHERE profile_id = ? ORDER BY revision DESC LIMIT 1").get(row.id!)!;
    return {
      id: String(row.id),
      name: String(row.name),
      status: row.status as ModifierProfile["status"],
      strictMcpCheck: row.strict_mcp_check === 1,
      current: revisionOf(current),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  private assertNameFree(name: string, id: string): void {
    if (this.db.prepare("SELECT 1 FROM modifier_profiles WHERE name = ? COLLATE NOCASE AND id <> ? AND status <> 'archived'").get(name, id)) {
      throw new AppError(409, "name_taken", "Another profile already has this name.");
    }
  }
}

/** Deletes archived profiles that nothing refers to. Call it inside a transaction. */
export function purgeArchived(db: DatabaseSync): void {
  const unused = db
    .prepare(
      `SELECT id FROM modifier_profiles p WHERE status = 'archived'
        AND NOT EXISTS (SELECT 1 FROM combos WHERE profile_id = p.id) AND NOT EXISTS (SELECT 1 FROM session_bindings WHERE profile_id = p.id)`,
    )
    .all();
  for (const { id } of unused) {
    db.prepare("DELETE FROM modifier_revisions WHERE profile_id = ?").run(id!);
    db.prepare("DELETE FROM modifier_profiles WHERE id = ?").run(id!);
  }
}

function revisionOf(row: Row): ModifierRevision {
  return { revision: Number(row.revision), rules: JSON.parse(String(row.rules)) as RuleDescriptor[], createdAt: Number(row.created_at) };
}

function parseName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!isProfileName(name)) throw new AppError(422, "invalid_name", "Enter a profile name of 1 to 80 characters.");
  return name;
}

function parseStrictMcpCheck(value: unknown, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new AppError(400, "invalid_field", '"strictMcpCheck" must be a boolean.');
  return value;
}
