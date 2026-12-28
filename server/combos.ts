import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { transaction } from "./database.ts";
import { AppError } from "./errors.ts";
import { purgeArchived } from "./modifiers.ts";
import { accountUnavailable, type Providers, type ResolvedModel } from "./providers.ts";
import { COMBO_LIMITS, type CandidateView, type Combo, type SelectableModel } from "../shared/combo-types.ts";
import { isModelAlias, type Protocol } from "../shared/provider-types.ts";

type Row = Record<string, SQLOutputValue>;

export interface ComboCandidate {
  modelId: string;
  /** Null when the model was removed. */
  providerId: string | null;
  /** Null when the model was removed. */
  format: Protocol | null;
  /** False when the model was removed, its provider is disabled, or this release cannot use the account of its provider. */
  usable: boolean;
  /** Decrypts the credentials, only when the candidate's turn has come. */
  open(): ResolvedModel;
}

/** Everything about a Combo that one request needs, read in one statement. */
export interface ComboRoute {
  id: string;
  preferMatchingProtocol: boolean;
  candidates: ComboCandidate[];
}

/** Named, ordered lists of direct models. */
export class Combos {
  private readonly db: DatabaseSync;
  private readonly providers: Providers;
  private readonly now: () => number;

  constructor(db: DatabaseSync, providers: Providers, now: () => number = Date.now) {
    this.db = db;
    this.providers = providers;
    this.now = now;
  }

  list(): Combo[] {
    return this.db.prepare("SELECT * FROM combos ORDER BY alias").all().map((row) => this.view(row));
  }

  get(id: string): Combo {
    return this.view(this.row(id));
  }

  selectable(): SelectableModel[] {
    return this.db
      .prepare(
        `SELECT m.id, m.alias, m.provider_id, p.name AS provider, p.format, p.enabled, a.label AS account FROM provider_models m JOIN providers p ON p.id = m.provider_id
          LEFT JOIN provider_accounts l ON l.provider_id = p.id LEFT JOIN accounts a ON a.id = l.account_id ORDER BY m.alias`,
      )
      .all()
      .filter((row) => this.providers.isAvailable(String(row.provider_id)))
      .map((row) => ({ id: String(row.id), alias: String(row.alias), provider: String(row.provider), format: String(row.format) as Protocol, account: row.account as string | null, enabled: row.enabled === 1 }));
  }

  create(input: Record<string, unknown>): Combo {
    const id = randomUUID();
    const alias = parseAlias(input.alias);
    const enabled = parseBoolean(input.enabled ?? true, "enabled");
    const preferMatchingProtocol = parseBoolean(input.preferMatchingProtocol ?? false, "preferMatchingProtocol");
    const candidates = parseCandidates(input.candidates);
    const now = this.now();
    return transaction(this.db, () => {
      if (Number(this.db.prepare("SELECT count(*) AS total FROM combos").get()?.total) >= COMBO_LIMITS.combos) {
        throw new AppError(409, "too_many_combos", `At most ${COMBO_LIMITS.combos} Combos can exist.`);
      }
      this.assertAliasFree(alias, id);
      const profileId = this.parseProfile(input.profileId ?? null, null);
      this.db.prepare("INSERT INTO combos (id, alias, enabled, prefer_matching_protocol, profile_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, alias, enabled, preferMatchingProtocol, profileId, now, now);
      this.storeCandidates(id, candidates);
      return this.get(id);
    });
  }

  /** Omitted fields stay as they are. Sessions belong to the ID, so they follow neither a name nor a model. */
  update(id: string, input: Record<string, unknown>): Combo {
    return transaction(this.db, () => {
      const row = this.row(id);
      const alias = input.alias === undefined ? String(row.alias) : parseAlias(input.alias);
      const enabled = input.enabled === undefined ? Number(row.enabled) : parseBoolean(input.enabled, "enabled");
      const preferMatchingProtocol = input.preferMatchingProtocol === undefined ? Number(row.prefer_matching_protocol) : parseBoolean(input.preferMatchingProtocol, "preferMatchingProtocol");
      const profileId = input.profileId === undefined ? (row.profile_id as string | null) : this.parseProfile(input.profileId, row.profile_id as string | null);
      this.assertAliasFree(alias, id);
      this.db.prepare("UPDATE combos SET alias = ?, enabled = ?, prefer_matching_protocol = ?, profile_id = ?, updated_at = ? WHERE id = ?").run(alias, enabled, preferMatchingProtocol, profileId, this.now(), id);
      if (input.candidates !== undefined) this.storeCandidates(id, parseCandidates(input.candidates));
      purgeArchived(this.db);
      return this.get(id);
    });
  }

  /** Its sessions end with it. A later Combo of the same name has another ID and starts without any. */
  remove(id: string): void {
    transaction(this.db, () => {
      if (this.db.prepare("DELETE FROM combos WHERE id = ?").run(id).changes === 0) throw notFound();
      purgeArchived(this.db);
    });
  }

  resolve(alias: string): ComboRoute | null {
    const rows = this.db
      .prepare(
        `SELECT p.*, c.id AS combo_id, c.prefer_matching_protocol, x.model_id, m.upstream_model FROM combos c
          JOIN combo_candidates x ON x.combo_id = c.id
          LEFT JOIN provider_models m ON m.id = x.model_id
          LEFT JOIN providers p ON p.id = m.provider_id
          WHERE c.alias = ? AND c.enabled = 1 ORDER BY x.position`,
      )
      .all(alias);
    if (rows.length === 0) return null;
    return {
      id: String(rows[0]!.combo_id),
      preferMatchingProtocol: rows[0]!.prefer_matching_protocol === 1,
      candidates: rows.map((row) => ({
        modelId: String(row.model_id),
        providerId: row.id === null ? null : String(row.id),
        format: row.format === null ? null : (String(row.format) as Protocol),
        usable: row.enabled === 1 && this.providers.isAvailable(String(row.id)),
        open: () => this.providers.openModel(row),
      })),
    };
  }

  /** What an admin has withdrawn since the request began. Asked before each further attempt. */
  withdrawn(keyId: string, comboId: string, modelId: string): "key" | "combo" | "candidate" | null {
    const row = this.db
      .prepare(
        `SELECT EXISTS (SELECT 1 FROM api_keys WHERE id = ? AND status = 'active') AS key,
          EXISTS (SELECT 1 FROM combos WHERE id = ? AND enabled = 1) AS combo,
          EXISTS (SELECT 1 FROM provider_models m JOIN providers p ON p.id = m.provider_id WHERE m.id = ? AND p.enabled = 1) AS candidate`,
      )
      .get(keyId, comboId, modelId)!;
    return (["key", "combo", "candidate"] as const).find((name) => row[name] === 0) ?? null;
  }

  private row(id: string): Row {
    const row = this.db.prepare("SELECT * FROM combos WHERE id = ?").get(id);
    if (!row) throw notFound();
    return row;
  }

  private view(row: Row): Combo {
    const id = String(row.id);
    const candidates = this.db
      .prepare(
        `SELECT x.model_id, m.alias, m.provider_id, p.name, p.format, p.enabled FROM combo_candidates x
          LEFT JOIN provider_models m ON m.id = x.model_id LEFT JOIN providers p ON p.id = m.provider_id
          WHERE x.combo_id = ? ORDER BY x.position`,
      )
      .all(id)
      .map((candidate): CandidateView => ({
        modelId: String(candidate.model_id),
        alias: candidate.alias as string | null,
        provider: candidate.name as string | null,
        format: candidate.format === null ? null : (String(candidate.format) as Protocol),
        state: candidate.alias === null ? "removed" : !this.providers.isAvailable(String(candidate.provider_id)) ? "account_unavailable" : candidate.enabled === 1 ? "available" : "provider_disabled",
      }));
    return {
      id,
      alias: String(row.alias),
      enabled: row.enabled === 1,
      preferMatchingProtocol: row.prefer_matching_protocol === 1,
      candidates,
      profileId: row.profile_id as string | null,
      sessions: Number(this.db.prepare("SELECT count(*) AS total FROM session_bindings WHERE combo_id = ?").get(id)?.total),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  private storeCandidates(id: string, modelIds: string[]): void {
    const find = this.db.prepare("SELECT provider_id FROM provider_models WHERE id = ?");
    const owners = modelIds.map((modelId) => find.get(modelId));
    if (owners.includes(undefined)) {
      throw new AppError(422, "unknown_candidate", "A candidate is not a public model of a provider, or it was removed. Combos cannot contain other Combos.");
    }
    if (!owners.every((owner) => this.providers.isAvailable(String(owner!.provider_id)))) throw accountUnavailable();
    this.db.prepare("DELETE FROM combo_candidates WHERE combo_id = ?").run(id);
    const insert = this.db.prepare("INSERT INTO combo_candidates (combo_id, position, model_id) VALUES (?, ?, ?)");
    for (const [position, modelId] of modelIds.entries()) insert.run(id, position, modelId);
  }

  /** An archived profile can stay where it is, but not be chosen. */
  private parseProfile(value: unknown, current: string | null): string | null {
    if (value === null) return null;
    if (value === current) return current;
    if (typeof value !== "string" || !this.db.prepare("SELECT 1 FROM modifier_profiles WHERE id = ? AND status <> 'archived'").get(value)) {
      throw new AppError(422, "unknown_profile", "This context modifier profile does not exist or is archived.");
    }
    return value;
  }

  private assertAliasFree(alias: string, id: string): void {
    if (this.db.prepare("SELECT 1 FROM provider_models WHERE alias = ? UNION ALL SELECT 1 FROM combos WHERE alias = ? AND id <> ?").get(alias, alias, id)) {
      throw new AppError(409, "alias_taken", `The public name "${alias}" is already in use.`);
    }
  }
}

function parseAlias(value: unknown): string {
  if (!isModelAlias(value)) throw new AppError(422, "invalid_alias", "A public name needs 1 to 128 letters, digits or . _ : / @ + - and starts with a letter or digit.");
  return value;
}

function parseBoolean(value: unknown, field: string): number {
  if (typeof value !== "boolean") throw new AppError(400, "invalid_field", `"${field}" must be a boolean.`);
  return value ? 1 : 0;
}

function parseCandidates(value: unknown): string[] {
  const valid = Array.isArray(value) && value.length >= 1 && value.length <= COMBO_LIMITS.candidates && value.every((id): id is string => typeof id === "string");
  if (!valid || new Set(value).size !== value.length) {
    throw new AppError(422, "invalid_candidates", `Choose 1 to ${COMBO_LIMITS.candidates} different models.`);
  }
  return value;
}

function notFound(): AppError {
  return new AppError(404, "not_found", "Combo not found.");
}
