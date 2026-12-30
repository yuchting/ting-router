import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { GrantMeta } from "../accounts/vendor.ts";
import { isObject, type JsonObject } from "./json.ts";

export const CLAUDE_CLI_VERSION = "2.1.354";
const FINGERPRINT_SALT = "59cf53e54c78";
const FINGERPRINT_POSITIONS = [4, 7, 20] as const;
/** Begins the block of the instructions in which Claude Code states its version. */
export const BILLING_PREFIX = "x-anthropic-billing-header:";
const CCH_SEED = 0x4d659218e32a3268n;
const MASK64 = (1n << 64n) - 1n;
const PRIME64_1 = 0x9e3779b185ebca87n;
const PRIME64_2 = 0xc2b2ae3d27d4eb4fn;
const PRIME64_3 = 0x165667b19e3779f9n;
const PRIME64_4 = 0x85ebca77c2b2ae63n;
const PRIME64_5 = 0x27d4eb2f165667c5n;

export const CLAUDE_OAUTH_MODELS: readonly string[] = [
  "claude-opus-4-6",
  "claude-sonnet-4-6",
  "claude-haiku-4-5-20251001",
  "claude-sonnet-4-5-20250929",
  "claude-opus-4-5-20251101",
  "claude-opus-4-1-20250805",
  "claude-sonnet-4-20250514",
];

function rotl64(value: bigint, bits: bigint): bigint {
  return ((value << bits) | (value >> (64n - bits))) & MASK64;
}

function round64(acc: bigint, input: bigint): bigint {
  return (rotl64((acc + input * PRIME64_2) & MASK64, 31n) * PRIME64_1) & MASK64;
}

function mergeRound64(acc: bigint, value: bigint): bigint {
  return ((acc ^ round64(0n, value)) * PRIME64_1 + PRIME64_4) & MASK64;
}

/** Pure-JS xxHash64 matching the seed/output used for Anthropic's billing CCH check. */
export function xxHash64(buffer: Buffer, seed = 0n): bigint {
  const length = buffer.length;
  let offset = 0;
  let hash: bigint;

  if (length >= 32) {
    let v1 = (seed + PRIME64_1 + PRIME64_2) & MASK64;
    let v2 = (seed + PRIME64_2) & MASK64;
    let v3 = seed & MASK64;
    let v4 = (seed - PRIME64_1) & MASK64;
    const limit = length - 32;
    while (offset <= limit) {
      v1 = round64(v1, buffer.readBigUInt64LE(offset)); offset += 8;
      v2 = round64(v2, buffer.readBigUInt64LE(offset)); offset += 8;
      v3 = round64(v3, buffer.readBigUInt64LE(offset)); offset += 8;
      v4 = round64(v4, buffer.readBigUInt64LE(offset)); offset += 8;
    }
    hash = (rotl64(v1, 1n) + rotl64(v2, 7n) + rotl64(v3, 12n) + rotl64(v4, 18n)) & MASK64;
    hash = mergeRound64(hash, v1);
    hash = mergeRound64(hash, v2);
    hash = mergeRound64(hash, v3);
    hash = mergeRound64(hash, v4);
  } else {
    hash = (seed + PRIME64_5) & MASK64;
  }

  hash = (hash + BigInt(length)) & MASK64;

  while (offset + 8 <= length) {
    hash ^= round64(0n, buffer.readBigUInt64LE(offset));
    hash = (rotl64(hash, 27n) * PRIME64_1 + PRIME64_4) & MASK64;
    offset += 8;
  }
  if (offset + 4 <= length) {
    hash ^= (BigInt(buffer.readUInt32LE(offset)) * PRIME64_1) & MASK64;
    hash = (rotl64(hash, 23n) * PRIME64_2 + PRIME64_3) & MASK64;
    offset += 4;
  }
  while (offset < length) {
    hash ^= (BigInt(buffer[offset]!) * PRIME64_5) & MASK64;
    hash = (rotl64(hash, 11n) * PRIME64_1) & MASK64;
    offset += 1;
  }

  hash ^= hash >> 33n;
  hash = (hash * PRIME64_2) & MASK64;
  hash ^= hash >> 29n;
  hash = (hash * PRIME64_3) & MASK64;
  hash ^= hash >> 32n;
  return hash & MASK64;
}

export function extractFirstUserText(body: JsonObject): string {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (const message of messages) {
    if (!isObject(message) || message.role !== "user") continue;
    if (typeof message.content === "string") return message.content;
    if (!Array.isArray(message.content)) continue;
    let fallback = "";
    for (const block of message.content) {
      if (!isObject(block) || block.type !== "text" || typeof block.text !== "string") continue;
      if (!fallback) fallback = block.text;
      if (!/^<system-reminder>/i.test(block.text.trim())) return block.text;
    }
    if (fallback) return fallback;
  }
  return "";
}

/** Computes the 3-hex cc_version build fingerprint suffix from UTF-16 units 4, 7, and 20. */
export function computeBuildHash(firstUserText: string, version = CLAUDE_CLI_VERSION): string {
  const sampled = FINGERPRINT_POSITIONS.map((index) => (index < firstUserText.length ? firstUserText.charAt(index) : "0")).join("");
  return createHash("sha256").update(`${FINGERPRINT_SALT}${sampled}${version}`, "utf8").digest("hex").slice(0, 3);
}

/** Computes the 5-hex CCH value over a normalized view (model emptied, max_tokens removed). */
export function computeCch(serializedBody: string): string {
  const normalized = serializedBody
    .replace(/"model":"[^"]*"/g, '"model":""')
    .replace(/"max_tokens":\d+,|,?"max_tokens":\d+/g, "");
  const hash = xxHash64(Buffer.from(normalized, "utf8"), CCH_SEED);
  return (hash & 0xfffffn).toString(16).padStart(5, "0");
}

function hasBillingBlock(system: unknown): boolean {
  if (typeof system === "string") return system.startsWith(BILLING_PREFIX);
  if (Array.isArray(system)) {
    return system.some((item) => isObject(item) && typeof item.text === "string" && item.text.startsWith(BILLING_PREFIX));
  }
  return false;
}

/** Computes a deterministic RFC 4122 v4 UUID from namespace, account ID, API key ID, and session digest. */
export function stableOAuthSessionId(namespace: string, accountId: string, keyId: string, sessionDigest: Buffer): string {
  const bytes = Buffer.from(createHash("sha256").update(JSON.stringify([namespace, accountId, keyId])).update(sessionDigest).digest());
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Computes a deterministic 64-hex device ID for an OAuth account when none is stored. */
export function stableClaudeDeviceId(accountId: string): string {
  return createHash("sha256").update(`claude-oauth-device:${accountId}`, "utf8").digest("hex");
}

/**
 * Adds Claude Code OAuth metadata.user_id and the signed x-anthropic-billing-header
 * system block to an Anthropic Messages body.
 */
export function claudeOAuthBody(
  body: JsonObject,
  meta?: GrantMeta,
  options?: { accountId?: string | undefined; keyId?: string | undefined; sessionDigest?: Buffer | undefined },
): { serialized: string; sessionId: string } {
  const sessionId =
    options?.accountId && options?.keyId && options?.sessionDigest
      ? stableOAuthSessionId("claude-oauth", options.accountId, options.keyId, options.sessionDigest)
      : randomUUID();
  const deviceId =
    meta?.claudeDeviceId && /^[0-9a-f]{64}$/.test(meta.claudeDeviceId)
      ? meta.claudeDeviceId
      : options?.accountId
        ? stableClaudeDeviceId(options.accountId)
        : randomBytes(32).toString("hex");
  const accountUuid = meta?.claudeAccountUuid ?? "";
  const existingMetadata = isObject(body.metadata) ? body.metadata : {};
  const userIdJson = JSON.stringify({ device_id: deviceId, account_uuid: accountUuid, session_id: sessionId });

  const next: JsonObject = {
    ...body,
    metadata: { ...existingMetadata, user_id: userIdJson },
  };

  if (!hasBillingBlock(next.system)) {
    const fp3 = computeBuildHash(extractFirstUserText(body), CLAUDE_CLI_VERSION);
    const billingBlock = { type: "text", text: `${BILLING_PREFIX} cc_version=${CLAUDE_CLI_VERSION}.${fp3}; cc_entrypoint=cli; cch=00000;` };
    if (typeof next.system === "string" && next.system.length > 0) {
      next.system = [billingBlock, { type: "text", text: next.system }];
    } else if (Array.isArray(next.system)) {
      next.system = [billingBlock, ...next.system];
    } else {
      next.system = [billingBlock];
    }
  }

  const placeholder = JSON.stringify(next);
  if (!placeholder.includes("cch=00000;")) {
    return { serialized: placeholder, sessionId };
  }
  const cch = computeCch(placeholder);
  return { serialized: placeholder.replace("cch=00000;", `cch=${cch};`), sessionId };
}
