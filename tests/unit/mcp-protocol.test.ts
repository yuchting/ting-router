import assert from "node:assert/strict";
import { test } from "node:test";
import { NotFoundContextBackend, type RetrieveContextBackend, type RetrieveContextQuery, type RetrieveContextResult } from "../../server/mcp/context.ts";
import {
  buildDiscoverResult,
  buildInitializeResult,
  buildToolsListResult,
  decodeMcpHeaderValue,
  MCP_SERVER_INFO,
  MCP_TOOLS,
  negotiateInitializeVersion,
  resolveRequestVersion,
  SUPPORTED_MCP_VERSIONS,
} from "../../server/mcp/protocol.ts";

test("supported MCP protocol versions cover both 2026-07-28 stateless and legacy handshake eras", () => {
  assert.deepEqual([...SUPPORTED_MCP_VERSIONS], ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"]);
  assert.equal(negotiateInitializeVersion("2025-11-25"), "2025-11-25");
  assert.equal(negotiateInitializeVersion("2025-06-18"), "2025-06-18");
  assert.equal(negotiateInitializeVersion("2025-03-26"), "2025-03-26");
  // Unknown legacy version falls back to latest legacy handshake revision.
  assert.equal(negotiateInitializeVersion("2024-11-05"), "2025-11-25");
  assert.equal(negotiateInitializeVersion(undefined), "2025-11-25");
});

test("resolveRequestVersion validates header and _meta protocolVersion consistency", () => {
  assert.deepEqual(resolveRequestVersion("2026-07-28", { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } }), { ok: true, version: "2026-07-28", modern: true });
  assert.deepEqual(resolveRequestVersion("2026-07-28", {}), { ok: true, version: "2026-07-28", modern: true });
  assert.deepEqual(resolveRequestVersion("2025-11-25", {}), { ok: true, version: "2025-11-25", modern: false });
  assert.deepEqual(resolveRequestVersion(undefined, {}), { ok: true, version: "2025-11-25", modern: false });

  // Missing MCP-Protocol-Version header when _meta declares 2026-07-28 is HeaderMismatch (-32020).
  const missingHeader = resolveRequestVersion(undefined, { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } });
  assert.equal(missingHeader.ok, false);
  if (!missingHeader.ok) assert.equal(missingHeader.code, -32020);

  // Mismatch between header and body _meta is HeaderMismatch (-32020).
  const mismatch = resolveRequestVersion("2026-07-28", { _meta: { "io.modelcontextprotocol/protocolVersion": "2025-11-25" } });
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.equal(mismatch.code, -32020);

  // Unsupported version is -32022 with supported list and requested value.
  const unsupported = resolveRequestVersion("1999-01-01", {});
  assert.equal(unsupported.ok, false);
  if (!unsupported.ok) {
    assert.equal(unsupported.code, -32022);
    assert.deepEqual(unsupported.data, { supported: [...SUPPORTED_MCP_VERSIONS], requested: "1999-01-01" });
  }
  const unsupportedMeta = resolveRequestVersion(undefined, { _meta: { "io.modelcontextprotocol/protocolVersion": "2099-01-01" } });
  assert.equal(unsupportedMeta.ok, false);
  if (!unsupportedMeta.ok) assert.equal(unsupportedMeta.code, -32022);
});

test("decodeMcpHeaderValue handles plain ASCII, RFC 4648 base64 sentinel UTF-8, and rejects invalid encodings", () => {
  assert.deepEqual(decodeMcpHeaderValue("us-west1"), { ok: true, value: "us-west1" });
  assert.deepEqual(decodeMcpHeaderValue("ting_router_read_skill"), { ok: true, value: "ting_router_read_skill" });
  assert.deepEqual(decodeMcpHeaderValue("file:///projects/myapp/config.json"), { ok: true, value: "file:///projects/myapp/config.json" });
  assert.deepEqual(decodeMcpHeaderValue("=?base64?SGVsbG8sIOS4lueVjA==?="), { ok: true, value: "Hello, 世界" });
  assert.deepEqual(decodeMcpHeaderValue("=?base64?IHBhZGRlZCA=?="), { ok: true, value: " padded " });
  assert.deepEqual(decodeMcpHeaderValue("=?base64?bGluZTEKbGluZTI=?="), { ok: true, value: "line1\nline2" });
  assert.deepEqual(decodeMcpHeaderValue("=?base64?PT9iYXNlNjQ/bGl0ZXJhbD89?="), { ok: true, value: "=?base64?literal?=" });
  // Case-sensitive sentinel prefix: uppercase is plain ASCII, not decoded.
  assert.deepEqual(decodeMcpHeaderValue("=?BASE64?YWJj?="), { ok: true, value: "=?BASE64?YWJj?=" });
  // Malformed base64, non-canonical padding bits, invalid UTF-8, and control chars are rejected.
  assert.equal(decodeMcpHeaderValue("=?base64?not-valid!?=").ok, false);
  assert.equal(decodeMcpHeaderValue("=?base64?ABC?=").ok, false);
  assert.equal(decodeMcpHeaderValue("=?base64?AB==?=").ok, false);
  assert.equal(decodeMcpHeaderValue("=?base64?//8=?=").ok, false);
  assert.equal(decodeMcpHeaderValue("bad\nvalue").ok, false);
  assert.equal(decodeMcpHeaderValue("bad\u007fvalue").ok, false);
  assert.equal(decodeMcpHeaderValue("café").ok, false);
});

test("server/discover and initialize results match 2026-07-28 and legacy shapes", () => {
  const discover = buildDiscoverResult();
  assert.deepEqual(discover, {
    resultType: "complete",
    supportedVersions: [...SUPPORTED_MCP_VERSIONS],
    capabilities: { tools: {} },
    _meta: { "io.modelcontextprotocol/serverInfo": MCP_SERVER_INFO },
    ttlMs: 3_600_000,
    cacheScope: "public",
  });

  const init = buildInitializeResult("2025-11-25");
  assert.deepEqual(init, {
    protocolVersion: "2025-11-25",
    capabilities: { tools: {} },
    serverInfo: MCP_SERVER_INFO,
  });
  assert.equal("resultType" in init, false);
});

test("tools/list exposes exactly the 2 fixed tools with byte-stable output across calls", () => {
  assert.equal(MCP_TOOLS.length, 2);
  assert.deepEqual(MCP_TOOLS.map((tool) => tool.name), ["ting_router_retrieve_context", "ting_router_read_skill"]);
  for (const tool of MCP_TOOLS) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(Object.isFrozen(tool), true);
  }
  const modernA = JSON.stringify(buildToolsListResult(true));
  const modernB = JSON.stringify(buildToolsListResult(true));
  assert.equal(modernA, modernB);
  assert.equal(buildToolsListResult(true).resultType, "complete");

  const legacyA = JSON.stringify(buildToolsListResult(false));
  const legacyB = JSON.stringify(buildToolsListResult(false));
  assert.equal(legacyA, legacyB);
  assert.equal("resultType" in buildToolsListResult(false), false);
});

test("RetrieveContextBackend returns structured not_found by default and supports custom key-scoped backends", async () => {
  const fallback = new NotFoundContextBackend();
  assert.deepEqual(await fallback.retrieve("key-a", { hash: "abc123" }), { found: false, reason: "not_found" });

  const calls: Array<{ keyId: string; query: RetrieveContextQuery }> = [];
  const custom: RetrieveContextBackend = {
    async retrieve(keyId: string, query: RetrieveContextQuery): Promise<RetrieveContextResult> {
      calls.push({ keyId, query });
      if (keyId !== "key-a" || query.hash !== "h1") return { found: false, reason: "not_found" };
      return { found: true, text: "original text", totalBytes: 13, offset: query.offset ?? 0, truncated: false };
    },
  };
  assert.deepEqual(await custom.retrieve("key-b", { hash: "h1" }), { found: false, reason: "not_found" });
  assert.deepEqual(await custom.retrieve("key-a", { hash: "h1", offset: 0, limit: 100 }), {
    found: true,
    text: "original text",
    totalBytes: 13,
    offset: 0,
    truncated: false,
  });
  assert.equal(calls.length, 2);
});
