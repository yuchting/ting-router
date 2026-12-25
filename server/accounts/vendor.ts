import type { AuthorizationServer } from "oauth4webapi";
import type { FlowKind, QuotaItem, VendorInfo } from "../../shared/account-types.ts";
import type { Protocol } from "../../shared/provider-types.ts";

/**
 * A vendor whose documented account sign-in can be used. This release has none;
 * tests pass synthetic ones to createTingServer(). Every
 * address in it is fixed: nothing that a client, an admin or the vendor's own
 * answer says can send a code or token anywhere else.
 */
export interface VendorAdapter {
  info: VendorInfo;
  /** Label of the button that begins a sign-in. */
  action: string;
  confirmation: string;
  riskNotice: string | null;
  manageUrl: string | null;
  /** Only the listed endpoints are contacted. They are not discovered. */
  server: AuthorizationServer;
  flows: readonly FlowKind[];
  /** What the vendor asks its users to copy, for the paste flow. */
  paste: "url" | "code" | null;
  /**
   * "registered": the admin registers an application at the vendor and enters
   * its ID. "issued": the vendor issues an ID for each account while the user
   * signs in, starting from a public entry name. It has no secret.
   */
  client: { kind: "registered"; secret: boolean } | { kind: "issued"; entry: string; parameters: Readonly<Record<string, string>> };
  /** The vendor accepts only http://127.0.0.1 as the address to return to. */
  loopback: boolean;
  scope: string;
  /** Without all of these the account is of no use. */
  requiredScopes: readonly string[];
  /**
   * Every token answer has to state the granted scope and bring a new refresh
   * token. Without this the standard applies to renewals: a scope that is left
   * out is the one validated before, and a refresh token that is left out stays.
   */
  strictRenewal: boolean;
  /** Sent with the authorization and with every token request. */
  parameters: Readonly<Record<string, string>>;
  /** Name of the authorization parameter that identifies this installation. */
  hostParameter: string | null;
  /** The vendor issues signed ID tokens, which then have to be valid. */
  openid: boolean;
  /** Origins of the page on which a device code is entered. */
  verificationOrigins: readonly string[];
  /** Error codes after which a refresh token is of no use, besides "invalid_grant". */
  endedCodes: readonly string[];
  inference: { format: Protocol; baseUrl: string; route: "chatgpt-plan" | null } | null;
  quota: QuotaSource | null;
}

export interface QuotaSource {
  /** A documented endpoint that reports quantities and does nothing else. */
  url: string;
  /** How long the quantities are good for. */
  freshMs: number;
  /** Takes over what is documented and throws for anything unexpected. */
  parse(body: Record<string, unknown>): QuotaItem[];
}
