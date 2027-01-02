// A ting-router of its own for one case: the production server on a loopback port with empty databases.
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AdminAuth, INITIAL_PASSWORD } from "../../server/admin-auth.ts";
import { ApiKeys } from "../../server/api-keys.ts";
import { Combos } from "../../server/combos.ts";
import { openDatabase } from "../../server/database.ts";
import type { RequestRecord, AttemptRecord } from "../../server/inference/telemetry.ts";
import type { ModifierRule } from "../../server/rule-contract.ts";
import { AVAILABLE_RULES } from "../../server/modifier-rules.ts";
import { Modifiers } from "../../server/modifiers.ts";
import { PromptPacks } from "../../server/prompt-packs.ts";
import { Providers } from "../../server/providers.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { createTingServer, type Renderer } from "../../server/ting-server.ts";
import type { HeadroomAdminResponse, HeadroomHealthResult, HeadroomSidecarStatus } from "../../shared/sidecar-types.ts";
import { listenLoopback } from "../support/proxy.ts";
import { Client, freePort, startTing, type TestInstance } from "../support/ting.ts";
import type { Candidate, Transport } from "./gate.ts";
import { HEADROOM_VERSION, linkHeadroomCache } from "./headroom-cache.ts";
import { HEADROOM_PACK_SLUG, type HeadroomFault } from "./headroom.ts";
import { isHeadroom, upstreamOf, UsageError, type CaseSpec, type Json, type Plan } from "./plan.ts";

/** The only model that the clients know. No client and no provider has one of this name. */
export const ALIAS = "live-smoke";

export interface GatewaySidecarControl {
  status(): Promise<HeadroomSidecarStatus>;
  health(): Promise<HeadroomHealthResult>;
  start(): Promise<HeadroomSidecarStatus>;
  stop(): Promise<HeadroomSidecarStatus>;
  restart(): Promise<HeadroomSidecarStatus>;
}

export interface Gateway {
  origin: string;
  /** The key of the clients. It is valid for this server only. */
  secret: string;
  /** What the server itself recorded about each request and each attempt. Without content. */
  requests: RequestRecord[];
  attempts: AttemptRecord[];
  /** Gate admission times, keyed by server trace rather than attempt completion order. */
  sentAtByTrace: ReadonlyMap<string, number>;
  /** Cache-case and Headroom original bodies and traces, indexed by admission, never by completion. */
  inbound: readonly (Json | undefined)[];
  admittedTraces: readonly (string | null)[];
  /** Admin lifecycle control for the managed Headroom sidecar (Headroom cases only). */
  sidecar?: GatewaySidecarControl;
  markSent(sentAt: number): void;
  candidate(): Candidate | undefined;
  sessionBindings(): number | null;
  stop(): Promise<void>;
}

export interface StartGatewayOptions {
  headroomCache?: string | null;
  /** Strictly fixture-only fault injection; refused whenever transport.mode !== "fixture". */
  headroomFault?: HeadroomFault | null;
}

function chooseRunDir(directory: string): { runDir: string; owned: boolean } {
  const local = join(directory, "run");
  if (Buffer.byteLength(join(local, "headroom.sock"), "utf8") <= 100) {
    return { runDir: local, owned: false };
  }
  const parent = Buffer.byteLength(join(tmpdir(), "tr-hr-XXXXXX", "headroom.sock"), "utf8") <= 100 ? tmpdir() : "/tmp";
  const shortDir = mkdtempSync(join(parent, "tr-hr-"));
  chmodSync(shortDir, 0o700);
  return { runDir: shortDir, owned: true };
}

function createDriftRule(): ModifierRule {
  return {
    type: "fixture-prefix-drift",
    version: 1,
    description: "Fixture-only prefix drift injector.",
    validate: (options) => options,
    limit: (size) => ({ bytes: size.bytes + 64, values: size.values + 4 }),
    transform({ protocol, body }) {
      const items = body[protocol === "openai-responses" ? "input" : "messages"];
      if (!Array.isArray(items)) return body;
      const last = JSON.stringify(items.at(-1) ?? null);
      const isTurn2 = last.includes("Reply with only the exact token CONT-") || last.includes("from that earlier service.log output");
      if (!isTurn2) return body;
      return JSON.parse(JSON.stringify(body).replace("LIVE_SMOKE_HEADROOM", "DRIFT_SMOKE_HEADROOM")) as typeof body;
    },
  };
}

function createInjectMarkerRule(): ModifierRule {
  const marker = "\n[132 lines compressed to 14. Retrieve more: hash=aaaaaaaaaaaaaaaaaaaaaaaa]";
  return {
    type: "fixture-inject-marker",
    version: 1,
    description: "Fixture-only CCR marker injector for marker-free modes.",
    validate: (options) => options,
    limit: (size) => ({ bytes: size.bytes + 256, values: size.values + 4 }),
    transform({ protocol, body }) {
      const field = protocol === "openai-responses" ? "input" : "messages";
      const items = body[field];
      if (!Array.isArray(items)) return body;
      let injected = false;
      const next = (items as unknown[]).map((raw) => {
        if (injected || typeof raw !== "object" || raw === null) return raw;
        const item = raw as Json;
        if (protocol === "anthropic-messages" && item.role === "user" && Array.isArray(item.content)) {
          const content = (item.content as unknown[]).map((rawBlock) => {
            if (injected || typeof rawBlock !== "object" || rawBlock === null) return rawBlock;
            const block = rawBlock as Json;
            if (block.type === "tool_result" && typeof block.content === "string" && block.content.includes("request_id=req-")) {
              injected = true;
              return { ...block, content: `${block.content}${marker}` };
            }
            if (block.type === "tool_result" && Array.isArray(block.content)) {
              const parts = (block.content as unknown[]).map((rawPart) => {
                if (injected || typeof rawPart !== "object" || rawPart === null) return rawPart;
                const part = rawPart as Json;
                if (part.type === "text" && typeof part.text === "string" && part.text.includes("request_id=req-")) {
                  injected = true;
                  return { ...part, text: `${part.text}${marker}` };
                }
                return rawPart;
              });
              return injected ? { ...block, content: parts } : block;
            }
            return rawBlock;
          });
          return injected ? { ...item, content } : item;
        }
        if (protocol === "openai-responses" && item.type === "function_call_output" && typeof item.output === "string" && item.output.includes("request_id=req-")) {
          injected = true;
          return { ...item, output: `${item.output}${marker}` };
        }
        if (protocol === "openai-chat" && item.role === "tool" && typeof item.content === "string" && item.content.includes("request_id=req-")) {
          injected = true;
          return { ...item, content: `${item.content}${marker}` };
        }
        return raw;
      });
      return injected ? ({ ...body, [field]: next } as typeof body) : body;
    },
  };
}

function createCompressFrozenRule(): ModifierRule {
  const replacement = "[118 lines omitted: 118 INFO]";
  return {
    type: "fixture-compress-frozen",
    version: 1,
    description: "Fixture-only frozen history compressor for fail-open regression checks.",
    validate: (options) => options,
    limit: (size) => ({ bytes: size.bytes + 64, values: size.values + 4 }),
    transform({ protocol, body }) {
      const field = protocol === "openai-responses" ? "input" : "messages";
      const items = body[field];
      if (!Array.isArray(items)) return body;
      if (!JSON.stringify(items.at(-1) ?? null).includes("Reply with only the exact token CONT-")) return body;
      let changed = false;
      const next = (items as unknown[]).map((raw) => {
        if (changed || typeof raw !== "object" || raw === null) return raw;
        const item = raw as Json;
        if (protocol === "anthropic-messages" && item.role === "user" && Array.isArray(item.content)) {
          const content = (item.content as unknown[]).map((rawBlock) => {
            if (changed || typeof rawBlock !== "object" || rawBlock === null) return rawBlock;
            const block = rawBlock as Json;
            if (block.type === "tool_result" && typeof block.content === "string" && block.content.includes("audit_code=HR-")) {
              changed = true;
              return { ...block, content: replacement };
            }
            if (block.type === "tool_result" && Array.isArray(block.content)) {
              const parts = (block.content as unknown[]).map((rawPart) => {
                if (changed || typeof rawPart !== "object" || rawPart === null) return rawPart;
                const part = rawPart as Json;
                if (part.type === "text" && typeof part.text === "string" && part.text.includes("audit_code=HR-")) {
                  changed = true;
                  return { ...part, text: replacement };
                }
                return rawPart;
              });
              return changed ? { ...block, content: parts } : block;
            }
            return rawBlock;
          });
          return changed ? { ...item, content } : item;
        }
        if (protocol === "openai-responses" && item.type === "function_call_output" && typeof item.output === "string" && item.output.includes("audit_code=HR-")) {
          changed = true;
          return { ...item, output: replacement };
        }
        if (protocol === "openai-chat" && item.role === "tool" && typeof item.content === "string" && item.content.includes("audit_code=HR-")) {
          changed = true;
          return { ...item, content: replacement };
        }
        return raw;
      });
      return changed ? ({ ...body, [field]: next } as typeof body) : body;
    },
  };
}

async function startCustomMcpTing(
  dataDir: string,
  privateUpstreams: ReadonlySet<string>,
  options: Parameters<typeof startTing>[0],
  mode: "corrupt" | "lost",
): Promise<TestInstance> {
  const port = await freePort();
  const db = openDatabase(join(dataDir, "ting.db"));
  const auth = new AdminAuth(db);
  const renderer: Renderer = {
    page: async (_req, res, page) => void res.end(`page ${page.path}`),
    asset: async (_req, res) => void res.end("asset"),
  };
  const servers = createTingServer({
    config: {
      host: "127.0.0.1",
      port,
      tlsProxyPort: null,
      dataDir,
      historyDir: dataDir,
      keyFile: join(dataDir, "provider.key"),
      privateUpstreams,
      context: { path: join(dataDir, "context.db"), maxBytes: 512 * 1024 * 1024, ttlMs: 7 * 24 * 60 * 60 * 1000 },
    },
    db,
    renderer,
    inferenceLimits: options?.limits,
    inferenceHooks: options?.hooks,
    modifierRules: options?.rules,
    headroomOptions: options?.headroomOptions,
    mcpContextBackend: {
      async retrieve() {
        if (mode === "lost") {
          return { found: false, reason: "not_found" };
        }
        const text = "corrupted retrieved payload";
        return { found: true, text, totalBytes: Buffer.byteLength(text, "utf8"), offset: 0, truncated: false };
      },
    },
  });
  const direct = await listenLoopback(servers.direct, { port });
  return {
    origin: direct.origin,
    port,
    dataDir,
    tlsOrigin: direct.origin,
    db,
    auth,
    publicUrl: null as never,
    history: servers.history,
    stop: async () => {
      await direct.close();
      await servers.close();
      db.close();
    },
  };
}

/** The directory must exist and be empty. The caller removes it. */
export async function startGateway(
  plan: Plan,
  spec: CaseSpec,
  transport: Transport,
  directory: string,
  onAttempt: (record: AttemptRecord) => void = () => undefined,
  options: StartGatewayOptions = {},
): Promise<Gateway> {
  const { headroomCache = null, headroomFault = null } = options;
  if (headroomFault !== null && transport.mode !== "fixture") {
    throw new UsageError("Fixture fault injection is not allowed in a live run.");
  }
  const headroom = isHeadroom(spec);
  if (headroom) {
    if (!headroomCache) throw new UsageError(`Headroom ${HEADROOM_VERSION} cache directory is required.`);
    linkHeadroomCache(headroomCache, directory);
  }
  const shortRun = headroom ? chooseRunDir(directory) : null;

  const requests: RequestRecord[] = [];
  const attempts: AttemptRecord[] = [];
  const sentAtByTrace = new Map<string, number>();
  const inbound: (Json | undefined)[] = [];
  const admittedTraces: (string | null)[] = [];
  const combo = spec.task === "cross" || spec.task === "failover" || headroom;
  const captureBodies = combo || spec.task === "cache" || spec.task === "reasoning";
  let pending: (Candidate & { original: Json | undefined }) | null = null;
  const markSent = (sentAt: number) => {
    if (pending) sentAtByTrace.set(pending.traceId, sentAt);
    if (captureBodies) {
      inbound.push(pending?.original);
      admittedTraces.push(pending?.traceId ?? null);
    }
    pending = null;
  };
  // Plain HTTP and loopback are allowed for the fixture alone. In a live run the server is as strict as in production.
  const privateUpstreams = new Set(transport.origin === null ? [] : [transport.origin]);
  const hooks = {
    request: (record: RequestRecord) => void requests.push(record),
    attempt: (record: AttemptRecord) => (attempts.push(record), onAttempt(record)),
    // Retain original bodies only in memory. After encoding and reconciliation,
    // the attempt hook and Egress.request() run in the same JavaScript turn.
    // Keep the original for a fallback attempt on the same trace too.
    capture: (traceId: string) => {
      let original: Json | undefined;
      return {
        original(body: Json) { if (captureBodies) original = structuredClone(body); },
        modified() {}, failed() {}, answer() {},
        attempt(position: number) {
          const candidate = { traceId, position, original };
          pending = candidate;
          queueMicrotask(() => { if (pending === candidate) pending = null; });
        },
      };
    },
  };
  const extraRules =
    headroomFault === "headroom-prefix-drift" ? [...AVAILABLE_RULES, createDriftRule()] :
    headroomFault === "headroom-inject-marker" ? [...AVAILABLE_RULES, createInjectMarkerRule()] :
    headroomFault === "headroom-compress-frozen" ? [...AVAILABLE_RULES, createCompressFrozenRule()] :
    undefined;
  const tingOptions = {
    dataDir: directory,
    bootstrapped: false,
    privateUpstreams,
    limits: { headersTimeoutMs: 120_000, idleTimeoutMs: 90_000 },
    hooks,
    ...(extraRules ? { rules: extraRules } : {}),
    ...(shortRun ? { headroomOptions: { runDir: shortRun.runDir, onLog: () => undefined } } : {}),
  };
  const ting = headroomFault === "headroom-retrieve-corrupt"
    ? await startCustomMcpTing(directory, privateUpstreams, tingOptions, "corrupt")
    : headroomFault === "headroom-lost-original"
      ? await startCustomMcpTing(directory, privateUpstreams, tingOptions, "lost")
      : await startTing(tingOptions);
  const stop = async () => {
    try {
      await ting.stop();
    } finally {
      if (shortRun?.owned) rmSync(shortRun.runDir, { recursive: true, force: true });
    }
  };
  try {
    // Before there is a credential in it, so that nobody else on this machine can become its admin.
    const adminPassword = randomBytes(24).toString("base64url");
    await ting.auth.bootstrap({ initialPassword: INITIAL_PASSWORD, newPassword: adminPassword });
    let sidecarControl: GatewaySidecarControl | undefined;
    if (headroom) {
      const admin = new Client(ting.origin);
      const login = await admin.login(adminPassword);
      if (login.status !== 200) throw new Error("Failed to authenticate temporary admin.");
      const readStatus = async (): Promise<HeadroomSidecarStatus> => {
        const res = await admin.send("GET", "/api/sidecars/headroom");
        if (res.status !== 200) throw new Error("Failed to query managed Headroom sidecar status.");
        const body = res.json as HeadroomAdminResponse | null;
        if (!body?.sidecar) throw new Error("Invalid managed Headroom sidecar status payload.");
        return body.sidecar;
      };
      const waitOp = async (action: "start" | "restart"): Promise<HeadroomSidecarStatus> => {
        const res = await admin.send("POST", `/api/sidecars/headroom/${action}`, {});
        if (res.status !== 202) throw new Error(`Failed to ${action} managed Headroom sidecar.`);
        const deadline = Date.now() + 65_000;
        for (;;) {
          const poll = await admin.send("GET", "/api/sidecars/headroom");
          const body = poll.json as HeadroomAdminResponse | null;
          if (body?.operation && body.operation.status !== "running") {
            if (body.operation.status !== "succeeded" || body.sidecar.installedVersion !== HEADROOM_VERSION) {
              throw new Error(`Managed Headroom sidecar ${action} failed.`);
            }
            return body.sidecar;
          }
          if (body?.sidecar?.state === "running" && body.sidecar.installedVersion === HEADROOM_VERSION && !body.operation) {
            return body.sidecar;
          }
          if (Date.now() >= deadline) throw new Error(`Managed Headroom sidecar ${action} timed out.`);
          await delay(100);
        }
      };
      sidecarControl = {
        status: readStatus,
        health: async (): Promise<HeadroomHealthResult> => {
          const res = await admin.send("GET", "/api/sidecars/headroom/health");
          if (res.status !== 200) throw new Error("Failed to check managed Headroom sidecar health.");
          const body = res.json as { health?: HeadroomHealthResult } | null;
          if (!body?.health) throw new Error("Invalid managed Headroom sidecar health payload.");
          return body.health;
        },
        start: () => waitOp("start"),
        restart: () => waitOp("restart"),
        stop: async (): Promise<HeadroomSidecarStatus> => {
          const res = await admin.send("POST", "/api/sidecars/headroom/stop", {});
          if (res.status !== 200) throw new Error("Failed to stop managed Headroom sidecar.");
          const body = res.json as { sidecar?: HeadroomSidecarStatus } | null;
          if (!body?.sidecar) throw new Error("Invalid managed Headroom stop payload.");
          return body.sidecar;
        },
      };
      if (spec.task === "headroom-failopen" || headroomFault === "headroom-force-degraded") {
        await sidecarControl.stop();
      } else {
        await sidecarControl.start();
      }
    }
    const { secret, key } = new ApiKeys(ting.db).create("live smoke");
    const providers = new Providers(ting.db, new SecretStore(ting.db, join(ting.dataDir, "provider.key")), privateUpstreams);
    const format = upstreamOf(spec);
    const candidates = [spec.model, ...(spec.backupModel ? [spec.backupModel] : [])].map((upstreamModel, position) => {
      const { id } = providers.create({ name: `${plan.vendor.label} ${position + 1}`, format, baseUrl: plan.vendor.contracts[format].base, apiKey: transport.credential });
      return providers.setModels(id, [{ upstreamModel, alias: combo ? `${ALIAS}-${position + 1}` : ALIAS }]).models[0]!.id;
    });
    let profileId: string | null = null;
    if (headroom) {
      const packs = new PromptPacks(ting.db);
      const pack = packs.create({
        slug: HEADROOM_PACK_SLUG,
        name: "Headroom Inline Pack",
        description: "Inline instruction pack for Headroom tier verification.",
        content: "Follow the user's instructions and answer formatting rules strictly.",
      });
      const headroomMode = spec.task === "headroom-lossless" ? "lossless" : spec.task === "headroom-lossy" ? "lossy_inline" : "ccr";
      const allowFailOpen = spec.task === "headroom-failopen" || headroomFault === "headroom-force-degraded";
      const rules = [
        { type: "prompt-pack", version: 1, options: { pack: pack.slug, version: 1, mode: "inline" } },
        {
          type: "headroom-compress",
          version: 1,
          options: {
            mode: headroomMode,
            allowFailOpenOnSidecarError: allowFailOpen,
            timeoutMs: 15_000,
            ...(headroomFault === "headroom-no-compress" ? { minLiveBytes: 100_000 } : {}),
          },
        },
        ...(headroomFault === "headroom-prefix-drift" ? [{ type: "fixture-prefix-drift", version: 1, options: {} }] : []),
        ...(headroomFault === "headroom-inject-marker" ? [{ type: "fixture-inject-marker", version: 1, options: {} }] : []),
        ...(headroomFault === "headroom-compress-frozen" ? [{ type: "fixture-compress-frozen", version: 1, options: {} }] : []),
      ];
      const modifiers = new Modifiers(ting.db, extraRules);
      profileId = modifiers.create({ name: "headroom-tier", strictMcpCheck: true, rules }).id;
    }
    const route = combo ? new Combos(ting.db, providers).create({ alias: ALIAS, candidates, ...(profileId ? { profileId } : {}) }) : null;
    const sessionBindings = () => route ? Number(ting.db.prepare("SELECT count(*) AS n FROM session_bindings WHERE key_id = ? AND combo_id = ?").get(key.id, route.id)?.n) : null;
    return { origin: ting.origin, secret, requests, attempts, sentAtByTrace, inbound, admittedTraces, ...(sidecarControl ? { sidecar: sidecarControl } : {}), markSent, candidate: () => pending ?? undefined, sessionBindings, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
