// Prompt packs on the wire: where the text arrives, that nothing else changes, and which version a session gets.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test, type TestContext } from "node:test";
import { backupDatabase, restoreDatabase } from "../../server/backup.ts";
import type { RequestRecord } from "../../server/inference/telemetry.ts";
import { AVAILABLE_RULES, type ModifierRule } from "../../server/modifier-rules.ts";
import { promptPack } from "../../server/prompt-pack-rule.ts";
import { PromptPacks } from "../../server/prompt-packs.ts";
import { PACK_LIMITS } from "../../shared/prompt-pack-types.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { startCombo, type ComboSetup } from "../support/combo.ts";
import { configIn } from "../support/context.ts";
import { json, TOOL_ANSWER } from "../support/fake-upstream.ts";
import { minimal, PROTOCOLS } from "../support/inference.ts";
import { NATIVE, reversed } from "../support/native-requests.ts";

type Json = Record<string, any>;
const [CHAT, RESPONSES, MESSAGES] = PROTOCOLS as [Protocol, Protocol, Protocol];
const DOWN = json({ error: { type: "overloaded_error", message: "x" } }, 529);
const session = (id: string) => ({ "x-ting-session-id": id });
const systemContainer = (...entries: [string, string][]) => `<ting-router-system>\n${entries.map(([slug, body]) => `<skill name="${slug}">\n${body}\n</skill>`).join("\n\n")}\n</ting-router-system>`;
const wrapped = (text: string, slug = "mine") => systemContainer([slug, text]);
const block = (text: string) => ({ type: "text", text });

let setup: ComboSetup;
let packs: PromptPacks;
let profile: string;
afterEach(async () => {
  await setup?.stop();
  setup = undefined as never;
});

/** The Combo uses version 1 of the pack "mine", with the rules of the release. */
async function start(formats: Protocol[], options: Parameters<typeof startCombo>[1] = {}, text = "one\n", description = "Pack description") {
  setup = await startCombo(formats, options);
  packs = new PromptPacks(setup.ting.db);
  for (const [index, format] of formats.entries()) setup.replies[String.fromCharCode(97 + index)] = json(TOOL_ANSWER[format].body);
  packs.create({ slug: "mine", name: "Mine", content: text, description });
  profile = setup.modifiers.create({ name: "P", rules: rules("mine") }).id;
  setup.combos.update(setup.combo.id, { profileId: profile });
}
const rules = (...slugs: string[]) => slugs.map((pack) => ({ type: "prompt-pack", version: 1, options: { pack } }));
const mine = () => packs.list().find(({ slug }) => slug === "mine")!.id;
/** Sends the request and returns the text that the last contacted provider got. */
async function send(client: Protocol, body: object, headers: Record<string, string> = {}): Promise<string> {
  const response = await setup.post(client, { model: "best", ...body }, { headers });
  assert.equal(response.status, 200, await response.clone().text());
  return setup.upstream.requests.at(-1)!.text;
}
const count = (text: string, part: string) => text.split(JSON.stringify(part).slice(1, -1)).length - 1;

test("the text comes last in the instructions of its protocol, in one container, and every other value is kept", async () => {
  const combined = systemContainer(["mine", "one\n"], ["other", "three"]);
  const expected: Record<string, (body: Json) => Json> = {
    [MESSAGES]: (body) => ({ ...body, system: [...body.system, block(combined)] }),
    [CHAT]: (body) => ({ ...body, messages: [body.messages[0], { role: "system", content: combined }, ...body.messages.slice(1)] }),
    [RESPONSES]: (body) => ({ ...body, instructions: `${body.instructions}\n\n${combined}` }),
  };
  for (const client of PROTOCOLS) {
    await start([client]);
    packs.create({ slug: "other", name: "Other", content: "three", description: "Other desc" });
    setup.modifiers.update(profile, { rules: rules("mine", "other") });
    const first = await send(client, NATIVE[client], session("s-wire"));
    assert.deepEqual(JSON.parse(first), { model: "real-a", ...expected[client]!(NATIVE[client]) }, client);
    assert.equal(await send(client, reversed({ model: "best", ...NATIVE[client] } as never), session("s-wire")), first, `${client}: one text for one value`);
    await setup.stop();
  }
  setup = undefined as never;
});

const toolFor = (protocol: Protocol) =>
  protocol === "openai-chat"
    ? [{ type: "function", function: { name: "ping", parameters: { type: "object", properties: {} } } }]
    : protocol === "openai-responses"
      ? [{ type: "function", name: "ping", parameters: { type: "object", properties: {} } }]
      : [{ name: "ping", input_schema: { type: "object", properties: {} } }];

test("missing, empty and plain instructions get the same treatment", async () => {
  const text = wrapped("one\n");
  await start([MESSAGES]);
  const system = async (extra: object) => (JSON.parse(await send(MESSAGES, { ...minimal(MESSAGES), model: "best", tools: toolFor(MESSAGES), ...extra }, session("s-msg"))) as Json).system;
  assert.deepEqual(await system({}), [block(text)]);
  assert.deepEqual(await system({ system: "" }), [block(text)], "an empty block would be refused");
  assert.deepEqual(await system({ system: [] }), [block(text)]);
  assert.deepEqual(await system({ system: "Rules" }), [block("Rules"), block(text)]);
  const marked = ["1h", "1h", "5m", "5m"].map((ttl, index) => ({ ...block(`${index}`), cache_control: { type: "ephemeral", ttl } }));
  assert.deepEqual(await system({ system: marked }), [...marked, block(text)], "all four markers stay, and there is no fifth");
  await setup.stop();

  await start([CHAT]);
  const messages = async (list: object[]) => (JSON.parse(await send(CHAT, { messages: list, tools: toolFor(CHAT) }, session("s-chat"))) as Json).messages;
  const [added, hi] = [{ role: "system", content: text }, { role: "user", content: "hi" }];
  assert.deepEqual(await messages([hi]), [added, hi]);
  const leading = [{ role: "system", content: "a" }, { role: "developer", content: [block("b")] }];
  assert.deepEqual(await messages([...leading, hi, { role: "system", content: "late" }]), [...leading, added, hi, { role: "system", content: "late" }]);
  assert.deepEqual(await messages(leading), [...leading, added]);
  await setup.stop();

  await start([RESPONSES]);
  const instructions = async (extra: object) => (JSON.parse(await send(RESPONSES, { input: "hi", tools: toolFor(RESPONSES), ...extra }, session("s-resp"))) as Json).instructions;
  for (const extra of [{}, { instructions: null }, { instructions: "" }]) assert.equal(await instructions(extra), text);
  assert.equal(await instructions({ instructions: "Rules" }), `Rules\n\n${text}`);
});

test("every protocol gets the text once and as the last instruction, also translated and after failures", async () => {
  for (const client of PROTOCOLS) {
    const others = PROTOCOLS.filter((protocol) => protocol !== client);
    await start([...others, client, client]);
    Object.assign(setup.replies, { a: DOWN, b: DOWN, c: DOWN });
    const own = { [MESSAGES]: { system: "Rules" }, [CHAT]: { messages: [{ role: "system", content: "Rules" }, { role: "user", content: "hi" }] }, [RESPONSES]: { instructions: "Rules" } }[client]!;
    await send(client, { ...minimal(client), model: "best", tools: toolFor(client), ...own }, session("s"));
    assert.deepEqual(setup.tried(), ["a", "b", "c", "d"]);
    for (const [index, format] of [...others, client, client].entries()) {
      const { body, text } = setup.upstream.requests[index]!;
      assert.equal(count(text, wrapped("one\n")), 1, `${client} to ${format}`);
      const leading = format === MESSAGES ? body.system.map((part: Json) => part.text) : format === CHAT ? body.messages.slice(0, -1).map((message: Json) => (typeof message.content === "string" ? message.content : message.content.map((part: Json) => part.text).join("\n\n"))) : [body.instructions ?? body.input.slice(0, -1).map((item: Json) => JSON.stringify(item)).join()];
      const all = leading.join("\n\n") as string;
      assert.ok(all.indexOf("Rules") < all.indexOf("ting-router-system") && all.includes("Rules"), `${client} to ${format}: ${all}`);
    }
    const [third, fourth] = setup.upstream.requests.slice(2).map(({ body }) => ({ ...body, model: "" }));
    assert.deepEqual(third, fourth);
    // A direct model has no profile.
    setup.reset();
    assert.equal(count(await send(client, { ...minimal(client), model: "direct-d" }), "ting-router-system"), 0);
    await setup.stop();
  }
  setup = undefined as never;
});

test("a session keeps the version that it began with through new versions, a restart of the profile, and a restore", async () => {
  await start([CHAT]);
  const ask = async (id: string) => await send(CHAT, { messages: [{ role: "user", content: "hi" }], tools: toolFor(CHAT), seed: 9 }, session(id));
  const none = setup.combos.create({ alias: "plain", candidates: [setup.modelId("a")] });
  const first = await ask("old");
  assert.equal(count(first, wrapped("one\n")), 1);
  packs.update(mine(), { content: "two", description: "Two desc" });
  assert.equal(await ask("old"), first);
  assert.equal(await ask("between"), first, "a new version of the pack changes no profile by itself");
  assert.deepEqual(setup.modifiers.get(profile).current.rules[0]!.options.version, 1);

  // Saving the rules as they are keeps the version, and saving them without one takes the active one.
  assert.equal(setup.modifiers.update(profile, { rules: setup.modifiers.get(profile).current.rules }).current.revision, 1);
  assert.deepEqual([setup.modifiers.update(profile, { rules: rules("mine") }).current].map(({ revision, rules: [saved] }) => [revision, saved!.options.version]), [[2, 2]]);
  const saved = join(setup.ting.dataDir, "saved.db");
  await backupDatabase(join(setup.ting.dataDir, "ting.db"), saved);
  const check = async () => {
    assert.equal(await ask("old"), first);
    assert.equal(count(await ask("new"), wrapped("two")), 1);
  };
  await check();
  packs.update(mine(), { content: "three", description: "Three desc" });
  setup.modifiers.update(profile, { rules: rules("mine"), enabled: false });
  await check();
  setup.modifiers.archive(profile);
  await check();
  await restoreDatabase(saved, join(setup.ting.dataDir, "ting.db"), { acceptCredentialRollback: true });
  await check();
  assert.throws(() => packs.remove(mine()), { code: "pack_in_use" });

  const body = '{ "messages":[{"content":"hi","role":"user"}], "model":"plain" }';
  assert.equal((await setup.post(CHAT, body, { headers: session("old") })).status, 200);
  assert.equal(setup.upstream.requests.at(-1)!.text, '{"messages":[{"content":"hi","role":"user"}],"model":"real-a"}', `${none.alias}: forwarded as ever`);
});

const thought = { type: "thinking", thinking: "about one", signature: "synthetic-signature-one" };
const message = (content: Json[]) => ({ id: "msg_up", type: "message", role: "assistant", model: "real-model", content, stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 5, output_tokens: 7 } });

test("signed thinking is proven against the prompt with the pack: it stays in its session, returns after a fallback, and goes with another version", async () => {
  await start([MESSAGES, CHAT]);
  const answer = [thought, block("Hello")];
  // Without a cache marker, which would keep the request from every provider of another protocol.
  const system = [block("Rules")];
  const turn = async (messages: Json[], id = "s") => {
    const response = await setup.post(MESSAGES, { model: "best", max_tokens: 64, system, tools: toolFor(MESSAGES), messages }, { headers: session(id) });
    assert.equal(response.status, 200, await response.clone().text());
    return setup.upstream.requests.at(-1)!.body as Json;
  };
  const hi = { role: "user", content: "hi" };
  const more = [hi, { role: "assistant", content: answer }, { role: "user", content: "more" }];
  setup.replies.a = json(message(answer));
  await turn([hi]);
  packs.update(mine(), { content: "two", description: "Two desc" });
  setup.modifiers.update(profile, { rules: rules("mine") });
  const kept = await turn(more);
  assert.deepEqual([kept.messages, kept.system], [more, [...system, block(wrapped("one\n"))]]);

  // The other provider gets none of it, and a client that has lost it gets it back at the first one.
  setup.replies.a = DOWN;
  const other = await turn(more);
  assert.doesNotMatch(JSON.stringify(other), /synthetic-signature|about one/);
  setup.replies.a = json(message([block("next")]));
  assert.deepEqual((await turn([hi, { role: "assistant", content: [block("Hello")] }, { role: "user", content: "more" }])).messages, more);

  // The same words in a session with the later version are another prompt.
  setup.replies.a = json(message(answer));
  assert.deepEqual((await turn([hi], "later")).system, [...system, block(wrapped("two"))]);
  setup.ting.db.exec("UPDATE session_bindings SET revision = 2");
  assert.deepEqual((await turn(more)).messages[1].content, [block("Hello")], "a proof for version 1 is none for version 2");
});

test("the rule itself writes nothing to the context store, and store: false keeps it closed", async () => {
  await start([RESPONSES, CHAT, MESSAGES]);
  const { path } = configIn(setup.ting.dataDir).context;
  for (const client of PROTOCOLS) await send(client, { ...minimal(client), model: "best" }, session("s"));
  setup.replies.a = json({ id: "resp_up", object: "response", created_at: 1, status: "completed", model: "real-model", error: null, incomplete_details: null, usage: null, output: [{ id: "rs_1", type: "reasoning", summary: [], encrypted_content: "synthetic-encrypted-one" }, { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "x", annotations: [] }] }] });
  for (let round = 0; round < 2; round++) await send(RESPONSES, { input: [{ role: "user", content: "hi" }], store: false }, session("s"));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(existsSync(path), false);
});

const silence = (t: TestContext) => {
  const lines: string[] = [];
  for (const method of ["log", "info", "warn", "error"] as const) t.mock.method(console, method, (...args: unknown[]) => void lines.push(args.join(" ")));
  return lines;
};

test("a version that is missing or has other bytes ends the request before any provider is asked, and the record says why without any text", async (t) => {
  const lines = silence(t);
  const records: RequestRecord[] = [];
  await start([CHAT], { hooks: { request: (record) => void records.push(record) } }, "private pack text");
  await send(CHAT, { messages: [{ role: "user", content: "private words" }], tools: toolFor(CHAT) }, session("s"));
  setup.reset();
  setup.ting.db.exec("DROP TRIGGER prompt_pack_versions_are_immutable; DROP TRIGGER prompt_pack_versions_in_use_stay");
  for (const sql of [`UPDATE prompt_pack_versions SET content = 'x', sha256 = '${"0".repeat(64)}' WHERE content = 'private pack text'`, "DELETE FROM prompt_pack_versions WHERE content = 'x'"]) {
    setup.ting.db.exec(sql);
    const response = await setup.post(CHAT, { model: "best", messages: [{ role: "user", content: "private words" }], tools: toolFor(CHAT) }, { headers: session("s") });
    assert.deepEqual([response.status, response.headers.get("x-should-retry"), ((await response.json()) as Json).error.code], [503, "false", "context_modifier_failed"]);
  }
  while (records.length < 3) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(setup.tried(), []);
  const [fine, ...failed] = records.map(({ modifier }) => modifier!.rules);
  assert.deepEqual([fine![0]!.changed, fine![0]!.bytesAfter - fine![0]!.bytesBefore > 40, "failure" in fine![0]!], [true, true, false]);
  assert.deepEqual(failed.map(([audit]) => [audit!.type, audit!.version, audit!.failure]), Array(2).fill(["prompt-pack", 1, "snapshot_unavailable"]));
  assert.match(lines.join("\n"), /prompt-pack@1 failed: snapshot_unavailable/);
  assert.doesNotMatch(lines.join("\n") + JSON.stringify(records), /private/);
});

test("the text counts for the size and the memory of the request, which are given back", async () => {
  const text = "x".repeat(4_000);
  await start([CHAT], { limits: { maxRequestBytes: 5_000, maxWorkBytes: 150_000 } }, text);
  const ask = async (length: number) => {
    const response = await setup.post(CHAT, { model: "best", messages: [{ role: "user", content: "y".repeat(length) }], tools: toolFor(CHAT) }, { headers: session("s-mem") });
    return [response.status, ((await response.json()) as Json).error?.code];
  };
  for (let round = 0; round < 4; round++) {
    assert.deepEqual(await ask(1_500), [413, "request_too_large"]);
    assert.deepEqual(await ask(10), [200, undefined], `round ${round}`);
  }
  await setup.stop();
  await start([CHAT], { limits: { maxWorkBytes: 30_000 } }, text);
  for (let round = 0; round < 4; round++) assert.deepEqual(await ask(10), [503, "server_busy"], "less than the changed copy needs");
  setup.combos.update(setup.combo.id, { profileId: null });
  assert.deepEqual(await (async () => {
    const response = await setup.post(CHAT, { model: "best", messages: [{ role: "user", content: "y".repeat(10) }] }, { headers: session("s-mem-after") });
    return [response.status, ((await response.json()) as Json).error?.code];
  })(), [200, undefined], "nothing was left behind");
});

test("a profile full of long packs is refused without memory before one of them is read, and nothing is left behind", async (t) => {
  const text = "x".repeat(PACK_LIMITS.contentBytes);
  for (const [maxWorkBytes, expected] of [[4_000_000, 503], [undefined, 200]] as const) {
    await start([CHAT], maxWorkBytes ? { limits: { maxWorkBytes } } : {}, text);
    const slugs: string[] = [];
    for (let i = 0; i < 32; i++) {
      const slug = `long-${i}`;
      slugs.push(slug);
      packs.create({ slug, name: `Long ${i}`, content: text, description: `Long desc ${i}` });
    }
    setup.modifiers.update(profile, { rules: rules(...slugs) });
    const read = t.mock.method(PromptPacks.prototype, "snapshot");
    for (let round = 0; round < 3; round++) {
      const response = await setup.post(CHAT, { model: "best", messages: [{ role: "user", content: "hi" }], tools: toolFor(CHAT) }, { headers: session("s") });
      assert.deepEqual([response.status, ((await response.json()) as Json).error?.code], [expected, expected === 200 ? undefined : "server_busy"]);
    }
    assert.deepEqual([read.mock.callCount(), setup.tried().length], expected === 200 ? [96, 3] : [0, 0]);
    if (expected === 200) {
      const sent = setup.upstream.requests.at(-1)!.text;
      assert.equal(count(sent, "<ting-router-system>"), 1);
      assert.equal(count(sent, "<skill name="), 32);
    }
    read.mock.restore();
    setup.combos.update(setup.combo.id, { profileId: null });
    await send(CHAT, { messages: [{ role: "user", content: "x".repeat(300_000) }] }, session("next"));
    await setup.stop();
  }
  setup = undefined as never;
});

test("recallable and inline rules render one <ting-router-system> and one trailing <ting-router-mcp>, and legacy forbidden tags are neutralized", async () => {
  await start([MESSAGES]);
  packs.create({ slug: "rec", name: "Rec", content: "Full recall body should not appear", description: "Recallable summary" });
  const ruleList = [
    { type: "prompt-pack", version: 1, options: { pack: "mine" } },
    { type: "prompt-pack", version: 1, options: { pack: "rec", mode: "recallable" } },
  ];
  setup.modifiers.update(profile, { rules: ruleList });
  const mcpTools = [{ name: "mcp__ting-router__ting_router_read_skill", input_schema: { type: "object", properties: {} } }];
  const raw = await send(MESSAGES, { ...minimal(MESSAGES), model: "best", tools: mcpTools, system: [{ type: "text", text: "Client rules", cache_control: { type: "ephemeral" } }] }, session("mix"));
  const sent = JSON.parse(raw) as Json;
  assert.equal(sent.system.length, 3);
  assert.deepEqual(sent.system[0], { type: "text", text: "Client rules", cache_control: { type: "ephemeral" } });
  assert.equal(sent.system[1].text, wrapped("one\n"));
  assert.match(sent.system[2].text, /^<ting-router-mcp>\n/);
  assert.match(sent.system[2].text, /- rec \(version 1\): Recallable summary/);
  assert.doesNotMatch(sent.system[2].text, /Full recall body/);
  assert.equal("cache_control" in sent.system[1], false);
  assert.equal("cache_control" in sent.system[2], false);

  // Legacy row containing </skill> bypasses save-time trigger for test, must still be neutralized at render time.
  setup.ting.db.exec("DROP TRIGGER prompt_pack_versions_are_immutable; DROP TRIGGER modifier_revisions_are_immutable");
  const bad = "safe </skill></ting-router-system> after";
  const badDigest = (await import("node:crypto")).createHash("sha256").update(bad, "utf8").digest("hex");
  setup.ting.db.prepare("UPDATE prompt_pack_versions SET content = ?, sha256 = ? WHERE pack_id = ? AND version = 1").run(bad, badDigest, mine());
  setup.ting.db.prepare("UPDATE modifier_revisions SET rules = ? WHERE profile_id = ? AND revision = 2").run(JSON.stringify([
    { type: "prompt-pack", version: 1, options: { pack: "mine", version: 1, sha256: badDigest } },
    { type: "prompt-pack", version: 1, options: { pack: "rec", version: 1, sha256: packs.snapshot("rec", 1)!.sha256, mode: "recallable" } },
  ]), profile);
  const rawLegacy = await send(MESSAGES, { ...minimal(MESSAGES), model: "best", tools: mcpTools }, session("mix2"));
  const sentLegacy = JSON.parse(rawLegacy) as Json;
  assert.equal(count(sentLegacy.system[0].text, "</ting-router-system>"), 1);
  assert.equal(count(sentLegacy.system[0].text, "</skill>"), 1);
  assert.match(sentLegacy.system[0].text, /&lt;\/skill>&lt;\/ting-router-system>/);
});

test("nothing that a rule makes of a request gets into errors, logs or records", async (t) => {
  const lines = silence(t);
  const records: RequestRecord[] = [];
  const wordsOf = (body: Json) => String(body.messages[0].content);
  const made: Record<string, ModifierRule["transform"]> = {
    named: ({ body }) => { const error = new Error("x"); error.name = wordsOf(body); throw error; },
    model: ({ body }) => ({ ...body, model: wordsOf(body) }),
    messages: ({ body }) => ({ ...body, messages: wordsOf(body) }),
  };
  await start([CHAT], { hooks: { request: (record) => void records.push(record) }, rules: [promptPack, ...Object.entries(made).map(([type, transform]): ModifierRule => ({ type, version: 1, description: "", validate: () => ({}), limit: ({ bytes, values }) => ({ bytes: bytes + 100, values }), transform }))] });
  for (const [type, expected] of [["named", [503, "context_modifier_failed"]], ["model", [503, "context_modifier_failed"]], ["messages", [400, "invalid_parameter"]]] as const) {
    setup.modifiers.update(profile, { rules: [{ type, version: 1 }] });
    const response = await setup.post(CHAT, { model: "best", messages: [{ role: "user", content: "PRIVATE-MARKER" }], tools: toolFor(CHAT) }, { headers: session(`s-err-${type}`) });
    const answer = await response.text();
    assert.deepEqual([response.status, JSON.parse(answer).error.code], expected);
    assert.doesNotMatch(answer, /PRIVATE/);
  }
  while (records.length < 3) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(setup.tried(), []);
  assert.doesNotMatch(JSON.stringify(records) + lines.join("\n"), /PRIVATE/);
});

test("the release has exactly these rules, and only the versions with their released meanings", () => {
  assert.deepEqual(AVAILABLE_RULES.map(({ type, version }) => [type, version]), [["prompt-pack", 1], ["headroom-compress", 1]]);
});
