import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { transaction } from "../database.ts";
import { EgressError } from "../egress.ts";
import { AppError } from "../errors.ts";
import { applyVendorHeaderConfig, defaultVendorHeaders, vendorRequestProfile } from "../inference/vendor-routes.ts";
import { parseStoredVendorHeaders, parseVendorHeaderOverrides, type VendorHeaderConfig } from "../outbound-headers.ts";
import type { ProviderTarget, Providers } from "../providers.ts";
import type { SecretStore } from "../secret-store.ts";
import { parseUpstreamUrl } from "../upstream-url.ts";
import { ACCOUNT_LIMITS, type Account, type AccountProblem, type Revocation } from "../../shared/account-types.ts";
import type { ModelMapping, Provider } from "../../shared/provider-types.ts";
import { combine, toVendorError, type AppCredentials, type Grant, type IssuedTokens, type OAuthClient, type VendorError } from "./oauth-client.ts";
import { createOAuthLogger, maskClientId, type OAuthLogger } from "./oauth-log.ts";
import { isCallback, isClientId, appContext } from "./stored.ts";
import type { VendorAdapter } from "./vendor.ts";

/** Access is renewed when it ends within this time, so that it does not end on the way. */
const RENEW_BEFORE_MS = 2 * 60_000;
/** Longer than a renewal at the vendor can take, with the revocation of an unusable answer. After a crash, renewal is possible again when it has passed. */
const LEASE_MS = 90_000;
const WAIT_MS = 35_000;
const BACKOFF_MS = { first: 15_000, longest: 15 * 60_000 };
/** After the vendor refused a token that should still be valid, it is renewed at most this often. */
const REJECTED_MS = 60_000;
/** How long an admin waits for the vendor when disconnecting. The attempt then goes on without them. */
const DISCONNECT_WAIT_MS = 8_000;

/** Vendor headers that vendorRequestProfile() makes anew each time. They say nothing about the account. */
const GENERATED_HEADERS = ["x-request-id"];

const PROBLEMS = {
  disconnected: "Disconnected by an admin.",
  revocation_pending: "Disconnected here. Ending the sign-in at the vendor is still in progress.",
  revocation_confirmed: "Disconnected here, and the vendor confirmed that the sign-in was revoked.",
  revocation_unconfirmed: "Disconnected here, but it is not confirmed that the sign-in was revoked at the vendor. It may still be valid there. End it in the account settings of the vendor.",
  restored: "The database was restored from a backup, which contains no sign-ins.",
  discarded: "The stored sign-in was deleted because the key file was lost.",
  access_ended: "The access has ended, or the vendor refused it, and it cannot be renewed.",
  sign_in_ended: "The vendor has ended this sign-in, for example because it was not used for long or was revoked there.",
  permission_missing: "The sign-in worked, but the required permission was not granted.",
  identity_changed: "The vendor answered for another account, so its answer was not used.",
  application_refused: "The vendor does not accept the registered application. Check its client ID and secret.",
  renewal_invalid: "The vendor's answer to the renewal was not valid, so it was not used and the sign-in was ended.",
  renewal_failed: "The last attempt to renew the access failed. It is repeated when the account is used.",
} as const;
export type ProblemCode = keyof typeof PROBLEMS;

export function isProblemCode(value: unknown): value is ProblemCode {
  return typeof value === "string" && Object.hasOwn(PROBLEMS, value);
}

type Row = Record<string, SQLOutputValue>;

/**
 * What a renewal may have left at the vendor when it stored nothing. "none":
 * the vendor issued nothing. "unknown": its answer did not arrive.
 */
type Leftover = Revocation | "none" | "unknown";

export interface Access {
  token: string;
  /** Changes with every new token. */
  version: number;
  /** Changes only with a new sign-in. Null if it is not known. */
  generation: string | null;
  vendor: VendorAdapter;
  grant: Grant;
}

/** Where a completed sign-in goes. */
export interface SignInResult {
  /** An existing account that was signed in again, or null. */
  accountId: string | null;
  label: string;
  clientId: string;
  redirect: string | null;
}

export interface AccountOptions {
  now?: () => number;
  disconnectWaitMs?: number;
  logger?: OAuthLogger | undefined;
}

/**
 * Accounts that an admin has authorized. Tokens are stored encrypted, bound to
 * their account and vendor, and leave this class only for a request to the
 * addresses that the vendor's adapter fixes.
 *
 * A renewal replaces the refresh token, and the old one can then end the whole
 * sign-in. So only one renewal runs at a time, also with several processes: it
 * takes a lease in the database, and its result is stored only if nothing else
 * has changed the account in the meantime. Nothing falls back to an old token
 * without looking at the database again: the version says whose turn it is.
 */
export class Accounts {
  private readonly db: DatabaseSync;
  private readonly secrets: SecretStore;
  private readonly providers: Providers;
  private readonly oauth: OAuthClient;
  private readonly vendors: ReadonlyMap<string, VendorAdapter>;
  private readonly now: () => number;
  private readonly disconnectWaitMs: number;
  private readonly logger: OAuthLogger;
  /** By account and version, so that nobody waits for the renewal of a replaced sign-in. */
  private readonly renewals = new Map<string, Promise<Access>>();
  /** Renewals that the vendor is answering, with the same keys. */
  private readonly exchanges = new Map<string, Promise<Leftover>>();
  /** Revocations that are being tried after a disconnect, by account. */
  private readonly cleanups = new Map<string, Promise<Revocation>>();
  private readonly failures = new Map<string, { count: number; retryAt: number }>();

  constructor(db: DatabaseSync, secrets: SecretStore, providers: Providers, oauth: OAuthClient, vendors: ReadonlyMap<string, VendorAdapter>, { now = Date.now, disconnectWaitMs = DISCONNECT_WAIT_MS, logger }: AccountOptions = {}) {
    this.db = db;
    this.secrets = secrets;
    this.providers = providers;
    this.oauth = oauth;
    this.vendors = vendors;
    this.now = now;
    this.disconnectWaitMs = disconnectWaitMs;
    this.logger = logger ?? createOAuthLogger();
  }

  list(): Account[] {
    return this.db.prepare("SELECT * FROM accounts ORDER BY label, created_at").all().map((row) => this.view(row));
  }

  get(id: string): Account {
    return this.view(this.row(id));
  }

  rename(id: string, label: unknown): Account {
    const name = parseLabel(label);
    if (this.db.prepare("UPDATE accounts SET label = ?, updated_at = ? WHERE id = ?").run(name, this.now(), id).changes === 0) throw notFound();
    return this.get(id);
  }

  /** What a new sign-in of an existing account has to continue with. */
  registration(id: string, vendor: string): { clientId: string; redirect: string | null; label: string } {
    const row = this.row(id);
    if (row.vendor !== vendor) throw notFound();
    return { clientId: String(row.client_id), redirect: row.callback as string | null, label: String(row.label) };
  }

  /**
   * Stores a completed sign-in in one step. With a missing permission, only
   * the registration is kept, so that the next attempt can continue with it.
   * assertPermitted() runs last, under the write lock: if it throws, nothing is stored.
   */
  store(vendor: VendorAdapter, { accountId, label, clientId, redirect }: SignInResult, tokens: IssuedTokens, assertPermitted: () => void): { account: Account; usable: boolean } {
    const usable = hasScopes(vendor, tokens);
    const result = transaction(this.db, () => {
      const now = this.now();
      const known = accountId !== null ? this.row(accountId)
        : tokens.subject === null ? undefined : this.db.prepare("SELECT * FROM accounts WHERE vendor = ? AND client_id = ? AND subject = ?").get(vendor.info.id, clientId, tokens.subject);
      if (known && known.subject !== null && known.subject !== tokens.subject) {
        this.logger.warn("account.store_rejected", { vendor: vendor.info.id, accountId: String(known.id), reason: "account_mismatch" });
        throw new AppError(409, "account_mismatch", "This is another account than the one that was to be signed in again. Nothing was changed. Add it as a new account instead.");
      }
      if (!known && Number(this.db.prepare("SELECT count(*) AS total FROM accounts").get()?.total) >= ACCOUNT_LIMITS.accounts) {
        this.logger.warn("account.store_rejected", { vendor: vendor.info.id, reason: "too_many_accounts" });
        throw new AppError(409, "too_many_accounts", `At most ${ACCOUNT_LIMITS.accounts} accounts can exist.`);
      }
      const id = known ? String(known.id) : randomUUID();
      const sealed = usable ? this.seal(id, vendor, tokens) : null;
      // Random, because after a restore a counter would give the number of a later sign-in again.
      const generation = randomUUID();
      if (known) {
        this.db
          .prepare("UPDATE accounts SET client_id = ?, callback = ?, subject = ?, identity = ?, status = ?, problem = ?, credential = ?, renewable = ?, expires_at = ?, checked_at = ?, renewing_until = 0, version = version + 1, updated_at = ?, generation = ? WHERE id = ?")
          .run(clientId, redirect, tokens.subject, tokens.identity, usable ? "active" : "authentication_required", usable ? null : "permission_missing", sealed, usable && tokens.refreshToken !== null ? 1 : 0, usable ? tokens.expiresAt : null, now, now, generation, id);
      } else {
        this.db
          .prepare("INSERT INTO accounts (id, vendor, label, client_id, callback, subject, identity, status, problem, credential, renewable, expires_at, checked_at, renewing_until, version, created_at, updated_at, generation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?)")
          .run(id, vendor.info.id, label, clientId, redirect, tokens.subject, tokens.identity, usable ? "active" : "authentication_required", usable ? null : "permission_missing", sealed, usable && tokens.refreshToken !== null ? 1 : 0, usable ? tokens.expiresAt : null, now, now, now, generation);
      }
      const account = this.get(id);
      assertPermitted();
      return { account, usable };
    });
    this.failures.delete(result.account.id);
    this.logger.info("account.stored", {
      vendor: vendor.info.id,
      accountId: result.account.id,
      clientId: maskClientId(clientId),
      usable: result.usable,
      renewable: result.account.renewable,
      reauth: accountId !== null,
      scopeCount: tokens.scopes.length,
    });
    return result;
  }

  /**
   * Fills in the token and address of a provider that uses an account. The
   * address comes from the adapter, never from the database, so that a changed
   * record cannot send a token elsewhere.
   */
  async prepare(target: ProviderTarget): Promise<ProviderTarget> {
    if (!target.account) return target;
    const { token, version, generation, vendor, grant } = await this.access(target.account.id);
    if (!vendor.inference) throw unsupported();
    const { format, route } = vendor.inference;
    const profile = vendorRequestProfile(vendor, grant);
    const config = this.vendorHeaders(vendor.info.id);
    const vendorHeaders = applyVendorHeaderConfig(profile.vendorHeaders ?? {}, config);
    // What an operator has set under such a name is a setting like any other.
    const generated = Object.entries(vendorHeaders).filter(([name]) => GENERATED_HEADERS.includes(name) && !Object.keys(config?.overrides ?? {}).some((set) => set.toLowerCase() === name));
    return {
      id: target.id,
      format,
      baseUrl: parseUpstreamUrl(profile.baseUrl),
      apiKey: token,
      headers: [],
      ...(Object.keys(vendorHeaders).length > 0 ? { vendorHeaders } : {}),
      ...(generated.length > 0 ? { generatedHeaders: Object.fromEntries(generated) } : {}),
      ...(profile.bearerAuth ? { bearerAuth: profile.bearerAuth } : {}),
      account: { id: target.account.id, version, vendor: vendor.info.id, ...(generation === null ? {} : { generation }), ...(grant.meta ? { meta: grant.meta } : {}) },
      route,
    };
  }

  /** The provider refused a token. The next use renews it, unless that was done just now. */
  rejected({ account }: ProviderTarget): void {
    if (account?.version === undefined) return;
    const now = this.now();
    const { changes } = this.db.prepare("UPDATE accounts SET expires_at = ? WHERE id = ? AND version = ? AND status = 'active' AND (checked_at IS NULL OR checked_at < ?)").run(now, account.id, account.version, now - REJECTED_MS);
    if (changes > 0) this.logger.warn("account.token_rejected", { accountId: account.id, version: account.version });
  }

  /** A valid token, renewed before if necessary. */
  async access(id: string): Promise<Access> {
    const row = this.row(id);
    const vendor = this.vendor(row);
    if (this.isFresh(row, vendor)) return this.open(row);
    const access = await this.renewOnce(row, null);
    // Many requests share one renewal, and the account can have changed before this one goes on.
    if (this.current(id, access.version)) return access;
    this.assertActive(this.row(id));
    return this.access(id);
  }

  /** Asks the vendor whether the account still works, by renewing its access. */
  async check(id: string): Promise<Account> {
    const row = this.row(id);
    this.vendor(row);
    this.assertActive(row);
    if (row.renewable !== 1) throw new AppError(409, "account_not_renewable", "This vendor's access cannot be renewed, so it cannot be checked without using it.");
    try {
      await this.renewOnce(row, Number(row.version));
    } catch (error) {
      // The account itself then says what is wrong.
      if (!(error instanceof AppError || error instanceof EgressError)) throw error;
      if (error instanceof AppError && ["account_retry_later", "account_busy", "account_changed"].includes(error.code)) throw error;
    }
    return this.get(id);
  }

  /**
   * Stops the use at once and deletes the tokens. The vendor is then asked to
   * end the sign-in, also for tokens that a running renewal still brings.
   */
  async disconnect(id: string): Promise<Revocation> {
    const ended = transaction(this.db, () => {
      const row = this.row(id);
      if (row.credential === null) return null;
      const vendor = this.vendors.get(String(row.vendor));
      const revocable = vendor?.server.revocation_endpoint !== undefined;
      let known: { vendor: VendorAdapter; app: AppCredentials; grant: Grant } | null = null;
      if (vendor && revocable) {
        try {
          known = { vendor, grant: this.unseal(row, vendor), app: this.credentials(vendor, String(row.client_id)) };
        } catch (error) {
          if (!(error instanceof AppError)) throw error;
        }
      }
      this.end(id, known ? "revocation_pending" : vendor && !revocable ? "disconnected" : "revocation_unconfirmed");
      return { row, known, result: vendor && !revocable ? ("unsupported" as const) : ("unconfirmed" as const) };
    });
    let cleanup = this.cleanups.get(id);
    if (ended) {
      if (!ended.known) {
        this.logger.info("account.disconnected", { vendor: String(ended.row.vendor), accountId: id, result: ended.result });
        this.logger.history("oauth.disconnected", { vendor: String(ended.row.vendor), revocation: ended.result });
        return ended.result;
      }
      const own = this.giveBack(ended.row, ended.known).finally(() => {
        if (this.cleanups.get(id) === own) this.cleanups.delete(id);
      });
      this.cleanups.set(id, (cleanup = own));
    }
    return cleanup ? Promise.race([cleanup, delay(this.disconnectWaitMs, "pending" as const, { ref: false })]) : "nothing";
  }

  /** Revokes what a disconnected account had, and records the result unless somebody has signed in again. Never throws. */
  private async giveBack(row: Row, { vendor, app, grant }: { vendor: VendorAdapter; app: AppCredentials; grant: Grant }): Promise<Revocation> {
    const exchange = this.exchanges.get(grantKey(row));
    // An earlier renewal without an answer, or one of another process, can have replaced the token that is known here.
    // Vendors also confirm the revocation of a token that is of no use any more, so that would prove nothing.
    const isUncertain = row.problem === "renewal_failed" || row.problem === "application_refused" || (!exchange && row.renewing_until !== 0);
    const [known, left] = await Promise.all([this.oauth.revoke(vendor, app, grant), exchange ?? ("none" as const)]);
    const result = isUncertain || left === "unknown" ? "unconfirmed" : left === "none" ? known : combine([known, left]);
    if (result === "confirmed") this.logger.info("account.revocation_finished", { vendor: vendor.info.id, accountId: String(row.id), result });
    else this.logger.warn("account.revocation_finished", { vendor: vendor.info.id, accountId: String(row.id), result, uncertain: isUncertain });
    this.logger.history("oauth.disconnected", { vendor: vendor.info.id, revocation: result });
    try {
      this.db.prepare("UPDATE accounts SET problem = ?, updated_at = ? WHERE id = ? AND version = ? AND problem = 'revocation_pending'").run(result === "confirmed" ? "revocation_confirmed" : "revocation_unconfirmed", this.now(), row.id!, Number(row.version) + 1);
    } catch {
      // The server is stopping, or the database is busy. The account is then shown as not confirmed.
    }
    return result;
  }

  async remove(id: string): Promise<Revocation> {
    const inUse = () => {
      if (this.db.prepare("SELECT 1 FROM provider_accounts WHERE account_id = ?").get(id)) throw new AppError(409, "account_in_use", "A provider uses this account. Delete the provider first.");
    };
    this.row(id);
    inUse();
    const revocation = await this.disconnect(id);
    transaction(this.db, () => {
      inUse();
      this.db.prepare("DELETE FROM accounts WHERE id = ?").run(id);
    });
    this.failures.delete(id);
    // Nobody can look at the account later to see how it ended.
    return revocation === "pending" ? "unconfirmed" : revocation;
  }

  /** Makes the models of an account available. Only an admin gets here. */
  createProvider(id: string, name: unknown): Provider {
    return transaction(this.db, () => {
      const row = this.row(id);
      const vendor = this.vendor(row);
      if (!vendor.inference) throw unsupported();
      this.assertActive(row);
      return this.providers.createForAccount(id, { name, format: vendor.inference.format, baseUrl: vendor.inference.baseUrl });
    });
  }

  /** What the models of an account are asked with, also if no provider uses the account yet. Stores nothing. */
  async discoveryTarget(id: string): Promise<{ target: ProviderTarget; providerId: string | null }> {
    const row = this.row(id);
    const { inference } = this.vendor(row);
    if (!inference) throw unsupported();
    this.assertActive(row);
    const providerId = this.providers.ofAccount(id)[0] ?? null;
    const target = await this.prepare({ id: providerId ?? id, account: { id }, format: inference.format, baseUrl: parseUpstreamUrl(inference.baseUrl), apiKey: null, headers: [] });
    return { target, providerId };
  }

  /**
   * Stores models that the vendor listed for this sign-in, with a new provider
   * if the account has none. The vendor took its time to answer, so everything
   * is judged again under the write lock: assertPermitted() throws if the admin
   * may not or does not want to go on, and the account and its provider have to
   * be the ones that the vendor was asked for. No other provider stands in for
   * one that is gone. One that was disabled meanwhile is used and stays disabled.
   */
  addModels(id: string, version: number | undefined, providerId: string | null, models: readonly string[], assertPermitted: () => void): { provider: Provider; added: number; omitted: number; unserved: number } {
    return transaction(this.db, () => {
      assertPermitted();
      const row = this.row(id);
      const vendor = this.vendor(row);
      this.assertActive(row);
      if (row.version !== version) throw new AppError(409, "account_changed", "The access of this account was renewed or replaced in the meantime. No models were added. Try again.");
      if (!vendor.inference) throw unsupported();
      const bound = this.providers.ofAccount(id);
      if (providerId !== null && !bound.includes(providerId)) throw new AppError(409, "provider_changed", "The provider of this account was deleted in the meantime. No models were added. Try again if the account should have a provider.");
      const target = providerId ?? bound[0] ?? this.providers.createForAccount(id, { name: this.providers.nameForAccount(String(row.label), id), format: vendor.inference.format, baseUrl: vendor.inference.baseUrl }).id;
      const result = this.providers.addAccountModels(target, { id, vendor: vendor.info.id }, models);
      return { provider: this.providers.get(target), ...result };
    });
  }

  /** Reads saved custom header overrides for an OAuth vendor, or null when using pure built-in defaults. */
  vendorHeaders(vendorId: string): VendorHeaderConfig | null {
    const row = this.db.prepare("SELECT headers FROM vendor_headers WHERE vendor = ?").get(vendorId);
    if (!row) return null;
    return parseStoredVendorHeaders(JSON.parse(String(row.headers)), vendorId);
  }

  /** Saves custom header overrides as a diff against built-in defaults, or resets them when reset=true or diff is empty. */
  saveVendorHeaders(vendor: VendorAdapter, input: Record<string, unknown>): VendorHeaderConfig | null {
    if (input.reset === true) {
      this.db.prepare("DELETE FROM vendor_headers WHERE vendor = ?").run(vendor.info.id);
      return null;
    }
    const config = parseVendorHeaderOverrides(vendor.info.id, input.headers, defaultVendorHeaders(vendor.info.id));
    if (Object.keys(config.overrides).length === 0 && config.deleted.length === 0) {
      this.db.prepare("DELETE FROM vendor_headers WHERE vendor = ?").run(vendor.info.id);
      return null;
    }
    this.db
      .prepare("INSERT INTO vendor_headers (vendor, headers, updated_at) VALUES (?, ?, ?) ON CONFLICT (vendor) DO UPDATE SET headers = excluded.headers, updated_at = excluded.updated_at")
      .run(vendor.info.id, JSON.stringify(config), this.now());
    return config;
  }

  /** Adds a single custom model to an account, creating its backing provider automatically if needed. */
  addCustomModel(accountId: string, input: { upstreamModel: unknown; alias?: unknown }): { provider: Provider; model: ModelMapping } {
    return transaction(this.db, () => {
      const row = this.row(accountId);
      const vendor = this.vendor(row);
      if (!vendor.inference) throw unsupported();
      this.assertActive(row);
      const bound = this.providers.ofAccount(accountId);
      const providerId = bound[0] ?? this.providers.createForAccount(accountId, { name: this.providers.nameForAccount(String(row.label), accountId), format: vendor.inference.format, baseUrl: vendor.inference.baseUrl }).id;
      return this.providers.addModelInTx(providerId, input);
    });
  }

  /** For a permanently lost key file. */
  discardSecrets(): number {
    this.db.exec("UPDATE vendor_apps SET secret = NULL");
    const { changes } = this.db.prepare("UPDATE accounts SET status = 'authentication_required', problem = 'discarded', credential = NULL, renewable = 0, expires_at = NULL, renewing_until = 0, version = version + 1, updated_at = ? WHERE credential IS NOT NULL").run(this.now());
    return Number(changes);
  }

  /** Waits for renewals, whose new tokens would be lost otherwise, and for revocations. */
  async close(): Promise<void> {
    await Promise.allSettled([...this.renewals.values(), ...this.cleanups.values()]);
  }

  // --- Registered applications ---

  /** Those of vendors that this release does not have. They can only be deleted. */
  unusedApps(): { vendor: string; clientId: string }[] {
    return this.db.prepare("SELECT vendor, client_id FROM vendor_apps ORDER BY vendor").all().filter(({ vendor }) => !this.vendors.has(String(vendor))).map((row) => ({ vendor: String(row.vendor), clientId: String(row.client_id) }));
  }

  app(vendor: string): { clientId: string; hasSecret: boolean; callback: string } | null {
    const row = this.db.prepare("SELECT * FROM vendor_apps WHERE vendor = ?").get(vendor);
    return row ? { clientId: String(row.client_id), hasSecret: row.secret !== null, callback: String(row.callback) } : null;
  }

  /** An omitted secret is kept as long as the client ID stays the same. */
  saveApp(vendor: VendorAdapter, input: Record<string, unknown>, callback: string): void {
    const allowSave = vendor.client.kind === "registered" || (vendor.client.kind === "public" && vendor.client.allowOverride === true);
    if (!allowSave) throw unsupported();
    const { clientId, clientSecret } = input;
    if (!isClientId(clientId)) throw new AppError(422, "invalid_client_id", "Enter the client ID as shown by the vendor.");
    if (clientSecret !== undefined && (typeof clientSecret !== "string" || !/^[\x21-\x7e]{1,1024}$/.test(clientSecret))) throw new AppError(422, "invalid_client_secret", "Enter the client secret as printable ASCII characters without spaces.");
    if (!isCallback(callback)) throw new Error("The callback address is not valid.");
    transaction(this.db, () => {
      const row = this.db.prepare("SELECT client_id, secret FROM vendor_apps WHERE vendor = ?").get(vendor.info.id);
      const kept = row?.client_id === clientId ? (row.secret as Uint8Array | null) : null;
      const secret = clientSecret === undefined ? kept : this.secrets.seal(clientSecret, appContext(vendor.info.id, clientId, vendor.server.issuer));
      this.db.prepare("INSERT OR REPLACE INTO vendor_apps (vendor, client_id, secret, callback, updated_at) VALUES (?, ?, ?, ?, ?)").run(vendor.info.id, clientId, secret, callback, this.now());
    });
    this.logger.info("app.saved", { vendor: vendor.info.id, clientId: maskClientId(clientId), hasSecret: clientSecret !== undefined });
  }

  removeApp(vendor: string): void {
    if (this.db.prepare("SELECT 1 FROM accounts WHERE vendor = ? AND status = 'active'").get(vendor)) {
      throw new AppError(409, "app_in_use", "Accounts are signed in with this application. Disconnect them first.");
    }
    this.db.prepare("DELETE FROM vendor_apps WHERE vendor = ?").run(vendor);
    this.logger.info("app.removed", { vendor });
  }

  /** What a request to the vendor's token endpoint needs for an account. */
  credentials(vendor: VendorAdapter, clientId: string): AppCredentials {
    if (vendor.client.kind === "issued") return { clientId, secret: null };
    if (vendor.client.kind === "public") {
      if (vendor.client.allowOverride) {
        const row = this.db.prepare("SELECT client_id, secret FROM vendor_apps WHERE vendor = ?").get(vendor.info.id);
        if (row?.client_id === clientId && row.secret !== null) {
          return { clientId, secret: this.secrets.open(row.secret as Uint8Array, appContext(vendor.info.id, clientId, vendor.server.issuer)) };
        }
      }
      return { clientId: vendor.client.clientId, secret: vendor.client.clientSecret ?? null };
    }
    if (!vendor.client.secret) return { clientId, secret: null };
    const row = this.db.prepare("SELECT client_id, secret FROM vendor_apps WHERE vendor = ?").get(vendor.info.id);
    if (row?.client_id !== clientId || row.secret === null) throw new AppError(409, "app_required", "Enter the client ID and secret of the application that is registered at the vendor.");
    return { clientId, secret: this.secrets.open(row.secret as Uint8Array, appContext(vendor.info.id, clientId, vendor.server.issuer)) };
  }

  // --- Renewal ---

  /** Requests of this process share one renewal. */
  private renewOnce(row: Row, seen: number | null): Promise<Access> {
    const key = grantKey(row);
    const running = this.renewals.get(key);
    if (running) return running;
    const renewal = this.renew(String(row.id), seen).finally(() => this.renewals.delete(key));
    this.renewals.set(key, renewal);
    return renewal;
  }

  /**
   * It does not depend on the client whose request started it: if that leaves
   * while the vendor answers, the new refresh token must still be stored.
   * "seen" is the version that has to be replaced even if it looks valid.
   */
  private async renew(id: string, seen: number | null): Promise<Access> {
    for (const end = performance.now() + WAIT_MS; ; await delay(100)) {
      const step = transaction(this.db, (): { ready: Access } | { row: Row } | "wait" => {
        const row = this.row(id);
        this.assertActive(row);
        const vendor = this.vendors.get(String(row.vendor));
        if (this.isFresh(row, vendor) && row.version !== seen) return { ready: this.open(row) };
        if (Number(row.renewing_until) > this.now()) return this.isValid(row) && seen === null ? { ready: this.open(row) } : "wait";
        if (row.renewable !== 1) {
          if (this.isValid(row)) return { ready: this.open(row) };
          return { row };
        }
        const wait = (this.failures.get(id)?.retryAt ?? 0) - this.now();
        if (wait > 0) {
          if (this.isValid(row) && seen === null) return { ready: this.open(row) };
          throw new AppError(503, "account_retry_later", `The access could not be renewed. The next attempt is possible in ${Math.ceil(wait / 1000)} seconds.`);
        }
        this.db.prepare("UPDATE accounts SET renewing_until = ? WHERE id = ?").run(this.now() + LEASE_MS, id);
        return { row };
      });
      if (step === "wait") {
        if (performance.now() > end) throw new AppError(503, "account_busy", "The access is being renewed. Try again shortly.");
        continue;
      }
      if ("ready" in step) return step.ready;
      if (step.row.renewable !== 1) {
        this.fail(step.row, "access_ended");
        throw authenticationRequired();
      }
      return this.exchange(step.row, seen !== null);
    }
  }

  private async exchange(row: Row, forced: boolean): Promise<Access> {
    const id = String(row.id);
    let vendor: VendorAdapter;
    let app: AppCredentials;
    let before: Grant;
    try {
      vendor = this.vendor(row);
      before = this.unseal(row, vendor);
      app = this.credentials(vendor, String(row.client_id));
    } catch (error) {
      const problem = error instanceof AppError && error.code === "app_required" ? "application_refused" : null;
      this.db.prepare("UPDATE accounts SET renewing_until = 0, problem = coalesce(?, problem) WHERE id = ? AND version = ?").run(problem, id, row.version!);
      throw error;
    }
    if (before.meta?.earliestRefreshAt !== undefined && before.meta.earliestRefreshAt > this.now()) {
      const waitSeconds = Math.ceil((before.meta.earliestRefreshAt - this.now()) / 1000);
      this.logger.info("refresh.deferred", { vendor: vendor.info.id, accountId: id, waitSec: waitSeconds });
      this.db.prepare("UPDATE accounts SET renewing_until = 0 WHERE id = ? AND version = ?").run(id, row.version!);
      if (this.isValid(row)) return this.open(row);
      throw new AppError(503, "account_retry_later", `The vendor asks not to refresh this access yet. Try again in ${waitSeconds} seconds.`);
    }
    this.logger.info("refresh.start", { vendor: vendor.info.id, accountId: id, version: Number(row.version), clientId: maskClientId(app.clientId), forced });
    const key = grantKey(row);
    const { promise, resolve } = Promise.withResolvers<Leftover>();
    this.exchanges.set(key, promise);
    let left: Leftover = "unknown";
    try {
      let next: IssuedTokens;
      try {
        next = await this.oauth.refresh(vendor, app, before);
      } catch (error) {
        const failure = toVendorError(error);
        if (failure.revocation !== null) {
          // The vendor has issued new tokens, so the old refresh token can be used up.
          left = failure.revocation;
          this.logger.warn("refresh.failed", { vendor: vendor.info.id, accountId: id, version: Number(row.version), code: failure.code, kind: failure.kind, revocation: failure.revocation, ended: true });
          this.logger.history("oauth.refresh_failed", { vendor: vendor.info.id, code: "renewal_invalid" });
          this.fail(row, "renewal_invalid");
          throw authenticationRequired();
        }
        if (failure.kind === "refused" && failure.code !== "vendor_answer_invalid") left = "none";
        if (failure.kind === "refused" && (failure.code === "invalid_grant" || vendor.endedCodes.includes(failure.code))) {
          this.logger.warn("refresh.failed", { vendor: vendor.info.id, accountId: id, version: Number(row.version), code: failure.code, kind: failure.kind, revocation: failure.revocation, ended: true });
          this.logger.history("oauth.refresh_failed", { vendor: vendor.info.id, code: failure.code });
          this.fail(row, "sign_in_ended");
          throw authenticationRequired();
        }
        return this.postpone(row, vendor.info.id, failure);
      }
      const merged: IssuedTokens = before.meta || next.meta ? { ...next, meta: { ...before.meta, ...next.meta } } : next;
      const problem = merged.subject !== null && row.subject !== null && merged.subject !== row.subject ? "identity_changed" : hasScopes(vendor, merged) ? null : "permission_missing";
      let stored = false;
      try {
        if (problem === null) stored = this.replace(row, vendor, merged);
        else this.fail(row, problem);
      } finally {
        // Nobody will know these tokens: the account was changed or disconnected meanwhile, or they could not be stored.
        if (!stored) left = await this.oauth.revoke(vendor, app, merged);
      }
      if (problem !== null) {
        this.logger.warn("refresh.rejected", { vendor: vendor.info.id, accountId: id, problem, revocation: left });
        this.logger.history("oauth.refresh_failed", { vendor: vendor.info.id, code: problem });
      }
      if (!stored) throw this.superseded(id);
      left = "none";
      this.failures.delete(id);
      this.logger.info("refresh.succeeded", {
        vendor: vendor.info.id,
        accountId: id,
        newVersion: Number(row.version) + 1,
        expiresInSec: Math.round((merged.expiresAt - this.now()) / 1000),
        rotatedRefreshToken: merged.refreshToken !== before.refreshToken,
        hasEarliestRefreshAt: merged.meta?.earliestRefreshAt !== undefined,
      });
      this.logger.history("oauth.refreshed", { vendor: vendor.info.id });
      return { token: merged.accessToken, version: Number(row.version) + 1, generation: row.generation as string | null, vendor, grant: merged };
    } finally {
      resolve(left);
      this.exchanges.delete(key);
    }
  }

  private replace(row: Row, vendor: VendorAdapter, tokens: IssuedTokens): boolean {
    return transaction(this.db, () => {
      const now = this.now();
      const { changes } = this.db
        .prepare("UPDATE accounts SET credential = ?, renewable = ?, expires_at = ?, identity = coalesce(?, identity), problem = NULL, checked_at = ?, renewing_until = 0, version = version + 1, updated_at = ? WHERE id = ? AND version = ? AND status = 'active'")
        .run(this.seal(String(row.id), vendor, tokens), tokens.refreshToken === null ? 0 : 1, tokens.expiresAt, tokens.identity, now, now, row.id!, row.version!);
      return changes === 1;
    });
  }

  /**
   * A failure that says nothing about the sign-in. The tokens stay, and the next
   * attempts are spaced out. The old token is used only if it is still the one
   * of this account: an admin can have disconnected it while the vendor answered.
   */
  private postpone(row: Row, vendorId: string, failure: VendorError): Access {
    const id = String(row.id);
    let loggedCount = 0;
    let loggedRetryInSec = 0;
    let loggedProblem: ProblemCode = "renewal_failed";
    const current = transaction(this.db, () => {
      const current = this.current(id, Number(row.version));
      if (!current) return null;
      const count = (this.failures.get(id)?.count ?? 0) + 1;
      const retryMs = Math.min(BACKOFF_MS.first * 2 ** (count - 1), BACKOFF_MS.longest);
      this.failures.set(id, { count, retryAt: this.now() + retryMs });
      const problem: ProblemCode = failure.code === "invalid_client" || failure.code === "unauthorized_client" ? "application_refused" : "renewal_failed";
      loggedCount = count;
      loggedRetryInSec = Math.round(retryMs / 1000);
      loggedProblem = problem;
      this.db.prepare("UPDATE accounts SET problem = ?, renewing_until = 0, updated_at = ? WHERE id = ?").run(problem, this.now(), id);
      return current;
    });
    if (!current) throw this.superseded(id);
    this.logger.warn("refresh.postponed", { vendor: vendorId, accountId: id, problem: loggedProblem, code: failure.code, kind: failure.kind, failureCount: loggedCount, retryInSec: loggedRetryInSec });
    this.logger.history("oauth.refresh_failed", { vendor: vendorId, code: failure.code });
    if (this.isValid(current)) return this.open(current);
    // A transport failure keeps its meaning, so that a Combo treats it like any other.
    if (failure.kind === "temporary" && failure.code !== "vendor_unavailable" && failure.code !== "vendor_rate_limited") throw new EgressError(failure.code, failure.message);
    throw new AppError(503, "account_renewal_failed", failure.message);
  }

  private fail(row: Row, problem: ProblemCode): void {
    transaction(this.db, () => {
      if (this.db.prepare("SELECT 1 FROM accounts WHERE id = ? AND version = ?").get(row.id!, row.version!)) this.end(String(row.id), problem);
    });
  }

  private end(id: string, problem: ProblemCode): void {
    this.db.prepare("UPDATE accounts SET status = 'authentication_required', problem = ?, credential = NULL, renewable = 0, expires_at = NULL, renewing_until = 0, version = version + 1, updated_at = ? WHERE id = ?").run(problem, this.now(), id);
    this.failures.delete(id);
  }

  // --- Records ---

  private isFresh(row: Row, vendor?: VendorAdapter): boolean {
    const lead = vendor?.refreshLeadMs ?? RENEW_BEFORE_MS;
    if (!(row.status === "active" && row.expires_at !== null && Number(row.expires_at) - this.now() > lead)) return false;
    if (vendor?.maxRefreshAgeMs) {
      try {
        const last = this.unseal(row, vendor).meta?.lastRefreshAt;
        if (typeof last === "number" && this.now() - last >= vendor.maxRefreshAgeMs) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  /** An access without a known end counts as ended. */
  private isValid(row: Row): boolean {
    return row.status === "active" && row.expires_at !== null && Number(row.expires_at) > this.now() + 5_000;
  }

  private assertActive(row: Row): void {
    if (row.status !== "active") throw authenticationRequired();
  }

  private open(row: Row): Access {
    const vendor = this.vendor(row);
    const grant = this.unseal(row, vendor);
    // The column can bring the end forward, never put it off.
    if (grant.expiresAt <= this.now()) throw authenticationRequired();
    return { token: grant.accessToken, version: Number(row.version), generation: row.generation as string | null, vendor, grant };
  }

  private vendor(row: Row): VendorAdapter {
    const vendor = this.vendors.get(String(row.vendor));
    if (!vendor) throw unsupported();
    return vendor;
  }

  /** The tokens together with what was validated about them. */
  private seal(id: string, vendor: VendorAdapter, { accessToken, refreshToken, scopes, expiresAt, meta }: Grant): Uint8Array {
    const payload: Grant = meta ? { accessToken, refreshToken, scopes, expiresAt, meta } : { accessToken, refreshToken, scopes, expiresAt };
    return this.secrets.seal(JSON.stringify(payload), context(id, vendor));
  }

  private unseal(row: Row, vendor: VendorAdapter): Grant {
    if (row.credential === null) throw authenticationRequired();
    const grant = JSON.parse(this.secrets.open(row.credential as Uint8Array, context(String(row.id), vendor))) as Partial<Grant>;
    // A development version stored tokens without their scope and end. Neither is guessed.
    if (!Array.isArray(grant.scopes) || typeof grant.expiresAt !== "number" || !hasScopes(vendor, grant as Grant)) throw authenticationRequired();
    return grant as Grant;
  }

  /** The row, if it is still the same sign-in and may be used. */
  private current(id: string, version: number): Row | undefined {
    return this.db.prepare("SELECT * FROM accounts WHERE id = ? AND version = ? AND status = 'active'").get(id, version);
  }

  /** Why the result of a renewal cannot be used any more. */
  private superseded(id: string): AppError {
    return this.row(id).status === "active" ? new AppError(503, "account_changed", "The account was signed in again in the meantime. Try again.") : authenticationRequired();
  }

  private row(id: string): Row {
    const row = this.db.prepare("SELECT * FROM accounts WHERE id = ?").get(id);
    if (!row) throw notFound();
    return row;
  }

  private view(row: Row): Account {
    const vendor = this.vendors.get(String(row.vendor));
    let code = isProblemCode(row.problem) ? row.problem : null;
    // Whoever was trying has stopped, or is another process.
    if (code === "revocation_pending" && !this.cleanups.has(String(row.id))) code = "revocation_unconfirmed";
    const problem = code && { code, message: PROBLEMS[code] };
    return {
      id: String(row.id),
      vendor: String(row.vendor),
      vendorName: vendor?.info.name ?? String(row.vendor),
      label: String(row.label),
      identity: row.identity as string | null,
      status: vendor ? (row.status as Account["status"]) : "unsupported",
      signedIn: row.credential !== null,
      problem: this.unreadable(row, vendor) ?? problem,
      expiresAt: row.expires_at === null ? null : Number(row.expires_at),
      renewable: row.renewable === 1,
      checkedAt: row.checked_at === null ? null : Number(row.checked_at),
      providers: this.db.prepare("SELECT p.id, p.name FROM provider_accounts a JOIN providers p ON p.id = a.provider_id WHERE a.account_id = ? ORDER BY p.name").all(row.id!).map((provider) => ({ id: String(provider.id), name: String(provider.name) })),
      disabledProviders: this.db.prepare("SELECT p.id FROM provider_accounts a JOIN providers p ON p.id = a.provider_id WHERE a.account_id = ? AND p.enabled = 0 ORDER BY p.name").all(row.id!).map((provider) => String(provider.id)),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  private unreadable(row: Row, vendor: VendorAdapter | undefined): AccountProblem | null {
    if (row.credential === null || !vendor) return null;
    try {
      this.unseal(row, vendor);
      return null;
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      return { code: error.code, message: error.message };
    }
  }
}

function context(id: string, vendor: VendorAdapter): string {
  return `account|${id}|${vendor.info.id}|${vendor.server.issuer}`;
}

function grantKey({ id, version }: Row): string {
  return `${String(id)}|${String(version)}`;
}

function hasScopes({ requiredScopes }: VendorAdapter, { scopes }: Grant): boolean {
  return requiredScopes.every((scope) => scopes.includes(scope));
}

export function parseLabel(value: unknown): string {
  const label = typeof value === "string" ? value.trim() : "";
  if (label.length < 1 || label.length > ACCOUNT_LIMITS.label || /\p{C}/u.test(label)) throw new AppError(422, "invalid_label", `Enter a name of 1 to ${ACCOUNT_LIMITS.label} characters for the account.`);
  return label;
}

export function authenticationRequired(): AppError {
  return new AppError(503, "account_authentication_required", "The account has to be signed in again on the Providers page.");
}

function unsupported(): AppError {
  return new AppError(503, "account_unsupported", "This release cannot use this vendor's accounts for that.");
}

function notFound(): AppError {
  return new AppError(404, "not_found", "Account not found.");
}
