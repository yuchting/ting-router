import type { Server } from "node:http";
import { join } from "node:path";
import { AdminAuth } from "./admin-auth.ts";
import { loadConfig } from "./config.ts";
import { openDatabase } from "./database.ts";
import { loadRenderer } from "./next-renderer.ts";
import { PublicUrlSetting } from "./public-url.ts";
import { createTingServer } from "./ting-server.ts";

process.umask(0o077);
const config = loadConfig(process.env);
const databasePath = join(config.dataDir, "ting.db");
const db = openDatabase(databasePath);
const renderer = await loadRenderer();
const { direct, tlsProxy, closeEgress } = createTingServer({ config, db, renderer });
const listeners: Server[] = [];

async function listen(server: Server, port: number, host: string): Promise<void> {
  await new Promise<void>((resolve) => {
    server.once("error", (error) => {
      console.error(`Cannot listen on ${host} port ${port}: ${error.message}`);
      process.exit(1);
    });
    server.listen(port, host, resolve);
  });
  listeners.push(server);
}

// The host is fixed: this listener trusts its proxy, so it must never be reachable remotely.
if (config.tlsProxyPort !== null) await listen(tlsProxy, config.tlsProxyPort, "127.0.0.1");
await listen(direct, config.port, config.host);
console.log(`ting-router is listening on ${config.host} port ${config.port}.`);
console.log(`Database: ${databasePath}`);
if (config.tlsProxyPort !== null) {
  console.log(`The TLS proxy listener is on 127.0.0.1 port ${config.tlsProxyPort}.`);
} else if (new PublicUrlSetting(db).get()?.origin.startsWith("https:")) {
  console.log("TING_TLS_PROXY_PORT is not set, so admin sign-in over the public URL is disabled.");
}
if (!new AdminAuth(db).isInitialized()) {
  console.log("No admin password is set. On this machine run: npm run admin -- bootstrap-token");
}

let stopping = false;
function stop(): void {
  if (stopping) return;
  stopping = true;
  const closed = listeners.map((server) => new Promise((resolve) => server.close(resolve)));
  void Promise.all(closed)
    .then(() => Promise.all([renderer.close(), closeEgress()]))
    .finally(() => {
      db.close();
      process.exit(0);
    });
  for (const server of listeners) server.closeIdleConnections();
  // Long-lived streams get a short grace period.
  setTimeout(() => listeners.forEach((server) => server.closeAllConnections()), 5_000).unref();
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
