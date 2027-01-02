import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";
import type { Protocol } from "../../shared/provider-types.ts";
import { DETAIL_LIMITS, PROJECTION_COST } from "../../server/history/redact.ts";
import { keyOf, markRule, startCombo, type ComboSetup } from "../support/combo.ts";
import { json, sse, TOOL_ANSWER } from "../support/fake-upstream.ts";
import { newest, recorded } from "../support/history.ts";
import { minimal } from "../support/inference.ts";

const CHAT = "openai-chat";
const MESSAGES = "anthropic-messages";
let setup: ComboSetup;
afterEach(() => setup?.stop());

const settings = (detailEnabled: boolean) => setup.ting.history.saveSettings({ detailEnabled, detailDays: 7, consoleDays: 7 });
const start = async (formats: Protocol[] = [CHAT, CHAT], options: Parameters<typeof startCombo>[1] = {}) => {
  setup = await startCombo(formats, { rules: [markRule], ...options });
  await setup.ting.history.ready;
  setup.replies.b = json(TOOL_ANSWER[CHAT].body);
};

test("nothing is collected until an admin turns it on, and turning it off keeps what exists", async () => {
  await start([CHAT]);
  const reserved: number[] = [];
  setup.replies.a = (res, request) => {
    reserved.push(setup.ting.history.detailMemory.reserved);
    json(TOOL_ANSWER[CHAT].body)(res, request);
  };
  assert.equal(setup.ting.history.detailEnabled, false);
  await setup.ask(CHAT);
  assert.deepEqual(await newest(setup.ting, 1).then(({ request, detail }) => [request.detail, detail]), ["none", null]);
  await settings(true);
  await setup.ask(CHAT);
  assert.ok(reserved[0] === 0 && reserved[1]! > 0, "no copy is made while it is off");
  const first = await newest(setup.ting, 2);
  assert.equal(first.request.detail, "stored");
  // Turned off while a request is running: its detail is not stored any more.
  setup.replies.a = async (res, request) => {
    await settings(false);
    json(TOOL_ANSWER[CHAT].body)(res, request);
  };
  await setup.ask(CHAT);
  assert.equal((await newest(setup.ting, 3)).request.detail, "none");
  assert.deepEqual((await setup.ting.history.find(first.request.traceId))!.detail, first.detail);
  assert.equal(setup.ting.history.detailMemory.reserved, 0);
});

test("a detail shows the original, the modified request, each attempt and the answer, without credentials and session IDs", async () => {
  await start([MESSAGES, CHAT]);
  await settings(true);
  const profile = setup.modifiers.create({ name: "P", rules: [{ type: "test-mark", version: 1, options: { text: "added text" } }] });
  setup.combos.update(setup.combo.id, { profileId: profile.id });
  setup.replies.a = json({ error: { type: "overloaded_error", message: `busy, key ${keyOf("a")}, see https://x.example/?token=abcd` } }, 529);
  const session = "private-session-0123456789";
  const messages = [{ role: "user", content: `Hello. My key is ${setup.secret}, password: hunter2, session ${session}` }];
  const tools = [{ type: "function", function: { name: "ping", parameters: { type: "object", properties: {} } } }];
  assert.equal((await setup.ask(CHAT, { messages, tools, metadata: undefined }, { headers: { "x-ting-session-id": session } })).status, 200);
  const { request, detail } = await newest(setup.ting, 1);
  const text = JSON.stringify(detail);
  assert.doesNotMatch(text, /tr_|sk-synthetic|hunter2|private-session|abcd/);
  const { original, modified, modifier, attempts, answer } = detail as any;
  assert.match(original.value.messages[0].content, /^Hello\. My key is \[redacted\]/);
  assert.equal(original.shortened, false);
  assert.deepEqual(modified.value.messages.at(-1), { role: "user", content: "added text" });
  assert.deepEqual([modifier.profileId, modifier.revision, modifier.rules[0].type, modifier.rules[0].changed], [profile.id, 1, "test-mark", true]);
  assert.deepEqual(attempts.map(({ position, format, translated, endpoint, upstreamModel }: any) => [position, format, translated, endpoint, upstreamModel]), [[0, MESSAGES, true, "/v1/messages", "real-a"], [1, CHAT, false, "/chat/completions", "real-b"]]);
  assert.match(attempts[0].message, /^busy, key \[hidden\], see https:\/\/x\.example\/\[query omitted\]/);
  assert.equal(answer.value.choices[0].message.content, "Looking up.");
  assert.doesNotMatch(text, new RegExp(setup.upstream.origin.slice(7)));

  // The link holds when profile, Combo and provider are gone.
  setup.combos.remove(setup.combo.id);
  setup.modifiers.archive(profile.id);
  setup.providers.remove(setup.providerId("a"));
  assert.deepEqual((await setup.ting.history.find(request.traceId))!.detail, detail);
});

test("streams are never recorded, and an unchanged request is not stored twice", async () => {
  await start([CHAT]);
  await settings(true);
  setup.replies.a = sse(TOOL_ANSWER[CHAT].events);
  await (await setup.ask(CHAT, { stream: true })).text();
  const { detail } = await newest(setup.ting, 1);
  assert.doesNotMatch(JSON.stringify(detail), /Looking|chat\.completion\.chunk|\[DONE\]/);
  assert.deepEqual([(detail as any).modified, (detail as any).answer], ["unchanged", "not stored: streams are never recorded"]);
});

/** Enough to make one copy, and to keep the results of a few. */
const MEMORY = PROJECTION_COST + 900_000;

test("a large request gives a small, marked detail; without memory for it the request is served and marked", async () => {
  await start([CHAT], { history: { detailMemory: MEMORY } });
  await settings(true);
  setup.replies.a = json(TOOL_ANSWER[CHAT].body);
  const messages = Array.from({ length: 2_000 }, (_, index) => ({ role: "user", content: `message ${index} ${"word ".repeat(200)}` }));
  assert.equal((await setup.ask(CHAT, { messages })).status, 200);
  const { request, detail } = await newest(setup.ting, 1);
  assert.equal(request.detail, "stored");
  assert.ok(JSON.stringify(detail).length < DETAIL_LIMITS.stored);
  assert.deepEqual([(detail as any).original.shortened, (detail as any).original.bytes > 2_000_000], [true, true]);
  assert.equal(setup.upstream.requests.at(-1)!.body.messages.length, 2_000, "the provider gets everything");
  assert.equal((await setup.ting.history.status()).shortened, 1);

  // Several at once need more than there is.
  const waiting: (() => void)[] = [];
  setup.replies.a = (res, req) => void waiting.push(() => json(TOOL_ANSWER[CHAT].body)(res, req));
  const pending = Array.from({ length: 8 }, () => setup.ask(CHAT, { messages }));
  while (waiting.length < 8) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(setup.ting.history.detailMemory.reserved <= MEMORY);
  for (const send of waiting) send();
  for (const response of await Promise.all(pending)) assert.equal(response.status, 200);
  const states = (await recorded(setup.ting, 9)).slice(0, 8).map((row) => row.detail);
  const { lost } = await setup.ting.history.status();
  assert.ok(states.includes("dropped") && states.includes("stored"), states.join());
  assert.equal(lost.details, states.filter((state) => state === "dropped").length);
  assert.equal(setup.ting.history.detailMemory.reserved, 0);
});

test("a recorder that fails at every point changes no answer", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const fail = () => {
    throw new Error("private");
  };
  const broken = { original: fail, modified: fail, attempt: fail, failed: fail, answer: fail };
  setup = await startCombo([CHAT, MESSAGES], { rules: [markRule], hooks: { capture: () => broken, ready: fail, attempt: fail, request: fail } });
  setup.replies.a = json({ error: { message: "x" } }, 503);
  for (const stream of [false, true]) {
    setup.replies.b = stream ? sse(TOOL_ANSWER[MESSAGES].events) : json(TOOL_ANSWER[MESSAGES].body);
    const response = await setup.ask(CHAT, { stream });
    assert.equal(response.status, 200);
    assert.match(await response.text(), stream ? /\[DONE\]/ : /Looking up\./);
  }
  assert.equal((await setup.post(CHAT, { ...minimal(CHAT), model: "none" })).status, 404);
});

/** Resolves when open() is called, so that a test decides what happens in between. */
function gate(): { open: () => void; opened: Promise<void> } {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { open: resolve, opened: promise };
}
const historyFile = () => join(setup.ting.dataDir, "history.db");
/** Holds the write lock of the history file, as another program could. */
function lock(): () => void {
  const raw = new DatabaseSync(historyFile(), { timeout: 5_000 });
  raw.exec("BEGIN IMMEDIATE");
  return () => {
    raw.exec("COMMIT");
    raw.close();
  };
}
/** The writing thread may not have closed the -wal file, so both are looked at. */
const onDisk = () => [historyFile(), `${historyFile()}-wal`].filter((path) => existsSync(path)).map((path) => readFileSync(path, "latin1")).join("");
const secretText = (text: string) => ({ messages: [{ role: "user", content: text }] });

test("turning details off drops what a running request has collected, at once and for good, also if they are turned on again meanwhile", async () => {
  await start();
  await settings(true);
  const { history } = setup.ting;
  const [arrived, go] = [gate(), gate()];
  setup.replies.a = async (res, request) => {
    arrived.open();
    await go.opened;
    json({ error: { message: "late error text" } }, 503)(res, request);
  };
  const pending = setup.ask(CHAT, secretText("collected-before"));
  await arrived.opened;
  assert.ok(history.detailMemory.reserved > 0);
  const saving = settings(false);
  // No answer of the file is needed for this.
  assert.deepEqual([history.detailEnabled, history.detailMemory.reserved], [false, 0]);
  await saving;
  await settings(true);
  assert.equal(history.detailEnabled, true);
  go.open();
  assert.equal((await pending).status, 200);
  const old = await newest(setup.ting, 1);
  assert.deepEqual([old.request.detail, old.detail, old.attempts.length, old.request.outcome], ["none", null, 2, "completed"], "the metadata is complete");
  assert.equal(history.detailMemory.reserved, 0, "the later parts were not collected either");
  setup.replies.a = json(TOOL_ANSWER[CHAT].body);
  await setup.ask(CHAT, secretText("collected-after"));
  assert.equal((await newest(setup.ting, 2)).request.detail, "stored");
  assert.equal(/collected-before|late error text/.test(onDisk()), false);
  assert.equal((await history.status()).lost.details, 0, "that is no loss");
});

test("a finished detail that still waits for the file is not stored once details were turned off; until then its memory stays reserved", async () => {
  await start([CHAT]);
  await settings(true);
  const { history } = setup.ting;
  setup.replies.a = json(TOOL_ANSWER[CHAT].body);
  const unlock = lock();
  assert.equal((await setup.ask(CHAT, secretText("waiting-detail"))).status, 200);
  while (history.detailMemory.reserved === 0) await new Promise((resolve) => setImmediate(resolve));
  const saving = settings(false);
  assert.ok(history.detailMemory.reserved > 0, "the thread still has its copy");
  const enabling = settings(true);
  unlock();
  await assert.rejects(saving, { code: "history_changed" });
  await enabling;
  assert.equal((await newest(setup.ting, 1)).request.detail, "none");
  assert.equal(onDisk().includes("waiting-detail"), false);
  assert.deepEqual([history.detailMemory.reserved, history.detailEnabled], [0, true]);
});

test("of several changes at the same time the last one holds, whatever order the answers have", async () => {
  await start([CHAT]);
  const { history } = setup.ting;
  const outcome = (results: PromiseSettledResult<unknown>[]) => results.map((result) => (result.status === "fulfilled" ? "stored" : (result.reason as { code: string }).code));
  assert.deepEqual(outcome(await Promise.allSettled([settings(true), settings(false)])), ["history_changed", "stored"]);
  assert.deepEqual([history.detailEnabled, history.currentSettings()!.detailEnabled], [false, false]);
  assert.deepEqual(outcome(await Promise.allSettled([settings(false), settings(true), settings(false), settings(true)])), ["history_changed", "history_changed", "history_changed", "stored"]);
  assert.equal(history.detailEnabled, true);
  await assert.rejects(history.saveSettings({ detailEnabled: false, detailDays: 5, consoleDays: 7 }), { code: "invalid_retention" });
  assert.equal(history.detailEnabled, true, "an invalid request changes nothing");
  const raw = new DatabaseSync(historyFile(), { readOnly: true });
  assert.equal(raw.prepare("SELECT detail_enabled FROM settings").get()!.detail_enabled, 1);
  raw.close();
});
