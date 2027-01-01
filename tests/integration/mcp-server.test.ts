import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { ApiKeys } from "../../server/api-keys.ts";
import { Combos } from "../../server/combos.ts";
import { Modifiers } from "../../server/modifiers.ts";
import { PromptPacks } from "../../server/prompt-packs.ts";
import { readAuthorizedSkill } from "../../server/mcp/skills.ts";
import { Providers } from "../../server/providers.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { SessionBindings } from "../../server/session-bindings.ts";
import { tempDir } from "../support/temp.ts";
import { Client, startTing, type TestInstance } from "../support/ting.ts";

let ting: TestInstance;
let admin: Client;
let keys: ApiKeys;
let packs: PromptPacks;
let modifiers: Modifiers;
let combos: Combos;
let sessions: SessionBindings;
let modelId: string;
let keyA: { id: string; secret: string };
let keyB: { id: string; secret: string };

beforeEach(async () => {
  ting = await startTing();
  admin = new Client(ting.origin);
  await admin.login();
  keys = new ApiKeys(ting.db);
  packs = new PromptPacks(ting.db);
  modifiers = new Modifiers(ting.db);
  const secrets = new SecretStore(ting.db, join(ting.dataDir, "provider.key"));
  const providers = new Providers(ting.db, secrets, new Set());
  const provider = providers.create({ name: "p", format: "openai-chat", baseUrl: "https://api.example.com/v1" });
  providers.setModels(provider.id, [{ upstreamModel: "m1" }]);
  combos = new Combos(ting.db, providers);
  modelId = combos.selectable()[0]!.id;
  sessions = new SessionBindings(ting.db);
  const a = keys.create("key-a");
  const b = keys.create("key-b");
  keyA = { id: a.key.id, secret: a.secret };
  keyB = { id: b.key.id, secret: b.secret };
});

afterEach(() => ting.stop());

async function mcpPost(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; text: string; json: any }> {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: raw,
  });
  const text = await res.text();
  let json: any = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: res.status, headers: res.headers, text, json };
}

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

test("serves root and runtime-prefixed /mcp with X-Accel-Buffering: no, and refuses /setup/mcp", async () => {
  // Root mount
  const rootRes = await mcpPost(`${ting.origin}/mcp`, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: `Bearer ${keyA.secret}` });
  assert.equal(rootRes.status, 200);
  assert.equal(rootRes.headers.get("x-accel-buffering"), "no");
  assert.equal(rootRes.headers.get("cache-control"), "no-store");
  assert.equal(rootRes.headers.get("mcp-session-id"), null);
  const rootTools = rootRes.text;
  assert.equal(rootRes.json.result.tools.length, 2);

  // /setup/mcp is refused
  const setupRes = await mcpPost(`${ting.origin}/setup/mcp`, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: `Bearer ${keyA.secret}` });
  assert.equal(setupRes.status, 404);

  // Runtime-prefixed mount (direct and reverse-proxy stripped)
  ting.publicUrl.set(`${ting.origin}/tools/ting`);
  const prefixedRes = await mcpPost(`${ting.origin}/tools/ting/mcp`, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: `Bearer ${keyA.secret}` });
  assert.equal(prefixedRes.status, 200);
  assert.equal(prefixedRes.headers.get("x-accel-buffering"), "no");
  assert.equal(prefixedRes.text, rootTools, "tools/list is byte-stable across mounts");

  const strippedRes = await mcpPost(
    `${ting.origin}/mcp`,
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
    { authorization: `Bearer ${keyA.secret}`, "x-forwarded-prefix": "/tools/ting", "x-ting-original-uri": "/tools/ting/mcp" },
  );
  assert.equal(strippedRes.status, 200);
  assert.equal(strippedRes.text, rootTools);

  // Wrong mount returns 404
  const wrongMount = await mcpPost(`${ting.origin}/mcp`, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: `Bearer ${keyA.secret}` });
  assert.equal(wrongMount.status, 404);
});

test("handles GET/DELETE with 405, Origin checks with 403, Accept with 406, and notifications with 202", async () => {
  for (const method of ["GET", "DELETE"]) {
    const res = await fetch(`${ting.origin}/mcp`, { method, headers: { authorization: `Bearer ${keyA.secret}` } });
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.get("allow"), "POST");
    assert.equal(res.headers.get("x-accel-buffering"), "no");
  }

  // Invalid Origin refused with 403 before auth
  const badOrigin = await mcpPost(`${ting.origin}/mcp`, { jsonrpc: "2.0", id: 1, method: "ping" }, { origin: "https://evil.example" });
  assert.equal(badOrigin.status, 403);

  // Cross-site Sec-Fetch-Site refused even without Origin
  const crossSite = await mcpPost(`${ting.origin}/mcp`, { jsonrpc: "2.0", id: 1, method: "ping" }, { "sec-fetch-site": "cross-site" });
  assert.equal(crossSite.status, 403);

  // Valid Origin passes
  const goodOrigin = await mcpPost(`${ting.origin}/mcp`, { jsonrpc: "2.0", id: 1, method: "ping" }, { origin: ting.origin, authorization: `Bearer ${keyA.secret}` });
  assert.equal(goodOrigin.status, 200);
  assert.deepEqual(goodOrigin.json.result, {});

  // Incompatible Accept returns 406
  const badAccept = await mcpPost(`${ting.origin}/mcp`, { jsonrpc: "2.0", id: 1, method: "ping" }, { accept: "text/plain", authorization: `Bearer ${keyA.secret}` });
  assert.equal(badAccept.status, 406);

  // 2025-11-25 initialize & notifications/initialized (202 Accepted)
  const initRes = await mcpPost(`${ting.origin}/mcp`, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
  }, { authorization: `Bearer ${keyA.secret}` });
  assert.equal(initRes.status, 200);
  assert.equal(initRes.json.result.protocolVersion, "2025-11-25");
  assert.equal(initRes.headers.get("mcp-session-id"), null);

  const notifRes = await mcpPost(`${ting.origin}/mcp`, { jsonrpc: "2.0", method: "notifications/initialized" }, { authorization: `Bearer ${keyA.secret}` });
  assert.equal(notifRes.status, 202);
  assert.equal(notifRes.text, "");

  // 2026-07-28 stateless server/discover & header/meta errors
  const discRes = await mcpPost(`${ting.origin}/mcp`, {
    jsonrpc: "2.0",
    id: "d1",
    method: "server/discover",
    params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
  }, { authorization: `Bearer ${keyA.secret}`, "mcp-protocol-version": "2026-07-28", "mcp-method": "server/discover" });
  assert.equal(discRes.status, 200);
  assert.equal(discRes.json.result.resultType, "complete");
  assert.ok(discRes.json.result.supportedVersions.includes("2026-07-28"));

  // Header/body version mismatch -> 400 with -32020 (HeaderMismatch)
  const mismatchRes = await mcpPost(`${ting.origin}/mcp`, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
    params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2025-11-25" } },
  }, { authorization: `Bearer ${keyA.secret}`, "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" });
  assert.equal(mismatchRes.status, 400);
  assert.equal(mismatchRes.json.error.code, -32020);

  // Unsupported version -> 400 with -32022 and supported list
  const unsupportedRes = await mcpPost(`${ting.origin}/mcp`, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/list",
  }, { authorization: `Bearer ${keyA.secret}`, "mcp-protocol-version": "2020-01-01" });
  assert.equal(unsupportedRes.status, 400);
  assert.equal(unsupportedRes.json.error.code, -32022);
  assert.deepEqual(unsupportedRes.json.error.data.requested, "2020-01-01");
  assert.ok(Array.isArray(unsupportedRes.json.error.data.supported));

  const unsupportedMetaRes = await mcpPost(`${ting.origin}/mcp`, {
    jsonrpc: "2.0",
    id: "3b",
    method: "tools/list",
    params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2020-02-02" } },
  }, { authorization: `Bearer ${keyA.secret}` });
  assert.equal(unsupportedMetaRes.status, 400);
  assert.equal(unsupportedMetaRes.json.error.code, -32022);

  // Missing required MCP-Protocol-Version in modern era -> 400 -32020
  const missingProtoOnMeta = await mcpPost(`${ting.origin}/mcp`, {
    jsonrpc: "2.0",
    id: "m1",
    method: "tools/list",
    params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
  }, { authorization: `Bearer ${keyA.secret}`, "mcp-method": "tools/list" });
  assert.equal(missingProtoOnMeta.status, 400);
  assert.equal(missingProtoOnMeta.json.error.code, -32020);

  const missingProtoOnDiscover = await mcpPost(`${ting.origin}/mcp`, {
    jsonrpc: "2.0",
    id: "m2",
    method: "server/discover",
  }, { authorization: `Bearer ${keyA.secret}`, "mcp-method": "server/discover" });
  assert.equal(missingProtoOnDiscover.status, 400);
  assert.equal(missingProtoOnDiscover.json.error.code, -32020);

  // Missing required Mcp-Method in modern era -> 400 -32020
  const missingMethodHdr = await mcpPost(`${ting.origin}/mcp`, {
    jsonrpc: "2.0",
    id: "m3",
    method: "tools/list",
  }, { authorization: `Bearer ${keyA.secret}`, "mcp-protocol-version": "2026-07-28" });
  assert.equal(missingMethodHdr.status, 400);
  assert.equal(missingMethodHdr.json.error.code, -32020);

  // Mismatched Mcp-Method / Mcp-Name -> 400 -32020
  const badMethodHdr = await mcpPost(`${ting.origin}/mcp`, { jsonrpc: "2.0", id: 4, method: "tools/list" }, { authorization: `Bearer ${keyA.secret}`, "mcp-protocol-version": "2026-07-28", "mcp-method": "ping" });
  assert.equal(badMethodHdr.status, 400);
  assert.equal(badMethodHdr.json.error.code, -32020);

  const badNameHdr = await mcpPost(`${ting.origin}/mcp`, {
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "ting_router_retrieve_context", arguments: { hash: "x" } },
  }, { authorization: `Bearer ${keyA.secret}`, "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "other_tool" });
  assert.equal(badNameHdr.status, 400);
  assert.equal(badNameHdr.json.error.code, -32020);

  // Missing required Mcp-Name on tools/call, resources/read, prompts/get -> 400 -32020
  for (const [method, params] of [
    ["tools/call", { name: "ting_router_retrieve_context", arguments: { hash: "x" } }],
    ["resources/read", { uri: "file:///a.txt" }],
    ["prompts/get", { name: "greeting" }],
  ] as const) {
    const missingName = await mcpPost(`${ting.origin}/mcp`, { jsonrpc: "2.0", id: method, method, params }, {
      authorization: `Bearer ${keyA.secret}`,
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
    });
    assert.equal(missingName.status, 400, method);
    assert.equal(missingName.json.error.code, -32020, method);
  }

  // Base64-encoded Mcp-Name matches body target; malformed base64 rejected with 400 -32020
  const b64Tool = await mcpPost(`${ting.origin}/mcp`, {
    jsonrpc: "2.0",
    id: "b1",
    method: "tools/call",
    params: { name: "ting_router_retrieve_context", arguments: { hash: "x" } },
  }, {
    authorization: `Bearer ${keyA.secret}`,
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": "tools/call",
    "mcp-name": `=?base64?${Buffer.from("ting_router_retrieve_context", "utf8").toString("base64")}?=`,
  });
  assert.equal(b64Tool.status, 200);
  assert.equal(b64Tool.json.result.structuredContent.error, "not_found");

  const b64NonAsciiUri = "file:///docs/世界.txt";
  const b64Resource = await mcpPost(`${ting.origin}/mcp`, {
    jsonrpc: "2.0",
    id: "b2",
    method: "resources/read",
    params: { uri: b64NonAsciiUri },
  }, {
    authorization: `Bearer ${keyA.secret}`,
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": "resources/read",
    "mcp-name": `=?base64?${Buffer.from(b64NonAsciiUri, "utf8").toString("base64")}?=`,
  });
  assert.equal(b64Resource.status, 404);
  assert.equal(b64Resource.json.error.code, -32601);

  const b64Malformed = await mcpPost(`${ting.origin}/mcp`, {
    jsonrpc: "2.0",
    id: "b3",
    method: "tools/call",
    params: { name: "ting_router_retrieve_context", arguments: { hash: "x" } },
  }, {
    authorization: `Bearer ${keyA.secret}`,
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": "tools/call",
    "mcp-name": "=?base64?not-valid!?=",
  });
  assert.equal(b64Malformed.status, 400);
  assert.equal(b64Malformed.json.error.code, -32020);

  // Unknown method: 404 -32601 in 2026-07-28, 200 -32601 in legacy era
  const modernUnknown = await mcpPost(`${ting.origin}/mcp`, {
    jsonrpc: "2.0",
    id: "u1",
    method: "unknown/method",
  }, {
    authorization: `Bearer ${keyA.secret}`,
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": "unknown/method",
  });
  assert.equal(modernUnknown.status, 404);
  assert.equal(modernUnknown.json.error.code, -32601);

  const promptsUnknown = await mcpPost(`${ting.origin}/mcp`, {
    jsonrpc: "2.0",
    id: "u2",
    method: "prompts/get",
    params: { name: "greeting" },
  }, {
    authorization: `Bearer ${keyA.secret}`,
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": "prompts/get",
    "mcp-name": "greeting",
  });
  assert.equal(promptsUnknown.status, 404);
  assert.equal(promptsUnknown.json.error.code, -32601);

  const legacyUnknown = await mcpPost(`${ting.origin}/mcp`, {
    jsonrpc: "2.0",
    id: "u3",
    method: "unknown/method",
  }, {
    authorization: `Bearer ${keyA.secret}`,
    "mcp-protocol-version": "2025-11-25",
  });
  assert.equal(legacyUnknown.status, 200);
  assert.equal(legacyUnknown.json.error.code, -32601);

  const legacyNoHeadersUnknown = await mcpPost(`${ting.origin}/mcp`, {
    jsonrpc: "2.0",
    id: "u4",
    method: "unknown/method",
  }, { authorization: `Bearer ${keyA.secret}` });
  assert.equal(legacyNoHeadersUnknown.status, 200);
  assert.equal(legacyNoHeadersUnknown.json.error.code, -32601);

  // Batch & invalid JSON
  const batchRes = await mcpPost(`${ting.origin}/mcp`, [{ jsonrpc: "2.0", id: 1, method: "ping" }], { authorization: `Bearer ${keyA.secret}` });
  assert.equal(batchRes.status, 400);
  assert.equal(batchRes.json.error.code, -32600);

  const invalidJson = await mcpPost(`${ting.origin}/mcp`, "{broken", { authorization: `Bearer ${keyA.secret}` });
  assert.equal(invalidJson.status, 400);
  assert.equal(invalidJson.json.error.code, -32700);
});

test("enforces Bearer inference key only (refusing admin cookie and X-API-Key), size limits, WorkBudget, and rate limiting", async () => {
  // Admin cookie alone is refused
  const cookieOnly = await mcpPost(`${ting.origin}/mcp`, { jsonrpc: "2.0", id: 1, method: "ping" }, { cookie: admin.cookie });
  assert.equal(cookieOnly.status, 401);
  assert.match(cookieOnly.headers.get("www-authenticate") ?? "", /^Bearer /);

  // X-API-Key alone is refused
  const xApiKey = await mcpPost(`${ting.origin}/mcp`, { jsonrpc: "2.0", id: 1, method: "ping" }, { "x-api-key": keyA.secret });
  assert.equal(xApiKey.status, 401);

  // Disabled and revoked keys refused
  keys.update(keyB.id, { enabled: false });
  assert.equal((await mcpPost(`${ting.origin}/mcp`, { jsonrpc: "2.0", id: 1, method: "ping" }, { authorization: `Bearer ${keyB.secret}` })).status, 401);
  keys.revoke(keyB.id);
  assert.equal((await mcpPost(`${ting.origin}/mcp`, { jsonrpc: "2.0", id: 1, method: "ping" }, { authorization: `Bearer ${keyB.secret}` })).status, 401);

  // Oversized body returns 413
  const oversized = await mcpPost(`${ting.origin}/mcp`, { jsonrpc: "2.0", id: 1, method: "ping", pad: "a".repeat(70 * 1024) }, { authorization: `Bearer ${keyA.secret}` });
  assert.equal(oversized.status, 413);

  // Rate limiting on repeated invalid Bearer attempts
  let limited = false;
  for (let i = 0; i < 30; i++) {
    const res = await mcpPost(`${ting.origin}/mcp`, { jsonrpc: "2.0", id: 1, method: "ping" }, { authorization: "Bearer tr_invalid_token_value" });
    if (res.status === 429) {
      assert.ok(Number(res.headers.get("retry-after")) >= 1);
      limited = true;
      break;
    }
    assert.equal(res.status, 401);
  }
  assert.equal(limited, true, "repeated invalid Bearer attempts trigger 429");

  // Valid key still works on another check via tiny-budget instance
  const tight = await startTing({ limits: { maxWorkBytes: 100 } });
  try {
    const tightKey = new ApiKeys(tight.db).create("tight").secret;
    const busyRes = await mcpPost(`${tight.origin}/mcp`, { jsonrpc: "2.0", id: 1, method: "tools/list", pad: "x".repeat(200) }, { authorization: `Bearer ${tightKey}` });
    assert.equal(busyRes.status, 503);
    assert.equal(busyRes.json.error.code, "server_busy");
  } finally {
    await tight.stop();
  }
});

test("ting_router_read_skill enforces least-privilege authorization, deterministic omitted version, indistinguishability, and zero filesystem reads", async () => {
  const inlineText = "INLINE_SECRET_BODY_DO_NOT_EXPOSE";
  const recallV1 = "RECALL_V1_BODY_TEXT";
  const recallV2 = "RECALL_V2_BODY_TEXT";
  packs.create({ slug: "inline-only", name: "Inline", content: inlineText, description: "Inline skill" });
  const skill = packs.create({ slug: "alpha", name: "Alpha", content: recallV1, description: "Alpha v1" });
  packs.update(skill.id, { content: recallV2, description: "Alpha v2" });
  // Simulate a stored files_manifest containing an auxiliary file path that actually exists on disk.
  const decoyDir = tempDir();
  const decoyPath = join(decoyDir.path, "references");
  mkdirSync(decoyPath, { recursive: true });
  writeFileSync(join(decoyPath, "extra.md"), "DISK_FILE_MUST_NOT_BE_READ");
  const extraPack = packs.create({ slug: "aux", name: "Aux", content: "AUX_MAIN_TEXT", description: "Aux skill" });
  const auxManifest = JSON.stringify(["SKILL.md", "references/extra.md"]);
  // Recreate with direct SQL to avoid immutable update trigger.
  ting.db.prepare("DELETE FROM prompt_pack_versions WHERE pack_id = ?").run(extraPack.id);
  ting.db.prepare("INSERT INTO prompt_pack_versions (pack_id, version, upstream_ref, sha256, content, created_at, description, files_manifest) VALUES (?, 1, NULL, ?, ?, 1, ?, ?)").run(
    extraPack.id,
    sha256("AUX_MAIN_TEXT"),
    "AUX_MAIN_TEXT",
    "Aux skill",
    auxManifest,
  );

  // Create profile with inline-only + alpha@v1 (recallable) + aux@v1 (recallable), attach to enabled Combo
  const profile = modifiers.create({
    name: "MCP Profile",
    rules: [
      { type: "prompt-pack", version: 1, options: { pack: "inline-only", version: 1, mode: "inline" } },
      { type: "prompt-pack", version: 1, options: { pack: "alpha", version: 1, mode: "recallable" } },
      { type: "prompt-pack", version: 1, options: { pack: "aux", version: 1, mode: "recallable" } },
    ],
  });
  const combo = combos.create({ alias: "mcp-combo", candidates: [modelId], profileId: profile.id });

  // Pin Key A's session to revision 1 (alpha v1 recallable)
  sessions.resolve(keyA.id, combo.id, "mcp-combo", { source: "ting", digest: Buffer.alloc(32, 1) });

  // Upgrade profile to revision 2 (alpha v2 recallable); now current revision authorizes v2 only,
  // while Key A's session binding still authorizes v1!
  modifiers.update(profile.id, {
    rules: [
      { type: "prompt-pack", version: 1, options: { pack: "inline-only", version: 1, mode: "inline" } },
      { type: "prompt-pack", version: 1, options: { pack: "alpha", version: 2, mode: "recallable" } },
      { type: "prompt-pack", version: 1, options: { pack: "aux", version: 1, mode: "recallable" } },
    ],
  });

  const callTool = (secret: string, name: string, args: Record<string, unknown>) =>
    mcpPost(`${ting.origin}/mcp`, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, { authorization: `Bearer ${secret}` });

  // Key A can read pinned v1 AND current v2.
  const aV1 = await callTool(keyA.secret, "ting_router_read_skill", { skill: "alpha", version: 1 });
  assert.equal(aV1.status, 200);
  assert.equal(aV1.json.result.isError, false);
  assert.equal(aV1.json.result.structuredContent.content, recallV1);
  assert.equal(aV1.json.result.structuredContent.version, 1);

  const aV2 = await callTool(keyA.secret, "ting_router_read_skill", { skill: "alpha", version: 2 });
  assert.equal(aV2.json.result.isError, false);
  assert.equal(aV2.json.result.structuredContent.content, recallV2);

  // Without version: picks highest authorized version deterministically (v2 for both A and B).
  const aDefault = await callTool(keyA.secret, "ting_router_read_skill", { skill: "alpha" });
  assert.equal(aDefault.json.result.structuredContent.version, 2);

  // Key B can read current v2, CANNOT read Key A's pinned v1.
  const bV2 = await callTool(keyB.secret, "ting_router_read_skill", { skill: "alpha", version: 2 });
  assert.equal(bV2.json.result.isError, false);
  assert.equal(bV2.json.result.structuredContent.content, recallV2);

  const bV1 = await callTool(keyB.secret, "ting_router_read_skill", { skill: "alpha", version: 1 });
  const nonexistent = await callTool(keyB.secret, "ting_router_read_skill", { skill: "does-not-exist", version: 1 });
  const inlineDenied = await callTool(keyA.secret, "ting_router_read_skill", { skill: "inline-only", version: 1 });
  const auxUnstored = await callTool(keyA.secret, "ting_router_read_skill", { skill: "aux", version: 1, path: "references/extra.md" });

  // Unauthorized, nonexistent, inline-only, and unstored auxiliary files are indistinguishable.
  for (const res of [bV1, nonexistent, inlineDenied, auxUnstored]) {
    assert.deepEqual(res.json.result, nonexistent.json.result);
    assert.equal(res.json.result.isError, true);
    assert.deepEqual(res.json.result.structuredContent, { ok: false, error: "not_found" });
  }
  assert.ok(!auxUnstored.text.includes("DISK_FILE_MUST_NOT_BE_READ"));
  assert.ok(!inlineDenied.text.includes(inlineText));

  // Path traversal rejected cleanly
  for (const badPath of ["../secret.md", "/etc/passwd", "references\\extra.md", "a\0b"]) {
    const res = await callTool(keyA.secret, "ting_router_read_skill", { skill: "alpha", version: 2, path: badPath });
    assert.equal(res.json.result.isError, true, badPath);
    assert.equal(res.json.result.structuredContent.error, "invalid_path", badPath);
  }

  // Disabled Combo withdraws current-revision access; Key A's pinned v1 also withdrawn while Combo disabled.
  combos.update(combo.id, { enabled: false });
  assert.deepEqual((await callTool(keyB.secret, "ting_router_read_skill", { skill: "alpha", version: 2 })).json.result, nonexistent.json.result);
  assert.deepEqual((await callTool(keyA.secret, "ting_router_read_skill", { skill: "alpha", version: 1 })).json.result, nonexistent.json.result);

  // Re-enable Combo and disable profile: current revision no longer exposed to Key B,
  // but Key A's pinned v1 stays readable!
  combos.update(combo.id, { enabled: true });
  modifiers.update(profile.id, { enabled: false });
  assert.deepEqual((await callTool(keyB.secret, "ting_router_read_skill", { skill: "alpha", version: 2 })).json.result, nonexistent.json.result);
  assert.equal((await callTool(keyA.secret, "ting_router_read_skill", { skill: "alpha", version: 1 })).json.result.structuredContent.content, recallV1);
  assert.equal((await callTool(keyA.secret, "ting_router_read_skill", { skill: "alpha" })).json.result.structuredContent.version, 1, "omitted version picks highest authorized for Key A");

  // ting_router_retrieve_context returns structured not_found until Phase 2.
  const retrieve = await callTool(keyA.secret, "ting_router_retrieve_context", { hash: "deadbeef", query: "line", offset: 0, limit: 100 });
  assert.equal(retrieve.status, 200);
  assert.equal(retrieve.json.result.isError, true);
  assert.deepEqual(retrieve.json.result.structuredContent, { ok: false, error: "not_found" });

  // No secrets or skill bodies in console log.
  const consoleRes = await admin.send("GET", "/api/console");
  assert.ok(!consoleRes.text.includes(keyA.secret));
  assert.ok(!consoleRes.text.includes(recallV1));
  assert.ok(!consoleRes.text.includes(recallV2));
  assert.ok(!consoleRes.text.includes(inlineText));
  decoyDir.remove();
});

test("authorizedRecallableVersions deduplicates distinct (profile_id, revision) pairs across many session bindings", () => {
  const skill = packs.create({ slug: "dedup-skill", name: "Dedup", content: "V1_TEXT", description: "Dedup v1" });
  packs.update(skill.id, { content: "V2_TEXT", description: "Dedup v2" });
  const profile = modifiers.create({
    name: "Dedup Profile",
    rules: [{ type: "prompt-pack", version: 1, options: { pack: "dedup-skill", version: 1, mode: "recallable" } }],
  });
  const combo = combos.create({ alias: "dedup-combo", candidates: [modelId], profileId: profile.id });

  // Create 200 distinct session bindings for keyA all pinned to (profile.id, revision 1).
  for (let i = 0; i < 200; i++) {
    const digest = createHash("sha256").update(`session-${i}`).digest();
    sessions.resolve(keyA.id, combo.id, "dedup-combo", { source: "ting", digest });
  }

  const countRuleParses = (fn: () => ReturnType<typeof readAuthorizedSkill>) => {
    const originalParse = JSON.parse;
    let parses = 0;
    JSON.parse = function (this: unknown, text: string, reviver?: Parameters<typeof JSON.parse>[1]) {
      if (typeof text === "string" && text.includes('"prompt-pack"')) parses += 1;
      return originalParse.call(this, text, reviver);
    } as typeof JSON.parse;
    try {
      return { outcome: fn(), parses };
    } finally {
      JSON.parse = originalParse;
    }
  };

  // (a) Pinned revision 1 equals current revision 1 -> parse rules exactly once.
  const sameRev = countRuleParses(() =>
    readAuthorizedSkill(ting.db, packs, keyA.id, { skill: "dedup-skill", version: 1 }, () => true),
  );
  assert.equal(sameRev.outcome.ok, true);
  assert.equal(sameRev.parses, 1, `expected 1 rule parse when 200 bindings share current revision, got ${sameRev.parses}`);

  // (b) Upgrade profile to revision 2: 200 bindings on rev 1 + current rev 2 -> parse rules exactly twice.
  modifiers.update(profile.id, {
    rules: [{ type: "prompt-pack", version: 1, options: { pack: "dedup-skill", version: 2, mode: "recallable" } }],
  });
  const twoRevs = countRuleParses(() =>
    readAuthorizedSkill(ting.db, packs, keyA.id, { skill: "dedup-skill", version: 1 }, () => true),
  );
  assert.equal(twoRevs.outcome.ok, true);
  assert.equal(twoRevs.parses, 2, `expected 2 rule parses for 2 distinct revisions across 200 bindings, got ${twoRevs.parses}`);

  // keyA still has v1 and v2; keyB has v2 only.
  const keyAV2 = readAuthorizedSkill(ting.db, packs, keyA.id, { skill: "dedup-skill", version: 2 }, () => true);
  assert.equal(keyAV2.ok, true);
  const keyBV1 = readAuthorizedSkill(ting.db, packs, keyB.id, { skill: "dedup-skill", version: 1 }, () => true);
  assert.equal(keyBV1.ok, false);
  const keyBV2 = readAuthorizedSkill(ting.db, packs, keyB.id, { skill: "dedup-skill", version: 2 }, () => true);
  assert.equal(keyBV2.ok, true);
});
