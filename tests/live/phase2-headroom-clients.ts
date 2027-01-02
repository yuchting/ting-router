// Real clients for the explicit Phase 2 gate. Never launch on a networked host.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, readdirSync, readFileSync } from "node:fs";
import { access, mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Protocol } from "../../shared/provider-types.ts";
import { listenLoopback } from "../support/proxy.ts";

const PACKAGES: Record<Protocol, string> = {
  "openai-chat": "@opencode/ai/providers/openai-compatible",
  "openai-responses": "@opencode/ai/providers/openai/responses",
  "anthropic-messages": "@opencode/ai/providers/anthropic",
};
const MCP_NAME = "ting-router";
const MCP_TOOLS = ["ting_router_read_skill", "ting_router_retrieve_context"] as const;
const LOG_COMMAND = "cat noisy.log";
const MARK = "TING_PHASE2_GATE_CLIENT_PROCESS";
const MAX_OUTPUT_CHARS = 8 * 1024 * 1024;
const RUN_TIMEOUT_MS = 60_000;

interface GateClientOptions {
  client: "claude" | "opencode";
  protocol: Protocol;
  /** Router origin with optional runtime mount prefix, without /v1. */
  base: string;
  model: string;
  /** A downstream key freshly created by the disposable router. */
  key: string;
}

interface TurnOptions {
  resume?: boolean;
  /** Opt-in override for Claude Code's real auto-compaction threshold, not a synthetic transcript edit. */
  autoCompactPercent?: number;
}

interface TurnResult {
  status: number | null;
  session: string | null;
  /** Synthetic fixture output for in-process assertions only. Do not write this to evidence. */
  stdout: string;
  stderr: string;
  deniedProxyRequests: { method: string; path: string }[];
}

interface GateClient {
  run(prompt: string, options?: TurnOptions): Promise<TurnResult>;
}

function requireOfflineNamespace(): void {
  const interfaces = readFileSync("/proc/self/net/dev", "utf8").trimEnd().split("\n").slice(2)
    .map((line) => line.split(":", 1)[0]!.trim());
  if (interfaces.length !== 1 || interfaces[0] !== "lo") {
    throw new Error("The Phase 2 gate requires a loopback-only network namespace.");
  }
}

function loopbackBase(base: string): string {
  const url = new URL(base);
  if (!/^http:\/\/127\.0\.0\.1:\d+(?:\/[a-zA-Z0-9_-]+)*\/?$/.test(base) || !url.port) {
    throw new Error("Use an explicit numeric loopback router URL for the Phase 2 gate.");
  }
  return `${url.origin}${url.pathname.replace(/\/$/, "")}`;
}

function kill(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // The process has already exited.
  }
}

function killMarkedChildren(mark: string): void {
  const needle = `\0${MARK}=${mark}\0`;
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      if (`\0${readFileSync(`/proc/${entry}/environ`, "utf8")}`.includes(needle)) kill(Number(entry));
    } catch {
      // Other users' processes and processes exiting during the scan are not readable.
    }
  }
}

async function launch(bin: string, args: string[], cwd: string, env: Record<string, string>): Promise<Pick<TurnResult, "status" | "stdout" | "stderr">> {
  const mark = randomUUID();
  const child = spawn(bin, args, {
    cwd, env: { ...env, [MARK]: mark }, detached: true, stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk.slice(0, MAX_OUTPUT_CHARS - stdout.length);
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk.slice(0, MAX_OUTPUT_CHARS - stderr.length);
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve).once("error", () => {
    stderr += "Could not start the isolated gate client.\n";
    resolve(null);
  }));
  const killTree = () => {
    if (child.pid !== undefined) kill(-child.pid);
    killMarkedChildren(mark);
  };
  const timer = setTimeout(() => {
    stderr += "The isolated gate client timed out.\n";
    killTree();
  }, RUN_TIMEOUT_MS);
  try {
    const status = await exited;
    // Let the CLI's normal shutdown drain first; never let a child hold the output pipes open.
    await Promise.race([closed, delay(500, undefined, { ref: false })]);
    return { status, stdout, stderr };
  } finally {
    clearTimeout(timer);
    killTree();
    await Promise.race([closed, delay(1_000, undefined, { ref: false })]);
  }
}

function reportedSession(client: GateClientOptions["client"], output: string): string | null {
  for (const line of output.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const event = JSON.parse(line) as Record<string, unknown>;
      const session = client === "claude" ? event.session_id : event.sessionID;
      if (typeof session === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(session)) return session;
    } catch {
      // Ignore non-event output; never invent a client session from the prompt or config.
    }
  }
  return null;
}

/** Each instance owns one current session and a fresh profile. The caller owns cleanup of dir. */
export async function createGateClient(dir: string, { client, protocol, base, model, key }: GateClientOptions): Promise<GateClient> {
  requireOfflineNamespace();
  base = loopbackBase(base);
  if (client === "claude" && protocol !== "anthropic-messages") throw new Error("Claude Code requires Anthropic Messages.");
  if (!/^tr_[A-Za-z0-9_-]+$/.test(key)) throw new Error("The gate requires a disposable ting-router key.");
  const bin = client === "claude" ? process.env.TING_GATE_CLAUDE : process.env.TING_GATE_OPENCODE;
  if (!bin || !isAbsolute(bin) || !(await stat(bin).catch(() => null))?.isFile()) {
    throw new Error("Use the offline launcher to provision both gate binaries.");
  }
  await access(bin, constants.X_OK);
  const home = await mkdtemp(join(dir, "client-"));
  // The caller puts the synthetic noisy.log directly in dir.
  const xdg = {
    XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"), XDG_CACHE_HOME: join(home, "cache"),
    XDG_STATE_HOME: join(home, "state"), XDG_RUNTIME_DIR: join(home, "run"),
  };
  await Promise.all(Object.values(xdg).map((path) => mkdir(path, { mode: 0o700 })));
  const url = `${base}/mcp`;
  const headers = { Authorization: `Bearer ${key}` };
  const cliModel = `smoke/${model}`;
  const mcpConfig = join(home, "mcp.json");
  const claudeSettings = join(home, "settings.json");
  if (client === "claude") {
    await writeFile(mcpConfig, JSON.stringify({ mcpServers: { [MCP_NAME]: { type: "http", url, headers } } }), { mode: 0o600 });
    await writeFile(claudeSettings, JSON.stringify({ bashOutputMaxChars: 128_000 }), { mode: 0o600 });
  } else {
    const config = join(xdg.XDG_CONFIG_HOME, "opencode");
    await mkdir(config, { mode: 0o700 });
    await writeFile(join(config, "opencode.json"), JSON.stringify({
      update: "disable",
      snapshots: false,
      formatter: false,
      lsp: false,
      compaction: { auto: false },
      agents: { title: { model: cliModel } },
      policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        { action: "provider.use", resource: "smoke", effect: "allow" },
      ],
      permissions: [
        { action: "*", resource: "*", effect: "deny" },
        { action: "shell", resource: LOG_COMMAND, effect: "allow" },
        ...MCP_TOOLS.map((tool) => ({ action: `${MCP_NAME}_${tool}`, resource: "*", effect: "allow" })),
      ],
      providers: {
        smoke: {
          package: PACKAGES[protocol],
          settings: { baseURL: `${base}/v1`, apiKey: key, ...(protocol === "openai-responses" ? { transport: "http" } : {}) },
          models: { [model]: { name: model, limit: { context: 200_000, output: 8_000 } } },
        },
      },
      mcp: { [MCP_NAME]: { type: "remote", url, headers, oauth: false, codemode: false } },
    }), { mode: 0o600 });
  }

  let current: string | null = null;
  let running = false;
  return {
    async run(prompt, { resume = false, autoCompactPercent } = {}) {
      if (running) throw new Error("A gate client may run only one turn at a time.");
      if (resume && current === null) throw new Error("Cannot resume without a reported client session.");
      if (autoCompactPercent !== undefined && (client !== "claude" || !resume || !Number.isInteger(autoCompactPercent) || autoCompactPercent < 1 || autoCompactPercent > 99)) {
        throw new Error("Auto-compaction override must be an integer in [1, 99] on a resumed Claude Code turn.");
      }
      requireOfflineNamespace();
      running = true;
      try {
        const deniedProxyRequests: TurnResult["deniedProxyRequests"] = [];
        const wall = http.createServer((req, res) => {
          let path = "<unparsed>";
          try { path = new URL(req.url ?? "/", "http://127.0.0.1").pathname; } catch { /* No raw request target in evidence. */ }
          deniedProxyRequests.push({ method: req.method ?? "?", path });
          res.writeHead(403).end();
        });
        wall.on("connect", (_req, socket) => {
          deniedProxyRequests.push({ method: "CONNECT", path: "<tunnel refused before HTTP>" });
          socket.on("error", () => undefined).end("HTTP/1.1 403 Forbidden\r\n\r\n");
        });
        const blocked = await listenLoopback(wall);
        try {
          const local = "127.0.0.1,localhost,::1";
          const env: Record<string, string> = {
            ...xdg,
            PATH: `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`, HOME: home, TMPDIR: home,
            SHELL: "/bin/bash", LANG: "C.UTF-8", TERM: "dumb", NO_COLOR: "1",
            HTTP_PROXY: blocked.origin, HTTPS_PROXY: blocked.origin, ALL_PROXY: blocked.origin, NO_PROXY: local,
            http_proxy: blocked.origin, https_proxy: blocked.origin, all_proxy: blocked.origin, no_proxy: local,
          };
          const args = client === "claude" ? [
            "--bare", "-p", "--model", model, "--tools", "Bash", "--permission-mode", "dontAsk",
            "--settings", claudeSettings, "--strict-mcp-config", "--mcp-config", mcpConfig,
            "--allowedTools", `Bash(${LOG_COMMAND})`, ...MCP_TOOLS.map((tool) => `mcp__${MCP_NAME}__${tool}`),
            ...(resume ? ["--resume", current!] : []),
            "--max-turns", "12", "--output-format", "stream-json", "--verbose", "--", prompt,
          ] : [
            "run", "--standalone", "--format", "json", "--model", cliModel,
            ...(resume ? ["--session", current!] : []), "--", prompt,
          ];
          if (client === "claude") Object.assign(env, {
            CLAUDE_CONFIG_DIR: join(home, "claude"), ANTHROPIC_BASE_URL: base, ANTHROPIC_API_KEY: key,
            ANTHROPIC_MODEL: model, ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
            CLAUDE_CODE_FORCE_SESSION_PERSISTENCE: "1", ENABLE_TOOL_SEARCH: "false",
            CLAUDE_CODE_MAX_RETRIES: "0", CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
            CLAUDE_CODE_ATTRIBUTION_HEADER: "0", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_DISABLE_FEATURE_FLAGS: "1",
            CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1", DISABLE_TELEMETRY: "1",
            DISABLE_ERROR_REPORTING: "1", DISABLE_UPDATES: "1",
            // Keep the manual /compact command available while suppressing incidental auto-compaction.
            ...(autoCompactPercent === undefined ? { DISABLE_AUTO_COMPACT: "1" } : { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: String(autoCompactPercent) }),
          });
          else Object.assign(env, {
            OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_PROJECT_CONFIG: "1",
            OPENCODE_DISABLE_CLAUDE_CODE: "1",
          });
          const result = await launch(bin, args, dir, env);
          const observed = reportedSession(client, result.stdout);
          if (resume && observed !== null && observed !== current) throw new Error("The client reported a different session after resume.");
          if (!resume) current = observed;
          return { ...result, session: observed, deniedProxyRequests };
        } finally {
          await blocked.close();
        }
      } finally {
        running = false;
      }
    },
  };
}
