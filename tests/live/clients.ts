// Finds and runs the installed command line clients, cut off from the profile, the credentials and the network of the operator.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { listenLoopback } from "../support/proxy.ts";
import { tempDir } from "../support/temp.ts";
import { ALIAS, type Gateway } from "./gateway.ts";
import { HEADROOM_LOG_COMMAND, HEADROOM_MCP_SERVER, HEADROOM_MCP_TOOLS, HEADROOM_SHELL_TOOL } from "./headroom.ts";
import { chained, isHeadroomToolTask, UsageError, type CaseSpec, type ClientName, type Contract, type Json } from "./plan.ts";

/** The first synthetic file. Cache cases add a second with an unpredictable name. */
export const NOTE = "note.txt";
export const TOOL: Record<ClientName, string> = { claude: "Read", opencode: "read" };

interface Program {
  label: string;
  variable: string;
  install: string;
  /** What "--version" prints, with the version as its only group. */
  version: RegExp;
  /** The version whose requests and events this test was written for. */
  tested: string;
  minimum?: string;
}

const PROGRAMS: Record<ClientName, Program> = {
  claude: { label: "Claude Code", variable: "TING_CLAUDE", install: "npm install -g @anthropic-ai/claude-code", version: /^(\d+\.\d+\.\d+) \(Claude Code\)$/, tested: "2.1.358" },
  opencode: { label: "OpenCode", variable: "TING_OPENCODE", install: "npm install -g @opencode/cli", version: /^opencode v(\d+\.\d+\.\d+)$/, tested: "2.7.0", minimum: "2.6.7" },
};

export interface Client {
  name: ClientName;
  path: string;
  version: string;
  isTested: boolean;
}

export interface Ran {
  end: "exit" | "timeout" | "aborted";
  status: number | null;
  /** The events, or null if the output was not a list of JSON objects. */
  events: Json[] | null;
  /** Connections to anywhere but the temporary server that the client tried to open. All were refused. */
  outside: number;
  /** Processes of the client that had to be ended after it. */
  leftovers: number;
  /** Session identifier reported by the client event stream, if valid. */
  sessionId: string | null;
}

const MAX_OUTPUT_CHARS = 8 * 1024 * 1024;

function isProgram(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The program from the variable, or else the first one in PATH. There is no replacement for a missing override. */
function programPath(name: ClientName, env: NodeJS.ProcessEnv): string | undefined {
  const chosen = env[PROGRAMS[name].variable];
  if (chosen) return isAbsolute(chosen) && isProgram(chosen) ? chosen : undefined;
  return (env.PATH ?? "").split(delimiter).filter(isAbsolute).map((directory) => join(directory, name)).find(isProgram);
}

function missingProgram(name: ClientName): string {
  const { label, variable, install } = PROGRAMS[name];
  return `${label} was not found. Install with ${install}, or set ${variable} to the absolute path of its executable.`;
}

/** Discover all missing executables without running a client or opening its profile. */
export function assertClientsPresent(names: Iterable<ClientName>, env: NodeJS.ProcessEnv): void {
  const missing = [...names].filter((name) => programPath(name, env) === undefined);
  if (missing.length > 0) throw new UsageError(missing.map(missingProgram).join("\n"));
}

export async function findClient(name: ClientName, env: NodeJS.ProcessEnv): Promise<Client> {
  const { label, variable, version: pattern, tested, minimum = tested } = PROGRAMS[name];
  const path = programPath(name, env);
  if (path === undefined) throw new UsageError(missingProgram(name));
  const home = tempDir();
  try {
    const { status, output } = await launch([path, "--version"], { env: baseEnv(home.path), cwd: home.path, timeoutMs: 30_000, signal: new AbortController().signal });
    const version = pattern.exec(output.trim())?.[1];
    if (status !== 0 || version === undefined) throw new UsageError(`The program for ${label} does not report a version of ${label}. Set ${variable} to the right executable.`);
    const [found, known] = [version, minimum].map((text) => text.split(".").map(Number)) as [number[], number[]];
    const isOlder = found[1]! < known[1]! || (found[1] === known[1] && found[2]! < known[2]!);
    if (found[0] !== known[0] || isOlder) throw new UsageError(`${label} ${version} is not supported here. This test needs ${minimum} or a later ${known[0]}.x version.`);
    return { name, path, version, isTested: version === tested };
  } finally {
    home.remove();
  }
}

/** Everything that a client gets from the environment. Nothing is passed on from this process, which knows the key of the provider. */
function baseEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  return { PATH: `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`, HOME: home, TMPDIR: home, LANG: "C.UTF-8", TERM: "dumb", NO_COLOR: "1", ...extra };
}

const MARK = "TING_LIVE_SMOKE_PROCESS";

/** Linux only. Elsewhere the process group has to do. */
function marked(mark: string): number[] {
  let entries: string[];
  try {
    entries = readdirSync("/proc").filter((entry) => /^\d+$/.test(entry));
  } catch {
    return [];
  }
  return entries.filter((entry) => {
    try {
      // A process that has ended, but was not collected yet, has an empty environment.
      return readFileSync(`/proc/${entry}/environ`, "utf8").includes(`${MARK}=${mark}\0`);
    } catch {
      return false;
    }
  }).map(Number);
}

function kill(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // It has ended.
  }
}

interface Launch {
  env: Record<string, string>;
  cwd: string;
  timeoutMs: number;
  signal: AbortSignal;
}

/** When it returns, no process of the client is left. */
async function launch(command: string[], { env, cwd, timeoutMs, signal }: Launch): Promise<Pick<Ran, "end" | "status" | "leftovers"> & { output: string }> {
  const mark = randomUUID();
  // A process group of its own: Ctrl+C reaches this process alone, which then ends the client in order.
  const child = spawn(command[0]!, command.slice(1), { cwd, env: { ...env, [MARK]: mark } as unknown as NodeJS.ProcessEnv, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (output = output.length > MAX_OUTPUT_CHARS ? output : output + chunk));
  // It can contain anything, so it is not kept.
  child.stderr.resume();
  let end: Ran["end"] = "exit";
  const all = (how: NodeJS.Signals) => {
    if (child.pid !== undefined) kill(-child.pid, how);
    for (const pid of marked(mark)) kill(pid, how);
  };
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const ended = new Promise<number | null>((resolve) => child.once("exit", resolve).once("error", () => resolve(null)));
  const give = async (why: Ran["end"]) => {
    // The first reason counts: ending the client also ends its request, which then ends the case.
    if (end !== "exit" || child.exitCode !== null || child.signalCode !== null) return;
    end = why;
    all("SIGTERM");
    await Promise.race([ended, delay(3_000, undefined, { ref: false })]);
    all("SIGKILL");
  };
  const timer = setTimeout(() => void give("timeout"), timeoutMs);
  const onAbort = () => void give("aborted");
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  const status = await ended;
  clearTimeout(timer);
  signal.removeEventListener("abort", onAbort);
  if (child.pid === undefined) return { end, status, leftovers: 0, output };
  // A private server of the client may need a moment to end by itself.
  let left = marked(mark);
  for (let wait = 0; left.length > 0 && wait < 20; wait += 1) {
    await delay(50);
    left = marked(mark);
  }
  all("SIGKILL");
  await Promise.race([closed, delay(5_000, undefined, { ref: false })]);
  return { end, status, leftovers: left.length, output };
}

export interface RunOptions {
  client: Client;
  spec: CaseSpec;
  contract: Contract;
  gateway: Pick<Gateway, "origin" | "secret">;
  /** An empty directory for the profile and the workspace of the client. */
  directory: string;
  prompt: string;
  files: readonly { name: string; text: string }[];
  timeoutMs: number;
  signal: AbortSignal;
  resumeSession?: string | null;
  maxTurns?: number;
}

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function extractSessionId(client: ClientName, events: Json[] | null): string | null {
  if (!events) return null;
  for (const event of events) {
    const candidate = client === "claude" ? event.session_id : event.sessionID;
    if (typeof candidate === "string" && SESSION_ID_PATTERN.test(candidate)) return candidate;
  }
  return null;
}

/** The directory in which the client works. */
export const workspaceOf = (directory: string) => join(directory, "work");

export async function runClient({ client, spec, contract, gateway, directory, prompt, files, timeoutMs, signal, resumeSession = null, maxTurns }: RunOptions): Promise<Ran> {
  const work = workspaceOf(directory);
  mkdirSync(work, { recursive: true });
  for (const { name, text } of files) writeFileSync(join(work, name), text);
  const readable = files.map(({ name }) => name);
  let outside = 0;
  // For everything that a client wants from elsewhere, such as updates and catalogs: the answer is no.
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
    const { command, env } = (client.name === "claude" ? claude : openCode)({ client, spec, contract, gateway, directory, prompt, readable, resumeSession, ...(maxTurns === undefined ? {} : { maxTurns }) });
    const local = "127.0.0.1,localhost,::1";
    const proxies = { HTTP_PROXY: refused, HTTPS_PROXY: refused, ALL_PROXY: refused, NO_PROXY: local, http_proxy: refused, https_proxy: refused, all_proxy: refused, no_proxy: local };
    const { output, ...ran } = await launch([client.path, ...command], { env: baseEnv(directory, { ...proxies, ...env }), cwd: work, timeoutMs, signal });
    const events = parseEvents(output);
    return { ...ran, events, outside, sessionId: extractSessionId(client.name, events) };
  } finally {
    await close();
  }
}

function parseEvents(output: string): Json[] | null {
  try {
    const events = output.split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line) as unknown);
    return events.length > 0 && events.every((event) => typeof event === "object" && event !== null && !Array.isArray(event)) ? (events as Json[]) : null;
  } catch {
    return null;
  }
}

type Setup = (options: Pick<RunOptions, "client" | "spec" | "contract" | "gateway" | "directory" | "prompt" | "resumeSession" | "maxTurns"> & { readable: string[] }) => { command: string[]; env: Record<string, string> };

/** All variables and options are documented at https://code.claude.com/docs/en/env-vars and /cli-reference. */
const claude: Setup = ({ spec, contract, gateway, directory, prompt, readable, resumeSession, maxTurns }) => {
  const turns = String(maxTurns ?? spec.maxPosts);
  const baseEnvVars: Record<string, string> = {
    CLAUDE_CONFIG_DIR: join(directory, "claude"), ANTHROPIC_BASE_URL: gateway.origin, ANTHROPIC_API_KEY: gateway.secret,
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(spec.outputCap), CLAUDE_CODE_EXTRA_BODY: JSON.stringify(contract.settings), CLAUDE_CODE_EFFORT_LEVEL: "unset",
    CLAUDE_CODE_MAX_RETRIES: "0", CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1", DISABLE_COMPACT: "1", CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1", CLAUDE_CODE_ATTRIBUTION_HEADER: "0",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_DISABLE_FEATURE_FLAGS: "1", CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1", DISABLE_UPDATES: "1",
  };
  if (isHeadroomToolTask(spec)) {
    const mcpConfig = join(directory, "mcp.json");
    const claudeSettings = join(directory, "settings.json");
    writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { [HEADROOM_MCP_SERVER]: { type: "http", url: `${gateway.origin}/mcp`, headers: { Authorization: `Bearer ${gateway.secret}` } } } }), { mode: 0o600 });
    writeFileSync(claudeSettings, JSON.stringify({ bashOutputMaxChars: 128_000 }), { mode: 0o600 });
    return {
      command: [
        "--bare", "-p", "--model", ALIAS, "--tools", HEADROOM_SHELL_TOOL.claude,
        "--allowedTools", `Bash(${HEADROOM_LOG_COMMAND})`, ...HEADROOM_MCP_TOOLS.map((tool) => `mcp__${HEADROOM_MCP_SERVER}__${tool}`),
        "--permission-mode", "dontAsk", "--settings", claudeSettings, "--strict-mcp-config", "--mcp-config", mcpConfig,
        "--disable-slash-commands", ...(resumeSession ? ["--resume", resumeSession] : []),
        "--max-turns", turns, "--output-format", "stream-json", "--verbose", "--", prompt,
      ],
      env: {
        ...baseEnvVars,
        SHELL: "/bin/bash",
        ANTHROPIC_MODEL: ALIAS,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: ALIAS,
        CLAUDE_CODE_FORCE_SESSION_PERSISTENCE: "1",
        ENABLE_TOOL_SEARCH: "false",
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
        DISABLE_AUTO_COMPACT: "1",
      },
    };
  }
  const hasTool = spec.task !== "short" && spec.task !== "headroom-passthrough";
  return {
    command: [
      "--bare", "--restricted", "-p", "--model", ALIAS, "--tools", hasTool ? TOOL.claude : "",
      ...(chained(spec) || spec.task === "reasoning" ? ["--allowedTools", ...readable.map((name) => `Read(./${name})`)] : []),
      "--permission-mode", "dontAsk", "--strict-mcp-config", "--disable-slash-commands",
      "--no-session-persistence", "--max-turns", turns, "--output-format", "stream-json", "--verbose", prompt,
    ],
    env: baseEnvVars,
  };
};

const PACKAGES = { "openai-chat": "@opencode/ai/providers/openai-compatible", "openai-responses": "@opencode/ai/providers/openai/responses", "anthropic-messages": "@opencode/ai/providers/anthropic" } as const;

/** See https://opencode.ai/docs/config, /providers and /permissions. The title spares a request that would make one. */
const openCode: Setup = ({ spec, contract, gateway, directory, prompt, readable, resumeSession }) => {
  const config = join(directory, ".config", "opencode");
  mkdirSync(config, { recursive: true });
  const isCompress = isHeadroomToolTask(spec);
  const provider = {
    package: PACKAGES[spec.protocol],
    settings: { baseURL: `${gateway.origin}/v1`, apiKey: gateway.secret, ...(spec.protocol === "openai-responses" ? { transport: "http" } : {}) },
    body: contract.settings,
    ...(spec.protocol === "openai-chat" ? { compatibility: { maxTokensField: contract.cap } } : {}),
    models: { [ALIAS]: { name: ALIAS, limit: { context: 100_000, output: spec.outputCap } } },
  };
  const permissions = isCompress
    ? [
      { action: "*", resource: "*", effect: "deny" },
      { action: HEADROOM_SHELL_TOOL.opencode, resource: HEADROOM_LOG_COMMAND, effect: "allow" },
      ...HEADROOM_MCP_TOOLS.map((tool) => ({ action: `${HEADROOM_MCP_SERVER}_${tool}`, resource: "*", effect: "allow" })),
    ]
    : [{ action: "*", resource: "*", effect: "deny" }, ...readable.map((name) => ({ action: "read", resource: name, effect: "allow" }))];
  writeFileSync(join(config, "opencode.json"), JSON.stringify({
    $schema: "https://opencode.ai/config.json", update: "disable", snapshots: false, formatter: false, lsp: false, compaction: { auto: false },
    ...(isCompress ? {
      policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        { action: "provider.use", resource: "smoke", effect: "allow" },
      ],
      mcp: { [HEADROOM_MCP_SERVER]: { type: "remote", url: `${gateway.origin}/mcp`, headers: { Authorization: `Bearer ${gateway.secret}` }, oauth: false, codemode: false } },
    } : {}),
    permissions,
    providers: { smoke: provider },
  }));
  return {
    command: [
      "run", "--standalone", "--format", "json",
      ...(resumeSession ? ["--session", resumeSession] : ["--title", "live smoke"]),
      "--model", `smoke/${ALIAS}`, "--", prompt,
    ],
    // The program has these switches, but its documentation does not. Without them it still works, and the wall refuses what it asks for.
    env: {
      OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      ...(isCompress ? { SHELL: "/bin/bash", OPENCODE_DISABLE_CLAUDE_CODE: "1" } : {}),
    },
  };
};
