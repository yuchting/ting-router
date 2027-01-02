import { createHash } from "node:crypto";
import { AppError } from "./errors.ts";
import { bodyCost, type Reservation, type WorkBudget } from "./inference/budget.ts";
import { MCP_TOOLS } from "./mcp/protocol.ts";
import { requiredMcpTools } from "./mcp/presence.ts";
import { HEADROOM_COMPRESS_TYPE, HEADROOM_COMPRESS_VERSION, isHeadroomCcrMode } from "./headroom-compress-rule.ts";
import { estimateInjectionLimit, renderSystemInjection, type RenderedSystemInjection, type SkillInjectionEntry } from "./modifier-injection.ts";
import { parseRules, readDescriptors, type Rule } from "./modifier-rules.ts";
import type { Modifiers } from "./modifiers.ts";
import { boundSkillEntry, packReference, promptPack } from "./prompt-pack-rule.ts";
import type { PromptPacks } from "./prompt-packs.ts";
import { RuleFailure } from "./rule-contract.ts";
import type { CountBatchOptions } from "./tokenizers/service.ts";
import type { RuleDescriptor } from "../shared/combo-types.ts";
import type { ModifierPreviewResponse, PreviewRow, VendorTokenCounts } from "../shared/modifier-preview-types.ts";

const MCP_TOOLS_JSON = JSON.stringify(MCP_TOOLS);
const MCP_TOOLS_BYTES = Buffer.byteLength(MCP_TOOLS_JSON);

export interface PreviewDependencies {
  modifiers: Modifiers;
  packs: PromptPacks;
  availableRules: readonly Rule[];
  work: WorkBudget;
}

export interface RenderedPreview {
  descriptors: readonly RuleDescriptor[];
  rendered: RenderedSystemInjection;
  combinedText: string;
  textSha256: string;
  requiredMcpTools: readonly string[];
}

export interface HeldPreview {
  preview: RenderedPreview;
  reservation: Reservation;
  baseBytes: number;
}

/**
 * Resolves either draft `rules` or a saved `(profileId, revision?)` and renders
 * the exact `<ting-router-system>` / `<ting-router-mcp>` text through the shared
 * pure renderer `server/modifier-injection.ts`, honoring `WorkBudget` with zero
 * database writes.
 *
 * The caller owns the returned `reservation` and must keep it held until the
 * texts are no longer in use (for preview, until the tokenizer worker finishes).
 */
export function renderModifierPreview(
  input: Record<string, unknown>,
  { modifiers, packs, availableRules, work }: PreviewDependencies,
): HeldPreview {
  const descriptors = resolveDescriptors(input, modifiers, packs, availableRules);
  const packDescriptors: { descriptor: RuleDescriptor; limitBytes: number; limitValues: number }[] = [];

  for (const descriptor of descriptors) {
    if (descriptor.type !== promptPack.type || descriptor.version !== promptPack.version) continue;
    const limit = promptPack.bindLimit?.(descriptor.options, packs) ?? { bytes: 0, values: 0 };
    packDescriptors.push({ descriptor, limitBytes: limit.bytes, limitValues: limit.values });
  }

  const reservation = work.reservation();
  let handedOff = false;
  try {
    const bindBytes = packDescriptors.reduce((sum, entry) => sum + bodyCost(entry.limitBytes, entry.limitValues), 0);
    if (bindBytes > 0 && !reservation.hold(bindBytes)) {
      throw new AppError(503, "server_busy", "The server is busy. Try again shortly.");
    }

    const entries: SkillInjectionEntry[] = [];
    for (const { descriptor } of packDescriptors) {
      try {
        const bound = promptPack.bind!(descriptor.options, packs);
        entries.push(boundSkillEntry(bound));
      } catch (error) {
        if (error instanceof RuleFailure && error.reason === "snapshot_unavailable") {
          throw new AppError(422, "unknown_pack", "A referenced prompt pack version is missing or its digest changed.");
        }
        throw error;
      }
    }

    const headroomCcr = descriptors.some(
      (descriptor) =>
        descriptor.type === HEADROOM_COMPRESS_TYPE &&
        descriptor.version === HEADROOM_COMPRESS_VERSION &&
        isHeadroomCcrMode(descriptor.options),
    );
    const estimate = estimateInjectionLimit({ bytes: 0, values: 0 }, entries, headroomCcr);
    const totalCost = bindBytes + bodyCost(estimate.bytes, estimate.values);
    if (totalCost > 0 && !reservation.hold(totalCost)) {
      throw new AppError(503, "server_busy", "The server is busy. Try again shortly.");
    }

    const rendered = renderSystemInjection({ skills: entries, headroomCcr });
    const combinedText = rendered.containers.join("\n\n");
    const textSha256 = createHash("sha256").update(combinedText).digest("hex");
    handedOff = true;

    return {
      preview: {
        descriptors,
        rendered,
        combinedText,
        textSha256,
        requiredMcpTools: requiredMcpTools(descriptors),
      },
      reservation,
      baseBytes: totalCost,
    };
  } finally {
    if (!handedOff) reservation.release();
  }
}

/**
 * Counts per-item rows, subtotal, and fixed 2-tool MCP schema overhead through
 * the lazy tokenizer worker while holding the `WorkBudget` reservation until
 * `onWorkDone` fires (so abandoned in-flight jobs remain budgeted).
 */
export async function buildPreviewResponse(
  held: HeldPreview,
  countBatch: (texts: readonly string[], options?: CountBatchOptions) => Promise<VendorTokenCounts[]>,
  verifiers: ModifierPreviewResponse["verifiers"],
  signal: AbortSignal,
): Promise<ModifierPreviewResponse> {
  const { preview, reservation, baseBytes } = held;
  const itemTexts = preview.rendered.items.map((item) => item.text);
  const allTexts = [...itemTexts, preview.combinedText, MCP_TOOLS_JSON];
  const allBytes = allTexts.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  const required = baseBytes + bodyCost(allBytes, allTexts.length + 16);
  if (required > 0 && !reservation.hold(required)) {
    reservation.release();
    throw new AppError(503, "server_busy", "The server is busy. Try again shortly.");
  }

  let released = false;
  const releaseOnce = () => {
    if (released) return;
    released = true;
    reservation.release();
  };

  let counts: VendorTokenCounts[];
  try {
    counts = await countBatch(allTexts, { signal, onWorkDone: releaseOnce });
  } catch (error) {
    // Only release immediately if the caller's custom implementation didn't take ownership of onWorkDone.
    // For TokenizerService, onWorkDone has already fired for queued/timeout errors and stays pending
    // for abandoned in-flight jobs until the worker replies.
    if (error instanceof AppError && error.code === "server_busy") {
      releaseOnce();
    }
    throw error;
  }

  const rows: PreviewRow[] = preview.rendered.items.map((item, index) => {
    const label = item.kind === "inline-skill"
      ? `${item.slug} (inline)`
      : item.kind === "recallable-skill"
        ? `${item.slug} v${item.version} (recallable index)`
        : "Headroom CCR retrieval guide";
    return {
      id: item.slug ? `${item.kind}:${item.slug}` : item.kind,
      kind: item.kind,
      label,
      container: item.container,
      ...(item.slug === undefined ? {} : { slug: item.slug }),
      ...(item.version === undefined ? {} : { version: item.version }),
      bytes: Buffer.byteLength(item.text),
      counts: counts[index]!,
    };
  });

  const subtotalBytes = Buffer.byteLength(preview.combinedText);
  const itemBytes = rows.reduce((sum, row) => sum + row.bytes, 0);
  const containerOverheadBytes = Math.max(0, subtotalBytes - itemBytes);
  const subtotalCounts = counts[itemTexts.length]!;
  const mcpSchemaCounts = counts[itemTexts.length + 1]!;

  return {
    systemContainer: preview.rendered.systemContainer,
    mcpContainer: preview.rendered.mcpContainer,
    combinedText: preview.combinedText,
    textSha256: preview.textSha256,
    requiresMcp: preview.requiredMcpTools.length > 0,
    requiredMcpTools: preview.requiredMcpTools,
    rows,
    containerOverheadBytes,
    subtotal: {
      bytes: subtotalBytes,
      counts: subtotalCounts,
    },
    mcpSchemaRow: {
      id: "mcp-tools-schema",
      kind: "mcp-tools-schema",
      label: "ting-router-mcp fixed 2-tool schema",
      container: "tools",
      bytes: MCP_TOOLS_BYTES,
      counts: mcpSchemaCounts,
    },
    verifiers,
  };
}

function resolveDescriptors(
  input: Record<string, unknown>,
  modifiers: Modifiers,
  packs: PromptPacks,
  availableRules: readonly Rule[],
): RuleDescriptor[] {
  const hasRules = input.rules !== undefined;
  const hasProfile = input.profileId !== undefined;
  if (hasRules === hasProfile) {
    throw new AppError(400, "invalid_field", 'Send either "rules" or "profileId", not both.');
  }
  if (hasRules) {
    return parseRules(input.rules, availableRules, packs);
  }
  if (typeof input.profileId !== "string" || input.profileId.length === 0) {
    throw new AppError(400, "invalid_field", '"profileId" must be a non-empty string.');
  }
  const profile = modifiers.get(input.profileId);
  if (input.revision === undefined) {
    return readDescriptors(profile.current.rules);
  }
  if (typeof input.revision !== "number" || !Number.isSafeInteger(input.revision) || input.revision < 1) {
    throw new AppError(400, "invalid_field", '"revision" must be a positive integer.');
  }
  const target = modifiers.revisions(profile.id).find((entry) => entry.revision === input.revision);
  if (!target) {
    throw new AppError(404, "not_found", `Revision ${input.revision} not found.`);
  }
  const descriptors = readDescriptors(target.rules);
  for (const descriptor of descriptors) {
    // Reject corrupted stored prompt-pack references cleanly.
    packReference(descriptor);
  }
  return descriptors;
}
