import { join, resolve } from "node:path";
import { AdminAuth } from "./admin-auth.ts";
import { backupDatabase, restoreDatabase } from "./backup.ts";
import { loadConfig } from "./config.ts";
import { openDatabase } from "./database.ts";
import { PublicUrlSetting } from "./public-url.ts";

const USAGE = `Usage: npm run admin -- <command>

  bootstrap-token        Print a one-time token for the first password change
  set-public-url <url>   Set the public base URL and sign out all sessions
  reset-public-url       Return to the loopback root and sign out all sessions
  backup <file>          Write a consistent copy; safe while the server runs
  restore <file> --accept-credential-rollback
                         Replace the current data; the old data is kept beside it.
                         Revoked keys and an older password can become valid again.`;

const ACCEPT_ROLLBACK = "--accept-credential-rollback";

process.umask(0o077);

async function main([command, argument, ...rest]: string[]): Promise<void> {
  const acceptCredentialRollback = command === "restore" && rest[0] === ACCEPT_ROLLBACK;
  if (acceptCredentialRollback) rest.shift();
  const needsArgument = command === "set-public-url" || command === "backup" || command === "restore";
  if (rest.length > 0 || needsArgument !== (argument !== undefined)) throw new Error(USAGE);
  const databasePath = join(loadConfig(process.env).dataDir, "ting.db");

  switch (command) {
    case "bootstrap-token":
      return withDatabase(databasePath, (db) => {
        console.error("Valid for 30 minutes and one use. Enter it on the setup page; do not share or log it.");
        console.log(new AdminAuth(db).issueBootstrapToken());
      });
    case "set-public-url":
    case "reset-public-url":
      return withDatabase(databasePath, (db) => {
        const { value } = new PublicUrlSetting(db).set(argument ?? null);
        console.log(value ? `Public base URL: ${value.href}` : "Public base URL reset to the loopback root.");
      });
    case "backup":
      await backupDatabase(databasePath, resolve(argument!));
      return console.log(`Backup written to ${resolve(argument!)}`);
    case "restore": {
      const { previous } = await restoreDatabase(resolve(argument!), databasePath, { acceptCredentialRollback });
      console.log(`Restored.${previous ? ` Previous data: ${previous}` : ""}`);
      return console.log("The admin password and API keys are those of the backup. Change the password and revoke keys that should no longer work.");
    }
    default:
      throw new Error(USAGE);
  }
}

function withDatabase(path: string, use: (db: ReturnType<typeof openDatabase>) => void): void {
  const db = openDatabase(path);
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
