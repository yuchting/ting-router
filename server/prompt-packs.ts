import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { transaction } from "./database.ts";
import type { Egress } from "./egress.ts";
import { AppError } from "./errors.ts";
import { digestOfText, isPackRef, PACK_PRESETS } from "./prompt-pack-presets.ts";
import { fetchPackText } from "./prompt-pack-source.ts";
import type { PackSnapshot, PackSource } from "./rule-contract.ts";
import { isProfileName } from "../shared/combo-types.ts";
import { FrontmatterError, parseSkillFrontmatter, readSkillFrontmatter } from "../shared/prompt-pack-frontmatter.ts";
import {
  DEFAULT_FILES_MANIFEST,
  isPackDescription,
  isPackSlug,
  isWritablePackText,
  PACK_LIMITS,
  parseFilesManifestJson,
  type PromptPack,
  type PromptPackVersion,
} from "../shared/prompt-pack-types.ts";

type Row = Record<string, SQLOutputValue>;

/**
 * Prompt packs and their versions. A version never changes, and cannot be
 * removed while any revision of a profile refers to it. A new version changes
 * no rule: an admin has to save the rule again, which makes a new revision, and
 * that one is for new sessions only.
 */
export class PromptPacks implements PackSource {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private upgrading = false;

  constructor(db: DatabaseSync, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  list(): PromptPack[] {
    return this.db.prepare("SELECT * FROM prompt_packs ORDER BY source_kind = 'custom', slug").all().map(viewOf);
  }

  get(id: string): PromptPack {
    const row = this.db.prepare("SELECT * FROM prompt_packs WHERE id = ?").get(id);
    if (!row) throw new AppError(404, "not_found", "Prompt pack not found.");
    return viewOf(row);
  }

  /** Newest first, without the texts. Legacy NULL columns fall back at read time without updating rows. */
  versions(id: string): PromptPackVersion[] {
    this.get(id);
    return this.db
      .prepare("SELECT version, upstream_ref, sha256, octet_length(content) AS bytes, content, description, files_manifest, created_at FROM prompt_pack_versions WHERE pack_id = ? ORDER BY version DESC")
      .all(id)
      .map((row) => ({
        version: Number(row.version),
        upstreamRef: row.upstream_ref as string | null,
        sha256: String(row.sha256),
        bytes: Number(row.bytes),
        description: readDescription(row.description, String(row.content)),
        filesManifest: readManifest(row.files_manifest),
        createdAt: Number(row.created_at),
      }));
  }

  size(slug: string, version: number, sha256: string): number | null {
    const row = this.db.prepare("SELECT octet_length(v.content) AS bytes FROM prompt_packs p JOIN prompt_pack_versions v ON v.pack_id = p.id WHERE p.slug = ? AND v.version = ? AND v.sha256 = ?").get(slug, version, sha256);
    return row ? Number(row.bytes) : null;
  }

  /** Not cached: a restore can replace a version by another one with the same number. */
  snapshot(slug: string, version?: number): PackSnapshot | null {
    const row = this.db
      .prepare("SELECT v.version, v.sha256, v.content, v.description, v.files_manifest FROM prompt_packs p JOIN prompt_pack_versions v ON v.pack_id = p.id WHERE p.slug = ? AND v.version = coalesce(?, p.active_version)")
      .get(slug, version ?? null);
    if (!row) return null;
    const text = String(row.content);
    return {
      slug,
      version: Number(row.version),
      sha256: String(row.sha256),
      text,
      description: readDescription(row.description, text),
      filesManifest: readManifest(row.files_manifest),
    };
  }

  create({ slug, name, content, description }: Record<string, unknown>): PromptPack {
    if (!isPackSlug(slug)) throw new AppError(422, "invalid_slug", "Enter a short name of 1 to 40 lowercase letters, digits and inner hyphens.");
    const label = parseName(name);
    const { text, frontmatterDescription } = parseTextAndFrontmatter(content);
    const explicitDescription = parseOptionalDescription(description);
    const id = randomUUID();
    const now = this.now();
    return transaction(this.db, () => {
      if (Number(this.db.prepare("SELECT count(*) AS total FROM prompt_packs").get()?.total) >= PACK_LIMITS.packs) throw new AppError(409, "too_many_packs", `At most ${PACK_LIMITS.packs} prompt packs can exist.`);
      if (this.db.prepare("SELECT 1 FROM prompt_packs WHERE slug = ?").get(slug)) throw new AppError(409, "slug_taken", "Another prompt pack already has this short name.");
      const resolvedDescription = resolveDescription(explicitDescription, frontmatterDescription);
      this.db.prepare("INSERT INTO prompt_packs (id, slug, name, source_kind, active_version, created_at, updated_at) VALUES (?, ?, ?, 'custom', 1, ?, ?)").run(id, slug, label, now, now);
      this.addVersion(id, 1, text, null, resolvedDescription, DEFAULT_FILES_MANIFEST);
      return this.get(id);
    });
  }

  /** Omitted fields stay as they are. */
  update(id: string, { name, content, description }: Record<string, unknown>): PromptPack {
    const label = name === undefined ? null : parseName(name);
    const hasDescription = description !== undefined;
    const explicitDescription = hasDescription ? parseProvidedDescription(description) : null;
    const parsed = content === undefined ? null : parseTextAndFrontmatter(content);
    return transaction(this.db, () => {
      const pack = this.get(id);
      if (pack.sourceKind === "preset") throw isPreset();
      if (label !== null) this.db.prepare("UPDATE prompt_packs SET name = ?, updated_at = ? WHERE id = ?").run(label, this.now(), id);
      if (parsed !== null || hasDescription) {
        const active = this.snapshot(pack.slug, pack.activeVersion)!;
        const nextText = parsed !== null ? parsed.text : active.text;
        const nextManifest = parsed !== null ? DEFAULT_FILES_MANIFEST : active.filesManifest;
        const frontmatterDescription = parsed !== null ? parsed.frontmatterDescription : readSkillFrontmatter(active.text).description;
        const effectiveDescription = hasDescription
          ? (explicitDescription !== "" ? explicitDescription : frontmatterDescription)
          : (frontmatterDescription ?? active.description);
        this.activate(id, nextText, null, effectiveDescription, nextManifest);
      }
      return this.get(id);
    });
  }

  remove(id: string): void {
    transaction(this.db, () => {
      if (this.get(id).sourceKind === "preset") throw isPreset();
      try {
        this.db.prepare("DELETE FROM prompt_pack_versions WHERE pack_id = ?").run(id);
      } catch (error) {
        // The database decides, so that it holds for every process.
        if (!(error instanceof Error) || !error.message.includes("prompt pack version is in use")) throw error;
        throw new AppError(409, "pack_in_use", "A revision of a context modifier profile refers to this prompt pack. It has to stay for the sessions that use it.");
      }
      this.db.prepare("DELETE FROM prompt_packs WHERE id = ?").run(id);
    });
  }

  /**
   * Fetches the file of a preset at the given commit or tag and makes it the
   * active version. confirm() runs once it is there, and can still refuse.
   */
  async upgrade(id: string, { ref }: Record<string, unknown>, egress: Egress, signal: AbortSignal, confirm: () => void): Promise<{ pack: PromptPack; changed: boolean }> {
    // The place comes from this release, and never from the database.
    const { slug } = this.get(id);
    const preset = PACK_PRESETS.find((entry) => entry.slug === slug);
    if (!preset) throw new AppError(409, "pack_is_custom", "Only a preset pack has a source to fetch it from.");
    if (!isPackRef(ref)) throw new AppError(422, "invalid_ref", "Enter a full commit SHA, or a release tag such as v1.2.3.");
    if (this.upgrading) throw new AppError(409, "pack_upgrade_running", "Another upgrade is still running.");
    this.upgrading = true;
    try {
      const text = await fetchPackText(egress, preset, ref, signal);
      if (signal.aborted) throw new AppError(409, "canceled", "The upgrade was canceled.");
      confirm();
      return transaction(this.db, () => {
        const current = this.get(id);
        const currentSnapshot = this.snapshot(current.slug, current.activeVersion);
        const parsed = parseSkillFrontmatter(text);
        const fallbackDescription = parsed.description ?? currentSnapshot?.description ?? preset.name;
        const resolvedDescription = isPackDescription(fallbackDescription) ? fallbackDescription : preset.name;
        this.activate(id, text, ref, resolvedDescription, DEFAULT_FILES_MANIFEST);
        const pack = this.get(id);
        return { pack, changed: pack.activeVersion !== current.activeVersion };
      });
    } finally {
      this.upgrading = false;
    }
  }

  /** Makes this (text, description) pair the active version: an existing match, or a new one. Call it inside a transaction. */
  private activate(id: string, text: string, ref: string | null, description: string | null, filesManifest: readonly string[]): void {
    if (!isPackDescription(description)) throw invalidDescription();
    const digest = digestOfText(text);
    const known = this.findMatchingVersion(id, digest, description);
    const version = known ?? 1 + Number(this.db.prepare("SELECT max(version) AS last FROM prompt_pack_versions WHERE pack_id = ?").get(id)?.last);
    if (known === null) this.addVersion(id, version, text, ref, description, filesManifest);
    this.db.prepare("UPDATE prompt_packs SET active_version = ?, updated_at = ? WHERE id = ? AND active_version <> ?").run(version, this.now(), id, version);
  }

  /** Finds an existing version with identical content digest and effective description (including legacy NULL fallback). */
  private findMatchingVersion(id: string, sha256: string, description: string): number | null {
    const rows = this.db
      .prepare("SELECT version, content, description FROM prompt_pack_versions WHERE pack_id = ? AND sha256 = ? ORDER BY version ASC")
      .all(id, sha256);
    for (const row of rows) {
      if (readDescription(row.description, String(row.content)) === description) {
        return Number(row.version);
      }
    }
    return null;
  }

  private addVersion(id: string, version: number, text: string, ref: string | null, description: string, filesManifest: readonly string[]): void {
    if (version > PACK_LIMITS.versions) throw new AppError(409, "too_many_versions", `A prompt pack can have at most ${PACK_LIMITS.versions} versions.`);
    this.db
      .prepare("INSERT INTO prompt_pack_versions (pack_id, version, upstream_ref, sha256, content, created_at, description, files_manifest) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, version, ref, digestOfText(text), text, this.now(), description, JSON.stringify(filesManifest));
  }
}

function readDescription(stored: SQLOutputValue | undefined, content: string): string | null {
  if (stored !== null && stored !== undefined) return String(stored);
  return readSkillFrontmatter(content).description;
}

function readManifest(stored: SQLOutputValue | undefined): string[] {
  if (stored === null || stored === undefined) return [...DEFAULT_FILES_MANIFEST];
  return parseFilesManifestJson(stored);
}

function viewOf(row: Row): PromptPack {
  return {
    id: String(row.id),
    slug: String(row.slug),
    name: String(row.name),
    sourceKind: row.source_kind as PromptPack["sourceKind"],
    sourceUrl: row.source_url as string | null,
    sourcePath: row.source_path as string | null,
    activeVersion: Number(row.active_version),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function isPreset(): AppError {
  return new AppError(409, "pack_is_preset", "A preset pack cannot be edited or removed. Create a custom pack instead.");
}

function invalidDescription(): AppError {
  return new AppError(422, "invalid_description", `Enter a short description of 1 to ${PACK_LIMITS.descriptionChars} characters without control characters or reserved tags, or include a description in YAML frontmatter.`);
}

function parseName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!isProfileName(name)) throw new AppError(422, "invalid_name", "Enter a name of 1 to 80 characters.");
  return name;
}

function parseOptionalDescription(value: unknown): string | null {
  if (value === undefined) return null;
  const trimmed = parseProvidedDescription(value);
  return trimmed === "" ? null : trimmed;
}

function parseProvidedDescription(value: unknown): string {
  if (typeof value !== "string") throw invalidDescription();
  const trimmed = value.trim();
  if (trimmed !== "" && !isPackDescription(trimmed)) throw invalidDescription();
  return trimmed;
}

function resolveDescription(explicit: string | null, frontmatter: string | null): string {
  const chosen = explicit ?? frontmatter;
  if (!isPackDescription(chosen)) throw invalidDescription();
  return chosen;
}

function parseTextAndFrontmatter(value: unknown): { text: string; frontmatterDescription: string | null } {
  if (!isWritablePackText(value)) {
    throw new AppError(422, "invalid_content", `Enter a plain text of at most ${PACK_LIMITS.contentBytes} bytes. Line breaks must be \\n. Other control characters except tabs, and reserved tags such as "ting-router-" or "skill", are not possible.`);
  }
  try {
    const parsed = parseSkillFrontmatter(value);
    if (parsed.body.trim() === "") {
      throw new AppError(422, "invalid_content", `Enter a plain text of at most ${PACK_LIMITS.contentBytes} bytes with non-empty instructions after any frontmatter.`);
    }
    if (parsed.description !== null && !isPackDescription(parsed.description)) {
      throw invalidDescription();
    }
    return { text: value, frontmatterDescription: parsed.description };
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (error instanceof FrontmatterError) {
      throw new AppError(422, "invalid_content", `Enter a plain text of at most ${PACK_LIMITS.contentBytes} bytes with valid YAML frontmatter: ${error.message}`);
    }
    throw error;
  }
}
