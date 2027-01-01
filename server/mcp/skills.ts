import type { DatabaseSync } from "node:sqlite";
import { readDescriptors } from "../modifier-rules.ts";
import { packReference } from "../prompt-pack-rule.ts";
import type { PackSource } from "../rule-contract.ts";
import { isManifestPath, isPackSlug } from "../../shared/prompt-pack-types.ts";

export type SkillReadResult =
  | { ok: true; skill: string; version: number; path: string; sha256: string; content: string }
  | { ok: false; error: "not_found" | "invalid_path" | "invalid_arguments"; message: string };

const NOT_FOUND: SkillReadResult = { ok: false, error: "not_found", message: "Skill or file not found." };
const INVALID_PATH: SkillReadResult = { ok: false, error: "invalid_path", message: "Invalid skill file path." };

/**
 * Authorizes and reads an immutable recallable skill snapshot for `keyId`.
 *
 * Authorization rule (no per-key Combo restrictions exist in this codebase):
 * - `(skill, version)` is readable by `keyId` if it is `recallable` in the current
 *   revision of an `active` profile attached to any enabled Combo, OR in a revision
 *   pinned by an active `session_bindings` row of THAT `keyId` on an enabled Combo.
 * - Inline-only skills are never readable.
 * - When `version` is omitted, deterministically selects the highest authorized
 *   version number for `keyId`.
 * - Nonexistent, inline-only, unauthorized, cross-key pinned, and unstored auxiliary
 *   manifest files all return the exact same `not_found` response.
 * - Never reads the filesystem for auxiliary files (only `"SKILL.md"` has stored text).
 */
export function readAuthorizedSkill(
  db: DatabaseSync,
  packs: PackSource,
  keyId: string,
  args: Record<string, unknown>,
  reserve: (bytes: number) => boolean,
): SkillReadResult {
  const { skill, version, path = "SKILL.md", ...rest } = args;
  if (Object.keys(rest).length > 0) {
    return { ok: false, error: "invalid_arguments", message: "Unexpected argument for ting_router_read_skill." };
  }
  if (typeof path !== "string" || !isManifestPath(path)) return INVALID_PATH;
  if (typeof skill !== "string") {
    return { ok: false, error: "invalid_arguments", message: '"skill" must be a string.' };
  }
  if (version !== undefined && (!Number.isSafeInteger(version) || Number(version) < 1)) {
    return { ok: false, error: "invalid_arguments", message: '"version" must be a positive integer.' };
  }
  // Syntax-valid non-slug names are indistinguishable from nonexistent skills.
  if (!isPackSlug(skill)) return NOT_FOUND;

  const authorized = authorizedRecallableVersions(db, keyId, skill);
  const selectedVersion = version === undefined
    ? (authorized.size === 0 ? null : Math.max(...authorized.keys()))
    : (authorized.has(Number(version)) ? Number(version) : null);
  if (selectedVersion === null) return NOT_FOUND;

  // Auxiliary files are never read from the filesystem; only stored SKILL.md bodies exist in Batch 1/2.
  if (path !== "SKILL.md") return NOT_FOUND;

  const expectedSha256 = authorized.get(selectedVersion)!;
  const bytes = packs.size(skill, selectedVersion, expectedSha256);
  if (bytes === null) return NOT_FOUND;
  if (!reserve(2 * bytes + 1024)) {
    throw new MemoryLimitError();
  }

  const snapshot = packs.snapshot(skill, selectedVersion);
  if (!snapshot || snapshot.sha256 !== expectedSha256) return NOT_FOUND;
  if (!snapshot.filesManifest.includes(path)) return NOT_FOUND;

  return {
    ok: true,
    skill: snapshot.slug,
    version: snapshot.version,
    path,
    sha256: snapshot.sha256,
    content: snapshot.text,
  };
}

export class MemoryLimitError extends Error {
  override name = "MemoryLimitError";
}

/**
 * Returns `version -> sha256` for every distinct revision where `skill` is effective as
 * `recallable` (matching the renderer's duplicate-slug first-wins rule).
 */
export function authorizedRecallableVersions(db: DatabaseSync, keyId: string, skill: string): Map<number, string> {
  const result = new Map<number, string>();
  const rows = db
    .prepare(
      `WITH authorized_revisions(profile_id, revision) AS (
         SELECT p.id, (SELECT max(r2.revision) FROM modifier_revisions r2 WHERE r2.profile_id = p.id)
         FROM combos c
         JOIN modifier_profiles p ON p.id = c.profile_id AND p.status = 'active'
         WHERE c.enabled = 1
         UNION
         SELECT DISTINCT b.profile_id, b.revision
         FROM session_bindings b
         JOIN combos c ON c.id = b.combo_id AND c.enabled = 1
         WHERE b.key_id = ? AND b.profile_id IS NOT NULL
       )
       SELECT r.rules
       FROM authorized_revisions a
       JOIN modifier_revisions r ON r.profile_id = a.profile_id AND r.revision = a.revision`,
    )
    .all(keyId);

  for (const row of rows) {
    collectRecallable(String(row.rules), skill, result);
  }
  return result;
}

function collectRecallable(rulesJson: string, skill: string, target: Map<number, string>): void {
  let descriptors;
  try {
    descriptors = readDescriptors(JSON.parse(rulesJson));
  } catch {
    return;
  }
  const seenSlugs = new Set<string>();
  for (const descriptor of descriptors) {
    let ref;
    try {
      ref = packReference(descriptor);
    } catch {
      continue;
    }
    if (ref === null) continue;
    // Match renderSystemInjection(): first occurrence of a slug wins within a revision.
    if (seenSlugs.has(ref.pack)) continue;
    seenSlugs.add(ref.pack);
    if (ref.pack === skill && ref.mode === "recallable") {
      target.set(ref.version, ref.sha256);
    }
  }
}
