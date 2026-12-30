/** Every version is checked whenever a database is opened, so the limits also keep a start short. */
export const PACK_LIMITS = { packs: 50, versions: 100, contentBytes: 32 * 1024 } as const;

export interface PromptPack {
  id: string;
  /** Names the pack in rules, and its text in the request. It never changes. */
  slug: string;
  name: string;
  /** "preset": comes from an approved public repository, and only from there. */
  sourceKind: "preset" | "custom";
  sourceUrl: string | null;
  /** The file in the repository. */
  sourcePath: string | null;
  /** What a rule gets that is saved without a version. Rules that were saved before keep theirs. */
  activeVersion: number;
  createdAt: number;
  updatedAt: number;
}

/** A version never changes. */
export interface PromptPackVersion {
  version: number;
  /** The commit or tag that was asked for. Null for a custom pack. */
  upstreamRef: string | null;
  sha256: string;
  bytes: number;
  createdAt: number;
}

export function isPackSlug(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(value);
}

/** Plain text of limited size that cannot end the element around it. Nothing is repaired: what is stored is what was sent. */
export function isPackText(value: unknown): value is string {
  return (
    typeof value === "string" && value.trim() !== "" && value.length <= PACK_LIMITS.contentBytes && value.isWellFormed() && new TextEncoder().encode(value).length <= PACK_LIMITS.contentBytes &&
    !/[^\P{Cc}\n\t]/u.test(value) && !value.startsWith("\ufeff") && !/<\/?ting-router-/i.test(value)
  );
}
