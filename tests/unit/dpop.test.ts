import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { test } from "node:test";
import { generateDpopKey, isDpopPrivateJwk, randomJti, sha256Base64Url, signDpopProof } from "../../server/accounts/dpop.ts";

test("generates a P-256 DPoP JWK and signs verifiable RFC 9449 ES256 proofs", () => {
  const key = generateDpopKey();
  assert.equal(isDpopPrivateJwk(key), true);
  assert.equal(isDpopPrivateJwk({ kty: "EC", crv: "P-256", x: key.x, y: key.y }), false);

  const code = "synthetic-auth-code";
  const jti = sha256Base64Url(code);
  const iat = Math.floor(Date.now() / 1000);
  const proof = signDpopProof({ key, url: "https://oauth2.googleapis.com/token?foo=bar", jti, iat, nonce: "n-1" });
  const parts = proof.split(".");
  assert.equal(parts.length, 3);

  const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8")) as Record<string, unknown>;
  const claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
  assert.deepEqual(header, { typ: "dpop+jwt", alg: "ES256", jwk: { kty: "EC", crv: "P-256", x: key.x, y: key.y } });
  assert.equal("d" in (header.jwk as object), false);
  assert.deepEqual(claims, { jti, htm: "POST", htu: "https://oauth2.googleapis.com/token", iat, nonce: "n-1" });

  const publicKey = createPublicKey({ key: { kty: key.kty, crv: key.crv, x: key.x, y: key.y }, format: "jwk" });
  const valid = verify("sha256", Buffer.from(`${parts[0]}.${parts[1]}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(parts[2]!, "base64url"));
  assert.equal(valid, true);
  assert.notEqual(randomJti(), randomJti());
});
