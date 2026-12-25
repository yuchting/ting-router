import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { formatRate, parseRate, type StoredRates } from "./cost.ts";
import { transaction } from "./database.ts";
import { AppError } from "./errors.ts";
import { PRICE_LIMITS, RATE_LABELS, RATE_NAMES, type PriceRates, type PriceTemplate, type PriceVersion, type RateName } from "../shared/pricing-types.ts";
import { isUpstreamModel } from "../shared/provider-types.ts";

type Row = Record<string, SQLOutputValue>;

const COLUMNS: Record<RateName, string> = { input: "input", cacheRead: "cache_read", cacheWrite: "cache_write", cacheWrite5m: "cache_write_5m", cacheWrite1h: "cache_write_1h", output: "output" };
const VERSION_COLUMNS = `v.id AS version_id, v.version, ${Object.values(COLUMNS).map((column) => `v.${column}`).join(", ")}, v.assume_uncached, v.created_at AS version_at`;
/** Joined to a template: its newest version. */
const CURRENT = "JOIN price_versions v ON v.template_id = t.id AND v.version = (SELECT max(version) FROM price_versions WHERE template_id = t.id)";

/** The price in force for one attempt. */
export interface AppliedPrice {
  version: PriceVersion;
  /** The name that matched. */
  model: string;
  rates: StoredRates;
}

/**
 * Prices by provider and by the model name that the provider bills. A change
 * always adds a version. Versions never change, and each is in force from its
 * creation until the next one.
 */
export class Pricing {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(db: DatabaseSync, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  list(filter: { providerId?: string | undefined; model?: string | undefined } = {}): PriceTemplate[] {
    return this.db
      .prepare(
        `SELECT t.*, p.name AS provider, ${VERSION_COLUMNS} FROM price_templates t JOIN providers p ON p.id = t.provider_id ${CURRENT}
          WHERE (?1 IS NULL OR t.provider_id = ?1) AND (?2 IS NULL OR instr(lower(t.model), lower(?2)) > 0) ORDER BY p.name, t.model LIMIT ?3`,
      )
      .all(filter.providerId ?? null, filter.model ?? null, PRICE_LIMITS.templates)
      .map(templateOf);
  }

  get(id: string): PriceTemplate {
    const row = this.db.prepare(`SELECT t.*, p.name AS provider, ${VERSION_COLUMNS} FROM price_templates t JOIN providers p ON p.id = t.provider_id ${CURRENT} WHERE t.id = ?`).get(id);
    if (!row) throw new AppError(404, "not_found", "Price not found.");
    return templateOf(row);
  }

  /** Newest first. */
  versions(id: string): PriceVersion[] {
    this.get(id);
    return this.db.prepare(`SELECT ${VERSION_COLUMNS} FROM price_versions v WHERE v.template_id = ? ORDER BY v.version DESC`).all(id).map(versionOf);
  }

  create(input: Record<string, unknown>): PriceTemplate {
    const { providerId, model } = input;
    if (typeof model !== "string" || !isUpstreamModel(model)) throw new AppError(422, "invalid_model", "Enter the provider's name of the model, with 1 to 256 characters.");
    const price = parsePrice(input);
    const id = randomUUID();
    return transaction(this.db, () => {
      if (typeof providerId !== "string" || !this.db.prepare("SELECT 1 FROM providers WHERE id = ?").get(providerId)) throw new AppError(422, "unknown_provider", "Choose an existing provider.");
      if (this.db.prepare("SELECT 1 FROM provider_accounts WHERE provider_id = ?").get(providerId)) {
        throw new AppError(409, "provider_uses_account", "This provider uses an account. Its use counts against the plan of that account, so a price per token would show costs that nobody pays.");
      }
      if (Number(this.db.prepare("SELECT count(*) AS total FROM price_templates").get()?.total) >= PRICE_LIMITS.templates) {
        throw new AppError(409, "too_many_prices", `At most ${PRICE_LIMITS.templates} prices can exist.`);
      }
      if (this.db.prepare("SELECT 1 FROM price_templates WHERE provider_id = ? AND model = ?").get(providerId, model)) {
        throw new AppError(409, "price_exists", "This model of the provider already has a price. Edit that one.");
      }
      this.db.prepare("INSERT INTO price_templates (id, provider_id, model, created_at) VALUES (?, ?, ?, ?)").run(id, providerId, model, this.now());
      this.addVersion(id, 1, price);
      return this.get(id);
    });
  }

  /** Adds a version, unless nothing differs from the current one. "basedOn" is the version that the admin saw. */
  update(id: string, input: Record<string, unknown>): PriceTemplate {
    const price = parsePrice(input);
    return transaction(this.db, () => {
      const { current } = this.get(id);
      if (input.basedOn !== current.version) throw new AppError(409, "price_changed", "The price was changed in the meantime. Reload the page and check the current version.");
      if (JSON.stringify([formatRates(price.rates), price.assumeUncached]) === JSON.stringify([current.rates, current.assumeUncached])) return this.get(id);
      if (current.version >= PRICE_LIMITS.versions) throw new AppError(409, "too_many_versions", `A price can have at most ${PRICE_LIMITS.versions} versions.`);
      this.addVersion(id, current.version + 1, price);
      return this.get(id);
    });
  }

  /**
   * The current price of a model. The name in the provider's answer counts
   * first, since that is what the provider served, then the configured name.
   * Both have to match exactly, including upper and lower case. The use of an
   * account has no price: it counts against a plan and is no payable API cost.
   */
  match(providerId: string, reportedModel: string | null, upstreamModel: string): AppliedPrice | null {
    const find = this.db.prepare(`SELECT ${VERSION_COLUMNS} FROM price_templates t ${CURRENT} WHERE t.provider_id = ? AND t.model = ? AND NOT EXISTS (SELECT 1 FROM provider_accounts WHERE provider_id = t.provider_id)`);
    for (const model of new Set([reportedModel, upstreamModel])) {
      const row = model === null ? undefined : find.get(providerId, model);
      if (row) return { version: versionOf(row), model: model!, rates: storedRates(row) };
    }
    return null;
  }

  private addVersion(id: string, version: number, { rates, assumeUncached }: ParsedPrice): void {
    const names = RATE_NAMES.map((name) => COLUMNS[name]);
    this.db
      .prepare(`INSERT INTO price_versions (id, template_id, version, ${names.join(", ")}, assume_uncached, created_at) VALUES (?, ?, ?, ${names.map(() => "?").join(", ")}, ?, ?)`)
      .run(randomUUID(), id, version, ...RATE_NAMES.map((name) => rates[name]), assumeUncached ? 1 : 0, this.now());
  }
}

interface ParsedPrice {
  rates: StoredRates;
  assumeUncached: boolean;
}

function parsePrice({ rates, assumeUncached = false }: Record<string, unknown>): ParsedPrice {
  const input = typeof rates === "object" && rates !== null ? (rates as Record<string, unknown>) : null;
  if (!input || Object.keys(input).some((name) => !Object.hasOwn(COLUMNS, name))) throw new AppError(422, "invalid_price", '"rates" must be an object with known rates.');
  if (typeof assumeUncached !== "boolean") throw new AppError(400, "invalid_field", '"assumeUncached" must be a boolean.');
  const parse = (name: RateName) => {
    const value = input[name] ?? null;
    if (value === null) return null;
    // Only text: a JSON number would already have been rounded.
    const rate = typeof value === "string" ? parseRate(value.trim()) : null;
    if (rate === null) throw new AppError(422, "invalid_price", `${RATE_LABELS[name]}: enter USD per million tokens from 0 to 99999.999999 with at most six decimal places, or leave it empty.`);
    return rate;
  };
  return { rates: Object.fromEntries(RATE_NAMES.map((name) => [name, parse(name)])) as StoredRates, assumeUncached };
}

function storedRates(row: Row): StoredRates {
  return Object.fromEntries(RATE_NAMES.map((name) => [name, row[COLUMNS[name]] === null ? null : BigInt(Number(row[COLUMNS[name]]))])) as StoredRates;
}

function formatRates(rates: StoredRates): PriceRates {
  return Object.fromEntries(RATE_NAMES.map((name) => [name, rates[name] === null ? null : formatRate(rates[name])])) as PriceRates;
}

function versionOf(row: Row): PriceVersion {
  return { id: String(row.version_id), version: Number(row.version), rates: formatRates(storedRates(row)), assumeUncached: row.assume_uncached === 1, createdAt: Number(row.version_at) };
}

function templateOf(row: Row): PriceTemplate {
  return { id: String(row.id), providerId: String(row.provider_id), provider: String(row.provider), model: String(row.model), current: versionOf(row), createdAt: Number(row.created_at) };
}
