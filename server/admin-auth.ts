import type { DatabaseSync } from "node:sqlite";
import { assertAccessUnchanged, readAccessState, renewAccessRevision } from "./access-state.ts";
import { transaction } from "./database.ts";
import { AppError } from "./errors.ts";
import { canonicalPassword, digest, hashPassword, randomToken, verifyPassword, type CanonicalPassword } from "./secrets.ts";

export const INITIAL_PASSWORD = "123456";
export const SESSION_LIFETIME_MS = 12 * 3_600_000;
const SESSION_IDLE_MS = 2 * 3_600_000;
const SESSION_TOUCH_MS = 60_000;
const MAX_SESSIONS = 20;
const MIN_PASSWORD = 12;
const MAX_PASSWORD = 256;

export interface BootstrapInput {
  initialPassword: string;
  newPassword: string;
}

/** Ties what a request commits to what it was allowed to do. */
export interface Admission {
  /** From readAccessState(), read before anything that the request was judged by. */
  revision: string;
  /** Judges the request again, by the state in which it commits. Throws if it is refused. */
  confirm(): void;
}

export class AdminAuth {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(db: DatabaseSync, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  isInitialized(): boolean {
    return this.passwordHash() !== null;
  }

  /**
   * Sets the first real password. The initial password and its replacement are
   * checked together, so a session that only knows the initial password never
   * exists. The first caller wins, but never one from before a reset. What
   * `alsoStore` writes is stored with the password or not at all.
   */
  async bootstrap(input: BootstrapInput, admission = this.admission(), alsoStore: () => void = () => undefined): Promise<void> {
    this.assertUninitialized();
    if (canonicalPassword(input.initialPassword) !== INITIAL_PASSWORD) throw bootstrapRejected();
    const password = canonicalPassword(input.newPassword);
    assertStrongPassword(password);
    const hash = await hashPassword(password);
    transaction(this.db, () => {
      this.assertUninitialized();
      this.assertAdmitted(admission);
      // Earlier releases stored a one-time token here.
      this.db.exec("DELETE FROM bootstrap_token");
      this.db.prepare("INSERT INTO admin (id, password_hash, updated_at) VALUES (1, ?, ?)").run(hash, this.now());
      alsoStore();
    });
  }

  /**
   * Removes the password and every session, which leads back to the first setup.
   * Requests that are under way end without effect. Nothing else is changed.
   * `check` runs first, in the same transaction.
   */
  reset(check: () => void = () => undefined): void {
    transaction(this.db, () => {
      check();
      this.db.exec("DELETE FROM sessions; DELETE FROM bootstrap_token; DELETE FROM admin;");
      renewAccessRevision(this.db, this.now());
    });
  }

  /** Verifies the password and issues a fresh session, revoking the ones presented. */
  async login(password: string, presented: readonly string[] = [], admission = this.admission()): Promise<{ token: string }> {
    const hash = await this.verifiedHash(canonicalPassword(password));
    return transaction(this.db, () => {
      if (this.passwordHash() !== hash) throw invalidCredentials();
      this.assertAdmitted(admission);
      for (const token of presented) this.logout(token);
      return { token: this.createSession() };
    });
  }

  /** Returns the first presented token that belongs to a live session. */
  findSession(tokens: readonly string[]): string | null {
    const now = this.now();
    for (const token of tokens) {
      const key = digest(token);
      const row = this.db.prepare("SELECT created_at, last_seen_at FROM sessions WHERE digest = ?").get(key);
      if (!row) continue;
      const lastSeen = Number(row.last_seen_at);
      if (now - Number(row.created_at) >= SESSION_LIFETIME_MS || now - lastSeen >= SESSION_IDLE_MS) {
        this.logout(token);
        continue;
      }
      if (now - lastSeen >= SESSION_TOUCH_MS) {
        this.db.prepare("UPDATE sessions SET last_seen_at = ? WHERE digest = ?").run(now, key);
      }
      return token;
    }
    return null;
  }

  logout(token: string): void {
    this.db.prepare("DELETE FROM sessions WHERE digest = ?").run(digest(token));
  }

  /** Replaces the password, revokes every session and returns one new session. */
  async changePassword(session: string, current: string, next: string, admission = this.admission()): Promise<{ token: string }> {
    const currentPassword = canonicalPassword(current);
    const nextPassword = canonicalPassword(next);
    assertStrongPassword(nextPassword);
    if (currentPassword === nextPassword) throw new AppError(422, "weak_password", "The new password must differ from the current one.");
    const verified = await this.verifiedHash(currentPassword);
    const hash = await hashPassword(nextPassword);
    return transaction(this.db, () => {
      if (this.passwordHash() !== verified || this.findSession([session]) === null) throw invalidCredentials();
      this.assertAdmitted(admission);
      this.db.prepare("UPDATE admin SET password_hash = ?, updated_at = ? WHERE id = 1").run(hash, this.now());
      this.db.exec("DELETE FROM sessions");
      return { token: this.createSession() };
    });
  }

  /** For a caller that has nothing else to be judged by. */
  private admission(): Admission {
    return { revision: readAccessState(this.db).revision, confirm: () => undefined };
  }

  private assertAdmitted({ revision, confirm }: Admission): void {
    assertAccessUnchanged(this.db, revision);
    confirm();
  }

  private createSession(): string {
    const token = randomToken();
    const now = this.now();
    this.db.prepare("DELETE FROM sessions WHERE created_at <= ?").run(now - SESSION_LIFETIME_MS);
    this.db
      .prepare("DELETE FROM sessions WHERE digest IN (SELECT digest FROM sessions ORDER BY created_at DESC LIMIT -1 OFFSET ?)")
      .run(MAX_SESSIONS - 1);
    this.db.prepare("INSERT INTO sessions (digest, admin_id, created_at, last_seen_at) VALUES (?, 1, ?, ?)").run(digest(token), now, now);
    return token;
  }

  private passwordHash(): string | null {
    const row = this.db.prepare("SELECT password_hash FROM admin WHERE id = 1").get();
    return row ? String(row.password_hash) : null;
  }

  private async verifiedHash(password: CanonicalPassword): Promise<string> {
    const hash = this.passwordHash();
    if (hash === null) throw new AppError(403, "bootstrap_required", "Set the first admin password before signing in.");
    if (!(await verifyPassword(password, hash))) throw invalidCredentials();
    return hash;
  }

  private assertUninitialized(): void {
    if (this.isInitialized()) throw new AppError(409, "already_initialized", "The admin password is already set.");
  }
}

function assertStrongPassword(password: CanonicalPassword): void {
  // Code points, so an emoji does not count twice.
  const length = [...password].length;
  if (password === INITIAL_PASSWORD || length < MIN_PASSWORD || length > MAX_PASSWORD) {
    throw new AppError(422, "weak_password", `Choose a new password of ${MIN_PASSWORD} to ${MAX_PASSWORD} characters.`);
  }
}

function invalidCredentials(): AppError {
  return new AppError(401, "invalid_credentials", "The password is incorrect or was just changed.");
}

function bootstrapRejected(): AppError {
  return new AppError(403, "bootstrap_rejected", "The first login password is incorrect.");
}
