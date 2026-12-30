import type { Services } from "./admin-api.ts";
import { AppError } from "./errors.ts";
import { sendJson, type RequestContext } from "./http-boundary.ts";
import { readJsonObject } from "./request-guards.ts";
import type { ContextCleared } from "../shared/context-types.ts";

/**
 * The context store for an admin: how much it holds, and a way to empty it. The
 * caller has verified transport, origin and session. recheck() repeats the
 * session check, because the session may end while a slow body is still arriving.
 */
export async function routeContextStore({ contextAdmin }: Services, { req, res, path }: RequestContext, recheck: () => void): Promise<boolean> {
  switch (`${req.method} ${path}`) {
    case "GET /api/context-store":
      sendJson(res, 200, await contextAdmin.state());
      return true;
    case "POST /api/context-store/clear": {
      const { acceptContextLoss } = await readJsonObject(req);
      recheck();
      if (acceptContextLoss !== true) throw new AppError(422, "confirmation_required", 'This deletes all entries of the context store for good. Send "acceptContextLoss": true to confirm it.');
      sendJson(res, 200, { deleted: await contextAdmin.clear() } satisfies ContextCleared);
      return true;
    }
  }
  return false;
}
