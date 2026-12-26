import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import http from "node:http";
import { chatgpt } from "../../server/accounts/chatgpt.ts";
import type { VendorAdapter } from "../../server/accounts/vendor.ts";
import { listenLoopback, type Listening } from "./proxy.ts";

// A vendor that exists only in tests. Nothing in server/ refers to it.

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
const base64 = (value: unknown) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");

export interface VendorRequest {
  method: string;
  path: string;
  /** The query, with its question mark, or "". */
  search: string;
  headers: http.IncomingHttpHeaders;
  form: Record<string, string>;
  body: any;
}

export interface FakeVendor extends Listening {
  requests: VendorRequest[];
  /** Requests to one path, oldest first. */
  to(path: string): VendorRequest[];
  /** Refresh tokens that work. Using one replaces it. */
  live: Set<string>;
  access: Set<string>;
  revoked: string[];
  /** What the next answers look like. */
  subject: string;
  scope: string | null;
  lifetime: number;
  /** Replaces fields of the next token answers. Undefined leaves a field out. */
  fields: Record<string, unknown>;
  badSignature: boolean;
  badNonce: boolean;
  /** Tokens are issued at once, but the answer waits for this. */
  gate: Promise<unknown> | null;
  /** Replaces the answer of an endpoint while it is set. */
  override: Map<string, (res: http.ServerResponse, request: VendorRequest) => unknown>;
  /** Answers to the polling of a device code: error codes, then success. */
  device: string[];
  api(res: http.ServerResponse, request: VendorRequest): unknown;
  /** Does what a browser would do on the vendor's page. Returns the address it is sent to. */
  approve(url: string, options?: { deny?: boolean }): Promise<URL>;
}

const SECRET = "synthetic-client-secret";
export const CLIENT = { clientId: "synthetic-client", clientSecret: SECRET };

export async function startVendor(): Promise<FakeVendor> {
  const codes = new Map<string, { challenge: string; nonce: string | null; redirect: string; client: string }>();
  let issued = 0;
  const vendor = {
    requests: [], live: new Set<string>(), access: new Set<string>(), revoked: [], subject: "user-1", scope: null, lifetime: 3600, fields: {}, badSignature: false, badNonce: false, gate: null, override: new Map(), device: [],
    api: (res: http.ServerResponse) => res.writeHead(404).end(),
  } as unknown as FakeVendor;
  const json = (res: http.ServerResponse, body: unknown, status = 200) => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  const idToken = (client: string, nonce: string | null) => {
    const now = Math.floor(Date.now() / 1000);
    const text = `${base64({ alg: "RS256", kid: "k1" })}.${base64({ iss: vendor.origin, aud: client, sub: vendor.subject, email: `${vendor.subject}@example.com`, iat: now, exp: now + 600, ...(nonce === null ? {} : { nonce: vendor.badNonce ? "other" : nonce }) })}`;
    return `${text}.${sign("sha256", Buffer.from(text), vendor.badSignature ? other.privateKey : privateKey).toString("base64url")}`;
  };
  const tokens = (client: string, nonce: string | null, scope: string) => {
    issued += 1;
    const accessToken = `synthetic-access-${issued}-${randomBytes(9).toString("hex")}`;
    const refreshToken = `synthetic-refresh-${issued}-${randomBytes(9).toString("hex")}`;
    vendor.access.add(accessToken);
    vendor.live.add(refreshToken);
    return { access_token: accessToken, refresh_token: refreshToken, token_type: "Bearer", expires_in: vendor.lifetime, scope: vendor.scope ?? scope, id_token: idToken(client, nonce), ...vendor.fields };
  };
  const scopes = new Map<string, string>();

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    let text = "";
    for await (const chunk of req.setEncoding("utf8")) text += chunk;
    const url = new URL(req.url!, vendor.origin);
    const isForm = req.headers["content-type"]?.startsWith("application/x-www-form-urlencoded") ?? false;
    const request: VendorRequest = { method: req.method!, path: url.pathname, search: url.search, headers: req.headers, form: isForm ? Object.fromEntries(new URLSearchParams(text)) : {}, body: isForm || text === "" ? null : JSON.parse(text) };
    vendor.requests.push(request);
    const override = vendor.override.get(url.pathname);
    if (override) return void override(res, request);
    const { form } = request;
    switch (url.pathname) {
      case "/api/accounts/authorize": {
        // A page for the browser tests, with the two choices of a consent page.
        const link = (deny: boolean) => decide(url.searchParams, deny).href.replaceAll("&", "&amp;");
        return void res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Synthetic vendor</title><h1>Synthetic vendor</h1><a href="${link(false)}">Allow</a> <a href="${link(true)}">Deny</a>`);
      }
      case "/.well-known/jwks.json":
        return json(res, { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }] });
      case "/api/accounts/oauth/token": {
        const client = form.client_id!;
        if (client === CLIENT.clientId && form.grant_type !== "urn:ietf:params:oauth:grant-type:device_code" && form.client_secret !== SECRET) return json(res, { error: "invalid_client" }, 401);
        if (form.grant_type === "authorization_code") {
          const code = codes.get(form.code!);
          codes.delete(form.code!);
          const challenge = createHash("sha256").update(form.code_verifier ?? "").digest("base64url");
          if (!code || code.challenge !== challenge || code.redirect !== form.redirect_uri || code.client !== client) return json(res, { error: "invalid_grant" }, 400);
          const result = tokens(client, code.nonce, scopes.get(form.code!)!);
          await vendor.gate;
          return json(res, result);
        }
        if (form.grant_type === "refresh_token") {
          if (!vendor.live.delete(form.refresh_token!)) return json(res, { error: { message: "used before", code: "refresh_token_reused" } }, 400);
          const result = tokens(client, null, client === CLIENT.clientId ? "use" : DEFAULT_SCOPE);
          await vendor.gate;
          return json(res, result);
        }
        const error = vendor.device.shift();
        if (error) return json(res, { error }, 400);
        const result = tokens(client, null, "use");
        await vendor.gate;
        return json(res, result);
      }
      case "/api/accounts/oauth/revoke":
        vendor.revoked.push(form.token!);
        vendor.live.delete(form.token!);
        return void res.writeHead(200).end();
      case "/device/code":
        return json(res, { device_code: "synthetic-device-code", user_code: "WDJB-MJHT", verification_uri: `${vendor.origin}/device`, expires_in: 900, interval: 1 });
      case "/device":
        return void res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Synthetic vendor</title><h1>Enter the code</h1>");
    }
    await vendor.api(res, request);
  };
  const decide = (query: URLSearchParams, deny: boolean): URL => {
    const redirect = new URL(query.get("redirect_uri")!);
    redirect.searchParams.set("state", query.get("state")!);
    if (deny) {
      redirect.searchParams.set("error", "access_denied");
      return redirect;
    }
    const code = `synthetic-code-${randomBytes(9).toString("hex")}`;
    const isNew = query.get("client_id") === "dynamic_agent_client";
    const client = isNew ? `oaiapp_${randomBytes(6).toString("hex")}` : query.get("client_id")!;
    codes.set(code, { challenge: query.get("code_challenge")!, nonce: query.get("nonce"), redirect: query.get("redirect_uri")!, client });
    scopes.set(code, query.get("scope")!);
    redirect.searchParams.set("code", code);
    if (isNew) redirect.searchParams.set("client_id", client);
    return redirect;
  };
  const server = http.createServer((req, res) => void handle(req, res).catch(() => res.destroy()));
  return Object.assign(vendor, await listenLoopback(server), {
    to: (path: string) => vendor.requests.filter((request) => request.path === path),
    approve: async (url: string, { deny = false } = {}) => decide(new URL(url).searchParams, deny),
  });
}

const DEFAULT_SCOPE = chatgpt({ issuer: "", api: "" }).scope;
export const TOKEN_PATH = "/api/accounts/oauth/token";

/** The dormant adapter with the addresses of the fake vendor. */
export const chatgptAt = ({ origin }: Listening): VendorAdapter => chatgpt({ issuer: origin, api: `${origin}/v1` });

/** A vendor with a registered application, all three kinds of sign-in, and a quota. */
export function syntheticAt({ origin }: Listening, extra: Partial<VendorAdapter> = {}): VendorAdapter {
  return {
    info: { id: "synthetic", name: "Synthetic vendor", summary: "Exists only in tests.", capabilities: [{ area: "Quota", state: "supported", detail: "Synthetic." }], alternative: "None.", sources: [] },
    action: "Sign in to the synthetic vendor", confirmation: "This account is synthetic.", riskNotice: null, manageUrl: null,
    server: {
      issuer: origin, authorization_endpoint: `${origin}/api/accounts/authorize`, token_endpoint: `${origin}${TOKEN_PATH}`, revocation_endpoint: `${origin}/api/accounts/oauth/revoke`, device_authorization_endpoint: `${origin}/device/code`,
      jwks_uri: `${origin}/.well-known/jwks.json`, id_token_signing_alg_values_supported: ["RS256"],
    },
    flows: ["callback", "paste", "device"], paste: "url", client: { kind: "registered", secret: true }, loopback: false, scope: "use", requiredScopes: ["use"], strictRenewal: false, parameters: {}, hostParameter: null, openid: true, verificationOrigins: [origin], endedCodes: ["refresh_token_reused"],
    inference: { format: "openai-chat", baseUrl: `${origin}/v1`, route: null },
    quota: {
      url: `${origin}/quota`,
      freshMs: 60_000,
      parse: (body) => (body.quotas as any[]).map(({ name, window = null, unit = null, limit = null, used = null, remaining = null, reset = null }) => ({ name, window, unit, limit, used, remaining, resetsAt: reset })),
    },
    ...extra,
  };
}
