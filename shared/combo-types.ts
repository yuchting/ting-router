import type { Protocol } from "./provider-types.ts";

export const COMBO_LIMITS = { combos: 200, candidates: 16 } as const;
/** Archived profiles count until nothing refers to them any more. */
export const MODIFIER_LIMITS = { profiles: 200, revisions: 500, rules: 32, rulesBytes: 16 * 1024 } as const;
/** Pinned sessions. A new one beyond a limit is refused; existing ones are never dropped to make room. */
export const SESSION_LIMITS = { perKey: 100_000, total: 250_000 } as const;

/**
 * "removed": the model was deselected or its provider deleted. "account_unavailable": this release cannot use the
 * account of its provider. The entry stays until an admin removes it.
 */
export type CandidateState = "available" | "provider_disabled" | "account_unavailable" | "removed";

export interface CandidateView {
  modelId: string;
  /** Null for a removed model. */
  alias: string | null;
  provider: string | null;
  format: Protocol | null;
  state: CandidateState;
}

export interface Combo {
  id: string;
  alias: string;
  enabled: boolean;
  /** Always false. Earlier releases had this option, and their clients expect the field. It has no effect. */
  preferMatchingProtocol: false;
  /** In the order in which they are tried. */
  candidates: CandidateView[];
  profileId: string | null;
  /** Downstream sessions that are pinned for this Combo. */
  sessions: number;
  createdAt: number;
  updatedAt: number;
}

/** A direct public model that a Combo can use. */
export interface SelectableModel {
  id: string;
  alias: string;
  provider: string;
  format: Protocol;
  /** Name of the account that the provider uses, or null if it has an API key or none. */
  account: string | null;
  enabled: boolean;
}

/** One configured rule. "version" is that of the rule type, not of the profile. */
export interface RuleDescriptor {
  type: string;
  version: number;
  options: Record<string, unknown>;
}

export interface RuleInfo {
  type: string;
  version: number;
  description: string;
}

export type ProfileStatus = "active" | "disabled" | "archived";

export interface ModifierRevision {
  revision: number;
  rules: RuleDescriptor[];
  createdAt: number;
}

export interface ModifierProfile {
  id: string;
  name: string;
  status: ProfileStatus;
  /** Enforces built-in MCP tool presence before upstream dispatch when required by the resolved revision. */
  strictMcpCheck: boolean;
  /** The one that new sessions get. */
  current: ModifierRevision;
  createdAt: number;
  updatedAt: number;
}

/** Names of profiles are stored without surrounding spaces. */
export function isProfileName(value: string): boolean {
  return value.length >= 1 && value.length <= 80 && value === value.trim() && !/\p{Cc}/u.test(value);
}
