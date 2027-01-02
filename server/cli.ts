import { join, resolve } from "node:path";
import { Accounts } from "./accounts/accounts.ts";
import { OAuthClient } from "./accounts/oauth-client.ts";
import { AdminAuth } from "./admin-auth.ts";
import { backupDatabase, restoreDatabase } from "./backup.ts";
import { loadConfig, type Config } from "./config.ts";
import { contextStats, purgeContext } from "./context-store.ts";
import { assertUsable, openDatabase, openExistingDatabase, transaction } from "./database.ts";
import { Egress } from "./egress.ts";
import { HISTORY_FILE } from "./history/format.ts";
import { backupUsage, restoreUsage } from "./history/transfer.ts";
import { Providers } from "./providers.ts";
import { PublicUrlSetting } from "./public-url.ts";
import { SecretStore } from "./secret-store.ts";
import { SessionBindings } from "./session-bindings.ts";

const USAGE = `Usage: npm run admin -- <command>

  reset-admin-password --confirm
                         Remove the admin password and sign out all sessions; safe while the
                         server runs. Then the console offers the first setup again, to
                         everybody who can open it. Nothing else is changed.
  set-public-url <url>   Set the public base URL and sign out all sessions
  reset-public-url       Return to the loopback root and sign out all sessions
  backup <file>          Write a consistent copy; safe while the server runs
  restore <file> --accept-credential-rollback
                         Replace the current data; the old data is kept beside it.
                         Revoked keys and an older password can become valid again.
                         Provider and proxy settings are replaced as well; a backup
                         without proxy settings makes provider requests go out directly.
                         Usage and logs are not part of it and stay as they are.
  backup-usage <file>    Write a copy of the usage records; safe while the server runs
  restore-usage <file>   Add the usage records of such a copy to the current ones
  discard-provider-secrets --accept-secret-loss
                         For a lost key file: delete all stored provider and proxy
                         credentials and block what needed them until it is set up again.
  forget-sessions <days> --accept-session-loss
                         Delete pinned client sessions that were not used for that many
                         days. If one continues, it gets the current context modifier.
  context-stats          Show how much the context store holds; reads no content, changes nothing
  purge-context --expired
                         Delete the entries of the context store that have expired
  purge-context --all --accept-context-loss
                         Delete all of them; safe while the server runs. Conversations go on
                         without what was stored for them. Needed if the key file is lost.`;

const CONFIRM = "--confirm";
const ACCEPT_ROLLBACK = "--accept-credential-rollback";
const ACCEPT_LOSS = "--accept-secret-loss";
const ACCEPT_SESSIONS = "--accept-session-loss";
const ACCEPT_CONTEXT = "--accept-context-loss";

process.umask(0o077);

async function main([command, argument, ...rest]: string[]): Promise<void> {
  if (command === "purge-context") {
    const isAll = argument === "--all" && rest.length === 1 && rest[0] === ACCEPT_CONTEXT;
    if (!isAll && !(argument === "--expired" && rest.length === 0)) throw new Error(USAGE);
    return purge(loadConfig(process.env), isAll);
  }
  const acceptCredentialRollback = command === "restore" && rest[0] === ACCEPT_ROLLBACK;
  if (acceptCredentialRollback) rest.shift();
  if (command === "forget-sessions" && rest.shift() !== ACCEPT_SESSIONS) throw new Error(USAGE);
  const needsArgument = command === "reset-admin-password" || command === "forget-sessions" || command === "set-public-url" || command === "backup" || command === "restore" || command === "backup-usage" || command === "restore-usage" || command === "discard-provider-secrets";
  if (rest.length > 0 || needsArgument !== (argument !== undefined)) throw new Error(USAGE);
  const config = loadConfig(process.env);
  const databasePath = join(config.dataDir, "ting.db");
  const historyPath = join(config.historyDir, HISTORY_FILE);

  switch (command) {
    case "reset-admin-password":
      if (argument !== CONFIRM) throw new Error(USAGE);
      // Never creates or upgrades a file: with a wrong path, the password in use would stay without a word.
      try {
        withDatabase(openExistingDatabase(databasePath), (db) => new AdminAuth(db).reset(() => assertUsable(db)));
      } catch (error) {
        throw new Error(`${error instanceof Error ? error.message : "The reset failed."} Nothing was changed in ${databasePath}.`, { cause: error });
      }
      console.log(`The admin password was removed from ${databasePath}, and all sessions were signed out.`);
      return console.log("Open the console now and set a new password. Until then, everybody who can open it can do that.");
    case "set-public-url":
    case "reset-public-url":
      return withDatabase(openDatabase(databasePath), (db) => {
        const { value } = new PublicUrlSetting(db).set(argument ?? null);
        console.log(value ? `Public base URL: ${value.href}` : "Public base URL reset to the loopback root.");
      });
    case "backup":
      await backupDatabase(databasePath, resolve(argument!));
      return console.log(`Backup written to ${resolve(argument!)}. Usage and logs are not included, see backup-usage.`);
    case "restore": {
      const { previous, proxy } = await restoreDatabase(resolve(argument!), databasePath, { acceptCredentialRollback });
      console.log(`Restored.${previous ? ` Previous data: ${previous}` : ""}`);
      withDatabase(openDatabase(databasePath), (db) => {
        const state = new SecretStore(db, config.keyFile).state();
        if (state !== "ready" && state !== "unused") {
          console.error(`Provider credentials in this backup cannot be decrypted: the key file ${config.keyFile} is ${state}. Put the key file that belongs to the backup there.`);
        }
      });
      console.log(`Provider requests now go out ${proxy.after ? `through the proxy ${proxy.after}` : "directly, without a proxy"}.`);
      if (proxy.before !== proxy.after) {
        console.error(`Before the restore they went out ${proxy.before ? `through the proxy ${proxy.before}` : "directly"}. A running server already uses the restored setting. Check it on the Settings page before clients send requests again.`);
      }
      return console.log("The admin password and API keys are those of the backup. Change the password and revoke keys that should no longer work.");
    }
    case "backup-usage":
      await backupUsage(historyPath, resolve(argument!));
      return console.log(`Usage records written to ${resolve(argument!)}. Detail logs and the console log are not included.`);
    case "restore-usage": {
      const { added, skipped } = await restoreUsage(resolve(argument!), historyPath);
      return console.log(`${added} requests added, ${skipped} were there already.`);
    }
    case "discard-provider-secrets":
      if (argument !== ACCEPT_LOSS) throw new Error(USAGE);
      return withDatabase(openDatabase(databasePath), (db) => {
        const secrets = new SecretStore(db, config.keyFile);
        const egress = new Egress(db, secrets, config.privateUpstreams);
        const providers = new Providers(db, secrets, config.privateUpstreams);
        const [count, accounts] = transaction(db, () => {
          egress.discardCredential();
          return [providers.discardSecrets(), new Accounts(db, secrets, providers, new OAuthClient(egress), new Map()).discardSecrets()];
        });
        console.log(`Stored credentials deleted; ${count} providers were disabled.`);
        if (accounts > 0) console.log(`${accounts} accounts have to be signed in again. Their earlier sign-ins may still be valid at the vendor; end them there.`);
        const { enabled, credentialRequired } = egress.state();
        if (credentialRequired) {
          console.log(`The proxy credential was deleted too. ${enabled ? "All provider requests are blocked" : "The proxy cannot be enabled"} until you enter it again on the Settings page, or state there that the proxy needs none.`);
        }
      });
    case "forget-sessions":
      if (!/^\d{1,5}$/.test(argument!) || Number(argument) < 1) throw new Error(USAGE);
      return withDatabase(openDatabase(databasePath), (db) => {
        console.log(`${new SessionBindings(db).forget(Number(argument))} sessions deleted.`);
      });
    case "context-stats":
      return showContext(config);
    default:
      throw new Error(USAGE);
  }
}

function purge(config: Config, isAll: boolean): void {
  const deleted = purgeContext(config, isAll ? Infinity : Date.now());
  console.log(deleted ? `${deleted.entries} entries with ${deleted.bytes} bytes were deleted from ${config.context.path}.` : noContext(config));
}

function showContext(config: Config): void {
  const stats = contextStats(config);
  if (!stats) return console.log(noContext(config));
  const { path, maxBytes, ttlMs } = config.context;
  const { rows } = stats;
  console.log(`Context store: ${path}`);
  console.log(`Encrypted payloads: ${stats.payloadBytes} of ${maxBytes} bytes`);
  console.log(`Files on disk: ${stats.fileBytes} bytes. They also hold indexes and free space, so they can be larger than the limit of the payloads.`);
  console.log(`Entries: ${rows.signature_sidecar} signatures, ${rows.response_chains} response chains, ${rows.prefix_snapshots} prefix snapshots, ${rows.prefix_lineages} prefix lineages, ${rows.ccr_entries} CCR entries; ${stats.expired} of them expired`);
  console.log(`Kept for ${ttlMs / (24 * 60 * 60 * 1000)} days after the last use`);
  const isUsable = stats.key === "ready" || stats.key === "unused";
  console.log(`Key file: ${stats.key}${isUsable ? "" : `. The entries cannot be used. Put the original file back at ${config.keyFile}, or purge them`}`);
}

function noContext(config: Config): string {
  return `There is no context store at ${config.context.path}. It is created with the first entry.`;
}

function withDatabase(db: ReturnType<typeof openDatabase>, use: (db: ReturnType<typeof openDatabase>) => void): void {
  try {
    use(db);
  } finally {
    db.close();
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Command failed.");
  process.exitCode = 1;
}
