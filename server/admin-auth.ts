import type { DatabaseSync } from "node:sqlite";
import { transaction } from "./database.ts";
import { AppError } from "./errors.ts";
import { canonicalPassword, digest, hashPassword, randomToken, sameDigest, verifyPassword, type CanonicalPassword } from "./secrets.ts";

export const INITIAL_PASSWORD = "123456";
export const SESSION_LIFETIME_MS = 12 * 3_600_000;
const SESSION_IDLE_MS = 2 * 3_600_000;
const SESSION_TOUCH_MS = 60_000;
const MAX_SESSIONS = 20;
const BOOTSTRAP_LIFETIME_MS = 30 * 60_000;
const MIN_PASSWORD = 12;
const MAX_PASSWORD = 256;

export interface BootstrapInput {
  token: string;
  initialPassword: string;
  newPassword: string;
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

  /** Returns a new one-time token and invalidates any earlier one. */
  issueBootstrapToken(): string {
    const token = randomToken();
    transaction(this.db, () => {
      this.assertUninitialized();
      this.db
        .prepare("INSERT OR REPLACE INTO bootstrap_token (id, digest, expires_at) VALUES (1, ?, ?)")
        .run(digest(token), this.now() + BOOTSTRAP_LIFETIME_MS);
    });
    return token;
  }

  /**
   * Sets the first real password. The token, the initial password and the
   * replacement are checked together, so a session that only knows the initial
   * password never exists.
   */
  async bootstrap(input: BootstrapInput): Promise<void> {
    this.assertUninitialized();
    this.assertBootstrapToken(input.token);
    if (!sameDigest(digest(canonicalPassword(input.initialPassword)), digest(INITIAL_PASSWORD))) throw bootstrapRejected();
    const password = canonicalPassword(input.newPassword);
    assertStrongPassword(password);
    const hash = await hashPassword(password);
    transaction(this.db, () => {
      this.assertUninitialized();
      this.assertBootstrapToken(input.token);
      this.db.exec("DELETE FROM bootstrap_token");
      this.db.prepare("INSERT INTO admin (id, password_hash, updated_at) VALUES (1, ?, ?)").run(hash, this.now());
    });
  }

  /** Verifies the password and issues a fresh session, revoking the ones presented. */
  async login(password: string, presented: readonly string[] = []): Promise<{ token: string }> {
    const hash = await this.verifiedHash(canonicalPassword(password));
    return transaction(this.db, () => {
      if (this.passwordHash() !== hash) throw invalidCredentials();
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
  async changePassword(session: string, current: string, next: string): Promise<{ token: string }> {
    const currentPassword = canonicalPassword(current);
    const nextPassword = canonicalPassword(next);
    assertStrongPassword(nextPassword);
    if (currentPassword === nextPassword) throw new AppError(422, "weak_password", "The new password must differ from the current one.");
    const verified = await this.verifiedHash(currentPassword);
    const hash = await hashPassword(nextPassword);
    return transaction(this.db, () => {
      if (this.passwordHash() !== verified || this.findSession([session]) === null) throw invalidCredentials();
      this.db.prepare("UPDATE admin SET password_hash = ?, updated_at = ? WHERE id = 1").run(hash, this.now());
      this.db.exec("DELETE FROM sessions");
      return { token: this.createSession() };
    });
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

  private assertBootstrapToken(token: string): void {
    const row = this.db.prepare("SELECT digest, expires_at FROM bootstrap_token WHERE id = 1").get();
    if (!row || Number(row.expires_at) <= this.now() || !sameDigest(digest(token), row.digest as Uint8Array)) {
      throw bootstrapRejected();
    }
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
  return new AppError(403, "bootstrap_rejected", "The bootstrap token or initial password is incorrect or expired.");
}
