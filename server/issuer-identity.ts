import { createHmac } from "node:crypto";
import type { PreparedCall } from "./provider-client.ts";
import type { SecretStore } from "./secret-store.ts";
import { requestTarget } from "./upstream-url.ts";

/** Who answers a request: the exact address, and the credential with which it is asked. For this server only, never for logs or answers. */
export interface IssuerIdentity {
  endpointUrl: string;
  /** A keyed hash, as hex. It changes whenever another account or tenant could answer, and sometimes when none does. */
  credentialFingerprint: string;
}

/**
 * The identity of whoever would answer this call, or null if it cannot be
 * known. Whoever compares two of them must take null for a difference.
 *
 * It is made from the prepared call, so from the very headers that are sent.
 * All of them count, whoever has set them, because an operator or a client can
 * choose an account or a tenant with any of them. Of two kinds only the name
 * counts, and only their origin decides that: the access token of an account,
 * which is replaced all the time, so that the sign-in it comes from counts
 * instead, and what this server has made for one request alone. Two connections
 * of a provider are never the same, also if they have the same key or none.
 */
export function issuerIdentity(secrets: SecretStore, { target: { id, account, connectionId }, request, headers }: PreparedCall, options?: { createIfUnused?: boolean }): IssuerIdentity | null {
  if (account && (account.vendor === undefined || account.generation === undefined)) return null;
  const key = secrets.deriveKey("issuer-identity-v1", options);
  if (key === null) return null;
  const { origin, path } = requestTarget(request.url);
  const url = origin + path;
  const owner = account ? ["account", account.id, account.vendor, account.generation] : ["connection", connectionId ?? null];
  const sent = headers
    .map(({ name, value, origin: from }) => [name, from === "generated" || (from === "credential" && account) ? null : value] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  // As JSON, no two different identities have the same text.
  return { endpointUrl: url, credentialFingerprint: createHmac("sha256", key).update(JSON.stringify([id, url, owner, sent])).digest("hex") };
}
