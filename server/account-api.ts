import { callbackFor, type Requester } from "./accounts/authorizations.ts";
import { UNAVAILABLE_VENDORS } from "./accounts/vendors.ts";
import { refreshModels } from "./accounts/refresh-models.ts";
import type { VendorAdapter } from "./accounts/vendor.ts";
import { publicUrlState, type Services } from "./admin-api.ts";
import { AppError } from "./errors.ts";
import { sendJson, type RequestContext } from "./http-boundary.ts";
import { defaultVendorHeaders } from "./inference/vendor-routes.ts";
import { resolveVendorHeaderList } from "./outbound-headers.ts";
import { testModel } from "./provider-probe.ts";
import { closedSignal, readJsonObject, requireString } from "./request-guards.ts";
import type { Vendor } from "../shared/account-types.ts";
import { isUpstreamModel } from "../shared/provider-types.ts";

/**
 * Accounts, sign-ins and quotas. The caller has verified transport, origin and
 * session. recheck() repeats the session check, because the session may end
 * while a slow body is still arriving.
 */
export async function routeAccounts(services: Services, { req, res, path }: RequestContext, requester: Requester, recheck: () => void): Promise<boolean> {
  const { accounts, authorizations, quotas, vendors, secrets } = services;
  const { session } = requester;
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
  const callback = (vendor: VendorAdapter) => callbackFor(vendor, publicUrlState(services).effective, services.port, requester);
  const describe = (vendor: VendorAdapter): Vendor => {
    const { info, action, confirmation, riskNotice, flows, client, inference, server, manageUrl } = vendor;
    const appOptional = client.kind === "public" && Boolean(client.allowOverride);
    const needsApp = client.kind === "registered" || appOptional;
    const needsAppSecret = (client.kind === "registered" && client.secret) || appOptional;
    const app = needsApp ? accounts.app(info.id) : null;
    const { address, problem } = callback(vendor);
    const defaultHeaders = inference !== null ? defaultVendorHeaders(info.id) : [];
    const headerConfig = inference !== null ? accounts.vendorHeaders(info.id) : null;
    return {
      ...info,
      signIn: {
        flows: [...flows], action, confirmation, riskNotice, needsApp, needsAppSecret, appOptional, app: app && { ...app, callbackCurrent: Boolean(vendor.fixedRedirect) || app.callback === address }, callback: address, callbackProblem: problem,
        inference: inference !== null, revocable: server.revocation_endpoint !== undefined, manageUrl,
        defaultHeaders,
        customHeaders: resolveVendorHeaderList(defaultHeaders, headerConfig),
        hasCustomHeaders: headerConfig !== null,
      },
    };
  };
  const vendorOf = (id: unknown): VendorAdapter => {
    const vendor = typeof id === "string" ? vendors.get(id) : undefined;
    if (!vendor) throw new AppError(422, "unsupported_vendor", "This release offers no sign-in for this vendor.");
    return vendor;
  };

  switch (`${method} ${path}`) {
    case "GET /api/accounts": {
      const hasGoogle = ["google-ai-ultra", "google-antigravity"].some((id) => vendors.has(id));
      const unavailable = UNAVAILABLE_VENDORS.filter(({ id }) => !vendors.has(id) && !(id === "google-ai" && hasGoogle)).map((info) => ({ ...info, signIn: null }));
      return send({ keyState: secrets.state(), vendors: [...[...vendors.values()].map(describe), ...unavailable], accounts: accounts.list(), unusedApps: accounts.unusedApps() });
    }
    case "POST /api/accounts/authorizations": {
      const input = await body();
      const vendor = vendorOf(input.vendor);
      return send({ authorization: await authorizations.start(vendor, input, callback(vendor), requester) }, 201);
    }
    case "POST /api/accounts/authorizations/callback":
      return send({ authorization: await authorizations.completeCallback((await body()).response, session) });
    case "GET /api/quota":
      return send({ supported: quotas.isSupported, reports: quotas.list() });
  }

  const vendorHeadersMatch = /^\/api\/accounts\/vendors\/([\w-]{1,64})\/headers$/.exec(path);
  if (vendorHeadersMatch && method === "PUT") {
    const vendor = vendorOf(vendorHeadersMatch[1]);
    if (!vendor.inference) throw new AppError(422, "unsupported_vendor", "This vendor does not support inference headers.");
    accounts.saveVendorHeaders(vendor, await body());
    return send({ vendor: describe(vendor) });
  }

  const accountModelMatch = /^\/api\/accounts\/([\w-]{1,64})\/models\/(custom|test)$/.exec(path);
  if (accountModelMatch && method === "POST") {
    const [, accountId, action] = accountModelMatch;
    const input = await body();
    if (action === "custom") {
      return send(accounts.addCustomModel(accountId!, { upstreamModel: input.upstreamModel, alias: input.alias }), 201);
    }
    const model = requireString(input, "upstreamModel");
    if (!isUpstreamModel(model)) throw new AppError(422, "invalid_models", "Enter a valid model name.");
    if (input.acceptCost !== true) throw new AppError(422, "cost_not_accepted", "A model test is a real request that the provider can bill. Confirm it first.");
    const { target } = await accounts.discoveryTarget(accountId!);
    return send(await testModel(services.egress, target, model, closedSignal(res)));
  }

  const [, kind, id = "", action = ""] = /^\/api\/(accounts\/authorizations|accounts\/apps|accounts|quota)\/([\w-]{1,64})(?:\/([a-z]{1,16}))?$/.exec(path) ?? [];
  switch (`${method} ${kind} ${action}`) {
    case "GET accounts/authorizations ":
      return send({ authorization: authorizations.get(id, session) });
    case "DELETE accounts/authorizations ":
      return send({ authorization: authorizations.cancel(id, session) });
    case "POST accounts/authorizations complete":
      return send({ authorization: await authorizations.completePaste(id, (await body()).pasted, session) });
    case "PUT accounts/apps ": {
      const input = await body();
      const vendor = vendorOf(id);
      accounts.saveApp(vendor, input, callback(vendor).address);
      return send({ vendor: describe(vendor) });
    }
    case "DELETE accounts/apps ": {
      // Also without an adapter, so that what an earlier version stored can be deleted.
      accounts.removeApp(id);
      const vendor = vendors.get(id);
      return send({ vendor: vendor ? describe(vendor) : null });
    }
    case "PATCH accounts ":
      return send({ account: accounts.rename(id, (await body()).label) });
    case "DELETE accounts ":
      return send({ revocation: await accounts.remove(id) });
    case "POST accounts check":
      await body();
      return send({ account: await accounts.check(id) });
    case "POST accounts disconnect": {
      await body();
      const revocation = await accounts.disconnect(id);
      return send({ revocation, account: accounts.get(id) });
    }
    case "POST accounts provider":
      return send({ provider: accounts.createProvider(id, (await body()).name) }, 201);
    case "POST accounts models":
      await body();
      return send(await refreshModels(services, id, closedSignal(res), recheck));
    case "POST quota refresh":
      await body();
      return send({ report: await quotas.refresh(id) });
  }
  return false;
}
