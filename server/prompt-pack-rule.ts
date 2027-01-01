import { AppError } from "./errors.ts";
import type { JsonObject } from "./inference/json.ts";
import {
  applySystemInjection,
  estimateInjectionLimit,
  renderSystemInjection,
  type SkillInjectionEntry,
} from "./modifier-injection.ts";
import { RuleFailure, type ModifierRule, type PackSnapshot } from "./rule-contract.ts";
import type { RuleDescriptor } from "../shared/combo-types.ts";
import { isPackSlug, PACK_LIMITS, type PackDeliveryMode } from "../shared/prompt-pack-types.ts";

const TYPE = "prompt-pack";
const VERSION = 1;

/** The stored options. The digest is part of them, so that a reference can never come to mean another text. */
export type PackReference = Pick<PackSnapshot, "version" | "sha256"> & { pack: string; mode?: PackDeliveryMode };

function isDeliveryMode(value: unknown): value is PackDeliveryMode {
  return value === "inline" || value === "recallable";
}

function readOptions({ pack, version, sha256, mode, ...rest }: JsonObject): Partial<PackReference> & { pack: string } {
  if (
    !isPackSlug(pack) ||
    (version !== undefined && (!Number.isSafeInteger(version) || Number(version) < 1)) ||
    (sha256 !== undefined && typeof sha256 !== "string") ||
    (mode !== undefined && !isDeliveryMode(mode)) ||
    Object.keys(rest).length > 0
  ) {
    throw new AppError(422, "invalid_rules", `The rule "${TYPE}" needs the option "pack" with the short name of a prompt pack. A "version" and "mode" ("inline" or "recallable") are optional.`);
  }
  return {
    pack,
    ...(version === undefined ? {} : { version: Number(version) }),
    ...(sha256 === undefined ? {} : { sha256 }),
    ...(mode === undefined ? {} : { mode }),
  };
}

/** What a stored rule refers to. Null for any other rule. Throws if it is damaged. */
export function packReference({ type, version, options }: RuleDescriptor): PackReference | null {
  if (type !== TYPE || version !== VERSION) return null;
  const { pack, version: number, sha256, mode } = readOptions(options);
  if (number === undefined || sha256 === undefined) throw new Error("incomplete reference");
  return { pack, version: number, sha256, ...(mode === undefined ? {} : { mode }) };
}

/** Converts bound rule options (from `promptPack.bind()`) into a renderer input entry. */
export function boundSkillEntry(options: JsonObject): SkillInjectionEntry {
  if (options.mode === "recallable") {
    return {
      mode: "recallable",
      slug: String(options.slug),
      version: Number(options.version),
      description: options.description === null ? null : String(options.description),
      filesManifest: Array.isArray(options.filesManifest) ? options.filesManifest.map(String) : ["SKILL.md"],
    };
  }
  return {
    mode: "inline",
    slug: String(options.slug),
    content: String(options.content),
  };
}

/**
 * Adds the exact text of one version of a prompt pack to the end of the
 * instructions inside `<ting-router-system>` (inline, default) or as an index
 * entry inside `<ting-router-mcp>` (recallable). When a revision has several
 * `prompt-pack` rules, `runRules()` aggregates them into one container of each
 * kind in rule order via `server/modifier-injection.ts`, applied at the
 * position of the last `prompt-pack` rule.
 */
export const promptPack: ModifierRule = {
  type: TYPE,
  version: VERSION,
  description: 'Adds the text of a prompt pack to the end of the instructions. Options: "pack", its short name, such as "caveman" or "ponytail", "version", and "mode" ("inline" or "recallable"). Without a version, the active one is saved.',
  validate(options, packs) {
    const { pack, version, sha256, mode } = readOptions(options);
    const snapshot = packs.snapshot(pack, version);
    if (!snapshot || (sha256 !== undefined && sha256 !== snapshot.sha256)) throw new AppError(422, "unknown_pack", `There is no prompt pack "${pack}"${version === undefined ? "" : ` in version ${version}`}${sha256 === undefined ? "" : " with this digest"}.`);
    return { pack, version: snapshot.version, sha256: snapshot.sha256, ...(mode === undefined ? {} : { mode }) };
  },
  bindLimit(options, packs) {
    const { pack, version, sha256, mode } = packReference({ type: TYPE, version: VERSION, options })!;
    const bytes = packs.size(pack, version, sha256);
    if (bytes === null) throw new RuleFailure("snapshot_unavailable");
    if (mode === "recallable") {
      // Reserve full snapshot bytes too because `packs.snapshot()` reads the full row text before discarding it.
      return {
        bytes: 2 * bytes + 2 * (4 * PACK_LIMITS.descriptionChars + PACK_LIMITS.manifestMaxBytes) + 512,
        values: PACK_LIMITS.manifestMaxEntries + 16,
      };
    }
    // JSON needs at most two bytes per byte for these texts (no control characters except \n and \t). The rest is metadata.
    return { bytes: 2 * bytes + 256, values: 10 };
  },
  bind(options, packs) {
    const reference = packReference({ type: TYPE, version: VERSION, options })!;
    const snapshot = packs.snapshot(reference.pack, reference.version);
    if (snapshot?.sha256 !== reference.sha256) throw new RuleFailure("snapshot_unavailable");
    if (reference.mode === "recallable") {
      return {
        mode: "recallable",
        slug: snapshot.slug,
        version: snapshot.version,
        description: snapshot.description,
        filesManifest: [...snapshot.filesManifest],
      };
    }
    return {
      mode: "inline",
      slug: snapshot.slug,
      version: snapshot.version,
      content: snapshot.text,
    };
  },
  limit(size, options) {
    return estimateInjectionLimit(size, [boundSkillEntry(options)]);
  },
  transform({ protocol, body }, options) {
    const rendered = renderSystemInjection({ skills: [boundSkillEntry(options)] });
    return applySystemInjection(protocol, body, rendered);
  },
};
