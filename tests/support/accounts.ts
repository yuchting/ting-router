import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { Accounts } from "../../server/accounts/accounts.ts";
import { OAuthClient } from "../../server/accounts/oauth-client.ts";
import { createOAuthLogger } from "../../server/accounts/oauth-log.ts";
import type { VendorAdapter } from "../../server/accounts/vendor.ts";
import { Egress } from "../../server/egress.ts";
import { Providers } from "../../server/providers.ts";
import { SecretStore } from "../../server/secret-store.ts";
import type { Account } from "../../shared/account-types.ts";
import { chatgptAt, type FakeVendor } from "./fake-vendor.ts";

/** Accounts on a database, as a server process has them, with a clock that tests can move. */
export function openAccounts(db: DatabaseSync, dataDir: string, vendor: FakeVendor, adapters: readonly VendorAdapter[] = [chatgptAt(vendor)], disconnectWaitMs?: number) {
  const allowed = new Set([vendor.origin]);
  const clock = { ahead: 0 };
  const secrets = new SecretStore(db, join(dataDir, "provider.key"));
  const egress = new Egress(db, secrets, allowed);
  const providers = new Providers(db, secrets, allowed, new Set(adapters.map(({ info }) => info.id)));
  const logger = createOAuthLogger({ sink: () => undefined });
  const oauth = new OAuthClient(egress, logger);
  const accounts = new Accounts(db, secrets, providers, oauth, new Map(adapters.map((adapter) => [adapter.info.id, adapter])), { logger, now: () => Date.now() + clock.ahead, ...(disconnectWaitMs === undefined ? {} : { disconnectWaitMs }) });
  return { accounts, clock, egress, providers, secrets };
}

/** Stores an account as if its sign-in had just finished. */
export function signedIn(accounts: Accounts, vendor: FakeVendor, { adapter = chatgptAt(vendor), label = "Mine", subject = "user-1" } = {}): Account {
  const [accessToken, refreshToken] = [`synthetic-access-first-${subject}`, `synthetic-refresh-first-${subject}`];
  vendor.access.add(accessToken);
  vendor.live.add(refreshToken);
  const tokens = { accessToken, refreshToken, expiresAt: Date.now() + 3_600_000, scopes: adapter.scope.split(" "), subject, identity: `${subject}@example.com` };
  return accounts.store(adapter, { accountId: null, label, clientId: adapter.client.kind === "issued" ? `oaiapp_${subject}` : "synthetic-client", redirect: "http://127.0.0.1:9175/oauth-callback" }, tokens, () => undefined).account;
}
