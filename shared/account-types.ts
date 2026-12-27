import type { DiscoveryResult, Provider } from "./provider-types.ts";

/**
 * How an admin can authorize an account:
 *
 * - callback: the browser returns to this server.
 * - paste: the vendor documents that its final address, or its one-time code, is copied into the application.
 * - device: the vendor shows a page where a short code is entered.
 */
export const FLOW_KINDS = ["callback", "paste", "device"] as const;
export type FlowKind = (typeof FLOW_KINDS)[number];

/** Exact text for a provider whose session is used without the vendor's license. No provider of this release is one. */
export const UNLICENSED_NOTICE =
  "Risk Notice: This provider uses a subscription/OAuth session not officially licensed for proxy/router use. Account may be restricted or banned. Use at your own risk.";

export const ACCOUNT_LIMITS = { accounts: 50, label: 80, pasted: 4_096 } as const;

/**
 * Each area is judged on its own: that a vendor offers a sign-in says nothing
 * about inference. "documented" exists at the vendor, but not in ting-router.
 */
export type CapabilityState = "supported" | "documented" | "unavailable";

export interface Capability {
  area: "Authorization" | "Inference" | "Network route" | "Renewal and revocation" | "Quota";
  state: CapabilityState;
  detail: string;
}

/** What is known about a vendor, whether or not it can be used. */
export interface VendorInfo {
  id: string;
  name: string;
  summary: string;
  capabilities: Capability[];
  /** The supported way to use this vendor's models without an account sign-in. */
  alternative: string;
  sources: { label: string; url: string }[];
}

export interface AppRegistration {
  clientId: string;
  hasSecret: boolean;
  /** The callback address that was shown when the registration was entered. */
  callback: string;
  /** False after the public address changed: the vendor then refuses the sign-in until its registration is changed too. */
  callbackCurrent: boolean;
}

export interface VendorHeaderEntry {
  name: string;
  value: string;
}

/** The part of a vendor that can be used in this release. */
export interface VendorSignIn {
  flows: FlowKind[];
  action: string;
  /** The admin confirms it for each sign-in. */
  confirmation: string;
  /** Only for sessions that the vendor does not license for this use. */
  riskNotice: string | null;
  /** Whether the admin first registers an application at the vendor. */
  needsApp: boolean;
  needsAppSecret: boolean;
  /** True when the vendor ships built-in client credentials and custom registration is optional. */
  appOptional?: boolean;
  app: AppRegistration | null;
  /** Where the browser returns to, for the address that the console is opened with. */
  callback: string;
  /** Why the browser cannot return to that address, or null. */
  callbackProblem: string | null;
  /** Whether models of an account can be served. */
  inference: boolean;
  revocable: boolean;
  /** The vendor's own page for usage and access. */
  manageUrl: string | null;
  defaultHeaders: VendorHeaderEntry[];
  customHeaders: VendorHeaderEntry[];
  hasCustomHeaders: boolean;
}

export interface Vendor extends VendorInfo {
  signIn: VendorSignIn | null;
}

/**
 * What is known about ending a sign-in at the vendor. Using it here has stopped in every case.
 *
 * - confirmed: the vendor confirmed it for everything that it may have issued.
 * - pending: still being tried.
 * - unconfirmed: it failed, or a token that is not known here may have been issued.
 * - unsupported: the vendor documents no way.
 * - nothing: there was no sign-in.
 */
export type Revocation = "confirmed" | "pending" | "unconfirmed" | "unsupported" | "nothing";

/** "unsupported": this release has no adapter for the vendor, so the account is never used. */
export type AccountStatus = "active" | "authentication_required" | "unsupported";

export interface AccountProblem {
  code: string;
  message: string;
}

export interface Account {
  id: string;
  vendor: string;
  vendorName: string;
  label: string;
  /** The name that the vendor reports for the account, usually an email address. */
  identity: string | null;
  status: AccountStatus;
  /** Whether a credential is stored, also one that this release cannot use. */
  signedIn: boolean;
  problem: AccountProblem | null;
  /** End of the current access. It is renewed before that if the vendor allows it. */
  expiresAt: number | null;
  renewable: boolean;
  /** When the vendor last confirmed the account. */
  checkedAt: number | null;
  providers: { id: string; name: string }[];
  /** The IDs of those among them that an admin has disabled. */
  disabledProviders: string[];
  createdAt: number;
  updatedAt: number;
}

/** What a refresh of the models of one account has done. It only ever adds mappings. */
export interface RefreshResult {
  /** As for a discovery. "partial" also when not everything could be added. */
  outcome: DiscoveryResult["outcome"];
  /** The names come from this release, not from the vendor. */
  builtIn: boolean;
  found: number;
  added: number;
  /** Models among those found that are stored, but only with a disabled provider of the account. They are not served. */
  unserved: number;
  message: string | null;
  /** The provider that new models are stored with, or null if nothing was found. */
  provider: Provider | null;
}

/** Tells the accounts of one vendor apart in public names and in the console. It never changes, unlike a label, and is no secret. */
export function accountTag(accountId: string): string {
  return accountId.slice(0, 8);
}

export type AuthorizationState = "waiting" | "exchanging" | "completed" | "failed" | "canceled" | "expired";

/** A sign-in in progress. It contains no code, verifier or token. */
export interface Authorization {
  id: string;
  vendor: string;
  flow: FlowKind;
  state: AuthorizationState;
  /** The vendor's page. */
  url: string;
  /** For the device flow: the code to enter on that page. */
  userCode: string | null;
  /** For the paste flow: whether a full address or a code is expected. */
  paste: "url" | "code" | null;
  /** For the paste flow with paste="url": whether a raw one-time code (or code#state) is also accepted. */
  pasteAcceptsCode?: boolean;
  /** For the paste flow: the localhost redirect URI the browser will land on after approval. */
  redirectHint?: string | null;
  expiresAt: number;
  message: string | null;
  accountId: string | null;
  /** Set when the vendor issued access that was not kept. */
  revocation: Revocation | null;
}

/**
 * - unsupported: unknown, because the vendor or this release offers no way to read it.
 * - never: supported, but not read yet.
 * - stale: older than the vendor's numbers are good for, or the last attempt failed.
 * - expired: every reported period has ended.
 */
export type QuotaState = "unsupported" | "never" | "current" | "stale" | "expired" | "rate_limited" | "authentication_required" | "failed";

/** Quantities exactly as the vendor reports them. What it leaves out is null and never calculated. */
export interface QuotaItem {
  name: string;
  window: string | null;
  /** A unit such as "requests", or a currency code such as "USD". */
  unit: string | null;
  limit: string | null;
  used: string | null;
  remaining: string | null;
  resetsAt: number | null;
}

export interface QuotaReport {
  account: Pick<Account, "id" | "label" | "identity" | "vendor" | "vendorName">;
  state: QuotaState;
  message: string | null;
  items: QuotaItem[];
  /** When the shown quantities were read. */
  readAt: number | null;
  /** Earliest time of the next reading. */
  nextAt: number | null;
  manageUrl: string | null;
}
