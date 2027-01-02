import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { WorkBudget } from "../../server/inference/budget.ts";
import { DEFAULT_LIMITS, DIALECTS } from "../../server/inference/gateway.ts";
import type { RequestRecord } from "../../server/inference/telemetry.ts";
import { runRules, Sidecars, type ModifierRule, type RuleAudit } from "../../server/modifier-rules.ts";
import { SessionBindings } from "../../server/session-bindings.ts";
import { markRule, startCombo, type ComboSetup } from "../support/combo.ts";
import { MODIFIER_LIMITS } from "../../shared/combo-types.ts";
import { json, TOOL_ANSWER } from "../support/fake-upstream.ts";
import { minimal } from "../support/inference.ts";

let setup: ComboSetup;
afterEach(() => setup?.stop());

const CHAT = "openai-chat";
const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const mark = (text: string) => [{ type: "test-mark", version: 1, options: { text } }];
const failing = json({ error: { message: "x" } }, 503);

async function start(options: Parameters<typeof startCombo>[1] = {}, formats: Parameters<typeof startCombo>[0] = [CHAT]) {
  setup = await startCombo(formats, { rules: [markRule], ...options });
  for (const name of ["a", "b"]) setup.replies[name] = json(TOOL_ANSWER[CHAT].body);
  const profile = setup.modifiers.create({ name: "P", rules: mark("one") });
  setup.combos.update(setup.combo.id, { profileId: profile.id });
  return profile;
}

const TOOL_CHAT = [{ type: "function", function: { name: "ping", parameters: { type: "object", properties: {} } } }];
const TOOL_MESSAGES = [{ name: "ping", input_schema: { type: "object", properties: {} } }];

/** What the rule of this request added, or null if nothing was changed. */
async function marked(headers: Record<string, string> = {}, extra: object = {}): Promise<string | null> {
  setup.reset();
  const response = await setup.ask(CHAT, { tools: TOOL_CHAT, ...extra }, { headers });
  assert.equal(response.status, 200, await response.clone().text());
  const { messages } = setup.upstream.requests.at(-1)!.body;
  return messages.length === 1 ? null : messages.at(-1).content;
}
const session = (id: string) => ({ "x-ting-session-id": id });
const bindings = () => Number(setup.ting.db.prepare("SELECT count(*) n FROM session_bindings").get()?.n);

test("a session keeps its first revision through edits, renames, disabling, rebinding and archiving", async () => {
  const profile = await start();
  const { modifiers, combos, combo } = setup;
  assert.equal(await marked(session("s1")), "one");
  modifiers.update(profile.id, { rules: mark("two") });
  assert.deepEqual([await marked(session("s1")), await marked(session("s2"))], ["one", "two"]);
  modifiers.update(profile.id, { name: "Renamed" });
  assert.deepEqual([await marked(session("s1")), await marked(session("s2"))], ["one", "two"]);
  modifiers.update(profile.id, { enabled: false });
  assert.deepEqual([await marked(session("s1")), await marked(session("s2")), await marked(session("off"))], ["one", "two", null]);
  modifiers.update(profile.id, { enabled: true });
  assert.equal(await marked(session("off")), null, "changing nothing is pinned as well");
  const other = modifiers.create({ name: "Other", rules: mark("other") });
  combos.update(combo.id, { profileId: other.id, alias: "renamed" });
  combos.update(combo.id, { alias: "best" });
  assert.deepEqual([await marked(session("s1")), await marked(session("s3"))], ["one", "other"]);
  combos.update(combo.id, { profileId: null });
  assert.deepEqual([await marked(session("s1")), await marked(session("s3")), await marked(session("none"))], ["one", "other", null]);
  modifiers.archive(profile.id);
  assert.deepEqual([await marked(session("s1")), await marked(session("s2"))], ["one", "two"]);
  assert.equal(modifiers.get(profile.id).status, "archived");
  assert.equal(bindings(), 5);
});

test("a request without a usable ID skips the whole modifier pipeline, stores no binding, and records warning + reason", async () => {
  await start();
  assert.equal(await marked(), null);
  assert.equal(await marked({ "x-request-id": UUID, "x-session-affinity": "has space", "user-agent": "CustomAgent/1.0 Bearer sk-secret-token-123 " + "x".repeat(200) }, { user: UUID, prompt_cache_key: UUID }), null);
  assert.equal(bindings(), 0);
  await setup.ting.history.status();
  const page = await setup.ting.history.requests({ from: 0, to: Date.now() + 10_000 }, null, 10);
  const skipped = page.rows.filter((row) => row.modifier?.binding === "skipped");
  assert.equal(skipped.length, 2);
  assert.equal(skipped[0]!.modifierSkipReason, "no_session");
  assert.equal(skipped[1]!.modifierSkipReason, "no_session");
  const { events } = await setup.ting.history.events({ level: "warn" });
  const skipEvents = events.filter((event) => event.event === "request.modifier_skipped");
  assert.equal(skipEvents.length, 2);
  assert.match(skipEvents[0]!.summary, /no_session/);
  assert.match(skipEvents[0]!.summary, /openai-chat/);
  assert.match(skipEvents[0]!.summary, /User-Agent: node/);
  assert.match(skipEvents[1]!.summary, /no_session/);
  assert.match(skipEvents[1]!.summary, /openai-chat/);
  assert.match(skipEvents[1]!.summary, /CustomAgent\/1\.0 Bearer \[redacted\]/);
  assert.doesNotMatch(skipEvents[1]!.summary, /sk-secret-token-123/);
  assert.match(skipEvents[1]!.summary, /\.\.\./);
  const refused = await setup.ask(CHAT, {}, { headers: session("has space") });
  assert.deepEqual([refused.status, ((await refused.json()) as any).error.param], [400, "X-Ting-Session-Id"]);
  // A direct model has no sessions, so the header means nothing there.
  assert.equal((await setup.post(CHAT, { ...minimal(CHAT), model: "direct-a" }, { headers: session("has space") })).status, 200);
  assert.equal((await setup.ask(CHAT, { messages: 5, fallbacks: [] }, { headers: session("bad") })).status, 400);
  assert.equal(bindings(), 0, "a refused request starts no session");
});

test("the same ID under another key, Combo or client is another session", async () => {
  const profile = await start();
  assert.equal(await marked(session("s")), "one");
  setup.modifiers.update(profile.id, { rules: mark("two") });
  const second = setup.keys.create("second");
  assert.equal(await marked({ ...session("s"), authorization: `Bearer ${second.secret}` }), "two");
  assert.equal(await marked({ "x-session-affinity": "s" }), "two");
  setup.combos.create({ alias: "other", candidates: [setup.modelId("a")], profileId: profile.id });
  assert.equal(await marked(session("s"), { model: "other" }), "two");
  assert.equal(await marked(session("s")), "one");
  assert.equal(bindings(), 4);
});

test("names can move between Combos, but sessions stay with the Combo they began in", async () => {
  const profile = await start();
  const { combos, combo } = setup;
  assert.equal(await marked(session("s")), "one");
  setup.modifiers.update(profile.id, { rules: mark("two") });
  const other = combos.create({ alias: "other", candidates: [setup.modelId("a")], profileId: profile.id });
  combos.update(combo.id, { alias: "former" });
  combos.update(other.id, { alias: "best" });
  assert.deepEqual([await marked(session("s")), await marked(session("s"), { model: "former" })], ["two", "one"]);
  combos.remove(other.id);
  assert.equal((await setup.ask(CHAT, {}, { headers: session("s") })).status, 404);
  setup.modifiers.update(profile.id, { rules: mark("three") });
  combos.create({ alias: "best", candidates: [setup.modelId("a")], profileId: profile.id });
  assert.deepEqual([await marked(session("s")), await marked(session("s"), { model: "former" })], ["three", "one"]);
});

test("the rules run once, and every candidate gets the same changed request", async () => {
  let runs = 0;
  const counting: ModifierRule = { ...markRule, transform: (input, options) => (runs++, markRule.transform(input, options)) };
  await start({ rules: [counting] }, [CHAT, "anthropic-messages", "openai-responses", CHAT]);
  Object.assign(setup.replies, { a: failing, b: failing, c: failing, d: json(TOOL_ANSWER[CHAT].body) });
  assert.equal((await setup.ask(CHAT, { tools: TOOL_CHAT, vendor: { a: [1] } }, { headers: session("s") })).status, 200);
  assert.deepEqual([runs, setup.tried()], [1, ["a", "b", "c", "d"]]);
  assert.deepEqual(setup.upstream.requests.map(({ body }) => "vendor" in body), [true, false, false, true], "only the client's own protocol has a place for it");
  setup.reset();
  assert.equal((await setup.ask(CHAT, { tools: TOOL_CHAT }, { headers: session("s") })).status, 200);
  assert.deepEqual([runs, setup.tried()], [2, ["a", "b", "c", "d"]]);
  const [a, b, c, d] = setup.upstream.requests.map(({ body }) => body);
  assert.deepEqual({ ...a, model: "" }, { ...d, model: "" });
  assert.deepEqual([a.messages.at(-1).content, JSON.stringify(b.messages.at(-1)).includes("one"), JSON.stringify(c.input.at(-1)).includes("one")], ["one", true, true]);
});

test("without a profile the request passes byte for byte apart from the model, and a profile without rules changes no value", async () => {
  await start();
  const body = '{"model":"best","messages":[{"role":"user","content":"hi"}],"tools":[{"type":"function","function":{"name":"ping"}}],"seed":9007199254740993,"p":0.1234567890123456789,"x":{"b":null,"a":[]}}';
  setup.combos.update(setup.combo.id, { profileId: null });
  assert.equal((await setup.post(CHAT, body, { headers: session("none") })).status, 200);
  assert.equal(setup.upstream.requests[0]!.text, body.replace('"best"', '"real-a"'));
  setup.combos.update(setup.combo.id, { profileId: setup.modifiers.create({ name: "Empty" }).id });
  assert.equal((await setup.post(CHAT, body, { headers: session("empty") })).status, 200);
  // Only the keys of the protocol are put in order. The text shows that the numbers are exact.
  assert.equal(setup.upstream.requests[1]!.text, '{"model":"real-a","messages":[{"role":"user","content":"hi"}],"p":0.1234567890123456789,"seed":9007199254740993,"tools":[{"type":"function","function":{"name":"ping"}}],"x":{"b":null,"a":[]}}');
});

test("a rule that fails, cheats or is gone ends the request instead of being left out", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => void lines.push(args.join(" ")));
  const transforms: Record<string, ModifierRule["transform"]> = {
    throws: () => { throw new Error("private text"); },
    mutates: ({ body }) => { (body.messages as object[]).push({}); return body; },
    model: ({ body }) => ({ ...body, model: "x" }), stream: ({ body }) => ({ ...body, stream: true }), "not-an-object": () => [] as never,
    stateful: ({ body }) => ({ ...body, route: "x" }), large: ({ body }) => ({ ...body, pad: "x".repeat(9_000) }), greedy: ({ body }) => ({ ...body, pad: "x".repeat(100) }),
    malformed: ({ body }) => ({ ...body, messages: "x" }),
  };
  const rules = Object.entries(transforms).map(([type, transform]): ModifierRule => ({ type, version: 1, description: type, validate: (options) => options, limit: ({ bytes, values }) => ({ bytes: bytes + (type === "greedy" ? 10 : 10_000), values: values + 10 }), transform }));
  await start({ rules: [markRule, ...rules], limits: { maxRequestBytes: 8_000 } }, [CHAT, CHAT]);
  const expected: Record<string, [number, string]> = { stateful: [400, "unsupported_parameter"], large: [413, "request_too_large"], malformed: [400, "invalid_parameter"] };
  for (const { type } of rules) {
    const { id } = setup.modifiers.create({ name: type, rules: [{ type, version: 1 }] });
    setup.combos.update(setup.combo.id, { profileId: id });
    const response = await setup.ask(CHAT, { tools: TOOL_CHAT }, { headers: session(`rule-${type}`) });
    assert.deepEqual([response.status, ((await response.json()) as any).error.code], expected[type] ?? [503, "context_modifier_failed"], type);
  }
  // A session that was pinned by a release with another rule.
  setup.ting.db.exec("INSERT INTO modifier_profiles (id, name, status, created_at, updated_at) VALUES ('gone', 'gone', 'active', 1, 1)");
  setup.ting.db.exec(`INSERT INTO modifier_revisions VALUES ('gone', 1, '[{"type":"gone","version":1,"options":{}}]', 1)`);
  setup.combos.update(setup.combo.id, { profileId: "gone" });
  assert.equal((await setup.ask(CHAT, { tools: TOOL_CHAT }, { headers: session("rule-gone") })).status, 503);
  assert.deepEqual(setup.tried(), []);
  assert.doesNotMatch(lines.join("\n"), /private text/);
});

test("the audit gives sizes for each rule and is bounded; memory is reserved for a changed copy only", async () => {
  const records: RequestRecord[] = [];
  const same: ModifierRule = { ...markRule, type: "same", transform: ({ body }) => body };
  const profile = await start({ rules: [markRule, same], hooks: { request: (record) => void records.push(record) } });
  setup.modifiers.update(profile.id, { rules: [{ type: "same", version: 1, options: { text: "" } }, ...mark("one")] });
  await marked(session("s"));
  await marked(session("s"));
  while (records.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
  const { modifier } = records[0]!;
  assert.deepEqual([modifier!.profileId, modifier!.revision, modifier!.binding, records[1]!.modifier!.binding], [profile.id, 2, "new", "existing"]);
  const [first, second] = modifier!.rules;
  assert.deepEqual([first!.changed, first!.bytesBefore === first!.bytesAfter, second!.changed, second!.bytesAfter > second!.bytesBefore], [false, true, true, true]);
  assert.doesNotMatch(JSON.stringify(records), /"one"|"s"/);

  const run = async (rules: { type: string; version: number; options: object }[], work: WorkBudget) => {
    const memory = work.reservation();
    const body = minimal(CHAT);
    const audit: RuleAudit[] = [];
    const environment = { memory, limits: DEFAULT_LIMITS, signal: new AbortController().signal, packs: { size: () => null, snapshot: () => null }, sidecars: new Sidecars(work), form: (current: typeof body) => () => DIALECTS[CHAT].decodeRequest(current), audit };
    return { memory, body, audit, result: await runRules(rules as never, [markRule, same], { protocol: CHAT, body }, environment) };
  };
  const work = new WorkBudget(1_000_000);
  const none = await run([], work);
  assert.equal(none.result.body, none.body, "no copy");
  assert.equal((await run([{ type: "same", version: 1, options: { text: "" } }], work)).audit.length, 1);
  assert.equal(work.reserved, 0);
  const changed = await run(mark("x".repeat(1_000)), work);
  assert.ok(work.reserved > 8_000);
  changed.memory.release();
  assert.equal(work.reserved, 0);
  await assert.rejects(run(mark("x".repeat(1_000)), new WorkBudget(5_000)), { code: "server_busy" });
});

test("a request that finds no room for its copies pins nothing wrong and leaves the allowance to the next one", async () => {
  await start({ limits: { maxWorkBytes: 60_000 } });
  const twice = setup.modifiers.create({ name: "Twice", rules: [...mark("one"), ...mark("two")] });
  setup.combos.update(setup.combo.id, { profileId: twice.id });
  for (let round = 0; round < 3; round++) {
    const refused = await setup.ask(CHAT, { tools: TOOL_CHAT, pad: "x".repeat(2_500) }, { headers: session("s") });
    assert.deepEqual([refused.status, ((await refused.json()) as any).error.code], [503, "server_busy"]);
    assert.equal(await marked(session("s")), "two", `round ${round}`);
  }
});

test("a modified request holds its memory until the answer begins and returns it in every case", async () => {
  await start({ limits: { maxWorkBytes: 110_000 } }, [CHAT, CHAT]);
  const pad = "x".repeat(4_000);
  for (let round = 0; round < 6; round++) {
    Object.assign(setup.replies, { a: failing, b: round % 2 ? failing : json(TOOL_ANSWER[CHAT].body) });
    assert.equal((await setup.ask(CHAT, { pad }, { headers: session("s") })).status, round % 2 ? 503 : 200, `round ${round}`);
  }
  assert.equal(setup.tried().length, 12, "no request was refused for lack of memory");
});

test("first requests at the same time agree, also between processes and while the profile changes", async () => {
  const profile = await start();
  const answers = await Promise.all(Array.from({ length: 20 }, async () => {
    const response = await setup.ask(CHAT, { tools: TOOL_CHAT }, { headers: session("same") });
    return response.status;
  }));
  assert.deepEqual(new Set(answers), new Set([200]));
  assert.equal(bindings(), 1);

  const writer = fileURLToPath(new URL("../support/session-writer.ts", import.meta.url));
  const keyId = setup.keys.list()[0]!.id;
  const outputs = await Promise.all(Array.from({ length: 3 }, async () => {
    const child = spawn(process.execPath, [writer, join(setup.ting.dataDir, "ting.db"), keyId, setup.combo.id, profile.id], { stdio: ["ignore", "pipe", "inherit"] });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => (output += text));
    assert.deepEqual(await once(child, "close"), [0, null]);
    return output.trim().split("\n");
  }));
  assert.equal(outputs[0]!.length, 40);
  assert.deepEqual(outputs[1], outputs[0], "every process saw the same revision for each session");
  assert.deepEqual(outputs[2], outputs[0]);
  assert.ok(new Set(outputs[0]).size > 1, "the profile did change meanwhile");
});

test("a full store refuses new sessions only, until the operator makes room", async () => {
  await start({ sessionLimits: { perKey: 2, total: 3 } });
  const { keys, ting } = setup;
  assert.deepEqual([await marked(session("s1")), await marked(session("s2"))], ["one", "one"]);
  const refused = await setup.ask(CHAT, { tools: TOOL_CHAT }, { headers: session("s3") });
  assert.deepEqual([refused.status, refused.headers.get("x-should-retry"), ((await refused.json()) as any).error.code], [503, "false", "session_storage_full"]);
  assert.deepEqual([await marked(session("s1")), await marked(), bindings()], ["one", null, 2]);
  const second = keys.create("second");
  const auth = { authorization: `Bearer ${second.secret}` };
  assert.equal(await marked({ ...session("s1"), ...auth }), "one");
  assert.equal((await setup.ask(CHAT, { tools: TOOL_CHAT }, { headers: { ...session("s2"), ...auth } })).status, 503, "the total");
  keys.revoke(second.key.id);
  assert.equal(bindings(), 2, "sessions of a revoked key can never be used again");
  assert.equal((await setup.ask(CHAT, { tools: TOOL_CHAT }, { headers: { ...session("s1"), ...auth } })).status, 401);

  // Nothing expires by itself; the operator chooses what was unused for long enough.
  const later = (days: number) => new SessionBindings(ting.db, undefined, () => Date.now() + days * 86_400_000);
  const [combo] = setup.combos.list();
  assert.equal(later(4_000).resolve(keys.list().find(({ name }) => name === "client")!.id, combo!.id, "best", null).binding, "request");
  assert.equal(new SessionBindings(ting.db).forget(1), 0);
  ting.db.prepare("UPDATE session_bindings SET last_used_at = 0").run();
  assert.equal(await marked(session("s1")), "one", "a use is noted");
  assert.equal(new SessionBindings(ting.db).forget(30), 1);
  assert.equal(await marked(session("s3")), "one");
});

test("an archived profile goes with the last key that used it, so that a full list has room again", async () => {
  const profile = await start();
  const { modifiers, combos, combo, keys } = setup;
  const [first, second] = [keys.create("first"), keys.create("second")];
  for (const { secret } of [first, second]) assert.equal(await marked({ ...session("s"), authorization: `Bearer ${secret}` }), "one");
  combos.update(combo.id, { profileId: null });
  modifiers.archive(profile.id);
  for (let index = modifiers.list().length; index < MODIFIER_LIMITS.profiles; index++) modifiers.create({ name: `filler ${index}` });
  assert.throws(() => modifiers.create({ name: "one more" }), { code: "too_many_profiles" });
  keys.revoke(first.key.id);
  assert.equal(modifiers.get(profile.id).status, "archived", "the other key still uses it");
  assert.throws(() => modifiers.create({ name: "one more" }), { code: "too_many_profiles" });
  keys.update(second.key.id, { enabled: false });
  assert.equal(modifiers.get(profile.id).status, "archived", "a disabled key can come back");
  keys.revoke(second.key.id);
  assert.throws(() => modifiers.get(profile.id), { code: "not_found" });
  assert.equal(setup.ting.db.prepare("SELECT count(*) n FROM modifier_revisions WHERE profile_id = ?").get(profile.id)?.n, 0);
  modifiers.create({ name: "one more" });
});

test("a blank X-Ting-Session-Id is refused before anything is pinned or sent", async () => {
  await start();
  for (const value of ["", "  "]) {
    const response = await setup.ask(CHAT, {}, { headers: { "x-ting-session-id": value, "x-session-affinity": "ses_1" } });
    assert.deepEqual([response.status, ((await response.json()) as any).error.param], [400, "X-Ting-Session-Id"]);
  }
  assert.deepEqual([setup.tried(), bindings()], [[], 0]);
});

test("ambiguous Claude metadata skips the modifier pipeline and is not pinned", async () => {
  const profile = await start({}, ["anthropic-messages"]);
  setup.replies.a = json(TOOL_ANSWER["anthropic-messages"].body);
  const ask = async (userId: string) => {
    const response = await setup.ask("anthropic-messages", { tools: TOOL_MESSAGES, metadata: { user_id: userId } });
    assert.equal(response.status, 200);
    return setup.upstream.requests.at(-1)!.body;
  };
  const clean = `{"device_id":"d","account_uuid":"","session_id":"${UUID}"}`;
  const hidden = String.raw`{"device_id":"d","account_uuid":"","session\u005fid":"7c9e6679-7425-40de-944b-e07fc1f90ae7","session_id":"${UUID}"}`;
  assert.equal((await ask(hidden)).messages.at(-1).content, "hi");
  assert.equal(bindings(), 0);
  await ask(clean);
  assert.equal(bindings(), 1);
  setup.modifiers.update(profile.id, { rules: mark("two") });
  const body = await ask(hidden);
  assert.deepEqual([body.messages.at(-1).content, body.metadata.user_id], ["hi", hidden], "it skips the modifier pipeline and does not get the session of the ID it repeats");
  assert.equal((await ask(clean)).messages.at(-1).content, "one");
});

test("raw session IDs are neither stored nor printed", async (t) => {
  const lines: string[] = [];
  for (const method of ["log", "warn", "error", "info"] as const) t.mock.method(console, method, (...args: unknown[]) => void lines.push(args.join(" ")));
  await start();
  await marked(session("very-private-session-id"));
  setup.replies.a = (res) => res.destroy();
  await (await setup.ask(CHAT, {}, { headers: session("very-private-session-id") })).text();
  setup.ting.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  assert.equal(readFileSync(join(setup.ting.dataDir, "ting.db")).includes("very-private"), false);
  assert.doesNotMatch(lines.join("\n"), /very-private/);
});
