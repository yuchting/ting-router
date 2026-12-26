import type { Services } from "../admin-api.ts";
import { AppError } from "../errors.ts";
import { discoverModels } from "../provider-probe.ts";
import type { RefreshResult } from "../../shared/account-types.ts";
import { PROVIDER_LIMITS } from "../../shared/provider-types.ts";

const BUILT_IN = "No list of the vendor could be read for this kind of account, so these are the built-in names of this release. Whether the account can use each of them is not confirmed.";

/**
 * Asks the vendor of an account for its models, once and only when an admin
 * wants it, and stores new ones. Whatever the answer is, nothing that exists is
 * renamed, moved, enabled or removed. recheck() repeats the session check. It
 * runs in the transaction that stores the models, or before an answer without any.
 */
export async function refreshModels({ accounts, egress }: Pick<Services, "accounts" | "egress">, id: string, canceled: AbortSignal, recheck: () => void): Promise<RefreshResult> {
  const { target, providerId } = await accounts.discoveryTarget(id);
  const { outcome, models, message, builtIn = false } = await discoverModels(egress, target, canceled);
  if (models.length === 0) {
    recheck();
    return { outcome, builtIn, found: 0, added: 0, unserved: 0, message: message ?? "The vendor listed no models.", provider: null };
  }
  const { provider, added, omitted, unserved } = accounts.addModels(id, target.account?.version, providerId, models, () => {
    recheck();
    // Also an answer that was cut off because the admin left.
    if (canceled.aborted) throw new AppError(409, "refresh_canceled", "The refresh was canceled. No models were added.");
  });
  const notes = [
    message,
    builtIn ? BUILT_IN : null,
    omitted > 0 ? `${omitted} were not added, because a provider has a limit of ${PROVIDER_LIMITS.models} models.` : null,
    unserved > 0 ? `${unserved} of the models found are stored, but not served: a provider of this account that has them is disabled. Combos skip them until you enable it.` : null,
  ].filter((note) => note !== null);
  return { outcome: omitted > 0 ? "partial" : outcome, builtIn, found: models.length, added, unserved, message: notes.length > 0 ? notes.join(" ") : null, provider };
}
