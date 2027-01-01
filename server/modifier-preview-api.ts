import type { Services } from "./admin-api.ts";
import { AppError } from "./errors.ts";
import { sendJson, type RequestContext } from "./http-boundary.ts";
import { buildPreviewResponse, renderModifierPreview } from "./modifier-preview.ts";
import { closedSignal, readJsonObject } from "./request-guards.ts";
import type { VerifierSelection, VerifyTokensResponse } from "../shared/modifier-preview-types.ts";

const BODY_BYTES = 64 * 1024;

function parseSelection(field: string, value: unknown): VerifierSelection | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new AppError(400, "invalid_field", `"${field}" must be an object with providerId and model, or null.`);
  }
  const { providerId, model } = value as Record<string, unknown>;
  if (typeof providerId !== "string" || providerId.length === 0 || typeof model !== "string" || model.length === 0) {
    throw new AppError(400, "invalid_field", `"${field}" must include non-empty providerId and model strings.`);
  }
  return { providerId, model };
}

/**
 * Preview and on-demand exact token verification endpoints for Context Modifiers.
 * Caller has already verified transport, Origin, and admin session.
 */
export async function routeModifierPreview(
  services: Services,
  { req, res, path }: RequestContext,
  recheck: () => void,
): Promise<boolean> {
  if (req.method !== "POST") return false;
  if (path !== "/api/modifiers/preview" && path !== "/api/modifiers/preview/verify-tokens") {
    return false;
  }

  const input = await readJsonObject(req, BODY_BYTES);
  recheck();
  const signal = closedSignal(res);

  const held = renderModifierPreview(input, {
    modifiers: services.modifiers,
    packs: services.packs,
    availableRules: services.availableRules,
    work: services.work,
  });

  if (path === "/api/modifiers/preview") {
    const response = await buildPreviewResponse(
      held,
      (texts, options) => services.tokenizers.countBatch(texts, options),
      services.tokenVerifier.availability(),
      signal,
    );
    sendJson(res, 200, response);
    return true;
  }

  try {
    const anthropicSelection = parseSelection("anthropic", input.anthropic);
    const googleSelection = parseSelection("google", input.google);
    const verified = await services.tokenVerifier.verify(
      held.preview.combinedText,
      held.preview.textSha256,
      signal,
      { anthropic: anthropicSelection, google: googleSelection },
    );
    const response: VerifyTokensResponse = {
      textSha256: held.preview.textSha256,
      bytes: Buffer.byteLength(held.preview.combinedText),
      anthropic: verified.anthropic,
      google: verified.google,
    };
    sendJson(res, 200, response);
    return true;
  } finally {
    held.reservation.release();
  }
}
