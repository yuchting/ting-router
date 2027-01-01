import type { Readable } from "node:stream";
import type { Egress } from "./egress.ts";
import { AppError } from "./errors.ts";
import { closeBody } from "./inference/sse.ts";
import { USER_AGENT } from "./outbound-headers.ts";
import { digestOfText, rawFileUrl, type PackPreset } from "./prompt-pack-presets.ts";
import { mediaType } from "./provider-client.ts";
import { parseSkillFrontmatter } from "../shared/prompt-pack-frontmatter.ts";
import { isPackDescription, isWritablePackText, PACK_LIMITS } from "../shared/prompt-pack-types.ts";

const TIMEOUT_MS = 30_000;

/**
 * Gets the approved file of a preset at one ref. Check the ref first. Like all
 * other traffic it takes the one way out, with its proxy and its rules, and
 * nothing about this server or its admin goes along.
 */
export async function fetchPackText(egress: Egress, preset: PackPreset, ref: string, client: AbortSignal): Promise<string> {
  const response = await egress
    .request({ url: rawFileUrl(preset, ref), method: "GET", headers: { accept: "text/plain", "accept-encoding": "identity", "user-agent": USER_AGENT }, signal: AbortSignal.any([client, AbortSignal.timeout(TIMEOUT_MS)]) })
    // Messages of the egress contain neither credentials nor addresses.
    .catch((error: Error) => { throw failed(error.message); });
  // Without a listener, a connection error would end the process.
  const body = response.body.on("error", () => undefined);
  try {
    const { statusCode: status, headers } = response;
    if (status === 404) throw new AppError(502, "pack_not_found", "The approved repository does not have the file at this commit or tag.");
    if (status !== 200) throw failed(status >= 300 && status < 400 ? "The source answered with a redirect, which is never followed." : `The source answered with status ${status}.`);
    if (mediaType(response) !== "text/plain" || (headers["content-encoding"] ?? "identity") !== "identity") throw unusable();
    const text = await readText(body);
    // A commit names its content. Anything else under the known one is not that file.
    if (!isWritablePackText(text) || (ref === preset.seed.ref && digestOfText(text) !== preset.seed.sha256)) throw unusable();
    try {
      const parsed = parseSkillFrontmatter(text);
      if (parsed.body.trim() === "" || (parsed.description !== null && !isPackDescription(parsed.description))) throw unusable();
    } catch {
      throw unusable();
    }
    return text;
  } finally {
    await closeBody(body);
  }
}

/** Returns null for what is too large or not UTF-8. A byte order mark is kept, and then refused with the text. */
async function readText(body: Readable): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of body) {
      size += (chunk as Buffer).length;
      if (size > PACK_LIMITS.contentBytes) return null;
      chunks.push(chunk as Buffer);
    }
  } catch {
    throw failed("The connection to the source ended early.");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  } catch {
    return null;
  }
}

function failed(reason: string): AppError {
  return new AppError(502, "pack_fetch_failed", `The prompt pack could not be fetched. ${reason}`);
}

function unusable(): AppError {
  return new AppError(502, "pack_invalid", `The source did not send a plain UTF-8 text of at most ${PACK_LIMITS.contentBytes} bytes without control characters, or not the text that belongs to this commit.`);
}
