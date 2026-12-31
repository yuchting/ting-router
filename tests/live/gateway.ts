// A ting-router of its own for one case: the production server on a loopback port with empty databases.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { INITIAL_PASSWORD } from "../../server/admin-auth.ts";
import { ApiKeys } from "../../server/api-keys.ts";
import { Combos } from "../../server/combos.ts";
import type { AttemptRecord, RequestRecord } from "../../server/inference/telemetry.ts";
import { Providers } from "../../server/providers.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { startTing } from "../support/ting.ts";
import type { Candidate, Transport } from "./gate.ts";
import { upstreamOf, type CaseSpec, type Json, type Plan } from "./plan.ts";

/** The only model that the clients know. No client and no provider has one of this name. */
export const ALIAS = "live-smoke";

export interface Gateway {
  origin: string;
  /** The key of the clients. It is valid for this server only. */
  secret: string;
  /** What the server itself recorded about each request and each attempt. Without content. */
  requests: RequestRecord[];
  attempts: AttemptRecord[];
  /** Gate admission times, keyed by server trace rather than attempt completion order. */
  sentAtByTrace: ReadonlyMap<string, number>;
  /** Cache-case original bodies and traces, indexed by admission, never by completion. */
  inbound: readonly (Json | undefined)[];
  admittedTraces: readonly (string | null)[];
  markSent(sentAt: number): void;
  candidate(): Candidate | undefined;
  sessionBindings(): number | null;
  stop(): Promise<void>;
}

/** The directory must exist and be empty. The caller removes it. */
export async function startGateway(plan: Plan, spec: CaseSpec, transport: Transport, directory: string, onAttempt: (record: AttemptRecord) => void = () => undefined): Promise<Gateway> {
  const requests: RequestRecord[] = [];
  const attempts: AttemptRecord[] = [];
  const sentAtByTrace = new Map<string, number>();
  const inbound: (Json | undefined)[] = [];
  const admittedTraces: (string | null)[] = [];
  const combo = spec.task === "cross" || spec.task === "failover";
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
  const ting = await startTing({
    dataDir: directory,
    bootstrapped: false,
    privateUpstreams,
    limits: { headersTimeoutMs: 120_000, idleTimeoutMs: 90_000 },
    hooks: {
      request: (record) => void requests.push(record),
      attempt: (record) => (attempts.push(record), onAttempt(record)),
      // Retain original bodies only in memory. After encoding and reconciliation,
      // the attempt hook and Egress.request() run in the same JavaScript turn.
      // Keep the original for a fallback attempt on the same trace too.
      capture: (traceId) => {
        let original: Json | undefined;
        return {
          original(body) { if (captureBodies) original = structuredClone(body); },
          modified() {}, failed() {}, answer() {},
          attempt(position) {
            const candidate = { traceId, position, original };
            pending = candidate;
            queueMicrotask(() => { if (pending === candidate) pending = null; });
          },
        };
      },
    },
  });
  try {
    // Before there is a credential in it, so that nobody else on this machine can become its admin.
    await ting.auth.bootstrap({ initialPassword: INITIAL_PASSWORD, newPassword: randomBytes(24).toString("base64url") });
    const { secret, key } = new ApiKeys(ting.db).create("live smoke");
    const providers = new Providers(ting.db, new SecretStore(ting.db, join(ting.dataDir, "provider.key")), privateUpstreams);
    const format = upstreamOf(spec);
    const candidates = [spec.model, ...(spec.backupModel ? [spec.backupModel] : [])].map((upstreamModel, position) => {
      const { id } = providers.create({ name: `${plan.vendor.label} ${position + 1}`, format, baseUrl: plan.vendor.contracts[format].base, apiKey: transport.credential });
      return providers.setModels(id, [{ upstreamModel, alias: combo ? `${ALIAS}-${position + 1}` : ALIAS }]).models[0]!.id;
    });
    const route = combo ? new Combos(ting.db, providers).create({ alias: ALIAS, candidates }) : null;
    const sessionBindings = () => route ? Number(ting.db.prepare("SELECT count(*) AS n FROM session_bindings WHERE key_id = ? AND combo_id = ?").get(key.id, route.id)?.n) : null;
    return { origin: ting.origin, secret, requests, attempts, sentAtByTrace, inbound, admittedTraces, markSent, candidate: () => pending ?? undefined, sessionBindings, stop: ting.stop };
  } catch (error) {
    await ting.stop();
    throw error;
  }
}
