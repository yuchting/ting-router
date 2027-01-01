// Runs the unmodified command line clients Claude Code and OpenCode against this server, with local fixtures as providers.
// "npm test" does not run it. It needs the two programs, and a machine without any network but its own loopback, which it
// checks first:
//
//   TING_CLAUDE=/path/claude TING_OPENCODE=/path/opencode node tests/harness/real-clients.ts <directory for the evidence>
//
// Every check looks at the bodies that the fixtures have recorded, next to those that the client had sent. What a fixture
// accepts says nothing about a real provider. The exit status is 1 if any check fails, and nothing is hidden for that:
// a failed check can be a finding about the server or about a client.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { crc32, deflateSync } from "node:zlib";
import type { Egress } from "../../server/egress.ts";
import type { AttemptRecord, InferenceHooks } from "../../server/inference/telemetry.ts";
import { renderSystemInjection } from "../../server/modifier-injection.ts";
import { PromptPacks } from "../../server/prompt-packs.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { startCombo, type ComboSetup } from "../support/combo.ts";
import { chatChunk, data, json, named, sse, type FakeUpstream } from "../support/fake-upstream.ts";
import { PROTOCOLS, ROUTES } from "../support/inference.ts";
import { BindingFixture, comparePrefix, messagesAnswer, overloaded, script } from "../support/referees.ts";
import { tempDir } from "../support/temp.ts";

type Json = Record<string, any>;
type Reply = FakeUpstream["reply"];
const [CHAT, RESPONSES, MESSAGES] = PROTOCOLS as [Protocol, Protocol, Protocol];

const { TING_CLAUDE: CLAUDE, TING_OPENCODE: OPENCODE } = process.env;
const out = process.argv[2];
if (!CLAUDE || !OPENCODE || !out) throw new Error("Set TING_CLAUDE and TING_OPENCODE, and name a directory for the evidence.");
if (Object.keys(networkInterfaces()).join() !== "lo") throw new Error("Run this only where there is no network but loopback.");
mkdirSync(out, { recursive: true });

// --- What is recorded ---

interface Seen {
  headers: IncomingHttpHeaders;
  body: Json;
}
interface Check {
  name: string;
  ok: boolean;
  detail?: unknown;
}
interface Run {
  command: string[];
  settings: Record<string, string>;
  status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
}

/** Only headers that say something about the protocol or the session. Credentials are never written. */
const SHOWN = ["accept", "anthropic-beta", "anthropic-version", "content-type", "user-agent", "x-claude-code-session-id", "x-session-affinity"];
const shown = (headers: IncomingHttpHeaders) => Object.fromEntries(SHOWN.flatMap((name) => (headers[name] === undefined ? [] : [[name, headers[name]]])));

class Case {
  readonly name: string;
  readonly setup: ComboSetup;
  readonly packs: PromptPacks;
  readonly profile: string;
  /** What clients have sent, before the server changed anything. */
  readonly inbound: Seen[];
  readonly attempts: AttemptRecord[];
  readonly checks: Check[] = [];
  readonly runs: Run[] = [];
  readonly home = tempDir();
  readonly work: string;

  private constructor(name: string, alias: string, setup: ComboSetup, inbound: Seen[], attempts: AttemptRecord[]) {
    this.name = name;
    this.setup = setup;
    this.inbound = inbound;
    this.attempts = attempts;
    this.packs = new PromptPacks(setup.ting.db);
    this.profile = setup.modifiers.create({ name: "P", rules: caveman(1) }).id;
    setup.combos.update(setup.combo.id, { alias, profileId: this.profile });
    this.work = join(this.home.path, "work");
    mkdirSync(this.work);
    writeFileSync(join(this.work, "note.txt"), "synthetic note\n");
    writeFileSync(join(this.work, "second.txt"), "another synthetic note\n");
    writeFileSync(join(this.work, "pixel.png"), PNG);
  }

  /** The Combo of this name tries providers "a", "b", ... of these formats, with the prompt pack "caveman" in version 1. */
  static async start(name: string, formats: Protocol[], alias = COMBO): Promise<Case> {
    const inbound: Seen[] = [];
    const attempts: AttemptRecord[] = [];
    const nothing = () => undefined;
    const hooks: InferenceHooks = {
      capture: (_id, headers, body) => (inbound.push(structuredClone({ headers: shown(headers), body })), { original: nothing, modified: nothing, attempt: nothing, failed: nothing, answer: nothing }),
      attempt: (record) => void attempts.push(record),
    };
    return new Case(name, alias, await startCombo(formats, { hooks }), inbound, attempts);
  }

  check(name: string, ok: boolean, detail?: unknown): void {
    this.checks.push({ name, ok, ...(ok || detail === undefined ? {} : { detail }) });
  }
  equal(name: string, actual: unknown, expected: unknown): void {
    this.check(name, isDeepStrictEqual(actual, expected), { actual, expected });
  }

  /** What a provider was sent. */
  sent(provider: string): Json[] {
    return this.setup.upstream.requests.filter(({ url }) => url.startsWith(`/${provider}/`)).map(({ body }) => body as Json);
  }
  /** Another Combo with the same profile. */
  combo(alias: string, ...providers: string[]): void {
    const { id } = this.setup.combos.create({ alias, candidates: providers.map((name) => this.setup.modelId(name)) });
    this.setup.combos.update(id, { profileId: this.profile });
  }
  tag(version = 1): string {
    return renderSystemInjection({ skills: [{ mode: "inline", slug: "caveman", content: this.packs.snapshot("caveman", version)!.text }] }).systemContainer!;
  }

  run(command: string[], settings: Record<string, string>, input = ""): Promise<Run> {
    // Nothing of this process's environment goes along.
    const env = { PATH: "/usr/bin:/bin", HOME: this.home.path, TMPDIR: tmpdir(), LANG: "C.UTF-8", ...settings } as unknown as NodeJS.ProcessEnv;
    return new Promise((resolve) => {
      const child = spawn(command[0]!, command.slice(1), { cwd: this.work, env, stdio: ["pipe", "pipe", "pipe"] });
      const texts = { stdout: "", stderr: "" };
      for (const name of ["stdout", "stderr"] as const) child[name].setEncoding("utf8").on("data", (chunk: string) => (texts[name] = (texts[name] + chunk).slice(-20_000)));
      child.stdin.on("error", () => undefined).end(input);
      const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
      child.on("close", (status, signal) => {
        clearTimeout(timer);
        const run = { command, settings: Object.fromEntries(Object.entries(settings).map(([name, value]) => [name, name.endsWith("_KEY") ? "[synthetic key]" : value])), status, signal, ...texts };
        this.runs.push(run);
        resolve(run);
      });
    });
  }

  async finish(): Promise<Check[]> {
    const outbound = this.setup.upstream.requests.map(({ url, headers, body }) => ({ url, headers: shown(headers), body: body as Json }));
    const attempts = this.attempts.map(({ position, format, contacted, outcome, failure }) => ({ position, format, contacted, outcome, failure }));
    writeFileSync(join(out!, `${this.name}.json`), JSON.stringify({ checks: this.checks, runs: this.runs, attempts, inbound: this.inbound, outbound }, null, 1).replaceAll(this.setup.secret, "[synthetic key]"));
    await this.setup.stop();
    this.home.remove();
    return this.checks;
  }
}

/** Not "best", which is a name that Claude Code itself gives to a model. */
const COMBO = "tier-a";
/** With a name that it knows, Claude Code sends requests of another form. */
const KNOWN = "claude-opus-5-6";
const caveman = (version: number) => [{ type: "prompt-pack", version: 1, options: { pack: "caveman", version } }];

/** Two by two pixels. */
const PNG = (() => {
  const chunk = (type: string, content: Buffer) => {
    const named = Buffer.concat([Buffer.from(type), content]);
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    size.writeUInt32BE(content.length);
    sum.writeUInt32BE(crc32(named));
    return Buffer.concat([size, named, sum]);
  };
  const header = Buffer.from([0, 0, 0, 2, 0, 0, 0, 2, 8, 2, 0, 0, 0]);
  const row = [0, 200, 30, 30, 30, 30, 200];
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(Buffer.from([...row, ...row]))), chunk("IEND", Buffer.alloc(0))]);
})();

const text = (value: string) => ({ type: "text", text: value });
/** Opaque strings without any structure. */
const thought = (name: string) => ({ type: "thinking", thinking: `about ${name}`, signature: `synthetic-signature-${name}` });
const image = { type: "image", source: { type: "base64", media_type: "image/png", data: PNG.toString("base64") } };
const isOpaque = ({ type }: Json) => type === "thinking" || type === "redacted_thinking";
const blocksOf = (body: Json): Json[] => (body.messages as Json[]).flatMap(({ content }) => (Array.isArray(content) ? (content as Json[]) : []));
const opaqueIn = (body: Json) => (body.messages as Json[]).flatMap(({ content }, at) => (Array.isArray(content) ? (content as Json[]).flatMap((block, index) => (isOpaque(block) ? [[at, index, block]] : [])) : []));
const withoutOpaque = (messages: Json[]) => messages.map((message) => (Array.isArray(message.content) ? { ...message, content: (message.content as Json[]).filter((block) => !isOpaque(block)) } : message));

// --- Claude Code ---

/** Documented settings that reduce what Claude Code adds to its requests. */
const REDUCED = { CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1", DISABLE_INTERLEAVED_THINKING: "1", DISABLE_PROMPT_CACHING: "1", CLAUDE_CODE_DISABLE_THINKING: "1", CLAUDE_CODE_ATTRIBUTION_HEADER: "0" };

/** One prompt in a session. Its only tool reads files, and only in the working directory: whatever would ask is refused. */
function claude(test: Case, session: string, prompt: string | Json[], { isFirst = false, model = COMBO, extra = {} as Record<string, string> } = {}): Promise<Run> {
  const isList = typeof prompt !== "string";
  const command = [
    CLAUDE!, "--bare", "-p", "--model", model, "--tools", "Read", "--permission-mode", "dontAsk", "--strict-mcp-config", "--output-format", "stream-json", "--verbose",
    ...(isList ? ["--input-format", "stream-json"] : []), isFirst ? "--session-id" : "--resume", session, ...(isList ? [] : [prompt]),
  ];
  const settings = {
    CLAUDE_CONFIG_DIR: join(test.home.path, "claude"), ANTHROPIC_BASE_URL: test.setup.ting.origin, ANTHROPIC_API_KEY: test.setup.secret,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_DISABLE_FEATURE_FLAGS: "1", CLAUDE_CODE_MAX_RETRIES: "0", ...extra,
  };
  return test.run(command, settings, isList ? `${JSON.stringify({ type: "user", message: { role: "user", content: prompt } })}\n` : "");
}
const read = (test: Case, id: string, file: string) => ({ type: "tool_use", id, name: "Read", input: { file_path: join(test.work, file) } });

/** The only changes that the server may make for a provider of the same protocol. */
const asSent = (test: Case, { body }: Seen, model: string) => ({ ...body, model, system: [...(body.system as Json[]), text(test.tag())] });

/** Compares each prompt with the one before it. */
function checkPrefixes(test: Case, bodies: Json[], label = "prompt cache"): void {
  test.equal(`${label}: each prompt begins with the exact text of the one before`, bodies.slice(1).map((body, index) => comparePrefix(MESSAGES, bodies[index]!, body)), bodies.slice(1).map(() => null));
}

async function claudeFidelity(model: string): Promise<Check[]> {
  const test = await Case.start(`claude-1-fidelity-${model}`, [MESSAGES], model);
  const fixture = new BindingFixture("error");
  const answers = [
    [thought("one"), text("Reading."), read(test, "toolu_1", "note.txt")],
    [thought("two"), read(test, "toolu_2", "missing.txt")],
    [thought("three"), { type: "redacted_thinking", data: "synthetic-data-three" }, read(test, "toolu_3", "pixel.png")],
    [thought("four"), text("Done.")],
    [thought("five"), text("Still done.")],
    [text("Bye.")],
  ];
  const steps = script(...answers.map((answer) => fixture.answer(answer)));
  test.setup.replies.a = steps.reply;
  const session = "11111111-1111-4111-8111-111111111111";
  await claude(test, session, [image, text("Read the files.")], { isFirst: true, model });
  await claude(test, session, [text("Once more."), image], { model });
  await claude(test, session, [text("And"), text("goodbye.")], { model });

  test.equal("the client succeeds each time", test.runs.map(({ status }) => status), [0, 0, 0]);
  const sent = test.sent("a");
  test.equal("one request per answer", [sent.length, steps.left(), steps.surplus()], [answers.length, 0, 0]);
  test.equal("every body is that of the client, with the pack as the last instruction", sent, test.inbound.map((seen) => asSent(test, seen, "real-a")));
  const final = blocksOf(sent.at(-1)!);
  const results = final.filter(({ type }) => type === "tool_result");
  test.check("the session has images in a prompt and in a result", final.filter(({ type }) => type === "image").length === 2 && results.some(({ content }) => Array.isArray(content) && content.some(({ type }: Json) => type === "image")), results);
  test.equal("one result is an error", results.map(({ is_error }) => is_error === true), [false, true, false]);
  test.check("the client has set cache markers", sent.every((body) => JSON.stringify(body.messages).includes('"cache_control"') && JSON.stringify(body.system).includes('"cache_control"')));
  test.equal("every opaque part of every answer comes back", blocksOf(sent.at(-1)!).filter(isOpaque), answers.flat().filter(isOpaque));
  test.check("the client has a recognized session", test.inbound.every(({ headers }) => headers["x-claude-code-session-id"] === session));
  test.equal("simulated prefix check: every part is where it was issued", sent.flatMap((body) => fixture.inspect(body)).filter(({ state }) => state !== "matches"), []);
  checkPrefixes(test, sent);
  return test.finish();
}

/** The same, but with prompts as people type them. */
async function claudeTextPrompt(model: string): Promise<Check[]> {
  const test = await Case.start(`claude-1b-text-prompt-${model}`, [MESSAGES], model);
  const fixture = new BindingFixture("accept_mismatched");
  const session = "11111111-1111-4111-8111-222222222222";
  const answers = () => script(...[[thought("one"), text("Reading."), read(test, "toolu_1", "note.txt")], [thought("two"), text("Done.")], [text("Bye.")]].map((answer) => fixture.answer(answer)));
  test.setup.replies.a = answers().reply;
  await claude(test, session, "Read the note.", { isFirst: true, model });
  await claude(test, session, "Goodbye.", { model });
  test.equal("the client succeeds each time", test.runs.map(({ status }) => status), [0, 0]);
  const inbound = test.inbound.map(({ body }) => body);
  const sent = test.sent("a");
  test.equal("observation: the client itself sends the prompt first as a list, and then as a text", inbound.map(({ messages }) => (Array.isArray(messages[0].content) ? "list" : "text")), ["list", "text", "text"]);
  test.equal("the client sends every opaque part back", opaqueIn(inbound.at(-1)!).map(([, , block]) => block), [thought("one"), thought("two")]);
  test.equal("every opaque part reaches its issuer", opaqueIn(sent.at(-1)!).map(([, , block]) => block), [thought("one"), thought("two")]);
  test.equal("prompt cache, with a text and a list of this one text as the same: each prompt begins with the one before", sent.slice(1).map((body, index) => comparePrefix(MESSAGES, sent[index]!, body, { shorthand: true })), [null, null]);
  test.setup.reset();
  test.setup.replies.a = answers().reply;
  await claude(test, "11111111-1111-4111-8111-333333333333", "Read the note.", { isFirst: true, model: "direct-a" });
  test.equal("control: the direct model, without a Combo, passes the part on", opaqueIn(test.sent("a").at(-1)!).map(([, , block]) => block), [thought("one")]);
  return test.finish();
}

/** The provider refuses an opaque part that the server holds for proven. The client then repeats its request without any. */
async function claudeRejection(): Promise<Check[]> {
  const test = await Case.start("claude-1c-rejection", [MESSAGES]);
  const message = "messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.";
  // The documentation of the provider has a text only, and says that there is no code.
  const errors = { "the documented error": { type: "invalid_request_error", message }, "an error with a code": { type: "invalid_request_error", message, details: { error_code: "prefix_binding_mismatch" } } };
  for (const [index, [label, error]] of Object.entries(errors).entries()) {
    test.setup.reset();
    const from = test.inbound.length;
    test.setup.replies.a = (res, request) => {
      const [body, isFirst] = [request.body as Json, request.body.messages.length < 3];
      if (opaqueIn(body).length > 0) return json({ type: "error", error }, 400)(res, request);
      return messagesAnswer(isFirst ? [thought("one"), text("Reading."), read(test, "toolu_1", "note.txt")] : [text("Done.")], body.stream === true)(res, request);
    };
    const { status } = await claude(test, `44444444-4444-4444-8444-11111111111${index}`, TWO_TEXTS, { isFirst: true, extra: { CLAUDE_CODE_MAX_RETRIES: "2" } });
    const counts = (bodies: Json[]) => bodies.map((body) => opaqueIn(body).length);
    test.equal(`${label}: the client repeats its request without the part`, counts(test.inbound.slice(from).map(({ body }) => body)).slice(0, 3), [0, 1, 0]);
    test.equal(`${label}: the server does not put the part back, and the client succeeds`, [counts(test.sent("a")), status], [[0, 1, 0], 0]);
  }
  return test.finish();
}

const TWO_TEXTS = [text("Read the notes."), text("Both of them.")];

/** An answer of a Chat Completions provider: a text, or a call of the only tool. */
function chatAnswer(answer: string | Json): Reply {
  const isText = typeof answer === "string";
  const delta = isText ? { role: "assistant", content: answer } : { role: "assistant", content: "Reading.", tool_calls: [{ index: 0, id: answer.id, type: "function", function: { name: answer.name, arguments: JSON.stringify(answer.input) } }] };
  const usage = data({ id: "chatcmpl-up", object: "chat.completion.chunk", created: 1, model: "real-model", choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } });
  return sse([chatChunk(delta), chatChunk({}, isText ? "stop" : "tool_calls"), usage, data("[DONE]")]);
}

/** What a Chat Completions provider has to get for a request of Claude Code. Written for the forms that occur here, without any code of the server. */
function asChat(test: Case, { body }: Seen, model: string): Json {
  const parts = (blocks: Json[]) => {
    const list = blocks.map((block) => (block.type === "image" ? { type: "image_url", image_url: { url: `data:${block.source.media_type};base64,${block.source.data}` } } : text(block.text)));
    return list.length === 1 && list[0]!.type === "text" ? blocks[0]!.text : list;
  };
  const messages = (body.messages as Json[]).flatMap(({ role, content }): Json[] => {
    const blocks: Json[] = typeof content === "string" ? [text(content)] : content;
    const texts = blocks.filter(({ type }) => type === "text" || type === "image");
    if (role === "user") {
      const results = blocks.filter(({ type }) => type === "tool_result").map(({ tool_use_id: id, content: result }) => ({ role: "tool", tool_call_id: id, content: typeof result === "string" ? result : parts(result) }));
      return [...results, ...(texts.length > 0 ? [{ role, content: parts(texts) }] : [])];
    }
    const calls = blocks.filter(({ type }) => type === "tool_use").map(({ id, name, input }) => ({ id, type: "function", function: { name, arguments: JSON.stringify(input) } }));
    return [{ role, content: texts.length > 0 ? parts(texts) : null, ...(calls.length > 0 ? { tool_calls: calls } : {}) }];
  });
  const system = (body.system as Json[]).map(({ text: value }) => value as string).filter((value) => !value.startsWith("x-anthropic-billing-header:"));
  return {
    model, messages: [{ role: "system", content: [...system, test.tag()].map(text) }, ...messages],
    tools: (body.tools as Json[]).map(({ name, description, input_schema: parameters }) => ({ type: "function", function: { name, description, parameters } })),
    reasoning_effort: body.output_config.effort, max_tokens: body.max_tokens, stream: true, stream_options: { include_usage: true },
  };
}

/** Names of the client's protocol and values of its vendor that no other provider may get, in the body, the address or the headers. */
function leaksTo(test: Case, provider: string): string[] {
  const names = ["cache_control", "metadata", "context_management", "clear_thinking", "output_config", "synthetic-signature", "about one", "x-anthropic-billing-header", "device_id", "is_error", "?beta", "anthropic-beta", "anthropic-version", "x-claude", "claude-cli"];
  const requests = test.setup.upstream.requests.filter(({ url }) => url.startsWith(`/${provider}/`)).map(({ url, headers, text: sent }) => [url, headers, sent]);
  return names.filter((name) => JSON.stringify(requests).includes(name));
}

/** A, B, A with OpenAI as B. */
async function claudeToOpenAI(): Promise<Check[]> {
  const test = await Case.start("claude-2a-openai-fallback", [MESSAGES, CHAT]);
  const fixture = new BindingFixture("accept_mismatched");
  test.combo("only-b", "b");
  for (const [label, extra, session] of [["reduced settings", REDUCED, "22222222-2222-4222-8222-222222222222"], ["default settings", {}, "22222222-2222-4222-8222-111111111111"]] as const) {
    test.setup.reset();
    const from = test.inbound.length;
    test.setup.replies.a = script(fixture.answer([thought("one"), text("Reading."), read(test, "toolu_1", "note.txt")]), overloaded, fixture.answer([text("Back.")])).reply;
    test.setup.replies.b = chatAnswer("From B.");
    const { status, stdout } = await claude(test, session, TWO_TEXTS, { isFirst: true, extra });
    test.equal(`${label}: B is asked after A is overloaded, and the client gets its answer`, [test.setup.tried(), status, stdout.includes("From B.")], [["a", "a", "b"], 0, true]);
    test.equal(`${label}: B gets the request in its own protocol`, test.sent("b"), [asChat(test, test.inbound[from + 1]!, "real-b")]);
    test.equal(`${label}: B gets nothing that only the client's protocol has`, leaksTo(test, "b"), []);
    test.equal(`${label}: each attempt is recorded in its place`, test.attempts.slice(-3).map(({ position, contacted, outcome }) => [position, contacted, outcome]), [[0, true, "completed"], [0, true, "failed"], [1, true, "completed"]]);
  }
  await claude(test, "22222222-2222-4222-8222-111111111111", [text("Go"), text("on.")]);
  const back = test.sent("a").at(-1)!;
  test.equal("A is asked first again in the next turn", [test.setup.tried(), test.runs.at(-1)!.status], [["a", "a", "b", "a"], 0]);
  test.equal("A gets its own part back in its place, after the turn of B", opaqueIn(back), [[1, 0, thought("one")]]);
  test.equal("simulated prefix check: the part is where it was issued", fixture.inspect(back).map(({ path, state }) => [path, state]), [["messages.1.content.0", "matches"]]);
  checkPrefixes(test, test.sent("a"));
  // Which parts of the client's request B is refused for. These are repetitions of a recorded request by this program, not by the client.
  for (const [label, seen] of [["reduced settings", test.inbound[1]!], ["default settings", test.inbound[3]!]] as const) {
    test.setup.replies.b = chatAnswer("From B.");
    const { refused, status } = await peel(test, seen);
    test.equal(`${label}: the portable request can be translated for B as it is`, { refused, status }, { refused: [], status: 200 });
  }
  return test.finish();
}

/** The configured order with OpenAI between two providers of the client's protocol. */
async function claudeOrder(): Promise<Check[]> {
  const test = await Case.start("claude-2c-order", [MESSAGES, CHAT, MESSAGES]);
  const fixture = new BindingFixture("error");
  test.setup.replies.a = overloaded;
  const sessions = ["55555555-5555-4555-8555-111111111111", "55555555-5555-4555-8555-222222222222", "55555555-5555-4555-8555-333333333333", "55555555-5555-4555-8555-444444444444"] as const;
  test.setup.replies.b = chatAnswer("From B.");
  test.setup.replies.c = fixture.answer([text("From C.")]);
  await claude(test, sessions[0], TWO_TEXTS, { isFirst: true });
  test.equal("the answer of B ends the search, and C is not asked", [test.setup.tried(), test.runs[0]!.status], [["a", "b"], 0]);

  test.setup.reset();
  test.setup.replies.b = json({ error: { message: "Overloaded", type: "server_error" } }, 503);
  await claude(test, sessions[1], [image, text("Look.")], { isFirst: true });
  test.equal("a temporary failure of B leads to C", [test.setup.tried(), test.runs[1]!.status], [["a", "b", "c"], 0]);
  test.equal("B got the image", test.sent("b"), [asChat(test, test.inbound.at(-1)!, "real-b")]);
  test.equal("C gets exactly what the client has sent", test.sent("c"), [asSent(test, test.inbound.at(-1)!, "real-c")]);

  test.setup.reset();
  test.setup.replies.b = json({ error: { message: "Unknown parameter.", type: "invalid_request_error", param: "reasoning_effort" } }, 400);
  await claude(test, sessions[3], TWO_TEXTS, { isFirst: true });
  test.equal("status 400 of B for the translated request leads to C as well", [test.setup.tried(), test.runs[2]!.status], [["a", "b", "c"], 0]);
  test.equal("and C gets exactly what the client has sent", test.sent("c"), [asSent(test, test.inbound.at(-1)!, "real-c")]);

  test.setup.reset();
  const broken = sse([chatChunk({ role: "assistant", content: "Half" }), data({ error: { message: "Overloaded", type: "server_error" } })]);
  const whole = json({ id: "chatcmpl-up", object: "chat.completion", created: 1, model: "real-model", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Whole." } }] });
  test.setup.replies.b = (res, request) => ((request.body as Json).stream === true ? broken : whole)(res, request);
  const before = test.inbound.length;
  const { status } = await claude(test, sessions[2], TWO_TEXTS, { isFirst: true });
  test.equal("observation: after a broken stream, the client sends a second request by itself, for an answer in one piece", [test.inbound.slice(before).map(({ body }) => body.stream === true), status], [[true, false], 0]);
  test.equal("neither request asks C: the first one because B had begun, the second one because B has answered", test.setup.tried(), ["a", "b", "a", "b"]);
  test.equal("the broken answer is recorded as that of B", test.attempts.slice(-4).map(({ position, outcome }) => [position, outcome]), [[0, "failed"], [1, "failed"], [0, "failed"], [1, "completed"]]);
  return test.finish();
}

/** Repeats a request for OpenAI alone, each time without the field that was refused. */
async function peel(test: Case, { headers, body }: Seen): Promise<{ refused: string[]; status: number }> {
  const [sentHeaders, sentBody] = [{ ...headers } as Record<string, string>, structuredClone({ ...body, model: "only-b" }) as Json];
  const refused: string[] = [];
  let search = "?beta=true";
  for (;;) {
    const reply = await test.setup.post(MESSAGES, sentBody, { headers: sentHeaders, search });
    const answer = await reply.text();
    const field = reply.status === 400 ? /^"([^"]+)"/.exec((JSON.parse(answer) as Json).error.message)?.[1] : undefined;
    if (field === undefined || refused.length === 40) return { refused, status: reply.status };
    refused.push(field);
    if (field === "anthropic-beta") delete sentHeaders[field];
    else if (field === "beta") search = "";
    else {
      const path = field.split(/[.[\]]+/).filter(Boolean);
      const holder = path.slice(0, -1).reduce<any>((value, key) => value?.[key], sentBody);
      if (holder === undefined || !(path.at(-1)! in holder)) return { refused, status: reply.status };
      delete holder[path.at(-1)!];
    }
  }
}

/** A, B, A with another provider of the same protocol as B, which the client can reach. */
async function claudeToMessages(): Promise<Check[]> {
  const test = await Case.start("claude-2b-messages-fallback", [MESSAGES, MESSAGES]);
  const [a, b] = [new BindingFixture("accept_mismatched"), new BindingFixture("accept_mismatched")];
  const [one, two, foreign] = [thought("one"), thought("two"), thought("foreign")];
  const steps = script(a.answer([one, text("Reading."), read(test, "toolu_1", "note.txt")]), a.answer([two, text("Next."), read(test, "toolu_2", "second.txt")]), overloaded, a.answer([text("Back.")]), a.answer([text("Other Combo.")]));
  const other = script(b.answer([foreign, text("From B.")]));
  [test.setup.replies.a, test.setup.replies.b] = [steps.reply, other.reply];
  const session = "22222222-2222-4222-8222-333333333333";
  await claude(test, session, TWO_TEXTS, { isFirst: true });
  test.equal("B answers after A is overloaded", test.setup.tried(), ["a", "a", "a", "b"]);
  await claude(test, session, [text("Go"), text("on.")]);
  test.equal("the client succeeds each time", test.runs.map(({ status }) => status), [0, 0]);
  const [fallback] = test.sent("b") as [Json];
  const third = test.inbound[2]!.body;
  test.equal("the client has sent both parts of A to B", opaqueIn(third), [[1, 0, one], [3, 0, two]]);
  test.equal("B gets everything but the parts of A", fallback, { ...asSent(test, test.inbound[2]!, "real-b"), messages: withoutOpaque(third.messages) });
  const back = test.sent("a").at(-1)!;
  const last = test.inbound.at(-1)!;
  test.equal("the client has sent the parts of both", opaqueIn(last.body), [[1, 0, one], [3, 0, two], [5, 0, foreign]]);
  test.equal("A gets its own parts back in their places, and not that of B, although it would accept it", opaqueIn(back), [[1, 0, one], [3, 0, two]]);
  test.equal("everything else is as the client has sent it", { ...back, messages: withoutOpaque(back.messages) }, { ...asSent(test, last, "real-a"), messages: withoutOpaque(last.body.messages) });
  test.equal("simulated prefix check: both parts are where they were issued", a.inspect(back).map(({ path, state }) => [path, state]), [["messages.1.content.0", "matches"], ["messages.3.content.0", "matches"]]);
  checkPrefixes(test, test.sent("a"));

  // The same history in a Combo that has seen none of it, with the same provider. The client leaves its parts out for a model of
  // another name, so the new Combo takes over the old name.
  test.setup.combos.update(test.setup.combo.id, { alias: "earlier" });
  test.combo(COMBO, "a");
  await claude(test, session, [text("And"), text("on.")]);
  test.equal("unproven: the client has sent three parts", opaqueIn(test.inbound.at(-1)!.body).length, 3);
  test.equal("unproven: A gets none of them, although it would accept them", [opaqueIn(test.sent("a").at(-1)!), test.runs.at(-1)!.status], [[], 0]);
  test.equal("all scripts are used up", [steps.left(), steps.surplus(), other.left(), other.surplus()], [0, 0, 0, 0]);
  return test.finish();
}

/** OpenAI comes first, and gets a session with an image and a result that is an error. */
async function claudeOpenAIFirst(): Promise<Check[]> {
  const test = await Case.start("claude-3-openai-first", [CHAT, MESSAGES]);
  const steps = script(chatAnswer(read(test, "call_1", "missing.txt")), chatAnswer("Done."));
  test.setup.replies.a = steps.reply;
  await claude(test, "33333333-3333-4333-8333-111111111111", [image, text("Read the file.")], { isFirst: true });
  test.equal("the first provider answers both turns, and the other one is not asked", [test.setup.tried(), test.runs[0]!.status, steps.surplus()], [["a", "a"], 0, 0]);
  const blocks = blocksOf(test.inbound.at(-1)!.body);
  test.check("the client has sent an image and a result that is an error", blocks.some(({ type }) => type === "image") && blocks.some(({ is_error }) => is_error === true));
  test.equal("the image and the text of the error arrive in the other protocol", test.sent("a"), test.inbound.map((seen) => asChat(test, seen, "real-a")));
  test.equal("nothing that only the client's protocol has arrives", leaksTo(test, "a"), []);
  const [first, second] = test.sent("a") as [Json, Json];
  test.equal("prompt cache: the second prompt begins with the exact text of the first", comparePrefix(CHAT, first, second), null);

  // If it fails, the provider of the client's protocol gets all of it.
  test.setup.reset();
  test.setup.replies.a = json({ error: { message: "Overloaded", type: "server_error" } }, 503);
  test.setup.replies.b = new BindingFixture("error").answer([text("From Messages.")]);
  await claude(test, "33333333-3333-4333-8333-111111111111", [text("Go"), text("on.")]);
  test.equal("a temporary failure leads to the other one", [test.setup.tried(), test.runs[1]!.status], [["a", "b"], 0]);
  const last = test.inbound.at(-1)!;
  test.equal("it gets the image, the mark of the error and the cache markers", test.sent("b"), [{ ...asSent(test, last, "real-b"), messages: withoutOpaque(last.body.messages) }]);

  test.combo("only-openai", "a");
  test.setup.reset();
  test.setup.replies.a = chatAnswer("Seen.");
  const { status, stdout } = await claude(test, "33333333-3333-4333-8333-333333333333", [image, text("Look.")], { isFirst: true, model: "only-openai" });
  test.equal("without any provider of its protocol, the client gets an answer about an image as well", [test.setup.tried(), status, stdout.includes("Seen.")], [["a"], 0, true]);
  return test.finish();
}

// --- OpenCode ---

/** First a call of the only tool, then a text. */
function toolLoop(test: Case, protocol: Protocol): Reply {
  const input = JSON.stringify({ path: join(test.work, "note.txt") });
  return (res, request) => {
    const body = request.body as Json;
    const items = (body.messages ?? body.input) as Json[];
    const last = items.at(-1)!;
    const isAsked = JSON.stringify(last).includes("Read the note.");
    if (protocol === MESSAGES) return new BindingFixture("accept_mismatched").answer([isAsked ? { type: "tool_use", id: "toolu_1", name: "read", input: JSON.parse(input) } : text("Done.")])(res, request);
    if (protocol === CHAT) {
      const delta = isAsked ? { role: "assistant", content: null, tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: input } }] } : { role: "assistant", content: "Done." };
      return sse([chatChunk(delta), chatChunk({}, isAsked ? "tool_calls" : "stop"), data({ id: "chatcmpl-up", object: "chat.completion.chunk", created: 1, model: "real-model", choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }), data("[DONE]")])(res, request);
    }
    const item = isAsked ? { id: "fc_1", type: "function_call", call_id: "call_1", name: "read", arguments: input, status: "completed" } : { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Done.", annotations: [] }] };
    const response = (status: string, output: Json[]) => ({ id: "resp_up", object: "response", created_at: 1, status, model: "real-model", output, error: null, incomplete_details: null, usage: status === "completed" ? { input_tokens: 5, output_tokens: 2, total_tokens: 7 } : null });
    const deltas = isAsked
      ? [{ type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_1", delta: input }, { type: "response.function_call_arguments.done", output_index: 0, item_id: "fc_1", arguments: input }]
      : [{ type: "response.content_part.added", output_index: 0, content_index: 0, item_id: "msg_1", part: { type: "output_text", text: "", annotations: [] } }, { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: "msg_1", delta: "Done." }, { type: "response.output_text.done", output_index: 0, content_index: 0, item_id: "msg_1", text: "Done." }];
    const events = [
      { type: "response.created", response: response("in_progress", []) },
      { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", ...(isAsked ? { arguments: "" } : { content: [] }) } },
      ...deltas,
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: response("completed", [item]) },
    ];
    return sse(events.map((event, sequence_number) => named({ ...event, sequence_number } as never)))(res, request);
  };
}

/** The body of the client with the text at the one place where its protocol has it. */
function withPack(protocol: Protocol, body: Json, tag: string): Json {
  if (protocol === MESSAGES) return { ...body, system: [...(body.system as Json[]), text(tag)] };
  if (protocol === RESPONSES) return { ...body, instructions: typeof body.instructions === "string" ? `${body.instructions}\n\n${tag}` : tag };
  const messages = body.messages as Json[];
  const first = messages.findIndex(({ role }) => role !== "system" && role !== "developer");
  return { ...body, messages: messages.toSpliced(first, 0, { role: "system", content: tag }) };
}

async function openCode(): Promise<Check[]> {
  const test = await Case.start("opencode", [CHAT, RESPONSES, MESSAGES]);
  const INSTRUCTIONS = "Synthetic instructions of the client.";
  const base = `${test.setup.ting.origin}/v1`;
  const settings = { baseURL: base, apiKey: test.setup.secret };
  const providers = [
    { id: "chat", provider: "a", protocol: CHAT, package: "@opencode/ai/providers/openai-compatible", settings },
    { id: "responses", provider: "b", protocol: RESPONSES, package: "@opencode/ai/providers/openai/responses", settings: { ...settings, transport: "http" } },
    // OpenCode sends its own instructions as an item of the input, so the field is set with its documented option for more fields.
    { id: "instructed", provider: "b", protocol: RESPONSES, package: "@opencode/ai/providers/openai/responses", settings: { ...settings, transport: "http" }, body: { instructions: INSTRUCTIONS } },
    { id: "messages", provider: "c", protocol: MESSAGES, package: "@opencode/ai/providers/anthropic", settings },
  ];
  for (const { id, provider } of providers) test.combo(id, provider);
  for (const { provider, protocol } of providers) test.setup.replies[provider] = toolLoop(test, protocol);
  const directory = join(test.home.path, ".config", "opencode");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "opencode.json"), JSON.stringify({
    $schema: "https://opencode.ai/config.json", update: "disable", snapshots: false, formatter: false, lsp: false, compaction: { auto: false },
    permissions: [{ action: "*", resource: "*", effect: "deny" }, { action: "read", resource: "*", effect: "allow" }],
    providers: Object.fromEntries(providers.map(({ id, package: name, settings: own, body }) => [id, { package: name, settings: own, ...(body ? { body } : {}), models: { [id]: { name: id, limit: { context: 200_000, output: 8_000 } } } }])),
  }));
  const ask = async (id: string, session: string, prompt: string, isFirst: boolean) => {
    const from = test.inbound.length;
    const { status } = await test.run([OPENCODE!, "run", "--standalone", "--format", "json", ...(isFirst ? ["--title", "synthetic"] : []), "--session", session, "--model", `${id}/${id}`, prompt], {});
    return { status, seen: test.inbound.slice(from), sent: test.setup.upstream.requests.slice(from) };
  };
  /** Each request, compared with that of the client. */
  const judge = (name: string, { protocol, provider }: (typeof providers)[number], { status, seen, sent }: Awaited<ReturnType<typeof ask>>, count: number, version: number) => {
    test.equal(`${name}: the client succeeds`, [status, seen.length, sent.length], [0, count, count]);
    test.check(`${name}: it speaks its protocol, in a recognized session`, sent.every(({ url }) => url === `/${provider}${ROUTES[protocol]}`) && seen.every(({ headers }) => typeof headers["x-session-affinity"] === "string"));
    test.equal(`${name}: every body is that of the client with version ${version} at its place`, sent.map(({ body }) => body as Json), seen.map(({ body }) => withPack(protocol, { ...body, model: `real-${provider}` }, test.tag(version))));
  };

  const started = new Map<string, Json[]>();
  for (const entry of providers) {
    const first = await ask(entry.id, `ses_old${entry.id}`, "Read the note.", true);
    judge(`${entry.id}, new session`, entry, first, 2, 1);
    test.check(`${entry.id}: the tool has read the note`, JSON.stringify(first.sent.at(-1)?.body ?? null).includes("synthetic note"));
    started.set(entry.id, first.sent.map(({ body }) => body as Json));
  }

  // A new version, fetched from a stand-in for the source, and then adopted by an admin.
  const source = { request: async () => ({ statusCode: 200, headers: { "content-type": "text/plain" }, body: Readable.from([Buffer.from("Synthetic version two.\n")]) }) } as unknown as Egress;
  const pack = test.packs.list().find(({ slug }) => slug === "caveman")!;
  const { pack: upgraded } = await test.packs.upgrade(pack.id, { ref: "0123456789abcdef0123456789abcdef01234567" }, source, new AbortController().signal, () => undefined);
  test.setup.modifiers.update(test.profile, { rules: caveman(2) });
  test.check("version 2 is active, and another text", upgraded.activeVersion === 2 && test.tag(2) !== test.tag(1) && test.tag(2).includes("Synthetic version two."));

  for (const entry of providers) {
    const old = await ask(entry.id, `ses_old${entry.id}`, "Thanks.", false);
    judge(`${entry.id}, old session after the adoption`, entry, old, 1, 1);
    const bodies = [...started.get(entry.id)!, ...old.sent.map(({ body }) => body as Json)];
    test.equal(`${entry.id}: prompt cache: each prompt of the old session begins with the exact text of the one before`, bodies.slice(1).map((body, index) => comparePrefix(entry.protocol, bodies[index]!, body)), [null, null]);
    judge(`${entry.id}, new session after the adoption`, entry, await ask(entry.id, `ses_new${entry.id}`, "Say done.", true), 1, 2);
  }
  const instructions = test.sent("b").map(({ instructions: value }) => value as unknown);
  test.check("Responses: the instructions are always one text", instructions.every((value) => typeof value === "string"));
  test.equal("Responses: the pack follows the client's own instructions, or stands alone", [...new Set(instructions)], [test.tag(1), `${INSTRUCTIONS}\n\n${test.tag(1)}`, test.tag(2), `${INSTRUCTIONS}\n\n${test.tag(2)}`]);
  return test.finish();
}

// --- All of them ---

const cases: Record<string, () => Promise<Check[]>> = {
  ...Object.fromEntries([COMBO, KNOWN].flatMap((model) => [[`claudeFidelity ${model}`, () => claudeFidelity(model)], [`claudeTextPrompt ${model}`, () => claudeTextPrompt(model)]])),
  claudeRejection, claudeToOpenAI, claudeOrder, claudeToMessages, claudeOpenAIFirst, openCode,
};
const summary: Record<string, Check[]> = {};
for (const [name, run] of Object.entries(cases)) {
  console.log(`\n${name}`);
  summary[name] = await run().catch((error: unknown) => [{ name: "the case itself", ok: false, detail: error instanceof Error ? error.stack : String(error) }]);
  for (const { name: check, ok, detail } of summary[name]) console.log(`  ${ok ? "ok  " : "FAIL"} ${check}${ok ? "" : `\n       ${JSON.stringify(detail)?.slice(0, 600)}`}`);
}
writeFileSync(join(out, "summary.json"), JSON.stringify(summary, null, 1));
const failed = Object.values(summary).flat().filter(({ ok }) => !ok).length;
console.log(`\n${Object.values(summary).flat().length} checks, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
