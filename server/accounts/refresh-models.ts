import type { Services } from "../admin-api.ts";
import { AppError } from "../errors.ts";
import { discoverModels } from "../provider-probe.ts";
import type { RefreshResult } from "../../shared/account-types.ts";
import { PROVIDER_LIMITS } from "../../shared/provider-types.ts";
import { createOAuthLogger } from "./oauth-log.ts";

const BUILT_IN = "No list of the vendor could be read for this kind of account, so these are the built-in names of this release. Whether the account can use each of them is not confirmed.";

/**
 * Asks the vendor of an account for its models, once and only when an admin
 * wants it, and stores new ones. Whatever the answer is, nothing that exists is
 * renamed, moved, enabled or removed. recheck() repeats the session check. It
 * runs in the transaction that stores the models, or before an answer without any.
 */
export async function refreshModels({ accounts, egress, oauthLog }: Pick<Services, "accounts" | "egress" | "oauthLog">, id: string, canceled: AbortSignal, recheck: () => void): Promise<RefreshResult> {
  const log = oauthLog ?? createOAuthLogger();
  const vendor = accounts.get(id).vendor;
  const { target, providerId } = await accounts.discoveryTarget(id);
  log.info("models.refresh_start", { accountId: id, vendor, route: target.route ?? undefined });
  const { outcome, models, message, builtIn = false } = await discoverModels(egress, target, canceled);
  if (models.length === 0) {
    recheck();
    log.warn("models.refresh_done", { accountId: id, vendor, route: target.route ?? undefined, outcome, found: 0, added: 0, omitted: 0, unserved: 0, builtIn });
    return { outcome, builtIn, found: 0, added: 0, unserved: 0, message: message ?? "The vendor listed no models.", provider: null };
  }
  const { provider, added, omitted, unserved } = accounts.addModels(id, target.account?.version, providerId, models, () => {
    recheck();
    // Also an answer that was cut off because the admin left.
    if (canceled.aborted) throw new AppError(409, "refresh_canceled", "The refresh was canceled. No models were added.");
  });
  const finalOutcome = omitted > 0 ? "partial" : outcome;
  const logFields = { accountId: id, vendor, route: target.route ?? undefined, outcome: finalOutcome, found: models.length, added, omitted, unserved, builtIn };
  if (finalOutcome === "failed") log.warn("models.refresh_done", logFields);
  else log.info("models.refresh_done", logFields);
  const notes = [
    message,
    builtIn ? BUILT_IN : null,
    omitted > 0 ? `${omitted} were not added, because a provider has a limit of ${PROVIDER_LIMITS.models} models.` : null,
    unserved > 0 ? `${unserved} of the models found are stored, but not served: a provider of this account that has them is disabled. Combos skip them until you enable it.` : null,
  ].filter((note) => note !== null);
  return { outcome: finalOutcome, builtIn, found: models.length, added, unserved, message: notes.length > 0 ? notes.join(" ") : null, provider };
}
