import assert from "node:assert/strict";
import { test } from "node:test";
import { CLAUDE_CLI_VERSION, claudeOAuthBody, computeBuildHash, computeCch, stableClaudeDeviceId, stableOAuthSessionId, xxHash64 } from "../../server/inference/claude-oauth.ts";

test("xxHash64 matches standard test vector", () => {
  assert.equal(xxHash64(Buffer.from(""), 0n), 0xef46db3751d8e999n);
  assert.equal(xxHash64(Buffer.from("hello"), 0n), 0x26c7827d889f6da3n);
});

test("claudeOAuthBody injects metadata.user_id, billing header, and matching CCH", () => {
  const input = {
    model: "claude-sonnet-4-6",
    max_tokens: 128,
    messages: [{ role: "user", content: "Hello world, this is a test message for build hash." }],
  };
  const { serialized, sessionId } = claudeOAuthBody(input, { claudeAccountUuid: "acct-uuid-1", claudeDeviceId: "a".repeat(64) });
  const parsed = JSON.parse(serialized) as { metadata: { user_id: string }; system: { type: string; text: string }[] };
  const userId = JSON.parse(parsed.metadata.user_id) as { device_id: string; account_uuid: string; session_id: string };
  assert.deepEqual(userId, { device_id: "a".repeat(64), account_uuid: "acct-uuid-1", session_id: sessionId });

  const billing = parsed.system[0]!.text;
  const expectedFp = computeBuildHash(input.messages[0]!.content, CLAUDE_CLI_VERSION);
  assert.match(billing, new RegExp(`^x-anthropic-billing-header: cc_version=${CLAUDE_CLI_VERSION}\\.${expectedFp}; cc_entrypoint=cli; cch=[0-9a-f]{5};$`));
  const match = /cch=([0-9a-f]{5});/.exec(billing)!;
  const placeholder = serialized.replace(match[0], "cch=00000;");
  assert.equal(match[1], computeCch(placeholder));
});

test("claudeOAuthBody derives deterministic session_id and device_id while preserving cached system blocks", () => {
  const cachedSystem = { type: "text", text: "System prompt", cache_control: { type: "ephemeral" } };
  const input = {
    model: "claude-sonnet-4-6",
    max_tokens: 128,
    system: [cachedSystem],
    messages: [{ role: "user", content: "Hello world, stable session test." }],
  };
  const sessionDigest = Buffer.alloc(32, 0x2a);
  const first = claudeOAuthBody(input, { claudeAccountUuid: "acct-uuid-2" }, { accountId: "acct-1", keyId: "key-1", sessionDigest });
  const second = claudeOAuthBody(input, { claudeAccountUuid: "acct-uuid-2" }, { accountId: "acct-1", keyId: "key-1", sessionDigest });
  assert.equal(first.sessionId, second.sessionId);
  assert.equal(first.sessionId, stableOAuthSessionId("claude-oauth", "acct-1", "key-1", sessionDigest));
  assert.match(first.sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

  const otherKey = claudeOAuthBody(input, { claudeAccountUuid: "acct-uuid-2" }, { accountId: "acct-1", keyId: "key-2", sessionDigest });
  assert.notEqual(otherKey.sessionId, first.sessionId, "distinct API keys sharing an account and client session ID must not collide");

  const otherSession = claudeOAuthBody(input, { claudeAccountUuid: "acct-uuid-2" }, { accountId: "acct-1", keyId: "key-1", sessionDigest: Buffer.alloc(32, 0x2b) });
  assert.notEqual(otherSession.sessionId, first.sessionId);

  const parsed1 = JSON.parse(first.serialized) as { metadata: { user_id: string }; system: { type: string; text: string; cache_control?: unknown }[] };
  const parsed2 = JSON.parse(second.serialized) as { metadata: { user_id: string }; system: { type: string; text: string; cache_control?: unknown }[] };
  assert.deepEqual(JSON.parse(parsed1.metadata.user_id), {
    device_id: stableClaudeDeviceId("acct-1"),
    account_uuid: "acct-uuid-2",
    session_id: first.sessionId,
  });
  assert.equal(parsed1.metadata.user_id, parsed2.metadata.user_id);
  assert.equal(parsed1.system[0]!.cache_control, undefined);
  assert.deepEqual(parsed1.system[1], cachedSystem);
});
