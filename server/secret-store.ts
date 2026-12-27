import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { AppError } from "./errors.ts";
import type { SecretKeyState } from "../shared/provider-types.ts";

// Sealed value: format (1) | key ID (8) | nonce (12) | tag (16) | ciphertext.
const FORMAT = 1;
const HEADER = 37;
const KEY_PREFIX = "ting-provider-key-v1:";

const PROBLEMS = {
  missing: "The provider key file is missing, but encrypted credentials exist. Put the original file back, or discard the credentials.",
  mismatch: "The provider key file does not belong to the stored credentials. Put the original file back, or discard the credentials.",
  unusable: "The provider key file is damaged, not a regular file, or accessible to other users.",
} as const;

export function isSealed(value: unknown): boolean {
  return value instanceof Uint8Array && value.length > HEADER && value[0] === FORMAT;
}

/**
 * AES-256-GCM with a key kept in its own file. The context is authenticated,
 * so a value works only for the record and origin it was entered for.
 */
export class SecretStore {
  private readonly db: DatabaseSync;
  private readonly keyFile: string;

  constructor(db: DatabaseSync, keyFile: string) {
    this.db = db;
    this.keyFile = keyFile;
  }

  /** The key file is read each time, so putting it back needs no restart. */
  state(): SecretKeyState {
    const key = this.readKey();
    const stored = this.storedKeyIds();
    if (key === "unusable") return key;
    if (stored.length === 0) return key === "missing" ? "unused" : "ready";
    if (key === "missing") return key;
    return stored.every((id) => id === keyId(key)) ? "ready" : "mismatch";
  }

  /** Call inside the transaction that stores the result, so that only one process can create the key. */
  seal(plain: string, context: string): Buffer {
    const state = this.state();
    if (state === "missing" || state === "mismatch" || state === "unusable") {
      throw new AppError(409, `secret_key_${state}`, PROBLEMS[state]);
    }
    if (state === "unused") this.createKey();
    const key = this.readKey();
    if (typeof key === "string") throw new AppError(409, "secret_key_unusable", PROBLEMS.unusable);
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce).setAAD(Buffer.from(context));
    const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return Buffer.concat([Buffer.from([FORMAT]), Buffer.from(keyId(key), "hex"), nonce, cipher.getAuthTag(), body]);
  }

  open(sealed: Uint8Array, context: string): string {
    const value = Buffer.from(sealed);
    const key = this.readKey();
    if (typeof key !== "string" && isSealed(value) && value.toString("hex", 1, 9) === keyId(key)) {
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, value.subarray(9, 21), { authTagLength: 16 });
        decipher.setAAD(Buffer.from(context)).setAuthTag(value.subarray(21, HEADER));
        return decipher.update(value.subarray(HEADER), undefined, "utf8") + decipher.final("utf8");
      } catch {
        // Reported below without cryptographic detail.
      }
    }
    throw new AppError(503, "secret_unavailable", "A stored credential cannot be decrypted. Check the provider key file.");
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

  private readKey(): Buffer | "missing" | "unusable" {
    let file: number;
    try {
      file = openSync(this.keyFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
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
      // A link never replaces a key that appeared in the meantime.
      linkSync(draft, this.keyFile);
    } finally {
      rmSync(draft);
    }
  }
}

function keyId(key: Buffer): string {
  return createHash("sha256").update("ting-provider-key-id").update(key).digest("hex").slice(0, 16);
}
