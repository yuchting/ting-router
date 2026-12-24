import type { Services } from "./admin-api.ts";
import { AppError } from "./errors.ts";
import { scopeOf, type Cursor, type EventQuery, type UsageFilter } from "./history/store.ts";
import { sendJson, type RequestContext } from "./http-boundary.ts";
import { readJsonObject } from "./request-guards.ts";
import { isModelAlias, isUpstreamModel } from "../shared/provider-types.ts";
import { EVENT_LEVELS, REQUEST_OUTCOMES } from "../shared/usage-types.ts";

const DAY = 24 * 60 * 60 * 1000;
const MAX_RANGE = 366 * DAY;
const PAGE = { default: 50, max: 200 };
const ID = /^[\w-]{1,64}$/;

/**
 * Usage, prices and logs. The caller has verified transport, origin and
 * session. recheck() repeats the session check, because the session may end
 * while a slow body is still arriving.
 */
export async function routeUsage({ history, pricing }: Services, { req, res, path, search }: RequestContext, recheck: () => void): Promise<boolean> {
  const method = req.method ?? "";
  const body = async () => {
    const value = await readJsonObject(req);
    recheck();
    return value;
  };
  const send = (value: unknown, status = 200) => {
    sendJson(res, status, value);
    return true;
  };

  switch (`${method} ${path}`) {
    case "GET /api/usage":
      return send(await history.usage(readFilter(query(search, FILTER_FIELDS))));
    case "GET /api/usage/requests": {
      const input = query(search, [...FILTER_FIELDS, "before", "limit"]);
      const limit = input.limit === undefined ? PAGE.default : integer("limit", input.limit, 1, PAGE.max);
      const filter = readFilter(input);
      const { rows, next } = await history.requests(filter, input.before === undefined ? null : readCursor(input.before), limit);
      return send({ requests: rows, next: next && writeCursor(next), scope: scopeOf(filter) });
    }
    case "GET /api/console": {
      const input = query(search, ["before", "after", "level"]);
      if (input.before !== undefined && input.after !== undefined) throw invalid("before");
      const filter: EventQuery = {
        before: input.before === undefined ? undefined : readCursor(input.before),
        after: input.after === undefined ? undefined : integer("after", input.after, 0, Number.MAX_SAFE_INTEGER),
        level: input.level === undefined ? undefined : (EVENT_LEVELS.find((level) => level === input.level) ?? fail("level")),
      };
      const { events, more } = await history.events(filter);
      const [first] = events;
      return send({ events, more, before: more && first && filter.after === undefined ? writeCursor(first) : null });
    }
    case "GET /api/history": {
      // One after the other: the first answer of the file also brings its settings.
      const status = await history.status();
      return send({ settings: history.currentSettings(), status });
    }
    case "PUT /api/history": {
      const settings = await history.saveSettings(await body());
      return send({ settings, status: await history.status() });
    }
    case "GET /api/pricing": {
      const { provider, model } = query(search, ["provider", "model"]);
      if (provider !== undefined && !ID.test(provider)) throw invalid("provider");
      if (model !== undefined && model.length > 256) throw invalid("model");
      return send({ prices: pricing.list({ providerId: provider, model }) });
    }
    case "POST /api/pricing":
      return send({ price: pricing.create(await body()) }, 201);
  }

  const [, kind, id] = /^\/api\/(usage\/requests|pricing)\/([\w-]{1,64})$/.exec(path) ?? [];
  if (!id) return false;
  switch (`${method} ${kind}`) {
    case "GET usage/requests": {
      const found = await history.find(id);
      if (!found) throw new AppError(404, "not_found", "This request is not recorded, or it was deleted since.");
      return send(found);
    }
    case "GET pricing":
      return send({ price: pricing.get(id), versions: pricing.versions(id) });
    case "PUT pricing":
      return send({ price: pricing.update(id, await body()) });
  }
  return false;
}

const FILTER_FIELDS = ["from", "to", "key", "alias", "provider", "model", "outcome"] as const;

/** Each parameter at most once, and no unknown one: a misspelled filter must not look like a result. */
function query<Name extends string>(search: string, allowed: readonly Name[]): Partial<Record<Name, string>> {
  const result: Partial<Record<Name, string>> = {};
  for (const [name, value] of new URLSearchParams(search)) {
    const known = allowed.find((candidate) => candidate === name);
    if (!known || result[known] !== undefined) throw invalid(/^\w{1,32}$/.test(name) ? name : "query");
    result[known] = value;
  }
  return result;
}

/** Without a time, the last 24 hours. */
function readFilter(input: Partial<Record<(typeof FILTER_FIELDS)[number], string>>): UsageFilter {
  const to = input.to === undefined ? Date.now() + 1 : integer("to", input.to, 0, Number.MAX_SAFE_INTEGER);
  const from = input.from === undefined ? to - DAY : integer("from", input.from, 0, Number.MAX_SAFE_INTEGER);
  if (from >= to || to - from > MAX_RANGE) throw new AppError(400, "invalid_range", "Choose a period of at most 366 days that ends after it begins.");
  const { key, alias, provider, model, outcome } = input;
  if (key !== undefined && !ID.test(key)) throw invalid("key");
  if (alias !== undefined && !isModelAlias(alias)) throw invalid("alias");
  if (provider !== undefined && !ID.test(provider)) throw invalid("provider");
  if (model !== undefined && !isUpstreamModel(model)) throw invalid("model");
  if (outcome !== undefined && !REQUEST_OUTCOMES.some((known) => known === outcome)) throw invalid("outcome");
  return { from, to, keyId: key, alias, providerId: provider, model, outcome };
}

function writeCursor({ at, id }: Cursor): string {
  return `${at}.${id}`;
}

function readCursor(text: string): Cursor {
  const [, at, id] = /^(\d{1,15})\.(\d{1,15})$/.exec(text) ?? [];
  if (at === undefined || id === undefined) throw invalid("before");
  return { at: Number(at), id: Number(id) };
}

function integer(name: string, text: string, min: number, max: number): number {
  const value = Number(text);
  if (!/^\d{1,16}$/.test(text) || value < min || value > max) throw invalid(name);
  return value;
}

function invalid(name: string): AppError {
  return new AppError(400, "invalid_query", `The parameter "${name}" is unknown, repeated or not valid.`);
}

function fail(name: string): never {
  throw invalid(name);
}
