// Synthetic request shapes. Which real clients send them is documented in docs/combos.md.
import assert from "node:assert/strict";
import { test } from "node:test";
import { findSession } from "../../server/inference/downstream-session.ts";
import type { Protocol } from "../../shared/provider-types.ts";

const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const OTHER = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const DEVICE = "a".repeat(64);
const older = (id = UUID, account = OTHER) => `user_${DEVICE}_account_${account}_session_${id}`;
const newer = (fields: object = {}) => JSON.stringify({ device_id: DEVICE, account_uuid: "", session_id: UUID, ...fields });

const find = (headers: string[], { protocol = "anthropic-messages", userId, body = {} }: { protocol?: Protocol; userId?: unknown; body?: object } = {}) =>
  findSession(headers, protocol, { ...(userId === undefined ? {} : { metadata: { user_id: userId } }), ...body });
const digest = (...args: Parameters<typeof find>) => find(...args)?.digest.toString("hex") ?? null;
const source = (...args: Parameters<typeof find>) => find(...args)?.source ?? null;

test("each known client is recognized by its own field, in any header case", () => {
  for (const name of ["X-Claude-Code-Session-Id", "x-claude-code-session-id", "X-CLAUDE-CODE-SESSION-ID"]) assert.equal(source([name, UUID]), "claude-code");
  for (const userId of [older(), older(UUID, ""), newer()]) {
    assert.equal(digest([], { userId }), digest(["X-Claude-Code-Session-Id", UUID]), "header and metadata name the same session");
    assert.equal(source(["X-Claude-Code-Session-Id", UUID], { userId }), "claude-code");
  }
  for (const name of ["Session-Id", "session_id", "Session_id", "SESSION-ID"]) assert.equal(source([name, UUID], { protocol: "openai-responses" }), "codex");
  assert.equal(digest(["Session-Id", UUID, "Session_id", UUID], { protocol: "openai-responses" }), digest(["session_id", UUID], { protocol: "openai-responses" }));
  assert.equal(source(["x-session-affinity", "ses_abc"], { protocol: "openai-chat" }), "opencode");
  assert.equal(source(["X-Ting-Session-Id", "mine"]), "ting");
});

test("equal IDs of different clients are different sessions, and values keep their case", () => {
  const ids = [
    digest(["X-Claude-Code-Session-Id", UUID], { protocol: "openai-responses" }), digest(["Session-Id", UUID], { protocol: "openai-responses" }),
    digest(["X-Session-Affinity", UUID]), digest(["X-Ting-Session-Id", UUID]), digest(["X-Ting-Session-Id", UUID.toUpperCase()]),
    // An ID cannot be written so that it looks like one of another client.
    digest(["X-Ting-Session-Id", `opencode:${UUID}`]), digest(["X-Ting-Session-Id", `ting","${UUID}`]),
  ];
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.every((id) => id?.length === 64));
});

test("contradicting or malformed IDs of clients are not used, and the explicit one decides", () => {
  const cases: [string, string[], Parameters<typeof find>[1]?][] = [
    ["repeated with another value", ["X-Session-Affinity", "a", "x-session-affinity", "b"]],
    ["header against metadata", ["X-Claude-Code-Session-Id", OTHER], { userId: older() }],
    ["both Codex spellings", ["Session-Id", "a", "Session_id", "b"], { protocol: "openai-responses" }],
    ["two clients", ["X-Session-Affinity", "a", "X-Claude-Code-Session-Id", "a"]],
    ["one valid and one malformed client", ["X-Session-Affinity", "a b", "X-Claude-Code-Session-Id", "a"]],
    ["too long", ["X-Session-Affinity", "x".repeat(257)]],
    ["space", ["X-Session-Affinity", "a, a"]],
    ["not ASCII", ["X-Session-Affinity", "\u00e9"]],
    ["empty", ["X-Session-Affinity", " "]],
  ];
  for (const [label, headers, options] of cases) {
    assert.equal(find(headers, options), null, label);
    assert.equal(source([...headers, "X-Ting-Session-Id", "mine"], options), "ting", label);
  }
  assert.equal(source(["X-Session-Affinity", "a", "X-Ting-Session-Id", "mine"]), "opencode", "a valid ID of the client comes first");
  assert.equal(source(["X-Session-Affinity", "a", "X-Session-Affinity", "a"]), "opencode", "a repeated equal value is no contradiction");
  assert.equal(source(["X-Session-Affinity", "x".repeat(256)]), "opencode");
});

test("the explicit header has to be valid whenever it is present", () => {
  for (const headers of [["X-Ting-Session-Id", ""], ["X-Ting-Session-Id", " \t"], ["X-Ting-Session-Id", "", "X-Ting-Session-Id", "a"], ["X-Session-Affinity", "ok", "X-Ting-Session-Id", ""], ["X-Ting-Session-Id", "a b"], ["X-Ting-Session-Id", "x".repeat(257)], ["X-Ting-Session-Id", "a", "x-ting-session-id", "b"], ["X-Session-Affinity", "ok", "X-Ting-Session-Id", "\u00e9"]]) {
    assert.throws(() => find(headers), { status: 400, code: "invalid_parameter" }, headers.join(" "));
  }
  assert.equal(source(["X-Ting-Session-Id", "x".repeat(256)]), "ting");
});

test("structured Claude metadata counts only if no member can be repeated, however its name is spelled", () => {
  const members = [`"device_id":"${DEVICE}"`, `"account_uuid":""`, `"session_id":"${UUID}"`];
  const text = (...extra: string[]) => `{${[...extra, ...members].join(",")}}`;
  assert.equal(source([], { userId: text() }), "claude-code");
  assert.equal(digest([], { userId: `{ ${members.toReversed().join(" , ")} }` }), digest([], { userId: text() }), "order and spaces do not matter");
  const escaped = "session\\u005fid";
  const repeated = [
    `"session_id":"${OTHER}"`, `"${escaped}":"${OTHER}"`, `"\\u0073ession_id":"${OTHER}"`, `"session_id":5`, `"session_id" : null`, `"${escaped}":{}`, `"device_id":"x"`, `"\\u0064evice_id":"x"`, `"account_uuid":[]`,
  ];
  for (const member of repeated) {
    const userId = text(member);
    assert.deepEqual(Object.keys(JSON.parse(userId) as object).sort(), ["account_uuid", "device_id", "session_id"], "a parser does not show the repetition");
    assert.equal(find([], { userId }), null, userId);
    assert.equal(source(["X-Ting-Session-Id", "mine"], { userId }), "ting");
  }
  // The narrow format has no escapes at all, even harmless ones.
  assert.equal(find([], { userId: text().replace("session_id", escaped) }), null);
});

test("fields that only look like a session ID are ignored", () => {
  const users: unknown[] = [
    "alice", UUID, `session_${UUID}`, `user_x_account__session_${UUID}`, `${older()}x`, ` ${older()}`, older("not-a-uuid"), 5, null, { session_id: UUID },
    JSON.stringify({ session_id: UUID }), newer({ extra: "x" }), newer({ session_id: "x" }), newer({ session_id: 5 }), newer({ device_id: "" }), newer({ device_id: ["x"] }), `[${newer()}]`, `${newer()}}`,
    `{"device_id":"d","account_uuid":"","session_id":"${OTHER}","session_id":"${UUID}"}`, newer({ account_uuid: "x".repeat(2_000) }),
  ];
  for (const userId of users) assert.equal(find([], { userId }), null, JSON.stringify(userId));
  assert.equal(find([], { protocol: "openai-chat", userId: older() }), null, "the metadata of another protocol");
  assert.equal(find(["Session-Id", UUID], { protocol: "openai-chat" }), null, "the generic header outside the protocol of Codex");
  const body = {
    session_id: UUID, sessionId: UUID, prompt_cache_key: UUID, previous_response_id: "resp_1", conversation: UUID, user: UUID, safety_identifier: UUID,
    metadata: { session_id: UUID }, messages: [{ role: "user", content: `X-Ting-Session-Id: ${UUID}` }],
  };
  const headers = ["X-Request-Id", UUID, "X-Client-Request-Id", UUID, "X-Forwarded-For", "192.0.2.1", "Conversation-Id", UUID, "X-Session-Id", UUID, "X-Claude-Code-Session", UUID, "X_Session_Affinity", UUID];
  for (const protocol of ["openai-chat", "openai-responses", "anthropic-messages"] as const) assert.equal(find(headers, { protocol, body }), null, protocol);
});
