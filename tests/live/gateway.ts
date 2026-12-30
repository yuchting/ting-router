// A ting-router of its own for one case: the production server on a loopback port, with empty databases and one model.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { INITIAL_PASSWORD } from "../../server/admin-auth.ts";
import { ApiKeys } from "../../server/api-keys.ts";
import type { AttemptRecord, RequestRecord } from "../../server/inference/telemetry.ts";
import { Providers } from "../../server/providers.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { startTing } from "../support/ting.ts";
import type { Transport } from "./gate.ts";
import type { CaseSpec, Plan } from "./plan.ts";

/** The only model that the clients know. No client and no provider has one of this name. */
export const ALIAS = "live-smoke";

export interface Gateway {
  origin: string;
  /** The key of the clients. It is valid for this server only. */
  secret: string;
  /** What the server itself recorded about each request and each attempt. Without content. */
  requests: RequestRecord[];
  attempts: AttemptRecord[];
  stop(): Promise<void>;
}

/** The directory must exist and be empty. The caller removes it. */
export async function startGateway(plan: Plan, spec: CaseSpec, transport: Transport, directory: string, onAttempt: (record: AttemptRecord) => void = () => undefined): Promise<Gateway> {
  const requests: RequestRecord[] = [];
  const attempts: AttemptRecord[] = [];
  // Plain HTTP and loopback are allowed for the fixture alone. In a live run the server is as strict as in production.
  const privateUpstreams = new Set(transport.origin === null ? [] : [transport.origin]);
  const ting = await startTing({
    dataDir: directory,
    bootstrapped: false,
    privateUpstreams,
    limits: { headersTimeoutMs: 120_000, idleTimeoutMs: 90_000 },
    hooks: { request: (record) => void requests.push(record), attempt: (record) => (attempts.push(record), onAttempt(record)) },
  });
  try {
    // Before there is a credential in it, so that nobody else on this machine can become its admin.
    await ting.auth.bootstrap({ initialPassword: INITIAL_PASSWORD, newPassword: randomBytes(24).toString("base64url") });
    const { secret } = new ApiKeys(ting.db).create("live smoke");
    const providers = new Providers(ting.db, new SecretStore(ting.db, join(ting.dataDir, "provider.key")), privateUpstreams);
    const { id } = providers.create({ name: plan.vendor.label, format: spec.protocol, baseUrl: plan.vendor.contracts[spec.protocol].base, apiKey: transport.credential });
    providers.setModels(id, [{ upstreamModel: plan.model, alias: ALIAS }]);
    return { origin: ting.origin, secret, requests, attempts, stop: ting.stop };
  } catch (error) {
    await ting.stop();
    throw error;
  }
}
