import { createHash, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { AppError } from "./errors.ts";

/** 256 random bits. Such tokens need no slow hash; a SHA-256 digest is stored. */
export function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

export function digest(secret: string): Buffer {
  return createHash("sha256").update(secret).digest();
}

export function sameDigest(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

// scrypt at N=2^17, r=8, p=1 uses 128 MiB per call, so calls are serialized
// and the waiting line is short.
const COST: ScryptOptions = { N: 2 ** 17, r: 8, p: 1, maxmem: 192 * 1024 * 1024 };
const FORMAT = "scrypt-n17-r8-p1";
const MAX_WAITING = 8;
let waiting = 0;
let tail: Promise<unknown> = Promise.resolve();

declare const canonical: unique symbol;
/** The one representation used to validate, compare and hash passwords. */
export type CanonicalPassword = string & { readonly [canonical]: true };

/** NFKC, so one password typed on different keyboards matches. Lone surrogates would all hash alike, so they are replaced first. */
export function canonicalPassword(input: string): CanonicalPassword {
  return input.toWellFormed().normalize("NFKC") as CanonicalPassword;
}

function derive(password: CanonicalPassword, salt: Buffer): Promise<Buffer> {
  if (waiting >= MAX_WAITING) throw new AppError(429, "busy", "Too many password checks in progress. Try again shortly.");
  waiting += 1;
  const run = tail.then(
    () =>
      new Promise<Buffer>((resolve, reject) => {
        scrypt(password, salt, 32, COST, (error, key) => (error ? reject(error) : resolve(key)));
      }),
  );
  tail = run.catch(() => undefined).finally(() => (waiting -= 1));
  return run;
}

export async function hashPassword(password: CanonicalPassword): Promise<string> {
  const salt = randomBytes(16);
  return [FORMAT, salt.toString("base64url"), (await derive(password, salt)).toString("base64url")].join("$");
}

export function isPasswordHash(stored: string): boolean {
  const [format, salt, key, ...rest] = stored.split("$");
  return format === FORMAT && rest.length === 0 && /^[\w-]{22}$/.test(salt ?? "") && /^[\w-]{43}$/.test(key ?? "");
}

export async function verifyPassword(password: CanonicalPassword, stored: string): Promise<boolean> {
  const [format, salt, key] = stored.split("$");
  if (format !== FORMAT || !salt || !key) throw new Error("Unsupported password hash format.");
  return sameDigest(await derive(password, Buffer.from(salt, "base64url")), Buffer.from(key, "base64url"));
}
