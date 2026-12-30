// The context store for requests, in a thread of its own: SQLite calls are
// synchronous and can wait for a lock, and a large payload takes long to
// encrypt. One message is answered after the other.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import type { Config } from "./config.ts";
import type { PayloadTable } from "./context-format.ts";
import { ContextStore, type ContextFields, type ContextKeys, type IssuedEntry, type IssuedPart, type IssuerScope } from "./context-store.ts";
import { AppError } from "./errors.ts";
import { SecretStore } from "./secret-store.ts";

/** A call of a method of ContextStore. */
export type ContextMessage =
  | { call: "get"; table: PayloadTable; key: ContextKeys[PayloadTable] }
  | { call: "peek"; table: PayloadTable; key: ContextKeys[PayloadTable]; maxBytes?: number }
  | { call: "put"; table: PayloadTable; key: ContextKeys[PayloadTable]; fields: ContextFields[PayloadTable]; payload: Uint8Array }
  | { call: "issued"; scope: IssuerScope; limit: number }
  | { call: "verified"; scope: IssuerScope; entries: readonly IssuedEntry[] }
  | { call: "reject"; parts: readonly IssuedPart[] }
  | { call: "close" };

/** A failure has only a code, because messages of SQLite and Node can contain paths and values. */
export type ContextReply = { value: unknown } | { code: string };

const config = workerData as Config;
const port = parentPort!;
let opened: { main: DatabaseSync; secrets: SecretStore; store: ContextStore } | null = null;

function open() {
  if (opened) return opened;
  // Only to compare the key with the stored credentials. It is the server that writes there.
  const main = new DatabaseSync(join(config.dataDir, "ting.db"), { readOnly: true, timeout: 5_000 });
  // With "true", a missing key is never replaced by a new one.
  const secrets = new SecretStore(main, config.keyFile, () => true);
  return (opened = { main, secrets, store: new ContextStore(config, secrets) });
}

function answer(message: Exclude<ContextMessage, { call: "close" }>): unknown {
  const { store, secrets } = open();
  if (message.call === "issued") return store.issued(message.scope, message.limit);
  if (message.call === "verified") return store.verified(message.scope, message.entries);
  if (message.call === "reject") return store.reject(message.parts);
  const { table, key } = message;
  if (message.call === "get") return store.get(table, key);
  if (message.call === "peek") return store.peek(table, key, message.maxBytes);
  // Before the store is opened, which would create its file.
  const state = secrets.state();
  if (state !== "ready") throw new AppError(503, `context_key_${state === "unused" ? "missing" : state}`, "The provider key file cannot be used.");
  return store.put(table, key, message.fields, message.payload);
}

port.on("message", (message: ContextMessage) => {
  if (message.call === "close") {
    opened?.store.close();
    opened?.main.close();
    // Nothing keeps the thread alive after this.
    return port.close();
  }
  try {
    const value = answer(message);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return port.postMessage({ value } satisfies ContextReply);
    const { fields, payload: found } = value as { fields: unknown; payload: Buffer };
    // A small buffer shares its memory with others, so it cannot be handed over itself.
    const payload = new Uint8Array(found);
    port.postMessage({ value: { fields, payload } } satisfies ContextReply, [payload.buffer]);
  } catch (error) {
    port.postMessage({ code: error instanceof AppError ? error.code : "context_unavailable" } satisfies ContextReply);
  }
});
// The first message says that others can be sent.
port.postMessage({ value: null } satisfies ContextReply);
