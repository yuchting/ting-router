import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { SecretStore } from "../../server/secret-store.ts";

/** Values that must never leave the server. */
export const STALE_TOKENS = ["synthetic-stale-access", "synthetic-stale-refresh"];
export const STALE = { fresh: "11111111-1111-4111-8111-111111111111", ended: "22222222-2222-4222-8222-222222222222" };

/**
 * What a database can contain after a development version or a test had an
 * adapter: signed-in accounts, their providers with public models, Combos, and
 * a registered application. All of it is valid, and none of it may be used.
 */
export function addStaleAccounts(db: DatabaseSync, dataDir: string): void {
  const secrets = new SecretStore(db, join(dataDir, "provider.key"));
  const far = Date.now() + 365 * 24 * 3_600_000;
  const [accessToken, refreshToken] = STALE_TOKENS;
  const seal = (id: string, vendor: string, issuer: string) =>
    secrets.seal(JSON.stringify({ accessToken, refreshToken, scopes: ["offline_access", "resource.invoke", "chatgpt.tokens.use.direct", "use"], expiresAt: far }), `account|${id}|${vendor}|${issuer}`);
  const account = db.prepare("INSERT INTO accounts VALUES (?, ?, ?, 'oaiapp_stale', NULL, ?, 'stale@example.com', 'active', NULL, ?, ?, ?, 1, 0, 1, 1, 1, NULL)");
  // One could be used at once, the other has ended and cannot be renewed.
  account.run(STALE.fresh, "chatgpt", "Stale plan", "s1", seal(STALE.fresh, "chatgpt", "https://auth.openai.com"), 1, far);
  account.run(STALE.ended, "synthetic", "Stale other", "s2", seal(STALE.ended, "synthetic", "https://vendor.example"), 0, 1);
  for (const [name, id, model] of [["plan", STALE.fresh, "stale-plan"], ["other", STALE.ended, "stale-other"]] as const) {
    db.prepare("INSERT INTO providers (id, name, enabled, format, base_url, secret, headers, created_at, updated_at) VALUES (?, ?, 1, 'openai-responses', 'https://api.openai.com/v1', NULL, NULL, 1, 1)").run(`p-${name}`, `Stale ${name}`);
    db.prepare("INSERT INTO provider_accounts VALUES (?, ?)").run(`p-${name}`, id);
    db.prepare("INSERT INTO provider_models (id, alias, provider_id, upstream_model, created_at) VALUES (?, ?, ?, 'real-model', 1)").run(`${id.slice(0, -1)}9`, model, `p-${name}`);
  }
  const combo = "33333333-3333-4333-8333-333333333333";
  db.prepare("INSERT INTO combos (id, alias, enabled, profile_id, created_at, updated_at) VALUES (?, 'stale-combo', 1, NULL, 1, 1)").run(combo);
  for (const [position, id] of [STALE.fresh, STALE.ended].entries()) db.prepare("INSERT INTO combo_candidates (combo_id, position, model_id) VALUES (?, ?, ?)").run(combo, position, `${id.slice(0, -1)}9`);
  db.prepare("INSERT INTO vendor_apps VALUES ('synthetic', 'stale-client', ?, 'https://example.com/ting/oauth-callback', 1)").run(secrets.seal("synthetic-stale-secret", "vendor-app|synthetic|stale-client|https://vendor.example"));
}
