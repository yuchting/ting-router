import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";

/** RFC 9449 ECDSA P-256 private key stored in JWK form. */
export interface DpopPrivateJwk {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
  d: string;
}

function b64url(value: string | object): string {
  return Buffer.from(typeof value === "string" ? value : JSON.stringify(value), "utf8").toString("base64url");
}

export function isDpopPrivateJwk(value: unknown): value is DpopPrivateJwk {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.kty === "EC" &&
    candidate.crv === "P-256" &&
    typeof candidate.x === "string" &&
    candidate.x.length > 0 &&
    typeof candidate.y === "string" &&
    candidate.y.length > 0 &&
    typeof candidate.d === "string" &&
    candidate.d.length > 0
  );
}

/** Generates a fresh P-256 keypair keeping only the JWK members needed for ES256 DPoP proofs. */
export function generateDpopKey(): DpopPrivateJwk {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const exported = privateKey.export({ format: "jwk" });
  const jwk = {
    kty: exported.kty,
    crv: exported.crv,
    x: exported.x,
    y: exported.y,
    d: exported.d,
  };
  if (!isDpopPrivateJwk(jwk)) throw new Error("Failed to generate a P-256 DPoP key.");
  return jwk;
}

export function sha256Base64Url(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("base64url");
}

export function randomJti(): string {
  return randomBytes(24).toString("base64url");
}

export interface DpopProofInput {
  key: DpopPrivateJwk;
  url: string;
  jti: string;
  iat: number;
  nonce?: string | undefined;
}

/**
 * Signs an RFC 9449 ES256 DPoP proof JWT for a POST request.
 * The protected header carries only the public JWK members (never d/ext/key_ops),
 * and the signature uses raw IEEE P1363 R||S encoding as required by JOSE.
 */
export function signDpopProof({ key, url, jti, iat, nonce }: DpopProofInput): string {
  const target = new URL(url);
  const header = {
    typ: "dpop+jwt",
    alg: "ES256",
    jwk: { kty: key.kty, crv: key.crv, x: key.x, y: key.y },
  };
  const claims = {
    jti,
    htm: "POST",
    htu: `${target.origin}${target.pathname}`,
    iat,
    ...(nonce ? { nonce } : {}),
  };
  const signingInput = `${b64url(header)}.${b64url(claims)}`;
  const privateKey = createPrivateKey({ key: { kty: key.kty, crv: key.crv, x: key.x, y: key.y, d: key.d }, format: "jwk" });
  const signature = sign("sha256", Buffer.from(signingInput, "utf8"), { key: privateKey, dsaEncoding: "ieee-p1363" });
  return `${signingInput}.${signature.toString("base64url")}`;
}
