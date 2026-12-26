import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { GrantMeta, VendorRoute } from "./accounts/vendor.ts";
import { transaction } from "./database.ts";
import { AppError } from "./errors.ts";
import { describeHeaders, parseManagedHeaders, type HeaderOwner, type ManagedHeaderValue } from "./outbound-headers.ts";
import type { SecretStore } from "./secret-store.ts";
import { assertReachable, parseUpstreamUrl, type UpstreamUrl } from "./upstream-url.ts";
import { accountTag } from "../shared/account-types.ts";
import { isModelAlias, isUpstreamModel, PROVIDER_FORMATS, PROVIDER_LIMITS, type ModelMapping, type Protocol, type Provider, type ProviderAccount, type ReplacedModels } from "../shared/provider-types.ts";

/** A provider with decrypted credentials. Never serialize it or put it in a log. */
export interface ProviderTarget extends HeaderOwner {
  id: string;
  baseUrl: UpstreamUrl;
  /**
   * Set when the provider uses an account instead of an API key. Without a
   * version the target is not ready: Accounts.prepare() fills in the token.
   */
  account?: { id: string; version?: number; meta?: GrantMeta | undefined };
  /** Special rules of the endpoint for account-backed vendors. */
  route?: VendorRoute | null;
}

export interface ResolvedModel {
  modelId: string;
  target: ProviderTarget;
  upstreamModel: string;
}

type Row = Record<string, SQLOutputValue>;

/** SQL for: the provider "p" uses an account that this release cannot use. ?1 is the JSON list of usable vendors. */
const BLOCKED = "EXISTS (SELECT 1 FROM provider_accounts l JOIN accounts a ON a.id = l.account_id WHERE l.provider_id = p.id AND a.vendor NOT IN (SELECT value FROM json_each(?1)))";

export class Providers {
  private readonly db: DatabaseSync;
  private readonly secrets: SecretStore;
  private readonly privateOrigins: ReadonlySet<string>;
  private readonly accountVendors: ReadonlySet<string>;
  private readonly now: () => number;

  /** Providers with an account of any vendor outside accountVendors are never listed or used. */
  constructor(db: DatabaseSync, secrets: SecretStore, privateOrigins: ReadonlySet<string>, accountVendors: ReadonlySet<string> = new Set(), now: () => number = Date.now) {
    this.db = db;
    this.secrets = secrets;
    this.privateOrigins = privateOrigins;
    this.accountVendors = accountVendors;
    this.now = now;
  }

  list(): Provider[] {
    return this.db.prepare("SELECT * FROM providers ORDER BY name").all().map((row) => this.view(row));
  }

  get(id: string): Provider {
    return this.view(this.row(id));
  }

  /** Decrypts the credentials for one outgoing request. */
  target(id: string): ProviderTarget {
    return this.open(this.row(id));
  }

  /** The target of a provider that is not stored. It is checked like one that is, and nothing is encrypted or kept. */
  draft(input: Record<string, unknown>): ProviderTarget {
    return { id: "draft", format: parseFormat(input.format), baseUrl: this.parseUrl(input.baseUrl), apiKey: parseApiKey(input.apiKey ?? null), headers: [] };
  }

  resolveAlias(alias: string): ResolvedModel | null {
    const row = this.db
      .prepare("SELECT p.*, m.id AS model_id, m.upstream_model FROM provider_models m JOIN providers p ON p.id = m.provider_id WHERE m.alias = ?2 AND p.enabled = 1 AND NOT " + BLOCKED)
      .get(this.usableVendors(), alias);
    return row ? this.openModel(row) : null;
  }

  /** For a row with the columns of a provider, "model_id" and "upstream_model". Decrypts the credentials. */
  openModel(row: Row): ResolvedModel {
    return { modelId: String(row.model_id), target: this.open(row), upstreamModel: String(row.upstream_model) };
  }

  /** False if the provider uses an account that this release cannot use. */
  isAvailable(id: string): boolean {
    return this.accountOf(id)?.available ?? true;
  }

  /**
   * What clients may use, direct models and Combos alike, without any provider
   * detail. A Combo with an unusable account needs another model that works.
   */
  publicModels(): { alias: string; createdAt: number }[] {
    const candidates = "FROM combo_candidates x JOIN provider_models m ON m.id = x.model_id JOIN providers p ON p.id = m.provider_id WHERE x.combo_id = c.id";
    return this.db
      .prepare(`SELECT m.alias AS alias, m.created_at AS createdAt FROM provider_models m JOIN providers p ON p.id = m.provider_id WHERE p.enabled = 1 AND NOT ${BLOCKED}
          UNION ALL SELECT alias, created_at FROM combos c WHERE enabled = 1
            AND (NOT EXISTS (SELECT 1 ${candidates} AND ${BLOCKED}) OR EXISTS (SELECT 1 ${candidates} AND p.enabled = 1 AND NOT ${BLOCKED})) ORDER BY alias`,
      )
      .all(this.usableVendors()) as unknown as { alias: string; createdAt: number }[];
  }

  create(input: Record<string, unknown>): Provider {
    const id = randomUUID();
    const name = parseName(input.name);
    const enabled = parseEnabled(input.enabled ?? true);
    const format = parseFormat(input.format);
    const url = this.parseUrl(input.baseUrl);
    const apiKey = parseApiKey(input.apiKey ?? null);
    const headers = parseManagedHeaders(input.headers ?? [], []);
    const now = this.now();
    return transaction(this.db, () => {
      this.assertRoom();
      this.assertNameFree(name, id);
      this.db
        .prepare("INSERT INTO providers (id, name, enabled, format, base_url, secret, headers, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, name, enabled, format, url.href, this.sealKey(id, url, apiKey), this.sealHeaders(id, url, headers), now, now);
      return this.get(id);
    });
  }

  /** Called by Accounts inside its transaction, with the format and address of the vendor's adapter. */
  createForAccount(accountId: string, input: { name: unknown; format: Protocol; baseUrl: string }): Provider {
    const id = randomUUID();
    const name = parseName(input.name);
    const now = this.now();
    this.assertRoom();
    this.assertNameFree(name, id);
    this.db.prepare("INSERT INTO providers (id, name, enabled, format, base_url, secret, headers, created_at, updated_at) VALUES (?, ?, 1, ?, ?, NULL, NULL, ?, ?)").run(id, name, input.format, input.baseUrl, now, now);
    this.db.prepare("INSERT INTO provider_accounts (provider_id, account_id) VALUES (?, ?)").run(id, accountId);
    return this.get(id);
  }

  /**
   * The providers that use an account, in the order in which new models look for
   * one: enabled ones first, then the oldest.
   */
  ofAccount(accountId: string): string[] {
    return this.db.prepare("SELECT p.id FROM provider_accounts l JOIN providers p ON p.id = l.provider_id WHERE l.account_id = ? ORDER BY p.enabled DESC, p.created_at, p.id").all(accountId).map(({ id }) => String(id));
  }

  /** The name of an account for its provider, with a part of the account's ID if another provider has it. */
  nameForAccount(label: string, accountId: string): string {
    if (!this.db.prepare("SELECT 1 FROM providers WHERE name = ?").get(label)) return label;
    const tail = ` (${accountTag(accountId)})`;
    return label.slice(0, 80 - tail.length).trimEnd() + tail;
  }

  /**
   * Called by Accounts inside its transaction. Adds the models that no provider
   * of the account has yet, and changes or removes nothing. A model that only a
   * disabled provider has gets no second mapping, which would undo what the
   * admin has disabled; "unserved" counts these.
   *
   * Public names are "<vendor>/<model>". For each vendor, only one account gets
   * these plain names. Those of any other account, and names that are taken,
   * end with a part of the account's ID, which stays the same whatever happens
   * to labels. The vendor's own name is stored exactly as it was received.
   */
  addAccountModels(id: string, account: { id: string; vendor: string }, upstreamModels: readonly string[]): { added: number; omitted: number; unserved: number } {
    const prefix = `${account.vendor}/`;
    const ofVendor = this.db
      .prepare("SELECT a.id AS account, m.provider_id, m.alias, m.upstream_model FROM accounts a JOIN provider_accounts l ON l.account_id = a.id JOIN provider_models m ON m.provider_id = l.provider_id WHERE a.vendor = ?")
      .all(account.vendor)
      .map((row) => ({ account: String(row.account), provider: String(row.provider_id), alias: String(row.alias), model: String(row.upstream_model) }));
    const own = ofVendor.filter((row) => row.account === account.id);
    const known = new Set(own.map(({ model }) => model));
    // Names that need no replaced characters come first, so that they get the name that is exactly theirs.
    const isExact = (model: string) => isModelAlias(prefix + model);
    const missing = upstreamModels.filter((model) => !known.has(model));
    const wanted = [...missing.filter(isExact), ...missing.filter((model) => !isExact(model))];
    const room = Math.max(0, PROVIDER_LIMITS.models - own.filter(({ provider }) => provider === id).length);

    const tagged = (row: { account: string; alias: string }) => row.alias.includes(`@${accountTag(row.account)}`);
    const plainOwners = new Set(ofVendor.filter((row) => row.alias.startsWith(prefix) && !tagged(row)).map((row) => row.account));
    const usesTag = !plainOwners.has(account.id) && (plainOwners.size > 0 || own.some(tagged));
    const taken = new Set(this.db.prepare("SELECT alias FROM provider_models UNION ALL SELECT alias FROM combos").all().map(({ alias }) => String(alias)));
    const insert = this.db.prepare("INSERT INTO provider_models (id, alias, provider_id, upstream_model, created_at) VALUES (?, ?, ?, ?, ?)");
    for (const model of wanted.slice(0, room)) {
      const base = slug(prefix + model, account.vendor);
      const alias = usesTag || taken.has(base) ? freeName(base, `@${accountTag(account.id)}`, taken) : base;
      taken.add(alias);
      insert.run(randomUUID(), alias, id, model, this.now());
    }
    const served = new Map<string, boolean>();
    for (const row of this.db.prepare("SELECT m.upstream_model, p.enabled FROM provider_accounts l JOIN providers p ON p.id = l.provider_id JOIN provider_models m ON m.provider_id = p.id WHERE l.account_id = ?").all(account.id)) {
      const model = String(row.upstream_model);
      served.set(model, served.get(model) === true || row.enabled === 1);
    }
    return { added: Math.min(room, wanted.length), omitted: Math.max(0, wanted.length - room), unserved: upstreamModels.filter((model) => served.get(model) === false).length };
  }

  /** Omitted fields stay as they are; a null API key removes it. */
  update(id: string, input: Record<string, unknown>): Provider {
    return transaction(this.db, () => {
      const row = this.row(id);
      if (this.accountOf(id) !== null && ["format", "baseUrl", "apiKey", "headers"].some((field) => input[field] !== undefined)) {
        throw new AppError(409, "provider_uses_account", "The address, format and credential of this provider come from its account.");
      }
      const name = input.name === undefined ? String(row.name) : parseName(input.name);
      const enabled = input.enabled === undefined ? Number(row.enabled) : parseEnabled(input.enabled);
      const format = input.format === undefined ? (row.format as Protocol) : parseFormat(input.format);
      const before = parseUpstreamUrl(row.base_url);
      const url = input.baseUrl === undefined || input.baseUrl === before.href ? before : this.parseUrl(input.baseUrl);
      this.assertNameFree(name, id);

      // Credentials belong to the origin they were entered for.
      const moved = url.origin !== before.origin;
      if (moved && ((row.secret !== null && input.apiKey === undefined) || (row.headers !== null && !hasAllValues(input.headers)))) {
        throw new AppError(422, "credentials_required", "The host changed. Enter the API key and all header values again, or remove them.");
      }
      const secret = input.apiKey === undefined ? (row.secret as Uint8Array | null) : this.sealKey(id, url, parseApiKey(input.apiKey));
      let headers = row.headers as Uint8Array | null;
      if (input.headers !== undefined) {
        const keepsValues = !hasAllValues(input.headers);
        headers = this.sealHeaders(id, url, parseManagedHeaders(input.headers, keepsValues ? this.openHeaders(row, before) : []));
      }
      this.db
        .prepare("UPDATE providers SET name = ?, enabled = ?, format = ?, base_url = ?, secret = ?, headers = ?, updated_at = ? WHERE id = ?")
        .run(name, enabled, format, url.href, secret, headers, this.now(), id);
      return this.get(id);
    });
  }

  remove(id: string): void {
    if (this.db.prepare("DELETE FROM providers WHERE id = ?").run(id).changes === 0) throw notFound();
  }

  /** Replaces the selection, whatever it is now. */
  setModels(id: string, input: unknown): Provider {
    return this.replaceModels(id, input).provider;
  }

  /**
   * Replaces the selection. An entry without an alias keeps its current one, or
   * gets a derived one. A model that stays keeps its ID, whatever its alias.
   *
   * "base" is the selection that the new one was made from, with the ID of each
   * mapping. If it is not the current one any more, for example after a refresh,
   * nothing is changed: otherwise everything that was added since would be
   * removed again. A model that was removed and added again has another ID, even
   * if its names are the same, and Combos can already use it. Clients of earlier
   * releases send no base, and mean a complete replacement.
   */
  replaceModels(id: string, input: unknown, base?: unknown): ReplacedModels {
    const wanted = parseModels(input);
    const expected = base === undefined ? null : parseBase(base);
    return transaction(this.db, () => {
      const row = this.row(id);
      const current = new Map(
        this.db.prepare("SELECT id, upstream_model, alias FROM provider_models WHERE provider_id = ?").all(id).map((model) => [String(model.upstream_model), model]),
      );
      if (expected !== null && (expected.size !== current.size || [...current].some(([model, { id: modelId, alias }]) => expected.get(model)?.id !== modelId || expected.get(model)?.alias !== alias))) {
        throw new AppError(409, "models_changed", "The models of this provider have changed since this list was loaded, for example by Refresh Models. Nothing was saved. Load the current list, then make your changes again.");
      }
      const taken = new Set(this.db.prepare("SELECT alias FROM provider_models WHERE provider_id <> ? UNION ALL SELECT alias FROM combos").all(id).map((model) => String(model.alias)));
      const chosen = new Map<string, string>();
      const claim = (model: string, alias: string) => {
        if (taken.has(alias)) throw new AppError(409, "alias_taken", `The public name "${alias}" is already in use.`);
        taken.add(alias);
        chosen.set(model, alias);
      };
      for (const [model, alias] of wanted) if (alias !== null) claim(model, alias);
      for (const [model, alias] of wanted) if (alias === null && current.has(model)) claim(model, String(current.get(model)!.alias));
      for (const model of wanted.keys()) {
        if (chosen.has(model)) continue;
        const base = slug(model, "model");
        claim(model, taken.has(base) ? slug(`${slug(String(row.name), "provider").toLowerCase()}/${base}`, "model") : base);
      }
      if (!this.isAvailable(id) && [...chosen].some(([model, alias]) => current.get(model)?.alias !== alias)) throw accountUnavailable();
      const remove = this.db.prepare("DELETE FROM provider_models WHERE id = ?");
      const removed = [...current.keys()].filter((model) => !chosen.has(model)).sort();
      for (const model of removed) remove.run(current.get(model)!.id!);
      const rename = this.db.prepare("UPDATE provider_models SET alias = ? WHERE id = ?");
      const renamed = [...chosen].flatMap(([model, alias]) => (current.has(model) && current.get(model)!.alias !== alias ? [{ alias, id: String(current.get(model)!.id) }] : []));
      // Two steps, because names can be swapped. No public name starts with "~".
      for (const { id: modelId } of renamed) rename.run(`~${modelId}`, modelId);
      for (const { alias, id: modelId } of renamed) rename.run(alias, modelId);
      const insert = this.db.prepare("INSERT INTO provider_models (id, alias, provider_id, upstream_model, created_at) VALUES (?, ?, ?, ?, ?)");
      for (const [model, alias] of chosen) if (!current.has(model)) insert.run(randomUUID(), alias, id, model, this.now());
      return { provider: this.get(id), removed };
    });
  }

  /**
   * For a permanently lost key file. Affected providers are disabled, so that
   * none of them is used without the credential its owner configured.
   */
  discardSecrets(): number {
    const { changes } = this.db
      .prepare("UPDATE providers SET secret = NULL, headers = NULL, enabled = 0, updated_at = ? WHERE secret IS NOT NULL OR headers IS NOT NULL")
      .run(this.now());
    return Number(changes);
  }

  private row(id: string): Row {
    const row = this.db.prepare("SELECT * FROM providers WHERE id = ?").get(id);
    if (!row) throw notFound();
    return row;
  }

  private open(row: Row): ProviderTarget {
    const id = String(row.id);
    const baseUrl = parseUpstreamUrl(row.base_url);
    const account = this.accountOf(id);
    return {
      id,
      ...(account === null ? {} : { account: { id: account.id } }),
      baseUrl,
      format: row.format as Protocol,
      apiKey: row.secret === null ? null : this.secrets.open(row.secret as Uint8Array, context("key", id, baseUrl)),
      headers: this.openHeaders(row, baseUrl),
    };
  }

  private view(row: Row): Provider {
    let owner: HeaderOwner = { format: row.format as Protocol, apiKey: row.secret === null ? null : "", headers: [] };
    let credentialsReadable = true;
    try {
      owner = this.open(row);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      credentialsReadable = false;
    }
    return {
      id: String(row.id),
      name: String(row.name),
      enabled: row.enabled === 1,
      format: owner.format,
      baseUrl: String(row.base_url),
      account: this.accountOf(String(row.id)),
      hasApiKey: row.secret !== null,
      hasHeaders: row.headers !== null,
      credentialsReadable,
      headers: owner.headers.map(({ name, mode }) => ({ name, mode })),
      effectiveHeaders: describeHeaders(owner),
      models: this.db
        .prepare("SELECT id, alias, upstream_model AS upstreamModel FROM provider_models WHERE provider_id = ? ORDER BY alias")
        .all(row.id!) as unknown as ModelMapping[],
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  private usableVendors(): string {
    return JSON.stringify([...this.accountVendors]);
  }

  private accountOf(id: string): ProviderAccount | null {
    const row = this.db.prepare("SELECT a.id, a.label, a.vendor FROM provider_accounts p JOIN accounts a ON a.id = p.account_id WHERE p.provider_id = ?").get(id);
    return row ? { id: String(row.id), label: String(row.label), vendor: String(row.vendor), available: this.accountVendors.has(String(row.vendor)) } : null;
  }

  private parseUrl(input: unknown): UpstreamUrl {
    const url = parseUpstreamUrl(input);
    assertReachable(url, this.privateOrigins);
    return url;
  }

  private sealKey(id: string, url: UpstreamUrl, apiKey: string | null): Uint8Array | null {
    return apiKey === null ? null : this.secrets.seal(apiKey, context("key", id, url));
  }

  private sealHeaders(id: string, url: UpstreamUrl, headers: ManagedHeaderValue[]): Uint8Array | null {
    return headers.length === 0 ? null : this.secrets.seal(JSON.stringify(headers), context("headers", id, url));
  }

  private openHeaders(row: Row, url: UpstreamUrl): ManagedHeaderValue[] {
    if (row.headers === null) return [];
    return JSON.parse(this.secrets.open(row.headers as Uint8Array, context("headers", String(row.id), url))) as ManagedHeaderValue[];
  }

  private assertRoom(): void {
    if (Number(this.db.prepare("SELECT count(*) AS total FROM providers").get()?.total) >= PROVIDER_LIMITS.providers) {
      throw new AppError(409, "too_many_providers", `At most ${PROVIDER_LIMITS.providers} providers can exist.`);
    }
  }

  private assertNameFree(name: string, id: string): void {
    if (this.db.prepare("SELECT 1 FROM providers WHERE name = ? AND id <> ?").get(name, id)) {
      throw new AppError(409, "name_taken", "Another provider already has this name.");
    }
  }
}

function context(kind: "key" | "headers", id: string, url: UpstreamUrl): string {
  return `provider|${kind}|${id}|${url.origin}`;
}

function hasAllValues(headers: unknown): boolean {
  return Array.isArray(headers) && headers.every((header: unknown) => (header as { value?: unknown } | null)?.value !== undefined);
}

function parseModels(input: unknown): Map<string, string | null> {
  const invalid = (message: string) => new AppError(422, "invalid_models", message);
  if (!Array.isArray(input) || input.length > PROVIDER_LIMITS.models) throw invalid(`Send a list of at most ${PROVIDER_LIMITS.models} models.`);
  const wanted = new Map<string, string | null>();
  for (const entry of input as unknown[]) {
    const { upstreamModel, alias = null } = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
    const model = typeof upstreamModel === "string" ? upstreamModel.trim() : "";
    if (!isUpstreamModel(model)) throw invalid("A model name needs 1 to 256 characters without control characters.");
    if (alias !== null && !isModelAlias(alias)) {
      throw invalid("A public name needs 1 to 128 letters, digits or . _ : / @ + - and starts with a letter or digit.");
    }
    const known = wanted.get(model) ?? null;
    if (known !== null && alias !== null && known !== alias) throw invalid(`The model "${model}" is listed with two public names.`);
    wanted.set(model, known ?? alias);
  }
  return wanted;
}

/** The mappings that a client has loaded before. They come from this server, so nothing is filled in or cleaned. */
function parseBase(input: unknown): Map<string, { id: string; alias: string }> {
  const invalid = () => new AppError(422, "invalid_models", '"base" must be the list of models as it was loaded, with their IDs and public names.');
  if (!Array.isArray(input) || input.length > PROVIDER_LIMITS.models) throw invalid();
  return new Map(
    (input as unknown[]).map((entry) => {
      const { id, upstreamModel, alias } = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
      if (typeof id !== "string" || typeof upstreamModel !== "string" || typeof alias !== "string") throw invalid();
      return [upstreamModel, { id, alias }];
    }),
  );
}

function slug(text: string, fallback: string): string {
  return text.replace(/[^A-Za-z0-9._:/@+-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 128) || fallback;
}

/** The name with the tag at its end, and with a number after that if even this is taken. */
function freeName(base: string, tag: string, taken: ReadonlySet<string>): string {
  for (let number = 1; ; number++) {
    const tail = number === 1 ? tag : `${tag}-${number}`;
    const name = base.slice(0, 128 - tail.length) + tail;
    if (!taken.has(name)) return name;
  }
}

function parseName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (name.length < 1 || name.length > 80 || /\p{Cc}/u.test(name)) throw new AppError(422, "invalid_name", "Enter a provider name of 1 to 80 characters.");
  return name;
}

function parseEnabled(value: unknown): number {
  if (typeof value !== "boolean") throw new AppError(400, "invalid_field", '"enabled" must be a boolean.');
  return value ? 1 : 0;
}

function parseFormat(value: unknown): Protocol {
  const format = PROVIDER_FORMATS.find((candidate) => candidate === value);
  if (!format) throw new AppError(422, "invalid_format", "Choose a supported API format.");
  return format;
}

function parseApiKey(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || value.length > PROVIDER_LIMITS.secret || !/^[\x21-\x7e]+$/.test(value)) {
    throw new AppError(422, "invalid_api_key", "Enter the API key as printable ASCII characters without spaces.");
  }
  return value;
}

export function accountUnavailable(): AppError {
  return new AppError(409, "account_unavailable", "This release cannot use accounts of this vendor, so their models cannot be made available.");
}

function notFound(): AppError {
  return new AppError(404, "not_found", "Provider not found.");
}
