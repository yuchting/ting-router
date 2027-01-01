import type { Services } from "./admin-api.ts";
import { AppError } from "./errors.ts";
import { sendJson, type RequestContext } from "./http-boundary.ts";
import { closedSignal, readJsonObject } from "./request-guards.ts";
import { PACK_LIMITS } from "../shared/prompt-pack-types.ts";

/** Room for the longest text, even if every byte of it is escaped. */
const BODY_BYTES = 6 * PACK_LIMITS.contentBytes + 4 * 1024;

/**
 * Administration of prompt packs. The caller has verified transport, origin and
 * session. recheck() repeats the session check, because the session may end
 * while a slow body, or the file for an upgrade, is still arriving.
 */
export async function routePromptPacks({ packs, egress }: Services, { req, res, path }: RequestContext, recheck: () => void): Promise<boolean> {
  const method = req.method ?? "";
  const body = async () => {
    const value = await readJsonObject(req, BODY_BYTES);
    recheck();
    return value;
  };

  switch (`${method} ${path}`) {
    case "GET /api/prompt-packs":
      sendJson(res, 200, { packs: packs.list() });
      return true;
    case "POST /api/prompt-packs":
      sendJson(res, 201, { pack: packs.create(await body()) });
      return true;
  }

  const [, id, action = "", number] = /^\/api\/prompt-packs\/([\w-]{1,64})(?:\/(upgrade|versions\/([1-9]\d{0,5})))?$/.exec(path) ?? [];
  if (!id) return false;
  switch (`${method} ${number ? "version" : action}`) {
    case "GET ":
      sendJson(res, 200, { pack: packs.get(id), versions: packs.versions(id) });
      return true;
    case "PATCH ":
      sendJson(res, 200, { pack: packs.update(id, await body()) });
      return true;
    case "DELETE ":
      packs.remove(id);
      sendJson(res, 200, { ok: true });
      return true;
    case "GET version": {
      const snapshot = packs.snapshot(packs.get(id).slug, Number(number));
      if (!snapshot) throw new AppError(404, "not_found", "This prompt pack does not have this version.");
      sendJson(res, 200, { version: snapshot.version, sha256: snapshot.sha256, content: snapshot.text, description: snapshot.description, filesManifest: snapshot.filesManifest });
      return true;
    }
    case "POST upgrade": {
      const left = closedSignal(res);
      sendJson(res, 200, await packs.upgrade(id, await body(), egress, left, recheck));
      return true;
    }
  }
  return false;
}
