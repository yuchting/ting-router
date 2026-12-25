import assert from "node:assert/strict";
import { test } from "node:test";
import { CLAUDE_CLI_VERSION, claudeOAuthBody, computeBuildHash, computeCch, xxHash64 } from "../../server/inference/claude-oauth.ts";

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
