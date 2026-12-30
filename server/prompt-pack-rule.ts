import { AppError } from "./errors.ts";
import { isObject, type JsonObject } from "./inference/json.ts";
import { RuleFailure, type ModifierRule, type PackSnapshot } from "./rule-contract.ts";
import type { RuleDescriptor } from "../shared/combo-types.ts";
import { isPackSlug } from "../shared/prompt-pack-types.ts";

const TYPE = "prompt-pack";
const VERSION = 1;

/** The stored options. The digest is part of them, so that a reference can never come to mean another text. */
export type PackReference = Pick<PackSnapshot, "version" | "sha256"> & { pack: string };

function readOptions({ pack, version, sha256, ...rest }: JsonObject): Partial<PackReference> & { pack: string } {
  if (!isPackSlug(pack) || (version !== undefined && (!Number.isSafeInteger(version) || Number(version) < 1)) || (sha256 !== undefined && typeof sha256 !== "string") || Object.keys(rest).length > 0) {
    throw new AppError(422, "invalid_rules", `The rule "${TYPE}" needs the option "pack" with the short name of a prompt pack. A "version" is optional.`);
  }
  return { pack, ...(version === undefined ? {} : { version: Number(version) }), ...(sha256 === undefined ? {} : { sha256 }) };
}

/** What a stored rule refers to. Null for any other rule. Throws if it is damaged. */
export function packReference({ type, version, options }: RuleDescriptor): PackReference | null {
  if (type !== TYPE || version !== VERSION) return null;
  const { pack, version: number, sha256 } = readOptions(options);
  if (number === undefined || sha256 === undefined) throw new Error("incomplete reference");
  return { pack, version: number, sha256 };
}

/**
 * Adds the exact text of one version of a prompt pack to the end of the
 * instructions. What the client has sent stays as it is, with its cache
 * markers, and before it; the new part has no marker of its own. The result
 * depends on the request and the version only, so it is the same in each turn.
 */
export const promptPack: ModifierRule = {
  type: TYPE,
  version: VERSION,
  description: 'Adds the text of a prompt pack to the end of the instructions. Options: "pack", its short name, such as "caveman" or "ponytail", and "version". Without a version, the active one is saved.',
  validate(options, packs) {
    const { pack, version, sha256 } = readOptions(options);
    const snapshot = packs.snapshot(pack, version);
    if (!snapshot || (sha256 !== undefined && sha256 !== snapshot.sha256)) throw new AppError(422, "unknown_pack", `There is no prompt pack "${pack}"${version === undefined ? "" : ` in version ${version}`}${sha256 === undefined ? "" : " with this digest"}.`);
    return { pack, version: snapshot.version, sha256: snapshot.sha256 };
  },
  bindLimit(options, packs) {
    const { pack, version, sha256 } = packReference({ type: TYPE, version: VERSION, options })!;
    const bytes = packs.size(pack, version, sha256);
    if (bytes === null) throw new RuleFailure("snapshot_unavailable");
    // JSON needs at most two bytes for one of these texts, which have no control characters but \n and \t. The rest is for the tags.
    return { bytes: 2 * bytes + 160, values: 2 };
  },
  bind(options, packs) {
    const reference = packReference({ type: TYPE, version: VERSION, options })!;
    const snapshot = packs.snapshot(reference.pack, reference.version);
    if (snapshot?.sha256 !== reference.sha256) throw new RuleFailure("snapshot_unavailable");
    const tag = `ting-router-${snapshot.slug}`;
    return { text: `<${tag}>\n${snapshot.text}\n</${tag}>` };
  },
  // The text as JSON, and at most two new blocks around the old and the new one.
  limit: ({ bytes, values }, { text }) => ({ bytes: bytes + Buffer.byteLength(JSON.stringify(text)) + 96, values: values + 8 }),
  transform({ protocol, body }, options) {
    const text = String(options.text);
    switch (protocol) {
      case "anthropic-messages": {
        const system: unknown[] = Array.isArray(body.system) ? body.system : textOf(body.system).map((own) => ({ type: "text", text: own }));
        return { ...body, system: [...system, { type: "text", text }] };
      }
      case "openai-chat": {
        const messages = body.messages as unknown[];
        const first = messages.findIndex((message) => !isObject(message) || (message.role !== "system" && message.role !== "developer"));
        return { ...body, messages: messages.toSpliced(first === -1 ? messages.length : first, 0, { role: "system", content: text }) };
      }
      case "openai-responses":
        // A text, and not a list as in the other protocols.
        return { ...body, instructions: [...textOf(body.instructions), text].join("\n\n") };
    }
  },
};

/** Optional instructions in the form of a text. The gateway has refused every other form before. */
function textOf(value: unknown): string[] {
  return typeof value === "string" && value !== "" ? [value] : [];
}
