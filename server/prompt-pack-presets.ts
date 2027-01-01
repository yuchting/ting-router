import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { parseSkillFrontmatter } from "../shared/prompt-pack-frontmatter.ts";
import { DEFAULT_FILES_MANIFEST, isPackDescription } from "../shared/prompt-pack-types.ts";
import { endpointUrl, parseUpstreamUrl, type UpstreamUrl } from "./upstream-url.ts";

export interface PackPreset {
  id: string;
  slug: string;
  name: string;
  /** Owner and name on GitHub. */
  repository: string;
  path: string;
  /** Version 1, which is part of this release: prompt-packs/<slug>.md, with the license of the repository next to it. */
  seed: { ref: string; sha256: string };
}

/**
 * The approved sources. Nothing is ever fetched from another repository or
 * file, whatever the database says. The seeds were taken from exactly these
 * commits, which were approved as v1.10.0 and v5.4.0.
 */
export const PACK_PRESETS: readonly PackPreset[] = [
  {
    id: "38abe230-ca10-4849-90d4-fb044578d19a", slug: "caveman", name: "Caveman", repository: "JuliusBrussee/caveman", path: "skills/caveman/SKILL.md",
    seed: { ref: "fcf7663366c217dc8f334a11028de52ed950ceab", sha256: "daf9cec496ebd039809d8236f99f17fa1b4beaadf8ce4e2d532d0da51d70afce" },
  },
  {
    id: "2a70ea32-c9c5-47f8-8cb6-687e2b16b414", slug: "ponytail", name: "Ponytail", repository: "DietrichGebert/ponytail", path: "skills/ponytail/SKILL.md",
    seed: { ref: "4b36f09c2754e7663f93afe1ee8b79b684e59356", sha256: "9badd22a32e19cb884e46dfa8d3aae82bb81dfa5484105b8b4f0262df823a509" },
  },
];

export const sourceUrlOf = ({ repository }: PackPreset): string => `https://github.com/${repository}`;

/** A full commit SHA, or a release tag such as v1.2.3. Never a branch name or a part of a path. */
export function isPackRef(value: unknown): value is string {
  return typeof value === "string" && /^(?:[0-9a-f]{40}|v?\d{1,6}(?:\.\d{1,6}){1,2}(?:-[0-9A-Za-z]{1,16}(?:\.[0-9A-Za-z]{1,16}){0,3})?)$/.test(value);
}

/** The one file of a preset at this ref. Check the ref first. */
export function rawFileUrl({ repository, path }: PackPreset, ref: string): UpstreamUrl {
  return endpointUrl(parseUpstreamUrl("https://raw.githubusercontent.com"), `/${repository}/${ref}/${path}`);
}

export function digestOfText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Adds the presets that a database does not have yet. Uses no network: the texts are files of this release. */
export function seedPresets(db: DatabaseSync): void {
  const now = Date.now();
  for (const preset of PACK_PRESETS) {
    const { id, slug, name, path, seed } = preset;
    if (db.prepare("SELECT 1 FROM prompt_packs WHERE id = ?").get(id)) continue;
    const text = readFileSync(new URL(`./prompt-packs/${slug}.md`, import.meta.url), "utf8");
    if (digestOfText(text) !== seed.sha256) throw new Error(`The file of the prompt pack "${slug}" in this release is damaged.`);
    const parsed = parseSkillFrontmatter(text);
    if (!isPackDescription(parsed.description)) throw new Error(`The file of the prompt pack "${slug}" in this release has no valid description.`);
    db.prepare("INSERT INTO prompt_packs (id, slug, name, source_kind, source_url, source_path, active_version, created_at, updated_at) VALUES (?, ?, ?, 'preset', ?, ?, 1, ?, ?)").run(id, slug, name, sourceUrlOf(preset), path, now, now);
    db.prepare("INSERT INTO prompt_pack_versions (pack_id, version, upstream_ref, sha256, content, created_at, description, files_manifest) VALUES (?, 1, ?, ?, ?, ?, ?, ?)").run(id, seed.ref, seed.sha256, text, now, parsed.description, JSON.stringify(DEFAULT_FILES_MANIFEST));
  }
}
