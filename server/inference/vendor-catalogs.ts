import { isObject } from "./json.ts";

/**
 * Model lists of vendors whose entries say more than an ID. The shapes follow
 * what the vendors' own clients read. None was checked against a real service.
 */
export interface Catalog {
  /** IDs exactly as the vendor spells them, and null for each entry that has none or cannot be judged. */
  ids: (string | null)[];
  /** Entries that are understood, but are not for this account or for the route of this release. */
  leftOut: number;
}

const LEFT_OUT = Symbol("left out");

function collect(entries: readonly unknown[], read: (entry: unknown) => string | null | typeof LEFT_OUT): Catalog {
  const results = entries.map(read);
  const ids = results.filter((result) => result !== LEFT_OUT);
  return { ids, leftOut: results.length - ids.length };
}

/** Which field of an entry requests have to name, the most specific one first. "id" and "name" can be titles beside it. */
const GROK_IDS = ["model", "modelId", "model_id", "id"] as const;

/** The API that an entry is for, in both spellings. The CLI documents "chat_completions", "responses" and "messages". */
const GROK_BACKENDS = ["apiBackend", "api_backend"] as const;
/** The one that the route of this release uses for every model of Grok. */
const GROK_BACKEND = "responses";

/**
 * GET /v1/models of the proxy of the Grok CLI, as that client reads it: a list
 * in "data", or in "models" in other versions. The ID can also be in "_meta".
 * An entry that names no API is taken, because older lists do not have the field.
 */
export function grokCatalog(body: unknown): Catalog | null {
  const entries = Array.isArray(body) ? (body as unknown[]) : isObject(body) ? [body.data, body.models].find(Array.isArray) : undefined;
  if (!entries) return null;
  return collect(entries as unknown[], (entry) => {
    if (typeof entry === "string") return entry;
    if (!isObject(entry)) return null;
    const meta = isObject(entry._meta) ? entry._meta : {};
    if ((entry.hidden ?? meta.hidden) === true) return LEFT_OUT;
    const backends = [entry, meta].flatMap((source) => GROK_BACKENDS.map((name) => source[name] ?? null)).filter((value) => value !== null);
    if (backends.some((value) => typeof value === "string" && value !== GROK_BACKEND)) return LEFT_OUT;
    if (backends.some((value) => typeof value !== "string")) return null;
    const id = [entry, meta].flatMap((source) => GROK_IDS.map((name) => source[name])).find((value) => typeof value === "string");
    return id === undefined ? null : (id as string);
  });
}

/** The endpoint that the route of this release uses for every model of Copilot. */
const COPILOT_ENDPOINT = "/chat/completions";

/**
 * GET /models of Copilot. A model is taken only if the policy of the account
 * enables it or has nothing to say about it, and if it is a chat model that is
 * meant to be chosen. Entries that name no endpoints are older chat models.
 */
export function copilotCatalog(body: unknown): Catalog | null {
  if (!isObject(body) || !Array.isArray(body.data)) return null;
  return collect(body.data as unknown[], (entry) => {
    if (!isObject(entry) || typeof entry.id !== "string") return null;
    const { policy = null, capabilities = null, supported_endpoints: endpoints = null } = entry;
    // What cannot be read is no permission.
    if (policy !== null && !(isObject(policy) && typeof policy.state === "string")) return null;
    if (capabilities !== null && !isObject(capabilities)) return null;
    if (endpoints !== null && !Array.isArray(endpoints)) return null;
    const type = capabilities?.type ?? "chat";
    const isUsable = (policy === null || policy.state === "enabled") && type === "chat" && entry.model_picker_enabled !== false && (endpoints === null || endpoints.includes(COPILOT_ENDPOINT));
    return isUsable ? entry.id : LEFT_OUT;
  });
}
