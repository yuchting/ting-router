// The context store for requests, in a thread of its own: SQLite calls are
// synchronous and can wait for a lock, and a large payload takes long to
// encrypt. One message is answered after the other.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import type { Config } from "./config.ts";
import { holdsContext, type PayloadTable } from "./context-format.ts";
import { ContextStore, NeedBytesError, type CommitPrefixInput, type ContextFields, type ContextKeys, type IssuedEntry, type IssuedPart, type IssuerScope, type PrefixScope } from "./context-store.ts";
import { AppError } from "./errors.ts";
import { SecretStore } from "./secret-store.ts";

/** A call of a method of ContextStore. */
export type ContextMessage =
  | { call: "get"; table: PayloadTable; key: ContextKeys[PayloadTable]; maxBytes?: number; budgetBytes?: number }
  | { call: "peek"; table: PayloadTable; key: ContextKeys[PayloadTable]; maxBytes?: number; budgetBytes?: number }
  | { call: "put"; table: PayloadTable; key: ContextKeys[PayloadTable]; fields: ContextFields[PayloadTable]; payload: Uint8Array }
  | { call: "refreshCcr"; keyId: string; hashes: readonly string[]; minExpiresAt: number }
  | { call: "resolvePrefix"; scope: PrefixScope; itemHashes: readonly string[]; maxBytes: number; budgetBytes?: number }
  | { call: "commitPrefix"; input: CommitPrefixInput }
  | { call: "issued"; scope: IssuerScope; limit: number }
  | { call: "verified"; scope: IssuerScope; entries: readonly IssuedEntry[] }
  | { call: "reject"; parts: readonly IssuedPart[] }
  | { call: "close" };

/** A failure has only a code, because messages of SQLite and Node can contain paths and values. */
export type ContextReply = { value: unknown } | { code: string } | { needBytes: number };

const config = workerData as Config;
const port = parentPort!;
let opened: { main: DatabaseSync; secrets: SecretStore; store: ContextStore } | null = null;

function open() {
  if (opened) return opened;
  // Only to compare the key with the stored credentials. It is the server that writes there.
  const main = new DatabaseSync(join(config.dataDir, "ting.db"), { readOnly: true, timeout: 5_000 });
  // As in the server: no new key is created while anything needs an earlier one.
  const secrets = new SecretStore(main, config.keyFile, () => holdsContext(config));
  return (opened = { main, secrets, store: new ContextStore(config, secrets) });
}

/**
 * A prefix, original content, or signed thinking block can be the first thing
 * that is ever sealed, on a server without stored credentials. Storing it then
 * creates the key, in SecretStore.seal(). No other call creates one.
 */
function assertKey(secrets: SecretStore, mayBeFirst: boolean): void {
  const state = secrets.state();
  if (state === "ready" || (mayBeFirst && state === "unused" && !holdsContext(config))) return;
  throw new AppError(503, `context_key_${state === "unused" ? "missing" : state}`, "The provider key file cannot be used.");
}

function answer(message: Exclude<ContextMessage, { call: "close" }>): unknown {
  const { store, secrets } = open();
  if (message.call === "issued") return store.issued(message.scope, message.limit);
  if (message.call === "verified") return store.verified(message.scope, message.entries);
  if (message.call === "reject") return store.reject(message.parts);
  if (message.call === "refreshCcr") return store.refreshCcr(message.keyId, message.hashes, message.minExpiresAt);
  if (message.call === "resolvePrefix") return store.resolvePrefix(message.scope, message.itemHashes, message.maxBytes, message.budgetBytes);
  if (message.call === "commitPrefix") {
    assertKey(secrets, true);
    return store.commitPrefix(message.input);
  }
  const { table, key } = message;
  if (message.call === "get") return store.get(table, key, message.maxBytes, message.budgetBytes);
  if (message.call === "peek") return store.peek(table, key, message.maxBytes, message.budgetBytes);
  // Before the store is opened, which would create its file.
  assertKey(secrets, table === "ccr_entries" || table === "signature_sidecar");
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
    if (typeof value === "object" && value !== null && !Array.isArray(value) && "payload" in value && Buffer.isBuffer((value as { payload: unknown }).payload)) {
      const payload = new Uint8Array((value as { payload: Buffer }).payload);
      return port.postMessage({ value: { ...value, payload } } satisfies ContextReply, [payload.buffer]);
    }
    return port.postMessage({ value } satisfies ContextReply);
  } catch (error) {
    if (error instanceof NeedBytesError) {
      return port.postMessage({ needBytes: error.bytes } satisfies ContextReply);
    }
    port.postMessage({ code: error instanceof AppError ? error.code : "context_unavailable" } satisfies ContextReply);
  }
});
// The first message says that others can be sent.
port.postMessage({ value: null } satisfies ContextReply);
