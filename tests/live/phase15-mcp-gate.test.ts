// Phase 1.5 Exit Gate Tier A real-harness check.
// Drives the installed real Claude Code and OpenCode binaries against a
// production-built ting-router (root "" and prefixed "/ting" mounts) with a
// real <PublicUrl>/mcp endpoint and loopback fake upstreams only.
//
// Run explicitly (never picked up by npm test or CI):
//   node --test --test-timeout=300000 tests/live/phase15-mcp-gate.test.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AdminAuth, INITIAL_PASSWORD } from "../../server/admin-auth.ts";
import { ApiKeys } from "../../server/api-keys.ts";
import { Combos } from "../../server/combos.ts";
import { openDatabase } from "../../server/database.ts";
import type { Egress } from "../../server/egress.ts";
import type { AttemptRecord, RequestRecord } from "../../server/inference/telemetry.ts";
import { renderSystemInjection } from "../../server/modifier-injection.ts";
import { Modifiers } from "../../server/modifiers.ts";
import { PromptPacks } from "../../server/prompt-packs.ts";
import { Providers } from "../../server/providers.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { createTingServer, type Renderer } from "../../server/ting-server.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { chatChunk, data, named, sse, startUpstream, type FakeUpstream } from "../support/fake-upstream.ts";
import { listenLoopback } from "../support/proxy.ts";
import { tempDir } from "../support/temp.ts";
import { Client as AdminClient, freePort, PASSWORD } from "../support/ting.ts";
import { findClient, type Client as HarnessClient } from "./clients.ts";
import type { ClientName, Json } from "./plan.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const MAX_OUTPUT_CHARS = 4 * 1024 * 1024;
const PROCESS_MARK = "TING_PHASE15_GATE_PROCESS";
const UPGRADE_REF = "0123456789abcdef0123456789abcdef01234567";
const V2_DESCRIPTION = "Upgraded caveman v2 index summary.";
const V2_BODY_SENTINEL = "CAVEMAN_V2_UPGRADED_BODY_SENTINEL";
const V2_CONTENT = `---\nname: caveman\ndescription: ${V2_DESCRIPTION}\n---\n\n${V2_BODY_SENTINEL}: Only for version two sessions.\n`;
const V1_CAVEMAN_BODY_SENTINEL = "Respond terse like smart caveman. All technical substance stay. Only fluff die.";

interface Track {
  id: string;
  client: ClientName;
  protocol: Protocol;
}

const TRACKS: readonly Track[] = [
  { id: "claude-messages", client: "claude", protocol: "anthropic-messages" },
  { id: "opencode-chat", client: "opencode", protocol: "openai-chat" },
  { id: "opencode-responses", client: "opencode", protocol: "openai-responses" },
  { id: "opencode-messages", client: "opencode", protocol: "anthropic-messages" },
];

const MOUNTS = [
  { label: "root", prefix: "" },
  { label: "prefixed", prefix: "/ting" },
] as const;

type MountPrefix = (typeof MOUNTS)[number]["prefix"];

interface McpCallLog {
  url: string;
  authHeader: string | null;
  rpcMethod: string | null;
  rpcParams: Json | null;
  status: number;
  contentType: string | null;
  isError: boolean;
  resultText: string | null;
  structuredContent: Json | null;
  rawResponseText: string;
}

interface InferenceCallLog {
  url: string;
  status: number;
  shouldRetryHeader: string | null;
  responseBody: string;
}

interface GateRouter {
  prefix: MountPrefix;
  origin: string;
  base: string;
  mcpUrl: string;
  keyA: { id: string; secret: string };
  keyB: { id: string; secret: string };
  admin: AdminClient;
  upstream: FakeUpstream;
  packs: PromptPacks;
  modifiers: Modifiers;
  combos: Combos;
  requests: RequestRecord[];
  attempts: AttemptRecord[];
  mcpLogs: McpCallLog[];
  inferenceLogs: InferenceCallLog[];
  db: ReturnType<typeof openDatabase>;
  modelId: (alias: string) => string;
  waitForHistory: () => Promise<unknown>;
  stop: () => Promise<void>;
}

interface ClientRunResult {
  end: "exit" | "timeout";
  status: number | null;
  stdout: string;
  stderr: string;
  outside: number;
  leftovers: number;
}

let renderer: (Renderer & { close(): Promise<void> }) | undefined;
const clients = new Map<ClientName, HarnessClient>();

before(async () => {
  assert.ok(existsSync(join(ROOT, ".next", "BUILD_ID")), "Production build missing: run npm run build first.");
  // Dynamic specifier avoids pulling Next.js global ProcessEnv overrides into tests/live/tsconfig.json.
  const nextRendererModule = "../../server/next-renderer.ts";
  const { createNextRenderer } = (await import(nextRendererModule)) as {
    createNextRenderer: () => Promise<Renderer & { close(): Promise<void> }>;
  };
  renderer = await createNextRenderer();
  clients.set("claude", await findClient("claude", process.env));
  clients.set("opencode", await findClient("opencode", process.env));
});

after(async () => {
  await renderer?.close();
});

// Bound concurrent real CLI processes while keeping each router/home isolated.
const waiters: (() => void)[] = [];
let activeSlots = 0;
async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeSlots >= 2) await new Promise<void>((resolve) => waiters.push(resolve));
  else activeSlots += 1;
  try {
    return await fn();
  } finally {
    const next = waiters.shift();
    if (next) next();
    else activeSlots -= 1;
  }
}

function headerValue(headers: http.OutgoingHttpHeaders | undefined, name: string): string | null {
  if (!headers) return null;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target || value === undefined) continue;
    return Array.isArray(value) ? value.join(", ") : String(value);
  }
  return null;
}

function headerValueFromWriteHeadArgs(args: unknown[], name: string): string | null {
  for (const arg of args) {
    if (typeof arg === "object" && arg !== null && !Array.isArray(arg)) {
      const found = headerValue(arg as http.OutgoingHttpHeaders, name);
      if (found !== null) return found;
    } else if (Array.isArray(arg)) {
      const target = name.toLowerCase();
      for (let i = 0; i + 1 < arg.length; i += 2) {
        if (String(arg[i]).toLowerCase() === target) return String(arg[i + 1]);
      }
    }
  }
  return null;
}

function parseJsonObject(text: string): Json | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;
  } catch {
    return null;
  }
}

async function startGateRouter(prefix: MountPrefix): Promise<GateRouter> {
  const dir = tempDir();
  const port = await freePort();
  const db = openDatabase(join(dir.path, "ting.db"));
  await new AdminAuth(db).bootstrap({ initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD });
  const upstream = await startUpstream();
  const requests: RequestRecord[] = [];
  const attempts: AttemptRecord[] = [];
  const mcpLogs: McpCallLog[] = [];
  const inferenceLogs: InferenceCallLog[] = [];
  const privateUpstreams = new Set([upstream.origin]);

  const servers = createTingServer({
    config: {
      host: "127.0.0.1",
      port,
      tlsProxyPort: null,
      dataDir: dir.path,
      historyDir: dir.path,
      keyFile: join(dir.path, "provider.key"),
      privateUpstreams,
      context: { path: join(dir.path, "context.db"), maxBytes: 512 * 1024 * 1024, ttlMs: 7 * 24 * 60 * 60 * 1000 },
    },
    db,
    renderer: renderer!,
    inferenceHooks: {
      request: (record) => void requests.push(record),
      attempt: (record) => void attempts.push(record),
    },
  });

  await Promise.race([servers.history.ready, delay(10_000, undefined, { ref: false })]);

  const [originalListener] = servers.direct.listeners("request") as Array<(req: http.IncomingMessage, res: http.ServerResponse) => void>;
  servers.direct.removeAllListeners("request");
  servers.direct.on("request", (req, res) => {
    const url = req.url ?? "";
    const isMcp = url === `${prefix}/mcp` || url.startsWith(`${prefix}/mcp?`);
    const isInf = url.startsWith(`${prefix}/v1/`);
    if (!isMcp && !isInf) {
      originalListener!(req, res);
      return;
    }

    const reqChunks: Buffer[] = [];
    const resChunks: Buffer[] = [];
    let writeHeadRetry: string | null = null;
    let writeHeadContentType: string | null = null;
    let writeHeadStatus: number | null = null;

    req.on("data", (chunk: Buffer) => reqChunks.push(chunk));
    const origWriteHead = res.writeHead.bind(res);
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);

    res.writeHead = ((statusCode: number, ...rest: unknown[]) => {
      writeHeadStatus = statusCode;
      const retry = headerValueFromWriteHeadArgs(rest, "x-should-retry");
      if (retry !== null) writeHeadRetry = retry;
      const ct = headerValueFromWriteHeadArgs(rest, "content-type");
      if (ct !== null) writeHeadContentType = ct;
      return (origWriteHead as (...args: unknown[]) => http.ServerResponse)(statusCode, ...rest);
    }) as typeof res.writeHead;

    res.write = ((chunk: unknown, ...rest: unknown[]) => {
      if (chunk !== undefined && chunk !== null) {
        resChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      return (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof res.write;

    res.end = ((chunk?: unknown, ...rest: unknown[]) => {
      if (chunk !== undefined && chunk !== null && typeof chunk !== "function") {
        resChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      const status = writeHeadStatus ?? res.statusCode;
      const reqStr = Buffer.concat(reqChunks).toString("utf8");
      const resStr = Buffer.concat(resChunks).toString("utf8");
      if (isMcp) {
        const parsedReq = parseJsonObject(reqStr);
        const parsedRes = parseJsonObject(resStr);
        const content = Array.isArray(parsedRes?.result?.content) ? (parsedRes.result.content as Json[]) : [];
        const firstText = content.find((entry) => entry?.type === "text" && typeof entry.text === "string")?.text ?? null;
        const ctHeader = res.getHeader("content-type");
        mcpLogs.push({
          url,
          authHeader: typeof req.headers.authorization === "string" ? req.headers.authorization : null,
          rpcMethod: typeof parsedReq?.method === "string" ? parsedReq.method : null,
          rpcParams: typeof parsedReq?.params === "object" && parsedReq.params !== null ? (parsedReq.params as Json) : null,
          status,
          contentType: writeHeadContentType ?? (ctHeader === undefined ? null : String(ctHeader)),
          isError: Boolean(parsedRes?.result?.isError),
          resultText: typeof firstText === "string" ? firstText : null,
          structuredContent: typeof parsedRes?.result?.structuredContent === "object" && parsedRes.result.structuredContent !== null
            ? (parsedRes.result.structuredContent as Json)
            : null,
          rawResponseText: resStr,
        });
      } else {
        const retryHeader = res.getHeader("x-should-retry");
        inferenceLogs.push({
          url,
          status,
          shouldRetryHeader: writeHeadRetry ?? (retryHeader === undefined ? null : String(retryHeader)),
          responseBody: resStr,
        });
      }
      return (origEnd as (...args: unknown[]) => http.ServerResponse)(chunk, ...rest);
    }) as typeof res.end;

    originalListener!(req, res);
  });

  const direct = await listenLoopback(servers.direct, { port });
  const base = `${direct.origin}${prefix}`;
  const mcpUrl = `${base}/mcp`;

  try {
    let admin: AdminClient;
    if (prefix !== "") {
      const rootAdmin = new AdminClient(direct.origin);
      const loginRoot = await rootAdmin.login();
      assert.equal(loginRoot.status, 200, loginRoot.text);
      const putUrl = await rootAdmin.send("PUT", "/api/public-url", { url: base });
      assert.equal(putUrl.status, 200, putUrl.text);
      admin = new AdminClient(base);
    } else {
      admin = new AdminClient(base);
    }
    const login = await admin.login();
    assert.equal(login.status, 200, login.text);

    // Verify production Next.js build is served cleanly on this mount.
    const pageRes = await fetch(`${base}/login`, { signal: AbortSignal.timeout(15_000) });
    assert.equal(pageRes.status, 200, `GET ${base}/login failed`);
    assert.match(pageRes.headers.get("content-type") ?? "", /text\/html/i);
    await pageRes.text();

    const apiKeys = new ApiKeys(db);
    const createdA = apiKeys.create("gate-key-a");
    const createdB = apiKeys.create("gate-key-b");
    const keyA = { id: createdA.key.id, secret: createdA.secret };
    const keyB = { id: createdB.key.id, secret: createdB.secret };

    const secrets = new SecretStore(db, join(dir.path, "provider.key"));
    const providers = new Providers(db, secrets, privateUpstreams);

    const registerPair = (format: Protocol, slug: string) => {
      const suffix = format === "anthropic-messages" ? "" : "/v1";
      const pA = providers.create({ name: `${slug}-a`, format, baseUrl: `${upstream.origin}/cand-a/${slug}${suffix}` });
      providers.setModels(pA.id, [{ upstreamModel: `real-${slug}-a`, alias: `${slug}-a` }]);
      const pB = providers.create({ name: `${slug}-b`, format, baseUrl: `${upstream.origin}/cand-b/${slug}${suffix}` });
      providers.setModels(pB.id, [{ upstreamModel: `real-${slug}-b`, alias: `${slug}-b` }]);
    };
    registerPair("anthropic-messages", "msg");
    registerPair("openai-chat", "chat");
    registerPair("openai-responses", "resp");

    const packs = new PromptPacks(db);
    const modifiers = new Modifiers(db);
    const combos = new Combos(db, providers);
    const modelId = (alias: string) => {
      const found = combos.selectable().find((m) => m.alias === alias);
      assert.ok(found, `missing selectable model ${alias}`);
      return found.id;
    };

    return {
      prefix,
      origin: direct.origin,
      base,
      mcpUrl,
      keyA,
      keyB,
      admin,
      upstream,
      packs,
      modifiers,
      combos,
      requests,
      attempts,
      mcpLogs,
      inferenceLogs,
      db,
      modelId,
      waitForHistory: () => servers.history.status(),
      stop: async () => {
        await direct.close();
        await servers.close();
        await upstream.close();
        db.close();
        dir.remove();
      },
    };
  } catch (error) {
    await direct.close();
    await servers.close();
    await upstream.close();
    db.close();
    dir.remove();
    throw error;
  }
}

function modelPrefix(protocol: Protocol): string {
  if (protocol === "anthropic-messages") return "msg";
  if (protocol === "openai-chat") return "chat";
  return "resp";
}

function markedPids(mark: string): number[] {
  let entries: string[];
  try {
    entries = readdirSync("/proc").filter((entry) => /^\d+$/.test(entry));
  } catch {
    return [];
  }
  return entries
    .filter((entry) => {
      try {
        return readFileSync(`/proc/${entry}/environ`, "utf8").includes(`${PROCESS_MARK}=${mark}\0`);
      } catch {
        return false;
      }
    })
    .map(Number);
}

function signalPid(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Already exited.
  }
}

function minimalEnv(home: string, extra: Record<string, string>): Record<string, string> {
  return {
    PATH: `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
    HOME: home,
    TMPDIR: home,
    LANG: "C.UTF-8",
    TERM: "dumb",
    NO_COLOR: "1",
    ...extra,
  };
}

async function launchIsolated(
  command: string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs = 60_000,
): Promise<Omit<ClientRunResult, "outside">> {
  const mark = randomUUID();
  const child = spawn(command[0]!, command.slice(1), {
    cwd,
    env: { ...env, [PROCESS_MARK]: mark } as unknown as NodeJS.ProcessEnv,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    if (stdout.length <= MAX_OUTPUT_CHARS) stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    if (stderr.length <= MAX_OUTPUT_CHARS) stderr += chunk;
  });

  const killAll = (sig: NodeJS.Signals) => {
    if (child.pid !== undefined) signalPid(-child.pid, sig);
    for (const pid of markedPids(mark)) signalPid(pid, sig);
  };

  let end: ClientRunResult["end"] = "exit";
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const ended = new Promise<number | null>((resolve) => child.once("exit", resolve).once("error", () => resolve(null)));

  const timer = setTimeout(() => {
    if (end !== "exit" || child.exitCode !== null || child.signalCode !== null) return;
    end = "timeout";
    killAll("SIGTERM");
    void Promise.race([ended, delay(3_000, undefined, { ref: false })]).then(() => killAll("SIGKILL"));
  }, timeoutMs);

  const status = await ended;
  clearTimeout(timer);
  let leftovers = markedPids(mark);
  for (let i = 0; leftovers.length > 0 && i < 20; i += 1) {
    await delay(50);
    leftovers = markedPids(mark);
  }
  killAll("SIGKILL");
  await Promise.race([closed, delay(5_000, undefined, { ref: false })]);
  return { end, status, stdout, stderr, leftovers: leftovers.length };
}

interface RunClientOptions {
  track: Track;
  base: string;
  mcpUrl: string;
  apiKey: string;
  modelAlias: string;
  home: string;
  sessionId: string;
  isFirst: boolean;
  withMcp: boolean;
  prompt: string;
}

async function runIsolatedClient(options: RunClientOptions): Promise<ClientRunResult> {
  const { track, base, mcpUrl, apiKey, modelAlias, home, sessionId, isFirst, withMcp, prompt } = options;
  const work = join(home, "work");
  mkdirSync(work, { recursive: true });
  let outside = 0;
  const wall = http.createServer((_req, res) => {
    outside += 1;
    res.writeHead(403).end();
  });
  wall.on("connect", (_req, socket) => {
    outside += 1;
    socket.on("error", () => undefined).end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  const { origin: refused, close } = await listenLoopback(wall);
  try {
    const local = "127.0.0.1,localhost,::1";
    const proxies = {
      HTTP_PROXY: refused,
      HTTPS_PROXY: refused,
      ALL_PROXY: refused,
      NO_PROXY: local,
      http_proxy: refused,
      https_proxy: refused,
      all_proxy: refused,
      no_proxy: local,
    };
    const bin = clients.get(track.client)!.path;
    if (track.client === "claude") {
      const args = [
        "--bare",
        "-p",
        "--model", modelAlias,
        "--tools", "",
        "--permission-mode", "dontAsk",
        "--strict-mcp-config",
        ...(withMcp
          ? (() => {
              const mcpConfig = join(home, "mcp.json");
              writeFileSync(
                mcpConfig,
                JSON.stringify({
                  mcpServers: {
                    "ting-router": {
                      type: "http",
                      url: mcpUrl,
                      headers: { Authorization: `Bearer ${apiKey}` },
                    },
                  },
                }),
              );
              return ["--mcp-config", mcpConfig, "--allowedTools", "mcp__ting-router__ting_router_read_skill"];
            })()
          : []),
        isFirst ? "--session-id" : "--resume",
        sessionId,
        "--output-format", "stream-json",
        "--verbose",
        prompt,
      ];
      const env = minimalEnv(home, {
        ...proxies,
        CLAUDE_CONFIG_DIR: join(home, "claude"),
        ANTHROPIC_BASE_URL: base,
        ANTHROPIC_API_KEY: apiKey,
        ENABLE_TOOL_SEARCH: "false",
        CLAUDE_CODE_MAX_RETRIES: "0",
        CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
        DISABLE_COMPACT: "1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        CLAUDE_CODE_DISABLE_FEATURE_FLAGS: "1",
        DISABLE_TELEMETRY: "1",
        DISABLE_ERROR_REPORTING: "1",
        DISABLE_UPDATES: "1",
      });
      return { ...(await launchIsolated([bin, ...args], work, env)), outside };
    }

    const packages: Record<Protocol, string> = {
      "openai-chat": "@opencode/ai/providers/openai-compatible",
      "openai-responses": "@opencode/ai/providers/openai/responses",
      "anthropic-messages": "@opencode/ai/providers/anthropic",
    };
    const cfgDir = join(home, ".config", "opencode");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      join(cfgDir, "opencode.json"),
      JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        update: "disable",
        snapshots: false,
        formatter: false,
        lsp: false,
        compaction: { auto: false },
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
        providers: {
          smoke: {
            package: packages[track.protocol],
            settings: {
              baseURL: `${base}/v1`,
              apiKey,
              ...(track.protocol === "openai-responses" ? { transport: "http" } : {}),
            },
            models: { [modelAlias]: { name: modelAlias, limit: { context: 200_000, output: 8_000 } } },
          },
        },
        ...(withMcp
          ? {
              mcp: {
                "ting-router": {
                  type: "remote",
                  url: mcpUrl,
                  headers: { Authorization: `Bearer ${apiKey}` },
                  oauth: false,
                  codemode: false,
                },
              },
            }
          : {}),
      }),
    );
    const args = [
      "run",
      "--standalone",
      "--format", "json",
      ...(isFirst ? ["--title", "phase15 gate"] : []),
      "--session", sessionId,
      "--model", `smoke/${modelAlias}`,
      prompt,
    ];
    const env = minimalEnv(home, {
      ...proxies,
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    });
    return { ...(await launchIsolated([bin, ...args], work, env)), outside };
  } finally {
    await close();
  }
}

function findReadSkillTool(body: Json): string | null {
  const tools = Array.isArray(body.tools) ? (body.tools as Json[]) : [];
  for (const tool of tools) {
    if (typeof tool?.name === "string" && tool.name.includes("ting_router_read_skill")) return tool.name;
    if (tool?.type === "function" && typeof tool.function?.name === "string" && tool.function.name.includes("ting_router_read_skill")) {
      return tool.function.name;
    }
    if (tool?.type === "namespace" && Array.isArray(tool.tools)) {
      for (const inner of tool.tools as Json[]) {
        if (typeof inner?.name === "string" && inner.name.includes("ting_router_read_skill")) return inner.name;
      }
    }
  }
  return null;
}

function replyToolCall(protocol: Protocol, toolName: string, callId: string, args: Json) {
  const inputJson = JSON.stringify(args);
  if (protocol === "anthropic-messages") {
    return sse([
      named({ type: "message_start", message: { id: `msg_${callId}`, type: "message", role: "assistant", model: "real-msg", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } } as never),
      named({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: callId, name: toolName, input: {} } } as never),
      named({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: inputJson } } as never),
      named({ type: "content_block_stop", index: 0 } as never),
      named({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } } as never),
      named({ type: "message_stop" }),
    ]);
  }
  if (protocol === "openai-chat") {
    return sse([
      chatChunk({ role: "assistant", content: null, tool_calls: [{ index: 0, id: callId, type: "function", function: { name: toolName, arguments: inputJson } }] }),
      chatChunk({}, "tool_calls"),
      data({ id: `chatcmpl_${callId}`, object: "chat.completion.chunk", created: 1, model: "real-chat", choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }),
      data("[DONE]"),
    ]);
  }
  const item: Json = { id: `fc_${callId}`, type: "function_call", call_id: callId, name: toolName, arguments: inputJson, status: "completed" };
  const resp = (status: string, output: Json[]) => ({ id: `resp_${callId}`, object: "response", created_at: 1, status, model: "real-resp", output, error: null, incomplete_details: null, usage: status === "completed" ? { input_tokens: 10, output_tokens: 5, total_tokens: 15 } : null });
  return sse([
    named({ type: "response.created", sequence_number: 0, response: resp("in_progress", []) } as never),
    named({ type: "response.output_item.added", sequence_number: 1, output_index: 0, item: { ...item, status: "in_progress", arguments: "" } } as never),
    named({ type: "response.function_call_arguments.delta", sequence_number: 2, output_index: 0, item_id: item.id, delta: inputJson } as never),
    named({ type: "response.function_call_arguments.done", sequence_number: 3, output_index: 0, item_id: item.id, arguments: inputJson } as never),
    named({ type: "response.output_item.done", sequence_number: 4, output_index: 0, item } as never),
    named({ type: "response.completed", sequence_number: 5, response: resp("completed", [item]) } as never),
  ]);
}

function replyText(protocol: Protocol, text: string) {
  if (protocol === "anthropic-messages") {
    return sse([
      named({ type: "message_start", message: { id: "msg_text", type: "message", role: "assistant", model: "real-msg", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } } as never),
      named({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } as never),
      named({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } as never),
      named({ type: "content_block_stop", index: 0 } as never),
      named({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } } as never),
      named({ type: "message_stop" }),
    ]);
  }
  if (protocol === "openai-chat") {
    return sse([
      chatChunk({ role: "assistant", content: text }),
      chatChunk({}, "stop"),
      data({ id: "chatcmpl_text", object: "chat.completion.chunk", created: 1, model: "real-chat", choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }),
      data("[DONE]"),
    ]);
  }
  const item = { id: "msg_text", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  const resp = (status: string, output: Json[]) => ({ id: "resp_text", object: "response", created_at: 1, status, model: "real-resp", output, error: null, incomplete_details: null, usage: status === "completed" ? { input_tokens: 10, output_tokens: 2, total_tokens: 12 } : null });
  return sse([
    named({ type: "response.created", sequence_number: 0, response: resp("in_progress", []) } as never),
    named({ type: "response.output_item.added", sequence_number: 1, output_index: 0, item: { ...item, status: "in_progress", content: [] } } as never),
    named({ type: "response.content_part.added", sequence_number: 2, output_index: 0, content_index: 0, item_id: "msg_text", part: { type: "output_text", text: "", annotations: [] } } as never),
    named({ type: "response.output_text.delta", sequence_number: 3, output_index: 0, content_index: 0, item_id: "msg_text", delta: text } as never),
    named({ type: "response.output_text.done", sequence_number: 4, output_index: 0, content_index: 0, item_id: "msg_text", text } as never),
    named({ type: "response.output_item.done", sequence_number: 5, output_index: 0, item } as never),
    named({ type: "response.completed", sequence_number: 6, response: resp("completed", [item]) } as never),
  ]);
}

function decodeContentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((item) => decodeContentText(item)).join("\n");
  if (typeof value === "object" && value !== null) {
    const obj = value as Json;
    if (typeof obj.text === "string") return obj.text;
    if (obj.content !== undefined) return decodeContentText(obj.content);
  }
  return "";
}

function extractAllText(protocol: Protocol, body: Json): string {
  const parts: string[] = [];
  if (protocol === "anthropic-messages") {
    if (body.system !== undefined) parts.push(decodeContentText(body.system));
    for (const msg of Array.isArray(body.messages) ? (body.messages as Json[]) : []) {
      parts.push(decodeContentText(msg.content));
    }
  } else if (protocol === "openai-chat") {
    for (const msg of Array.isArray(body.messages) ? (body.messages as Json[]) : []) {
      parts.push(decodeContentText(msg.content));
    }
  } else {
    if (typeof body.instructions === "string") parts.push(body.instructions);
    for (const item of Array.isArray(body.input) ? (body.input as Json[]) : []) {
      if (item?.type === "function_call_output") parts.push(decodeContentText(item.output));
      else if (item?.content !== undefined) parts.push(decodeContentText(item.content));
      else if (typeof item?.text === "string") parts.push(item.text);
    }
  }
  return parts.join("\n\n");
}

function extractContainers(protocol: Protocol, body: Json): { systemContainer: string | null; mcpContainer: string | null; tailBlocks: Json[] } {
  if (protocol === "anthropic-messages") {
    const blocks = Array.isArray(body.system) ? (body.system as Json[]) : [];
    const texts = blocks.filter((b) => typeof b?.text === "string").map((b) => String(b.text));
    const systemContainer = texts.find((t) => t.startsWith("<ting-router-system>") && t.endsWith("</ting-router-system>")) ?? null;
    const mcpContainer = texts.find((t) => t.startsWith("<ting-router-mcp>") && t.endsWith("</ting-router-mcp>")) ?? null;
    const tailBlocks = blocks.slice(-2);
    return { systemContainer, mcpContainer, tailBlocks };
  }
  if (protocol === "openai-chat") {
    const messages = Array.isArray(body.messages) ? (body.messages as Json[]) : [];
    const firstNonSys = messages.findIndex((m) => m?.role !== "system" && m?.role !== "developer");
    const sysMsgs = firstNonSys === -1 ? messages : messages.slice(0, firstNonSys);
    const texts = sysMsgs.map((m) => decodeContentText(m.content));
    const systemContainer = texts.find((t) => t.startsWith("<ting-router-system>") && t.endsWith("</ting-router-system>")) ?? null;
    const mcpContainer = texts.find((t) => t.startsWith("<ting-router-mcp>") && t.endsWith("</ting-router-mcp>")) ?? null;
    return { systemContainer, mcpContainer, tailBlocks: sysMsgs.slice(-2) };
  }
  assert.equal(typeof body.instructions, "string", "Responses instructions must be a string");
  const instructions = body.instructions as string;
  const sysMatch = /<ting-router-system>[\s\S]*?<\/ting-router-system>/.exec(instructions);
  const mcpMatch = /<ting-router-mcp>[\s\S]*?<\/ting-router-mcp>/.exec(instructions);
  return {
    systemContainer: sysMatch?.[0] ?? null,
    mcpContainer: mcpMatch?.[0] ?? null,
    tailBlocks: [],
  };
}

function assertContainersExact(
  protocol: Protocol,
  body: Json,
  expected: { systemContainer: string | null; mcpContainer: string | null },
  label: string,
): void {
  const actual = extractContainers(protocol, body);
  assert.equal(actual.systemContainer, expected.systemContainer, `${label}: <ting-router-system> mismatch`);
  assert.equal(actual.mcpContainer, expected.mcpContainer, `${label}: <ting-router-mcp> mismatch`);

  if (protocol === "anthropic-messages") {
    const sysBlocks = body.system as Json[];
    const expectedTail = [expected.systemContainer, expected.mcpContainer].filter((v): v is string => v !== null);
    assert.deepEqual(
      sysBlocks.slice(-expectedTail.length).map((b) => b.text),
      expectedTail,
      `${label}: Anthropic system[] tail order mismatch`,
    );
    for (const block of sysBlocks.slice(-expectedTail.length)) {
      assert.equal("cache_control" in block, false, `${label}: appended block must not carry cache_control`);
    }
  } else if (protocol === "openai-chat") {
    const messages = body.messages as Json[];
    const firstNonSys = messages.findIndex((m) => m?.role !== "system" && m?.role !== "developer");
    const sysMsgs = firstNonSys === -1 ? messages : messages.slice(0, firstNonSys);
    const expectedTail = [expected.systemContainer, expected.mcpContainer].filter((v): v is string => v !== null);
    assert.deepEqual(
      sysMsgs.slice(-expectedTail.length).map((m) => m.content),
      expectedTail,
      `${label}: Chat system message tail order mismatch`,
    );
  } else {
    const expectedTail = [expected.systemContainer, expected.mcpContainer].filter((v): v is string => v !== null).join("\n\n");
    assert.ok((body.instructions as string).endsWith(expectedTail), `${label}: Responses instructions must end with rendered containers`);
  }
}

interface ExtractedToolResult {
  callId: string;
  isError: boolean;
  text: string;
}

function extractToolResults(protocol: Protocol, body: Json): ExtractedToolResult[] {
  const results: ExtractedToolResult[] = [];
  if (protocol === "anthropic-messages") {
    for (const msg of Array.isArray(body.messages) ? (body.messages as Json[]) : []) {
      if (!Array.isArray(msg.content)) continue;
      for (const block of msg.content as Json[]) {
        if (block?.type === "tool_result") {
          results.push({
            callId: String(block.tool_use_id ?? ""),
            isError: block.is_error === true,
            text: decodeContentText(block.content),
          });
        }
      }
    }
    return results;
  }
  if (protocol === "openai-chat") {
    for (const msg of Array.isArray(body.messages) ? (body.messages as Json[]) : []) {
      if (msg?.role === "tool") {
        results.push({
          callId: String(msg.tool_call_id ?? ""),
          isError: false,
          text: decodeContentText(msg.content),
        });
      }
    }
    return results;
  }
  for (const item of Array.isArray(body.input) ? (body.input as Json[]) : []) {
    if (item?.type === "function_call_output") {
      results.push({
        callId: String(item.call_id ?? ""),
        isError: false,
        text: decodeContentText(item.output),
      });
    }
  }
  return results;
}

function assertToolResultMatchesSnapshot(
  client: ClientName,
  result: ExtractedToolResult,
  snapshot: { slug: string; version: number; sha256: string; text: string },
  label: string,
): void {
  assert.equal(result.isError, false, `${label}: unexpected tool_result error`);
  if (client === "claude") {
    // Claude Code 2.1.x passes JSON-serialized structuredContent back upstream when present.
    const parsed = parseJsonObject(result.text);
    assert.ok(parsed, `${label}: expected JSON structuredContent from Claude Code`);
    assert.deepEqual(parsed, {
      ok: true,
      skill: snapshot.slug,
      version: snapshot.version,
      path: "SKILL.md",
      sha256: snapshot.sha256,
      content: snapshot.text,
    }, `${label}: structuredContent mismatch`);
    return;
  }
  assert.equal(result.text, snapshot.text, `${label}: tool result text mismatch`);
}

function assertToolResultMatchesNotFound(client: ClientName, result: ExtractedToolResult, label: string): void {
  assert.equal(result.text.includes(V1_CAVEMAN_BODY_SENTINEL), false, `${label}: leaked v1 body`);
  if (client === "claude") {
    const parsed = parseJsonObject(result.text);
    if (parsed !== null) {
      assert.deepEqual(parsed, { ok: false, error: "not_found" }, `${label}: unexpected structuredContent error`);
      return;
    }
  }
  assert.ok(result.text.includes("Skill or file not found."), `${label}: expected not_found tool result, got: ${result.text}`);
}

function extractErrorCode(protocol: Protocol, responseBody: string): { code: string | null; message: string } {
  const parsed = parseJsonObject(responseBody);
  const err = (parsed?.error ?? null) as Json | null;
  if (!err) return { code: null, message: "" };
  const code = protocol === "anthropic-messages"
    ? (typeof err.details?.error_code === "string" ? err.details.error_code : null)
    : (typeof err.code === "string" ? err.code : null);
  return { code, message: typeof err.message === "string" ? err.message : "" };
}

async function runScenarios1And2(track: Track, mount: (typeof MOUNTS)[number]): Promise<void> {
  const router = await startGateRouter(mount.prefix);
  const homeA = tempDir();
  const homeB = tempDir();
  try {
    const ponytailV1 = router.packs.snapshot("ponytail", 1)!;
    const cavemanV1 = router.packs.snapshot("caveman", 1)!;
    assert.ok(ponytailV1 && cavemanV1);

    const profile = router.modifiers.create({
      name: `Gate S1-S2 ${track.id} ${mount.label}`,
      strictMcpCheck: true,
      rules: [
        { type: "prompt-pack", version: 1, options: { pack: "ponytail", version: 1, mode: "inline" } },
        { type: "prompt-pack", version: 1, options: { pack: "caveman", version: 1, mode: "recallable" } },
      ],
    });
    const slug = modelPrefix(track.protocol);
    const alias = "gate-s12";
    const combo = router.combos.create({
      alias,
      candidates: [router.modelId(`${slug}-a`)],
      profileId: profile.id,
    });

    const expectedRev1 = renderSystemInjection({
      skills: [
        { mode: "inline", slug: "ponytail", content: ponytailV1.text },
        { mode: "recallable", slug: "caveman", version: 1, description: cavemanV1.description, filesManifest: cavemanV1.filesManifest },
      ],
    });

    // --- Turn 1 (keyA, session S1): Scenario 1 + Scenario 2a ---
    const sessionA = track.client === "claude" ? "aaaaaaaa-1111-4111-8111-111111111111" : `ses_gate_a_${track.id}_${mount.label}`;
    let t1CallId = "";
    let t1Step = 0;
    router.upstream.reply = (res, req) => {
      const body = req.body as Json;
      t1Step += 1;
      if (t1Step === 1) {
        const toolName = findReadSkillTool(body);
        assert.ok(toolName, `${track.id}/${mount.label} turn 1: ting_router_read_skill tool missing from upstream request`);
        t1CallId = track.protocol === "anthropic-messages" ? "toolu_s2_t1" : "call_s2_t1";
        return replyToolCall(track.protocol, toolName, t1CallId, { skill: "caveman", version: 1 })(res, req);
      }
      return replyText(track.protocol, "TURN1_V1_OK")(res, req);
    };

    const t1Run = await runIsolatedClient({
      track,
      base: router.base,
      mcpUrl: router.mcpUrl,
      apiKey: router.keyA.secret,
      modelAlias: alias,
      home: homeA.path,
      sessionId: sessionA,
      isFirst: true,
      withMcp: true,
      prompt: "Call ting_router_read_skill for caveman version 1, then reply TURN1_V1_OK.",
    });
    assert.equal(t1Run.end, "exit", `${track.id}/${mount.label} turn 1 timed out`);
    assert.equal(t1Run.status, 0, `${track.id}/${mount.label} turn 1 failed: ${t1Run.stderr.slice(-500)}`);
    assert.ok(t1Run.stdout.includes("TURN1_V1_OK"), `${track.id}/${mount.label} turn 1 missing TURN1_V1_OK`);
    assert.equal(router.upstream.requests.length, 2, `${track.id}/${mount.label} turn 1 expected 2 upstream requests`);

    // Scenario 1 assertions on Turn 1 Request 1.
    const t1Req1 = router.upstream.requests[0]!.body as Json;
    assertContainersExact(track.protocol, t1Req1, expectedRev1, `${track.id}/${mount.label} turn 1 req 1`);
    const t1Containers = extractContainers(track.protocol, t1Req1);
    const t1Sys = t1Containers.systemContainer!;
    assert.ok(t1Sys.includes("# Ponytail") && t1Sys.includes("You are a lazy senior developer."), "inline body present");
    assert.equal(/^---[ \t]*$/m.test(t1Sys), false, "YAML frontmatter delimiter line leaked into <ting-router-system>");
    for (const fm of ["argument-hint:", "license: MIT", "Lazy senior dev mode"]) {
      assert.equal(t1Sys.includes(fm), false, `inline frontmatter token ${JSON.stringify(fm)} leaked into <ting-router-system>`);
    }
    const t1AllText = extractAllText(track.protocol, t1Req1);
    assert.equal(t1AllText.includes(V1_CAVEMAN_BODY_SENTINEL), false, "recallable body must not appear in turn 1 prompt");
    assert.equal(t1AllText.includes("<ting-router-ponytail>"), false, "legacy per-pack tag must not appear");
    assert.equal(t1AllText.includes("<ting-router-caveman>"), false, "legacy per-pack tag must not appear");

    // Scenario 2a assertions on MCP call & Turn 1 Request 2 tool result.
    const t1McpCalls = router.mcpLogs.filter((entry) => entry.rpcMethod === "tools/call");
    assert.equal(t1McpCalls.length, 1, `${track.id}/${mount.label} turn 1 expected 1 MCP tools/call`);
    assert.equal(t1McpCalls[0]!.authHeader, `Bearer ${router.keyA.secret}`);
    assert.equal(t1McpCalls[0]!.url, `${mount.prefix}/mcp`);
    assert.equal(t1McpCalls[0]!.status, 200);
    assert.equal(t1McpCalls[0]!.isError, false);
    assert.equal(t1McpCalls[0]!.resultText, cavemanV1.text);
    assert.equal(t1McpCalls[0]!.structuredContent?.version, 1);
    assert.equal(t1McpCalls[0]!.structuredContent?.sha256, cavemanV1.sha256);

    const t1Req2Results = extractToolResults(track.protocol, router.upstream.requests[1]!.body as Json);
    const t1Result = t1Req2Results.find((r) => r.callId === t1CallId);
    assert.ok(t1Result, `${track.id}/${mount.label} turn 1 req 2 missing tool result for ${t1CallId}`);
    assertToolResultMatchesSnapshot(track.client, t1Result, cavemanV1, `${track.id}/${mount.label} turn 1`);

    const bindingRow = router.db
      .prepare("SELECT revision FROM session_bindings WHERE key_id = ? AND combo_id = ?")
      .get(router.keyA.id, combo.id) as { revision: number } | undefined;
    assert.equal(bindingRow?.revision, 1, "session A must be pinned to revision 1");

    // --- Mid-session pack upgrade + profile revision change ---
    const cavemanPack = router.packs.list().find((p) => p.slug === "caveman")!;
    const stubEgress = {
      request: async () => ({
        statusCode: 200,
        headers: { "content-type": "text/plain" },
        body: Readable.from([Buffer.from(V2_CONTENT)]),
      }),
    } as unknown as Egress;
    const { pack: upgraded } = await router.packs.upgrade(cavemanPack.id, { ref: UPGRADE_REF }, stubEgress, new AbortController().signal, () => undefined);
    assert.equal(upgraded.activeVersion, 2);
    const updatedProfile = router.modifiers.update(profile.id, {
      rules: [
        { type: "prompt-pack", version: 1, options: { pack: "ponytail", version: 1, mode: "inline" } },
        { type: "prompt-pack", version: 1, options: { pack: "caveman", version: 2, mode: "recallable" } },
      ],
    });
    assert.equal(updatedProfile.current.revision, 2);

    const expectedRev2 = renderSystemInjection({
      skills: [
        { mode: "inline", slug: "ponytail", content: ponytailV1.text },
        { mode: "recallable", slug: "caveman", version: 2, description: V2_DESCRIPTION, filesManifest: ["SKILL.md"] },
      ],
    });

    // --- Turn 2 (keyA, resume session S1 after upgrade): Scenario 2b ---
    const t2StartUpstream = router.upstream.requests.length;
    const t2StartMcp = router.mcpLogs.length;
    let t2CallId = "";
    let t2Step = 0;
    router.upstream.reply = (res, req) => {
      const body = req.body as Json;
      t2Step += 1;
      if (t2Step === 1) {
        const toolName = findReadSkillTool(body);
        assert.ok(toolName, `${track.id}/${mount.label} turn 2: ting_router_read_skill tool missing`);
        t2CallId = track.protocol === "anthropic-messages" ? "toolu_s2_t2" : "call_s2_t2";
        return replyToolCall(track.protocol, toolName, t2CallId, { skill: "caveman", version: 1 })(res, req);
      }
      return replyText(track.protocol, "TURN2_PINNED_V1_OK")(res, req);
    };

    const t2Run = await runIsolatedClient({
      track,
      base: router.base,
      mcpUrl: router.mcpUrl,
      apiKey: router.keyA.secret,
      modelAlias: alias,
      home: homeA.path,
      sessionId: sessionA,
      isFirst: false,
      withMcp: true,
      prompt: "Call ting_router_read_skill for caveman version 1 again, then reply TURN2_PINNED_V1_OK.",
    });
    assert.equal(t2Run.end, "exit", `${track.id}/${mount.label} turn 2 timed out`);
    assert.equal(t2Run.status, 0, `${track.id}/${mount.label} turn 2 failed: ${t2Run.stderr.slice(-500)}`);
    assert.ok(t2Run.stdout.includes("TURN2_PINNED_V1_OK"), `${track.id}/${mount.label} turn 2 missing TURN2_PINNED_V1_OK`);

    const t2Reqs = router.upstream.requests.slice(t2StartUpstream);
    assert.equal(t2Reqs.length, 2, `${track.id}/${mount.label} turn 2 expected 2 upstream requests`);
    const t2Req1 = t2Reqs[0]!.body as Json;
    assertContainersExact(track.protocol, t2Req1, expectedRev1, `${track.id}/${mount.label} turn 2 req 1 pinned`);
    const t2McpContainer = extractContainers(track.protocol, t2Req1).mcpContainer!;
    assert.equal(t2McpContainer.includes("version 2"), false, "pinned session must not drift to version 2");
    assert.equal(t2McpContainer.includes(V2_DESCRIPTION), false, "pinned session must not see v2 description");
    assert.equal(extractAllText(track.protocol, t2Req1).includes(V2_BODY_SENTINEL), false, "v2 body must not appear in pinned session");

    const t2McpCalls = router.mcpLogs.slice(t2StartMcp).filter((entry) => entry.rpcMethod === "tools/call");
    assert.equal(t2McpCalls.length, 1, `${track.id}/${mount.label} turn 2 expected 1 MCP tools/call`);
    assert.equal(t2McpCalls[0]!.authHeader, `Bearer ${router.keyA.secret}`);
    assert.equal(t2McpCalls[0]!.status, 200);
    assert.equal(t2McpCalls[0]!.isError, false);
    assert.equal(t2McpCalls[0]!.resultText, cavemanV1.text);
    assert.equal(t2McpCalls[0]!.structuredContent?.version, 1);

    const t2Req2Results = extractToolResults(track.protocol, t2Reqs[1]!.body as Json);
    const t2Result = t2Req2Results.find((r) => r.callId === t2CallId);
    assert.ok(t2Result, `${track.id}/${mount.label} turn 2 req 2 missing tool result for ${t2CallId}`);
    assertToolResultMatchesSnapshot(track.client, t2Result, cavemanV1, `${track.id}/${mount.label} turn 2 pinned`);
    assert.equal(t2Result.text.includes(V2_BODY_SENTINEL), false);

    // --- Unauthorized key (keyB, fresh session S2): Scenario 2c ---
    const sessionB = track.client === "claude" ? "bbbbbbbb-2222-4222-8222-222222222222" : `ses_gate_b_${track.id}_${mount.label}`;
    const bStartUpstream = router.upstream.requests.length;
    const bStartMcp = router.mcpLogs.length;
    let bCallId = "";
    let bStep = 0;
    router.upstream.reply = (res, req) => {
      const body = req.body as Json;
      bStep += 1;
      if (bStep === 1) {
        const toolName = findReadSkillTool(body);
        assert.ok(toolName, `${track.id}/${mount.label} keyB: ting_router_read_skill tool missing`);
        bCallId = track.protocol === "anthropic-messages" ? "toolu_s2_b" : "call_s2_b";
        return replyToolCall(track.protocol, toolName, bCallId, { skill: "caveman", version: 1 })(res, req);
      }
      return replyText(track.protocol, "UNAUTH_KEY_DENIED_V1_OK")(res, req);
    };

    const bRun = await runIsolatedClient({
      track,
      base: router.base,
      mcpUrl: router.mcpUrl,
      apiKey: router.keyB.secret,
      modelAlias: alias,
      home: homeB.path,
      sessionId: sessionB,
      isFirst: true,
      withMcp: true,
      prompt: "Attempt to read caveman version 1, then reply UNAUTH_KEY_DENIED_V1_OK.",
    });
    assert.equal(bRun.end, "exit", `${track.id}/${mount.label} keyB timed out`);
    assert.equal(bRun.status, 0, `${track.id}/${mount.label} keyB failed: ${bRun.stderr.slice(-500)}`);
    assert.ok(bRun.stdout.includes("UNAUTH_KEY_DENIED_V1_OK"), `${track.id}/${mount.label} keyB missing UNAUTH_KEY_DENIED_V1_OK`);

    const bReqs = router.upstream.requests.slice(bStartUpstream);
    assert.equal(bReqs.length, 2, `${track.id}/${mount.label} keyB expected 2 upstream requests`);
    const bReq1 = bReqs[0]!.body as Json;
    assertContainersExact(track.protocol, bReq1, expectedRev2, `${track.id}/${mount.label} keyB req 1 rev 2`);
    assert.equal(extractAllText(track.protocol, bReq1).includes(V2_BODY_SENTINEL), false, "recallable v2 body must not appear in keyB prompt");

    const bMcpCalls = router.mcpLogs.slice(bStartMcp).filter((entry) => entry.rpcMethod === "tools/call");
    assert.equal(bMcpCalls.length, 1, `${track.id}/${mount.label} keyB expected 1 MCP tools/call`);
    assert.equal(bMcpCalls[0]!.authHeader, `Bearer ${router.keyB.secret}`);
    assert.equal(bMcpCalls[0]!.status, 200);
    assert.equal(bMcpCalls[0]!.isError, true, "keyB must be denied keyA's pinned v1 snapshot");
    assert.equal(bMcpCalls[0]!.structuredContent?.error, "not_found");
    assert.equal(bMcpCalls[0]!.rawResponseText.includes(V1_CAVEMAN_BODY_SENTINEL), false, "keyB MCP response leaked v1 body");

    const bReq2Results = extractToolResults(track.protocol, bReqs[1]!.body as Json);
    const bResult = bReq2Results.find((r) => r.callId === bCallId);
    assert.ok(bResult, `${track.id}/${mount.label} keyB req 2 missing tool result for ${bCallId}`);
    assertToolResultMatchesNotFound(track.client, bResult, `${track.id}/${mount.label} keyB`);
  } finally {
    homeA.remove();
    homeB.remove();
    await router.stop();
  }
}

async function runScenario3(track: Track, mount: (typeof MOUNTS)[number]): Promise<void> {
  const router = await startGateRouter(mount.prefix);
  const homeStrict = tempDir();
  const homeWarn = tempDir();
  try {
    const ponytailV1 = router.packs.snapshot("ponytail", 1)!;
    const cavemanV1 = router.packs.snapshot("caveman", 1)!;
    const profile = router.modifiers.create({
      name: `Gate S3 ${track.id} ${mount.label}`,
      strictMcpCheck: true,
      rules: [
        { type: "prompt-pack", version: 1, options: { pack: "ponytail", version: 1, mode: "inline" } },
        { type: "prompt-pack", version: 1, options: { pack: "caveman", version: 1, mode: "recallable" } },
      ],
    });
    const slug = modelPrefix(track.protocol);
    const alias = "gate-s3-combo";
    // Two-candidate Combo to prove strict rejection performs zero failover and zero upstream calls.
    router.combos.create({
      alias,
      candidates: [router.modelId(`${slug}-a`), router.modelId(`${slug}-b`)],
      profileId: profile.id,
    });

    const expected = renderSystemInjection({
      skills: [
        { mode: "inline", slug: "ponytail", content: ponytailV1.text },
        { mode: "recallable", slug: "caveman", version: 1, description: cavemanV1.description, filesManifest: cavemanV1.filesManifest },
      ],
    });

    // --- 3a: strictMcpCheck = true, MCP NOT registered ---
    router.upstream.reply = (res, req) => replyText(track.protocol, "SHOULD_NEVER_RUN")(res, req);
    const strictRun = await runIsolatedClient({
      track,
      base: router.base,
      mcpUrl: router.mcpUrl,
      apiKey: router.keyA.secret,
      modelAlias: alias,
      home: homeStrict.path,
      sessionId: track.client === "claude" ? "cccccccc-3333-4333-8333-333333333333" : `ses_gate_s3s_${track.id}_${mount.label}`,
      isFirst: true,
      withMcp: false,
      prompt: "Reply STRICT_SHOULD_FAIL.",
    });
    assert.equal(strictRun.end, "exit", `${track.id}/${mount.label} strict run timed out`);
    assert.equal(router.upstream.requests.length, 0, `${track.id}/${mount.label} strict must contact zero upstream candidates`);
    assert.equal(router.attempts.length, 0, `${track.id}/${mount.label} strict must record zero candidate attempts`);
    assert.ok(router.inferenceLogs.length >= 1, `${track.id}/${mount.label} strict expected at least one inference response`);
    for (const log of router.inferenceLogs) {
      assert.equal(log.status, 400, `${track.id}/${mount.label} strict expected HTTP 400`);
      assert.equal(log.shouldRetryHeader, "false", `${track.id}/${mount.label} strict expected x-should-retry: false`);
      const { code, message } = extractErrorCode(track.protocol, log.responseBody);
      assert.equal(code, "ting_router_mcp_required", `${track.id}/${mount.label} strict error code mismatch: ${log.responseBody}`);
      assert.ok(message.includes(router.mcpUrl), `${track.id}/${mount.label} strict message must include ${router.mcpUrl}, got: ${message}`);
    }
    assert.equal(strictRun.stdout.includes("SHOULD_NEVER_RUN"), false);
    assert.ok(
      strictRun.status !== 0 || strictRun.stdout.includes("ting_router_mcp_required") || strictRun.stdout.includes('"is_error":true') || strictRun.stdout.includes('"type":"error"'),
      `${track.id}/${mount.label} strict client must report failure`,
    );

    // --- 3b: strictMcpCheck = false, MCP STILL NOT registered ---
    const toggled = router.modifiers.update(profile.id, { strictMcpCheck: false });
    assert.equal(toggled.current.revision, 1, "toggling strictMcpCheck must not bump revision");
    const reqCountBeforeWarn = router.requests.length;
    const attCountBeforeWarn = router.attempts.length;
    router.upstream.reply = (res, req) => replyText(track.protocol, "NON_STRICT_PROCEEDED_OK")(res, req);

    const warnRun = await runIsolatedClient({
      track,
      base: router.base,
      mcpUrl: router.mcpUrl,
      apiKey: router.keyA.secret,
      modelAlias: alias,
      home: homeWarn.path,
      sessionId: track.client === "claude" ? "dddddddd-4444-4444-8444-444444444444" : `ses_gate_s3w_${track.id}_${mount.label}`,
      isFirst: true,
      withMcp: false,
      prompt: "Reply NON_STRICT_PROCEEDED_OK.",
    });
    assert.equal(warnRun.end, "exit", `${track.id}/${mount.label} non-strict run timed out`);
    assert.equal(warnRun.status, 0, `${track.id}/${mount.label} non-strict failed: ${warnRun.stderr.slice(-500)}`);
    assert.ok(warnRun.stdout.includes("NON_STRICT_PROCEEDED_OK"), `${track.id}/${mount.label} non-strict missing NON_STRICT_PROCEEDED_OK`);

    assert.equal(router.upstream.requests.length, 1, `${track.id}/${mount.label} non-strict expected 1 upstream request on candidate A`);
    assert.ok(router.upstream.requests[0]!.url.startsWith(`/cand-a/${slug}`), "non-strict must hit candidate A");
    assertContainersExact(track.protocol, router.upstream.requests[0]!.body as Json, expected, `${track.id}/${mount.label} non-strict`);

    // 1. In-memory hooks
    const warnReq = router.requests.slice(reqCountBeforeWarn).at(-1);
    const warnAttempt = router.attempts.slice(attCountBeforeWarn).at(-1);
    assert.ok(warnReq && warnAttempt, "non-strict telemetry records missing");
    assert.equal(warnReq.mcpCheck, "warned");
    assert.equal(warnReq.modifier?.rules.some((rule) => rule.mcpCheck === "warned"), true);
    assert.equal(warnAttempt.mcpCheck, "warned");

    // 2. Persisted history.db via usage API
    await router.waitForHistory();
    const listRes = await router.admin.send("GET", "/api/usage/requests");
    assert.equal(listRes.status, 200, listRes.text);
    const listRow = (listRes.json.requests as Json[]).find((row) => row.traceId === warnReq.traceId);
    assert.ok(listRow, "warned request not persisted in history.db");
    assert.equal(listRow.mcpCheck, "warned");

    const detailRes = await router.admin.send("GET", `/api/usage/requests/${warnReq.traceId}`);
    assert.equal(detailRes.status, 200, detailRes.text);
    assert.equal(detailRes.json.request.mcpCheck, "warned");
    assert.equal(detailRes.json.attempts[0].mcpCheck, "warned");

    // 3. Content-free console warning event
    const consoleRes = await router.admin.send("GET", "/api/console?level=warn");
    assert.equal(consoleRes.status, 200, consoleRes.text);
    const warnEvent = (consoleRes.json.events as Json[]).find((evt) => evt.event === "request.mcp_warned" && evt.traceId === warnReq.traceId);
    assert.ok(warnEvent, "console log missing request.mcp_warned event");
    assert.equal(warnEvent.source, "inference");
    assert.equal(String(warnEvent.summary).includes("caveman"), false, "console warning must stay content-free");
  } finally {
    homeStrict.remove();
    homeWarn.remove();
    await router.stop();
  }
}

for (const track of TRACKS) {
  for (const mount of MOUNTS) {
    test(`${track.id} [${mount.label}]: S1 inline/recallable + S2 real read_skill, upgrade pinning, and key isolation`, () =>
      withSlot(() => runScenarios1And2(track, mount)));
    test(`${track.id} [${mount.label}]: S3 MCP unregistered strict 400 (2-candidate combo) and non-strict warned proceed`, () =>
      withSlot(() => runScenario3(track, mount)));
  }
}
