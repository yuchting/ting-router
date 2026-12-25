import type { IncomingMessage } from "node:http";
import { AppError } from "./errors.ts";

const MAX_BODY_BYTES = 16 * 1024;

/**
 * Rejects state changes that do not come from a browser origin belonging to the
 * transport in use. Returns the one that was used.
 */
export function requireOrigin(req: IncomingMessage, allowed: readonly string[]): string {
  const site = req.headers["sec-fetch-site"];
  const origin = allowed.find((candidate) => candidate === req.headers.origin);
  if (origin === undefined || (site !== undefined && site !== "same-origin")) throw originRejected();
  return origin;
}

export function originRejected(): AppError {
  return new AppError(403, "origin_rejected", "Admin access is not possible at this address. Open the configured public URL or, if there is none, the IP address of the server. /setup always works on the server itself and through an SSH tunnel.");
}

export async function readJsonObject(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  if (req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    throw new AppError(415, "unsupported_media_type", "Send application/json.");
  }
  const tooLarge = new AppError(413, "body_too_large", "The request body is too large.");
  if (Number(req.headers["content-length"] ?? 0) > limit) throw tooLarge;
  const chunks: Buffer[] = [];
  let size = 0;
  // Keep the socket usable after an early exit so the error can be delivered.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += (chunk as Buffer).length;
    if (size > limit) throw tooLarge;
    chunks.push(chunk as Buffer);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new AppError(400, "invalid_json", "The request body is not valid JSON.");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new AppError(400, "invalid_json", "Send a JSON object.");
  }
  return value as Record<string, unknown>;
}

export function requireString(body: Record<string, unknown>, name: string): string {
  const value = body[name];
  if (typeof value !== "string") throw new AppError(400, "invalid_field", `"${name}" must be a string.`);
  return value;
}
