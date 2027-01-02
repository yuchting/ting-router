import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { AdminAuth, INITIAL_PASSWORD } from "../../server/admin-auth.ts";
import { ApiKeys } from "../../server/api-keys.ts";
import { Combos } from "../../server/combos.ts";
import { openDatabase } from "../../server/database.ts";
import { findSession } from "../../server/inference/downstream-session.ts";
import { isObject, type JsonObject } from "../../server/inference/json.ts";
import type { AttemptRecord, RequestRecord } from "../../server/inference/telemetry.ts";
import { Modifiers } from "../../server/modifiers.ts";
import { Providers } from "../../server/providers.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { createTingServer, type Renderer } from "../../server/ting-server.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import type { HeadroomAdminResponse } from "../../shared/sidecar-types.ts";
import { listenLoopback } from "../support/proxy.ts";
import { Client, freePort, PASSWORD } from "../support/ting.ts";
import { gateProtocol } from "./phase2-headroom-upstream.ts";

export interface Inbound {
  step: string;
  path: string;
  method: string;
  status: number | null;
  noRetry: boolean;
  body: JsonObject | null;
  mcp: JsonObject | null;
  sessionFields: string[];
  telemetry?: RequestRecord;
}

function object(text: string): JsonObject | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function startGateRouter(dataDir: string, upstream: string, renderer: Renderer) {
  const port = await freePort();
  const db = openDatabase(join(dataDir, "ting.db"));
  await new AdminAuth(db).bootstrap({ initialPassword: INITIAL_PASSWORD, newPassword: PASSWORD });
  const seen: Inbound[] = [];
  const attempts: AttemptRecord[] = [];
  const requestContext = new AsyncLocalStorage<Inbound>();
  const privateUpstreams = new Set([upstream]);
  const keyFile = join(dataDir, "provider.key");
  const providers = new Providers(db, new SecretStore(db, keyFile), privateUpstreams);
  const combos = new Combos(db, providers);
  const modifiers = new Modifiers(db);
  let step: string | null = null;
  let inFlightInference = 0;
  let maxInFlightInference = 0;
  const servers = createTingServer({
    config: { host: "127.0.0.1", port, tlsProxyPort: null, dataDir, historyDir: dataDir, keyFile, privateUpstreams,
      context: { path: join(dataDir, "context.db"), maxBytes: 512 * 1024 * 1024, ttlMs: 604_800_000 } },
    db, renderer,
    inferenceHooks: {
      request(record) {
        const inbound = requestContext.getStore();
        if (inbound) inbound.telemetry = record;
      },
      attempt: (record) => void attempts.push(record),
    },
  });
  // Observe the real node:http listener without changing incoming bytes or adding session headers.
  const [listen] = servers.direct.listeners("request") as ((req: IncomingMessage, res: ServerResponse) => void)[];
  assert.ok(listen);
  servers.direct.removeListener("request", listen);
  servers.direct.on("request", (req, res) => {
    if (step === null) return listen(req, res);
    const entry: Inbound = {
      step, path: new URL(req.url ?? "/", "http://127.0.0.1").pathname, method: req.method ?? "?",
      status: null, noRetry: false, body: null, mcp: null, sessionFields: [],
    };
    seen.push(entry);
    const input: Buffer[] = [];
    req.on("data", (chunk: Buffer) => input.push(chunk));
    req.on("end", () => {
      entry.body = object(Buffer.concat(input).toString("utf8"));
      const protocol = gateProtocol(entry.path);
      if (!protocol || !entry.body) return;
      // Assess each recognized field separately without retaining any identifier.
      if (findSession([], protocol, entry.body)) entry.sessionFields.push("metadata.user_id");
      for (const header of ["X-Claude-Code-Session-Id", "X-Session-Affinity", "Session-Id", "session_id", "X-Ting-Session-Id"]) {
        const selected = req.rawHeaders.flatMap((value, i) => i % 2 === 0 && value.toLowerCase() === header.toLowerCase() ? [value, req.rawHeaders[i + 1]!] : []);
        try {
          if (findSession(selected, protocol, {})) entry.sessionFields.push(header);
        } catch {
          // The unmodified request is still judged by the router.
        }
      }
    });
    res.on("finish", () => { entry.status = res.statusCode; entry.noRetry = res.getHeader("x-should-retry") === "false"; });
    if (req.method === "POST" && gateProtocol(entry.path) !== null) {
      inFlightInference += 1;
      if (inFlightInference > maxInFlightInference) maxInFlightInference = inFlightInference;
      let decremented = false;
      const done = () => {
        if (decremented) return;
        decremented = true;
        inFlightInference -= 1;
      };
      res.once("finish", done);
      res.once("close", done);
    }
    if (entry.path === "/mcp") {
      const end = res.end;
      res.end = function (this: ServerResponse, chunk: unknown, ...args: unknown[]) {
        if (typeof chunk === "string" || Buffer.isBuffer(chunk)) {
          const raw = chunk.toString();
          entry.mcp = object(raw) ?? object(raw.match(/^data: (.+)$/m)?.[1] ?? "");
        }
        return Reflect.apply(end, this, [chunk, ...args]) as ServerResponse;
      } as typeof res.end;
    }
    return requestContext.run(entry, () => listen(req, res));
  });
  const direct = await listenLoopback(servers.direct, { port });
  const close = async () => {
    await direct.close();
    await servers.close();
    db.close();
  };
  const admin = new Client(direct.origin);
  try {
    await servers.history.ready;
    assert.equal((await admin.login()).status, 200, "admin login");
    const page = await fetch(`${direct.origin}/login`, { signal: AbortSignal.timeout(10_000) });
    assert.ok(page.ok && page.headers.get("content-type")?.startsWith("text/html"), "production renderer login");
    await page.arrayBuffer();
  } catch (error) {
    await close();
    throw error;
  }
  return {
    base: direct.origin, seen, attempts, close,
    step: (label: string | null) => { step = label; },
    resetConcurrency: () => { maxInFlightInference = inFlightInference; },
    maxConcurrency: () => maxInFlightInference,
    hasProviderKey: () => existsSync(keyFile),
    /** Without an apiKey no key file is created, as with a local upstream that needs none. */
    profile(alias: string, format: Protocol, mode: "ccr" | "lossy_inline", allowFailOpenOnSidecarError: boolean, apiKey: string | null) {
      const suffix = format === "anthropic-messages" ? "" : "/v1";
      const provider = providers.create({ name: alias, format, baseUrl: `${upstream}${suffix}`, ...(apiKey === null ? {} : { apiKey }) });
      providers.setModels(provider.id, [{ upstreamModel: alias, alias: `upstream-${alias}` }]);
      const selected = combos.selectable().find((model) => model.alias === `upstream-${alias}`);
      assert.ok(selected, "synthetic upstream model");
      const profile = modifiers.create({ name: alias, rules: [
        { type: "prompt-pack", version: 1, options: { pack: "ponytail", version: 1, mode: "inline" } },
        { type: "prompt-pack", version: 1, options: { pack: "caveman", version: 1, mode: "recallable" } },
        { type: "headroom-compress", version: 1, options: { mode, allowFailOpenOnSidecarError, timeoutMs: 15_000 } },
      ] });
      combos.create({ alias, candidates: [selected.id], profileId: profile.id });
      return new ApiKeys(db).create(`key-${alias}`).secret;
    },
    async sidecar(action: "start" | "stop" | "restart") {
      const post = await admin.send("POST", `/api/sidecars/headroom/${action}`, {});
      assert.equal(post.status, action === "stop" ? 200 : 202, `managed Headroom ${action} accepted`);
      const deadline = Date.now() + 65_000;
      while (Date.now() < deadline) {
        const res = await admin.send("GET", "/api/sidecars/headroom");
        assert.equal(res.status, 200, "Headroom admin status");
        const result = res.json as HeadroomAdminResponse;
        if (result.operation && result.operation.status !== "running") {
          assert.equal(result.operation.status, "succeeded", `managed Headroom ${action}`);
          assert.equal(result.sidecar.installedVersion, "0.47.0");
          return result.sidecar;
        }
        await delay(100);
      }
      assert.fail(`managed Headroom ${action} timeout`);
    },
    async accounting() {
      await servers.history.status();
      const history = new DatabaseSync(join(dataDir, "history.db"), { readOnly: true });
      try {
        return history.prepare(`SELECT r.trace_id, r.protocol, a.position, a.contacted, a.input, a.output, a.reported_model
          FROM attempts a JOIN requests r ON r.id = a.request_id ORDER BY r.id, a.position`).all();
      } finally {
        history.close();
      }
    },
    contextCounts(): Record<string, number> {
      const path = join(dataDir, "context.db");
      if (!existsSync(path)) return {};
      const context = new DatabaseSync(path, { readOnly: true });
      try {
        const tables = context.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
        return Object.fromEntries(tables.map(({ name }) => {
          const table = String(name).replaceAll('"', '""');
          return [name, Number(context.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get()?.n)];
        }));
      } finally {
        context.close();
      }
    },
  };
}

export type GateRouter = Awaited<ReturnType<typeof startGateRouter>>;
