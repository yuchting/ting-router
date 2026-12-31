// What the tests over HTTP cannot reach: limits, expiry, and calls that change between two looks.
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import { ContextAccess } from "../../server/context-access.ts";
import { openDatabase } from "../../server/database.ts";
import { WorkBudget } from "../../server/inference/budget.ts";
import { Continuity, type ContinuityLimits, type Conversation, type Steps } from "../../server/inference/continuity.ts";
import { GatewayError } from "../../server/inference/errors.ts";
import type { JsonObject } from "../../server/inference/json.ts";
import { lineOf } from "../../server/inference/opaque-parts.ts";
import { prepareCall } from "../../server/provider-client.ts";
import type { ProviderTarget } from "../../server/providers.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { parseUpstreamUrl } from "../../server/upstream-url.ts";
import { configIn } from "../support/context.ts";
import { tempDir } from "../support/temp.ts";

type Json = Record<string, any>;
let dir: ReturnType<typeof tempDir>;
let db: DatabaseSync;
let context: ContextAccess;
let work: WorkBudget;
let continuity: Continuity;
let clock: number;

beforeEach(() => {
  dir = tempDir();
  const config = configIn(dir.path);
  db = openDatabase(join(dir.path, "ting.db"));
  new SecretStore(db, config.keyFile).seal("x", "c");
  context = new ContextAccess(config, { readMs: 10_000 });
  clock = 1_000_000;
  open();
});
afterEach(async () => {
  await context.close();
  db.close();
  dir.remove();
});

function open(limits: Partial<ContinuityLimits> = {}, allowance = 64 * 1024 * 1024) {
  work = new WorkBudget(allowance);
  continuity = new Continuity({ context, secrets: new SecretStore(db, configIn(dir.path).keyFile), work }, limits, () => clock);
}
const target: ProviderTarget = { id: "p", format: "openai-responses", baseUrl: parseUpstreamUrl("https://api.example.com/v1"), apiKey: "sk-synthetic", headers: [], connectionId: "c" };
const conversation = (extra: Partial<Conversation> = {}): Conversation => ({ keyId: "k", comboId: "b", session: Buffer.from("s"), store: false, upstreamModel: "m", protocol: "openai-responses", signal: new AbortController().signal, ...extra });
const steps = (extra: Partial<Steps> = {}): Steps => ({ finish: (body) => body, prepare: (body) => ({ final: body, call: prepareCall(target, { endpoint: "/responses", body: JSON.stringify(body), signal: new AbortController().signal }) }), ...extra });

const user = (content: string) => ({ role: "user", content });
const item = (name: string) => ({ type: "reasoning", id: name, summary: [], encrypted_content: `synthetic-${name}` });
const text = (value: string) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text: value }] });
const answerTo = (name: string) => [item(name), text(name)];
/** Asks, and gets this answer. */
const issue = async (name: string, extra: Partial<Conversation> = {}, output: JsonObject[] = answerTo(name)) => {
  const { passage } = await continuity.admit(conversation(extra), { input: [user(name)] }, steps());
  passage!.sent();
  passage!.see("body", { output });
  passage!.complete("completed");
  passage!.release();
};
/** What is sent of the history, and the passage of that request. */
const replay = async (name: string, { extra = {}, items = answerTo(name) as Json[], using = steps() }: { extra?: Partial<Conversation>; items?: Json[]; using?: Steps } = {}) => {
  const { call, passage } = await continuity.admit(conversation(extra), { input: [user(name), ...items, user("more")] }, using);
  return { kept: JSON.parse(call.request.body!).input.length === 4, passage };
};
const isKept = async (...args: Parameters<typeof replay>) => {
  const { kept, passage } = await replay(...args);
  passage?.release();
  return kept;
};

for (const store of [false, undefined]) {
  for (const issuedWithStatus of [true, false]) {
    const action = issuedWithStatus ? "omits" : "supplies";
    test(`Responses replay when the client ${action} completed item status (store: ${store})`, async () => {
      const name = "same";
      const plain = [item(name), text(name), item(`${name}-later`)];
      const completed = plain.map((part) => ({ ...part, status: "completed" }));
      await issue(name, { store }, issuedWithStatus ? completed : plain);
      const body = { input: [user(name), ...(issuedWithStatus ? plain : completed), user("more")] };
      const { call, passage } = await continuity.admit(conversation({ store }), body, steps());
      passage?.release();
      assert.equal(call.request.body, JSON.stringify(body), "both opaque items stay on the wire as supplied");
    });
  }
}

test("Responses replay still checks the opaque item and its issuer, API key, Combo, and session", async () => {
  const name = "scoped";
  const encrypted = { ...item(name), content: [{ type: "reasoning_text", text: "synthetic reasoning" }] };
  const visible = text(name);
  await issue(name, {}, [encrypted, visible]);
  const completed = { ...encrypted, status: "completed" };
  const otherIssuer = steps({ prepare: (body) => ({ final: body, call: prepareCall({ ...target, id: "other" }, { endpoint: "/responses", body: JSON.stringify(body), signal: new AbortController().signal }) }) });
  const cases = {
    ciphertext: { items: [{ ...completed, encrypted_content: "synthetic-changed" }, visible] },
    id: { items: [{ ...completed, id: "changed" }, visible] },
    summary: { items: [{ ...completed, summary: [{ type: "summary_text", text: "synthetic summary" }] }, visible] },
    content: { items: [{ ...completed, content: [] }, visible] },
    incomplete: { items: [{ ...completed, status: "incomplete" }, visible] },
    inProgress: { items: [{ ...completed, status: "in_progress" }, visible] },
    nullStatus: { items: [{ ...completed, status: null }, visible] },
    issuer: { using: otherIssuer },
    apiKey: { extra: { keyId: "other" } },
    combo: { extra: { comboId: "other" } },
    session: { extra: { session: Buffer.from("other") } },
  };
  for (const [field, replay] of Object.entries(cases)) {
    assert.equal(await isKept(name, { items: [completed, visible], ...replay }), false, field);
  }
  assert.equal(await isKept(name, { items: [encrypted, visible] }), true, "the original still matches");
});

test("completed status still counts outside the top level of Responses answer items", () => {
  const line = (part: JsonObject) => lineOf("openai-responses", part);
  for (const part of [{ type: "message", ...user("hi") }, { type: "function_call_output", call_id: "c1", output: "hi" }]) {
    assert.notEqual(line(part), line({ ...part, status: "completed" }));
  }
  const part = item("same");
  assert.notEqual(line({ ...part, content: [{}] }), line({ ...part, content: [{ status: "completed" }] }));
});

test("digests of turns with store: false are few, short-lived and part of the allowance", async () => {
  open({ maxVolatile: 2, volatileMs: 1_000 });
  await issue("one");
  await issue("two");
  assert.equal(await isKept("one"), true);
  await issue("three");
  assert.deepEqual([await isKept("one"), await isKept("two"), await isKept("three")], [true, false, true], "the one that was not used for the longest time went");
  const { reserved } = work;
  assert.ok(reserved > 0 && reserved < 10_000, String(reserved));
  clock += 600;
  assert.equal(await isKept("one"), true, "a use counts");
  clock += 600;
  assert.deepEqual([await isKept("one"), await isKept("three")], [true, false]);
  clock += 1_000;
  assert.equal(await isKept("one"), false);
  await issue("four");
  assert.equal(work.reserved, 512, "what has expired makes room");
});

test("without room, nothing is remembered and nothing breaks", async () => {
  open({}, 700);
  await issue("one");
  assert.equal(await isKept("one"), false);
  assert.equal(work.reserved, 0);
});

test("too many rejections that could not be stored end all proofs, and stored ones make room", async (t: TestContext) => {
  const said = t.mock.method(console, "error", () => undefined);
  open({ maxRejected: 2 });
  const bad = new GatewayError(400, "invalid_encrypted_content", "x", { untrusted: true });
  const persistent = { store: undefined };
  const reject = async (name: string) => {
    const { kept, passage } = await replay(name, { extra: persistent });
    assert.equal(kept, true, name);
    passage!.failed(bad);
    passage!.release();
  };
  for (const name of ["1", "2", "3", "4", "5", "6", "7"]) await issue(name, persistent);
  for (const name of ["1", "2", "3"]) await reject(name);
  assert.deepEqual([await isKept("1", { extra: persistent }), await isKept("3", { extra: persistent }), await isKept("7", { extra: persistent })], [false, false, true]);
  const failing = t.mock.method(ContextAccess.prototype, "reject", () => Promise.reject(new Error("x")));
  for (const name of ["4", "5"]) await reject(name);
  assert.equal(said.mock.callCount(), 0);
  assert.equal(await isKept("7", { extra: persistent }), true);
  await reject("6");
  failing.mock.restore();
  assert.deepEqual([await isKept("6", { extra: persistent }), await isKept("7", { extra: persistent })], [false, false]);
  assert.equal(said.mock.callCount(), 1);
  await issue("8");
  assert.equal(await isKept("8"), false, "that holds for turns with store: false as well");
});

test("a rejected part that is issued again is not recorded, so it stays out when its rejection is forgotten here", async () => {
  open({ maxRejected: 1 });
  const bad = new GatewayError(400, "invalid_encrypted_content", "x", { untrusted: true });
  for (const name of ["one", "two"]) {
    await issue(name);
    const { kept, passage } = await replay(name);
    assert.equal(kept, true);
    passage!.failed(bad);
    passage!.release();
    if (name === "one") await issue(name);
  }
  assert.deepEqual([await isKept("one"), await isKept("two")], [false, false]);
});

test("a rejection for which the store has no entry any more is not forgotten here", async (t: TestContext) => {
  t.mock.method(console, "error", () => undefined);
  open({ maxRejected: 1 });
  const extra = { store: undefined };
  for (const name of ["one", "two"]) {
    await issue(name, extra);
    const { kept, passage } = await replay(name, { extra });
    assert.equal(kept, true);
    if (name === "one") {
      const file = new DatabaseSync(configIn(dir.path).context.path, { timeout: 5_000 });
      file.exec("DELETE FROM signature_sidecar");
      file.close();
    }
    passage!.failed(new GatewayError(400, "invalid_encrypted_content", "x", { untrusted: true }));
    passage!.release();
    // Waits for the thread.
    await context.peek("signature_sidecar", { key_id: "k", combo_id: "b", session_digest: "s", provider_id: "p", credential_fingerprint: "f", issued_endpoint_url: "u", upstream_model: "m", protocol: "openai-responses", block_position: 0, block_prefix_hash: "h", turn_hash: "t" }, extra);
  }
  await issue("one", extra);
  assert.equal(await isKept("one", { extra }), false);
});

test("a part that is rejected while another request is being put together is not sent by that one either", async () => {
  await issue("one");
  const { kept, passage } = await replay("one");
  assert.equal(kept, true);
  const { prepare } = steps();
  // The text is so long that others get their turn after the part was looked at.
  const input = [user("one"), ...answerTo("one"), user("x".repeat(1_100_000))];
  const using = steps({
    prepare: (body) => {
      setImmediate(() => passage!.failed(new GatewayError(400, "invalid_encrypted_content", "x", { untrusted: true })));
      return prepare(body);
    },
  });
  const { call, passage: next } = await continuity.admit(conversation(), { input }, using);
  next?.release();
  passage!.release();
  assert.doesNotMatch(call.request.body!, /synthetic-one/);
});

test("with store: false, the store is not asked for anything", async (t: TestContext) => {
  for (const name of ["get", "peek", "peekWithin", "issuedWithin", "verifiedWithin", "put", "reject"] as const) t.mock.method(ContextAccess.prototype, name, () => assert.fail(name));
  await issue("one");
  const { kept, passage } = await replay("one");
  assert.equal(kept, true);
  passage!.failed(new GatewayError(400, "invalid_encrypted_content", "x", { untrusted: true }));
  passage!.release();
  assert.equal(await isKept("one"), false);
});

test("an error of this server, or without such a code, rejects nothing", async () => {
  await issue("one");
  for (const error of [new GatewayError(400, "invalid_encrypted_content", "x"), new GatewayError(400, "invalid_request_error", "invalid_encrypted_content", { untrusted: true }), new Error("invalid_encrypted_content"), null]) {
    const { passage } = await replay("one");
    passage!.failed(error);
    passage!.release();
  }
  assert.equal(await isKept("one"), true);
});

test("the documented text rejects thinking only as an error of the provider, with its own status 400", async () => {
  const claude: ProviderTarget = { ...target, format: "anthropic-messages", baseUrl: parseUpstreamUrl("https://api.example.com") };
  const prepare = (body: JsonObject) => ({ final: body, call: prepareCall(claude, { endpoint: "/v1/messages", body: JSON.stringify(body), signal: new AbortController().signal }) });
  const content = [{ type: "thinking", thinking: "x", signature: "synthetic" }, { type: "text", text: "x" }];
  const admit = (...messages: Json[]) => continuity.admit(conversation({ protocol: "anthropic-messages" }), { messages }, steps({ prepare }));
  const history = [user("hi"), { role: "assistant", content }, user("more")];
  const text = "The block is bound to a different conversation.";
  const cases: [string, GatewayError, number | undefined, boolean][] = [
    ["of this server", new GatewayError(400, "invalid_request_error", text), 400, true],
    ["without a response", new GatewayError(400, "invalid_request_error", text, { untrusted: true }), undefined, true],
    ["inside an answer", new GatewayError(400, "invalid_request_error", text, { untrusted: true }), 200, true],
    ["of the provider", new GatewayError(400, "invalid_request_error", text, { untrusted: true }), 400, false],
  ];
  const { passage } = await admit(user("hi"));
  passage!.see("body", { content, stop_reason: "end_turn" });
  passage!.complete("completed");
  passage!.release();
  for (const [name, error, status, expected] of cases) {
    const asked = await admit(...history);
    assert.equal(JSON.parse(asked.call.request.body!).messages[1].content.length, 2, name);
    asked.passage!.failed(error, status);
    asked.passage!.release();
    const next = await admit(...history);
    next.passage!.release();
    assert.equal(JSON.parse(next.call.request.body!).messages[1].content.length === 2, expected, name);
  }
});

test("a call that changes between the two looks proves nothing", async () => {
  await issue("one");
  // The forged part makes a second call necessary, in which the proven one has to be proven again.
  const input = [user("one"), ...answerTo("one"), user("x"), item("forged"), text("y"), user("more")];
  const encrypted = async (using: Steps) => {
    const { call, passage } = await continuity.admit(conversation(), { input }, using);
    passage?.release();
    return [call.request.body!.match(/synthetic-\w+/g), passage !== null];
  };
  assert.deepEqual(await encrypted(steps()), [["synthetic-one"], true]);
  const { prepare } = steps();
  let calls = 0;
  const signal = new AbortController().signal;
  const changing: Record<string, Steps["prepare"]> = {
    credential: (body) => ({ ...prepare(body), call: prepareCall({ ...target, apiKey: `sk-synthetic-${++calls}` }, { endpoint: "/responses", body: JSON.stringify(body), signal }) }),
    prompt: (body) => prepare({ ...body, instructions: `${++calls}` }),
    unknown: (body) => ({ ...prepare(body), final: ++calls % 2 ? body : null }),
  };
  for (const [name, change] of Object.entries(changing)) {
    calls = name === "unknown" ? 0 : calls;
    // An unchanged first call is needed, or nothing would be known at all.
    let isFirst = true;
    const once: Steps["prepare"] = (body) => {
      if (name === "unknown" || !isFirst) return change(body);
      isFirst = false;
      return prepare(body);
    };
    assert.deepEqual(await encrypted(steps({ prepare: once })), [null, false], name);
  }
  const finish: Steps["finish"] = (body) => ({ ...body, instructions: "added" });
  assert.deepEqual(await encrypted(steps({ finish })), [null, false], "a late change of the prompt");
});

test("items that a provider needs before the conversation move the places, but a turn that was changed for it proves nothing", async () => {
  const { prepare } = steps();
  const added = (body: JsonObject): JsonObject => ({ ...body, input: [{ type: "additional_tools", role: "developer", tools: [] }, ...(body.input as unknown[])] });
  const using = steps({ prepare: (body) => prepare(added(body)) });
  const { passage } = await continuity.admit(conversation(), { input: [user("one")] }, using);
  passage!.see("body", { output: answerTo("one") });
  passage!.complete("completed");
  passage!.release();
  const { call, passage: next } = await continuity.admit(conversation(), { input: [user("one"), ...answerTo("one"), user("x"), item("forged"), text("y"), user("more")] }, using);
  next!.release();
  assert.deepEqual(JSON.parse(call.request.body!).input, [{ type: "additional_tools", role: "developer", tools: [] }, user("one"), ...answerTo("one"), user("x"), text("y"), user("more")]);
  const copied = steps({ prepare: (body) => prepare(structuredClone(body)) });
  await issue("two");
  const changed = await continuity.admit(conversation(), { input: [user("two"), ...answerTo("two"), user("x"), item("forged"), text("y")] }, copied);
  assert.doesNotMatch(changed.call.request.body!, /synthetic-/, "nobody can say which turn is which");
  assert.equal(changed.passage, null);
});

test("a client that leaves while something is looked up ends the attempt, and nothing stays reserved", async () => {
  await issue("one", { store: undefined });
  const leaving = new AbortController();
  const asked = replay("one", { extra: { store: undefined, signal: leaving.signal } });
  leaving.abort(new DOMException("left", "AbortError"));
  await assert.rejects(asked, { name: "AbortError" });
  assert.equal(await isKept("one", { extra: { store: undefined } }), true);
  for (let i = 0; i < 100 && work.reserved > 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(work.reserved, 0);
});

test("no more than 32 MiB of stored parts are verified for one request, the newest first", async () => {
  const extra = { store: undefined };
  // The same large part in many places. The client sends one, but nobody knows yet in which place it was.
  const answer = [{ ...item("same"), encrypted_content: "x".repeat(3_600_000) }, text("same")];
  for (let at = 0; at < 10; at++) {
    const { passage } = await continuity.admit(conversation(extra), { input: [user(`${at}`)] }, steps());
    passage!.see("body", { output: answer });
    passage!.complete("completed");
    passage!.release();
  }
  assert.deepEqual([await isKept("9", { extra, items: answer }), await isKept("0", { extra, items: answer })], [true, false]);
  assert.equal(work.reserved, 0);
});

test("an answer with too many parts, or one that is too large, proves none of them", async () => {
  const persistent = { store: undefined };
  const large = { ...item("one"), encrypted_content: "x".repeat(4 * 1024 * 1024) };
  for (const [output, isProven] of [[Array.from({ length: 32 }, (_, at) => item(`${at}`)), true], [Array.from({ length: 33 }, (_, at) => item(`${at}`)), false], [[item("a"), large], false]] as [Json[], boolean][]) {
    const input = [user(`${output.length}`)];
    const { passage } = await continuity.admit(conversation(persistent), { input }, steps());
    passage!.see("body", { output });
    passage!.complete("completed");
    passage!.release();
    const { call, passage: next } = await continuity.admit(conversation(persistent), { input: [...input, ...output, user("more")] }, steps());
    next?.release();
    assert.equal(JSON.parse(call.request.body!).input.length, isProven ? output.length + 2 : 2);
  }
  assert.equal(work.reserved, 0);
});
