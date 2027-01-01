import { hasForbiddenInjectionTag } from "./prompt-pack-frontmatter.ts";

/** Every version is checked whenever a database is opened, so the limits also keep a start short. */
export const PACK_LIMITS = {
  packs: 50,
  versions: 100,
  contentBytes: 32 * 1024,
  descriptionChars: 1024,
  manifestMaxEntries: 64,
  manifestMaxPathLength: 256,
  manifestMaxBytes: 8 * 1024,
} as const;

export type PackDeliveryMode = "inline" | "recallable";
export const DEFAULT_FILES_MANIFEST: readonly string[] = ["SKILL.md"];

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
  description: string | null;
  filesManifest: string[];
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

/** Stricter check for newly written or fetched pack content: also forbids `<skill>` / `</skill>` tags. */
export function isWritablePackText(value: unknown): value is string {
  return isPackText(value) && !hasForbiddenInjectionTag(value);
}

/** Short single-line description stored per prompt pack version. */
export function isPackDescription(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= PACK_LIMITS.descriptionChars &&
    value === value.trim() &&
    value.isWellFormed() &&
    !/\p{Cc}/u.test(value) &&
    !hasForbiddenInjectionTag(value)
  );
}

/** Validates a single read-only relative path entry in `files_manifest`. */
export function isManifestPath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length < 1 || value.length > PACK_LIMITS.manifestMaxPathLength) return false;
  if (value !== value.trim() || !value.isWellFormed()) return false;
  if (/\p{Cc}/u.test(value) || value.includes("\\") || value.includes("<") || value.includes(">")) return false;
  if (value.startsWith("/") || value.endsWith("/") || /^[A-Za-z]:/.test(value)) return false;
  const segments = value.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) return false;
  if (value === "SKILL.md") return true;
  return segments.length >= 2 && (segments[0] === "references" || segments[0] === "assets");
}

/** Validates a parsed `files_manifest` array and returns a copy. */
export function parseFilesManifest(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > PACK_LIMITS.manifestMaxEntries) {
    throw new Error("files_manifest must be a non-empty bounded array.");
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    if (!isManifestPath(entry)) {
      throw new Error("files_manifest contains an invalid path.");
    }
    if (seen.has(entry)) {
      throw new Error("files_manifest contains a duplicate path.");
    }
    seen.add(entry);
    out.push(entry);
  }
  if (!seen.has("SKILL.md")) {
    throw new Error("files_manifest must include SKILL.md.");
  }
  if (new TextEncoder().encode(JSON.stringify(out)).length > PACK_LIMITS.manifestMaxBytes) {
    throw new Error("files_manifest exceeds maximum byte size.");
  }
  return out;
}

/** Parses and validates a JSON-encoded `files_manifest` string. */
export function parseFilesManifestJson(raw: unknown): string[] {
  if (typeof raw !== "string" || new TextEncoder().encode(raw).length > PACK_LIMITS.manifestMaxBytes) {
    throw new Error("files_manifest JSON is invalid or too large.");
  }
  return parseFilesManifest(JSON.parse(raw));
}
