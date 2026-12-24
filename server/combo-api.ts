import type { Services } from "./admin-api.ts";
import { sendJson, type RequestContext } from "./http-boundary.ts";
import { readJsonObject } from "./request-guards.ts";

const BODY_BYTES = 64 * 1024;

/**
 * Administration of Combos and context modifier profiles. The caller has
 * verified transport, origin and session. recheck() repeats the session check,
 * because the session may end while a slow body is still arriving.
 */
export async function routeCombos({ combos, modifiers }: Services, { req, res, path }: RequestContext, recheck: () => void): Promise<boolean> {
  const method = req.method ?? "";
  const body = async () => {
    const value = await readJsonObject(req, BODY_BYTES);
    recheck();
    return value;
  };

  switch (`${method} ${path}`) {
    case "GET /api/combos":
      sendJson(res, 200, { combos: combos.list(), models: combos.selectable(), profiles: modifiers.list() });
      return true;
    case "POST /api/combos":
      sendJson(res, 201, { combo: combos.create(await body()) });
      return true;
    case "GET /api/modifiers":
      sendJson(res, 200, { profiles: modifiers.list(), availableRules: modifiers.available() });
      return true;
    case "POST /api/modifiers":
      sendJson(res, 201, { profile: modifiers.create(await body()) });
      return true;
  }

  const [, kind, id] = /^\/api\/(combos|modifiers)\/([\w-]{1,64})$/.exec(path) ?? [];
  if (!id) return false;
  switch (`${method} ${kind}`) {
    case "PATCH combos":
      sendJson(res, 200, { combo: combos.update(id, await body()) });
      return true;
    case "DELETE combos":
      combos.remove(id);
      sendJson(res, 200, { ok: true });
      return true;
    case "GET modifiers":
      sendJson(res, 200, { profile: modifiers.get(id), revisions: modifiers.revisions(id) });
      return true;
    case "PATCH modifiers":
      sendJson(res, 200, { profile: modifiers.update(id, await body()) });
      return true;
    case "DELETE modifiers":
      modifiers.archive(id);
      sendJson(res, 200, { ok: true });
      return true;
  }
  return false;
}
