import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { AppError } from "./errors.ts";
import type { SecretKeyState } from "../shared/provider-types.ts";

// Sealed value: format (1) | key ID (8) | nonce (12) | tag (16) | ciphertext.
const FORMAT = 1;
const HEADER = 37;
/** What sealing adds to the size of a value. */
export const SEAL_BYTES = HEADER;
const KEY_PREFIX = "ting-provider-key-v1:";

const PROBLEMS = {
  missing: "The provider key file is missing, but encrypted credentials exist. Put the original file back, or discard the credentials.",
  mismatch: "The provider key file does not belong to the stored credentials. Put the original file back, or discard the credentials.",
  unusable: "The provider key file is damaged, not a regular file, or accessible to other users.",
} as const;
const NEEDED_ELSEWHERE = "The provider key file is missing, but the context store holds, or may hold, entries encrypted with it. Put the original file back, or delete the entries with: purge-context --all --accept-context-loss";

export function isSealed(value: unknown): boolean {
  return value instanceof Uint8Array && value.length > HEADER && value[0] === FORMAT;
}

/** Whether the key file fits values that were all sealed with one key. Null means that there are none. Changes nothing. */
export function keyStateFor(keyFile: string, sealedWith: string | null): SecretKeyState {
  const key = readKey(keyFile);
  if (key === "unusable") return key;
  if (key === "missing") return sealedWith === null ? "unused" : key;
  return sealedWith === null || sealedWith === keyId(key) ? "ready" : "mismatch";
}

/**
 * AES-256-GCM with a key kept in its own file. The context is authenticated,
 * so a value works only for the record and origin it was entered for.
 */
export class SecretStore {
  private readonly db: DatabaseSync;
  private readonly keyFile: string;
  private readonly isNeededElsewhere: () => boolean;

  /** "isNeededElsewhere" says whether anything outside this database was sealed with the key. It is asked only before a new key is created. */
  constructor(db: DatabaseSync, keyFile: string, isNeededElsewhere: () => boolean = () => false) {
    this.db = db;
    this.keyFile = keyFile;
    this.isNeededElsewhere = isNeededElsewhere;
  }

  /** The key file is read each time, so putting it back needs no restart. */
  state(): SecretKeyState {
    // In this order, a key that another process creates in between is not taken for a lost one.
    const stored = this.storedKeyIds();
    const key = readKey(this.keyFile);
    if (key === "unusable") return key;
    if (stored.length === 0) return key === "missing" ? "unused" : "ready";
    if (key === "missing") return key;
    return stored.every((id) => id === keyId(key)) ? "ready" : "mismatch";
  }

  /** Call inside the transaction that stores the result. Whoever creates the key first decides it, also for other databases. */
  seal(plain: string | Uint8Array, context: string): Buffer {
    const state = this.state();
    if (state === "missing" || state === "mismatch" || state === "unusable") {
      throw new AppError(409, `secret_key_${state}`, PROBLEMS[state]);
    }
    if (state === "unused") {
      // A key always exists before what is sealed with it, so if there is still none, it was lost.
      if (this.mayBeNeededElsewhere() && readKey(this.keyFile) === "missing") throw new AppError(409, "secret_key_missing", NEEDED_ELSEWHERE);
      this.createKey();
    }
    const key = readKey(this.keyFile);
    if (typeof key === "string") throw new AppError(409, "secret_key_unusable", PROBLEMS.unusable);
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce).setAAD(Buffer.from(context));
    const body = Buffer.concat([typeof plain === "string" ? cipher.update(plain, "utf8") : cipher.update(plain), cipher.final()]);
    return Buffer.concat([Buffer.from([FORMAT]), Buffer.from(keyId(key), "hex"), nonce, cipher.getAuthTag(), body]);
  }

  open(sealed: Uint8Array, context: string): string {
    return this.openBytes(sealed, context).toString("utf8");
  }

  openBytes(sealed: Uint8Array, context: string): Buffer {
    return this.opener()(sealed, context);
  }

  /** openBytes() for many values at once. The key file is read only here, so use the result at once and do not keep it. */
  opener(): (sealed: Uint8Array, context: string) => Buffer {
    const key = readKey(this.keyFile);
    const id = typeof key === "string" ? null : keyId(key);
    return (sealed, context) => {
      const value = Buffer.from(sealed);
      if (typeof key !== "string" && isSealed(value) && value.toString("hex", 1, 9) === id) {
        try {
          const decipher = createDecipheriv("aes-256-gcm", key, value.subarray(9, 21), { authTagLength: 16 });
          decipher.setAAD(Buffer.from(context)).setAuthTag(value.subarray(21, HEADER));
          return Buffer.concat([decipher.update(value.subarray(HEADER)), decipher.final()]);
        } catch {
          // Reported below without cryptographic detail.
        }
      }
      throw new AppError(503, "secret_unavailable", "A stored credential cannot be decrypted. Check the provider key file.");
    };
  }

  /** True only when no key file exists and nothing in this database or elsewhere requires an earlier key. */
  canCreateKey(): boolean {
    return this.state() === "unused" && !(this.mayBeNeededElsewhere() && readKey(this.keyFile) === "missing");
  }

  /**
   * A key for another purpose than sealing, from which the stored one cannot be
   * found out. Null if the key file is missing or unusable: none is created
   * unless `createIfUnused` is true, and even then only under the same
   * fail-closed rules as `seal()` (never replacing a lost key while credentials
   * or context ciphertext exist).
   */
  deriveKey(purpose: string, options?: { createIfUnused?: boolean }): Buffer | null {
    if (options?.createIfUnused) {
      const state = this.state();
      if (state === "missing" || state === "mismatch" || state === "unusable") return null;
      if (state === "unused") {
        if (this.mayBeNeededElsewhere() && readKey(this.keyFile) === "missing") return null;
        this.createKey();
      }
    }
    const key = readKey(this.keyFile);
    return typeof key === "string" ? null : Buffer.from(hkdfSync("sha256", key, "", `ting-router ${purpose}`, 32));
  }

  /** What cannot be asked may need the key. */
  private mayBeNeededElsewhere(): boolean {
    try {
      return this.isNeededElsewhere();
    } catch {
      return true;
    }
  }

  /** Damaged values belong to no key. They must not block the others. */
  private storedKeyIds(): string[] {
    return this.db
      .prepare(
        `SELECT DISTINCT lower(hex(substr(value, 2, 8))) AS id FROM (
          SELECT secret AS value FROM providers UNION ALL SELECT secret FROM provider_connections UNION ALL SELECT headers FROM providers UNION ALL SELECT credential FROM egress
          UNION ALL SELECT credential FROM accounts UNION ALL SELECT secret FROM vendor_apps
        ) WHERE length(value) > ${HEADER} AND substr(value, 1, 1) = x'01'`,
      )
      .all()
      .map((row) => String(row.id));
  }

  private createKey(): void {
    mkdirSync(dirname(this.keyFile), { recursive: true, mode: 0o700 });
    const draft = `${this.keyFile}.${randomBytes(6).toString("hex")}.tmp`;
    const file = openSync(draft, "wx", 0o600);
    try {
      writeSync(file, `${KEY_PREFIX}${randomBytes(32).toString("base64url")}\n`);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    try {
      // A link never replaces a key that appeared in the meantime, which is then the one to use.
      linkSync(draft, this.keyFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      rmSync(draft);
    }
  }
}

function readKey(keyFile: string): Buffer | "missing" | "unusable" {
  let file: number;
  try {
    file = openSync(keyFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unusable";
  }
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.() || stat.size > 256) return "unusable";
    const text = readFileSync(file, "utf8").trim();
    const key = Buffer.from(text.slice(KEY_PREFIX.length), "base64url");
    return text.startsWith(KEY_PREFIX) && key.length === 32 ? key : "unusable";
  } finally {
    closeSync(file);
  }
}

function keyId(key: Buffer): string {
  return createHash("sha256").update("ting-provider-key-id").update(key).digest("hex").slice(0, 16);
}
