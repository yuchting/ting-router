import type { Services } from "./admin-api.ts";
import { DRAFT_RETRY_AFTER } from "./draft-tests.ts";
import { AppError } from "./errors.ts";
import { sendJson, type RequestContext } from "./http-boundary.ts";
import { discoverModels, testDraft, testModel } from "./provider-probe.ts";
import { closedSignal, readJsonObject, requireString } from "./request-guards.ts";
import { isUpstreamModel } from "../shared/provider-types.ts";

const PROVIDER_BYTES = 256 * 1024;
/** Twice the longest list, because a request can contain the one that it is based on. */
const MODELS_BYTES = 4 * 1024 * 1024;

/**
 * Provider and egress administration. The caller has verified transport,
 * origin and session. recheck() repeats the session check, because the
 * session may end while a slow body is still arriving.
 */
export async function routeProviders({ providers, drafts, egress, secrets, accounts }: Services, { req, res, path }: RequestContext, recheck: () => void): Promise<boolean> {
  const method = req.method ?? "";
  const body = async (limit?: number, deadline?: AbortSignal) => {
    const value = await readJsonObject(req, limit, deadline);
    recheck();
    return value;
  };
  const canceled = () => closedSignal(res);

  switch (`${method} ${path}`) {
    case "GET /api/providers":
      sendJson(res, 200, { keyState: secrets.state(), providers: providers.list() });
      return true;
    case "POST /api/providers":
      sendJson(res, 201, { provider: providers.create(await body(PROVIDER_BYTES)) });
      return true;
    case "POST /api/providers/test":
      try {
        // The place is taken before the body is read, and given back when neither side works on the test any more.
        sendJson(res, 200, await drafts.run(async () => {
          const left = canceled();
          return testDraft(egress, providers.draft(await body(PROVIDER_BYTES, AbortSignal.timeout(drafts.bodyMs))), left);
        }));
      } catch (error) {
        if (error instanceof AppError && error.code === "draft_tests_busy") res.setHeader("Retry-After", DRAFT_RETRY_AFTER);
        throw error;
      }
      return true;
    case "GET /api/egress":
      sendJson(res, 200, egress.state());
      return true;
    case "PUT /api/egress":
      sendJson(res, 200, egress.update(await body()));
      return true;
    case "POST /api/egress/test":
      await body();
      sendJson(res, 200, await egress.probe(AbortSignal.any([canceled(), AbortSignal.timeout(30_000)])));
      return true;
  }

  const [, id, action = ""] = /^\/api\/providers\/([\w-]{1,64})(?:\/(models|discover|test))?$/.exec(path) ?? [];
  if (!id) return false;
  switch (`${method} ${action}`) {
    case "PATCH ":
      sendJson(res, 200, { provider: providers.update(id, await body(PROVIDER_BYTES)) });
      return true;
    case "DELETE ":
      providers.remove(id);
      sendJson(res, 200, { ok: true });
      return true;
    case "PUT models": {
      const { models, base } = await body(MODELS_BYTES);
      sendJson(res, 200, providers.replaceModels(id, models, base));
      return true;
    }
    case "POST discover":
      await body();
      sendJson(res, 200, await discoverModels(egress, await accounts.prepare(providers.target(id)), canceled()));
      return true;
    case "POST test": {
      const input = await body();
      const model = requireString(input, "upstreamModel");
      if (!isUpstreamModel(model)) throw new AppError(422, "invalid_models", "Enter a valid model name.");
      if (input.acceptCost !== true) throw new AppError(422, "cost_not_accepted", "A model test is a real request that the provider can bill. Confirm it first.");
      sendJson(res, 200, await testModel(egress, await accounts.prepare(providers.target(id)), model, canceled()));
      return true;
    }
  }
  return false;
}
