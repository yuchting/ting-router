/** Active and disabled keys share `usable`. Of the revoked keys, only the newest `revoked` stay listed. */
export const KEY_LIMITS = { usable: 1_000, revoked: 200 } as const;

export interface ApiKey {
  id: string;
  name: string;
  hint: string;
  status: "active" | "disabled" | "revoked";
  createdAt: number;
  updatedAt: number;
}

export interface SessionState {
  initialized: boolean;
  authenticated: boolean;
}

export interface PublicUrlState {
  /** Null until the owner configures one. */
  configured: string | null;
  /** The configured URL, or the loopback default. */
  effective: string;
}
