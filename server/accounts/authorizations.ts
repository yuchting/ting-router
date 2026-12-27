import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { calculatePKCECodeChallenge, generateRandomCodeVerifier, generateRandomNonce, generateRandomState } from "oauth4webapi";
import { AppError } from "../errors.ts";
import { digest, sameDigest } from "../secrets.ts";
import { ACCOUNT_LIMITS, FLOW_KINDS, type Authorization, type AuthorizationState, type Revocation } from "../../shared/account-types.ts";
import { parseLabel, type Accounts } from "./accounts.ts";
import { startLoopbackListener, type LoopbackListener } from "./loopback-listener.ts";
import { toVendorError, VendorError, type AppCredentials, type DeviceCode, type IssuedTokens, type OAuthClient } from "./oauth-client.ts";
import { createOAuthLogger, maskClientId, safeUrl, summarizeError, type OAuthLogger } from "./oauth-log.ts";
import { isClientId } from "./stored.ts";
import type { VendorAdapter } from "./vendor.ts";

/** Page below the mount to which a vendor sends the browser back. */
export const CALLBACK_PATH = "/oauth-callback";

const LIFETIME_MS = 10 * 60_000;
/** A device code can be valid for longer, but nobody should wait for that. */
const MAX_DEVICE_MS = 15 * 60_000;
/** How long the result of a sign-in stays visible. */
const RESULT_MS = 10 * 60_000;
const MAX_WAITING = 5;
const MAX_KEPT = 50;
const POLL = { shortest: 1, longest: 60, failures: 5 };

export interface AuthorizationOptions {
  lifetimeMs?: number;
  now?: () => number;
  /** Length of a second when waiting for a device code. */
  secondMs?: number;
  logger?: OAuthLogger | undefined;
}

/** Who asks. The sign-in belongs to this admin session and ends with it. */
export interface Requester {
  session: string;
  /** Whether that session still exists. */
  isLive(): boolean;
  /** Origin and mount path with which the console was opened. */
  origin: string;
  basePath: string;
}

/** Everything secret about a sign-in is only here, in memory, and removed when it is used or ends. */
interface Pending {
  state: string;
  nonce: string;
  verifier: string;
  app: AppCredentials;
}

interface RetainedClient {
  clientId: string;
  owner: Buffer;
  isLive(): boolean;
}

interface Entry {
  view: Authorization;
  vendor: VendorAdapter;
  owner: Buffer;
  isLive(): boolean;
  accountId: string | null;
  label: string;
  redirect: string | null;
  reusedIssuedClient: boolean;
  /** Null once it was used or has ended: that is what makes it work only once. */
  pending: Pending | null;
  listener: LoopbackListener | null;
  ended: AbortController;
  timer: NodeJS.Timeout;
}

export interface CallbackAddress {
  address: string;
  /** Why the browser of this admin cannot return there. */
  problem: string | null;
}

/** Where a vendor sends the browser. With a registered application, that is below the public URL. */
export function callbackFor(vendor: VendorAdapter, publicBase: string, port: number, { origin, basePath }: Pick<Requester, "origin" | "basePath">): CallbackAddress {
  if (vendor.fixedRedirect) {
    const address = `http://${vendor.fixedRedirect.host}:${vendor.fixedRedirect.port}${vendor.fixedRedirect.path}`;
    const isLocal = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(new URL(origin).hostname);
    const problem = isLocal ? null : `${vendor.info.name} automatic localhost callback requires opening the console locally. Use the copy/paste or device sign-in flow instead.`;
    return { address, problem };
  }
  if (vendor.loopback) {
    const isLocal = new URL(origin).hostname === "127.0.0.1";
    const base = `${isLocal ? origin : `http://127.0.0.1:${port}`}${basePath}`;
    const problem = isLocal ? null : `${vendor.info.name} returns only to 127.0.0.1. Open ${base}/providers?vendor=${vendor.info.id} instead, on the server itself or through an SSH tunnel with the same port, and sign in there.`;
    return { address: base + CALLBACK_PATH, problem };
  }
  const problem = origin + basePath === publicBase ? null : `The vendor sends the browser to the public address. Open ${publicBase}/providers?vendor=${vendor.info.id} and sign in there.`;
  return { address: publicBase + CALLBACK_PATH, problem };
}

/**
 * Sign-ins in progress. They live in this process only: a restart ends them.
 *
 * Each one is bound to the admin session that began it, to one vendor's fixed
 * endpoints, and to a random state that works once. Whatever way it ends,
 * tokens that were issued but not stored are given back to the vendor.
 *
 * The clock decides whether it is over, not the timer: that only cleans up, and
 * can be late. The session and the time are checked when an answer arrives and
 * once more under the write lock that stores the result.
 */
export class Authorizations {
  private readonly accounts: Accounts;
  private readonly oauth: OAuthClient;
  private readonly host: () => string;
  private readonly options: Required<Omit<AuthorizationOptions, "logger">>;
  private readonly logger: OAuthLogger;
  private readonly entries = new Map<string, Entry>();
  private readonly retainedClients = new Map<string, RetainedClient>();
  private readonly reconsentVendors = new Map<string, { owner: Buffer; isLive(): boolean }>();
  private readonly tasks = new Set<Promise<void>>();

  constructor(accounts: Accounts, oauth: OAuthClient, host: () => string, { lifetimeMs = LIFETIME_MS, secondMs = 1_000, now = Date.now, logger }: AuthorizationOptions = {}) {
    this.accounts = accounts;
    this.oauth = oauth;
    this.host = host;
    this.options = { lifetimeMs, secondMs, now };
    this.logger = logger ?? createOAuthLogger();
  }

  async start(vendor: VendorAdapter, input: Record<string, unknown>, callback: CallbackAddress, requester: Requester): Promise<Authorization> {
    const flow = FLOW_KINDS.find((kind) => kind === input.flow && vendor.flows.includes(kind));
    const accountId = input.accountId ?? null;
    const rejectStart = (code: string, message: string, status: number): never => {
      this.logger.warn("auth.start_rejected", {
        vendor: vendor.info.id,
        flow: typeof input.flow === "string" ? input.flow : undefined,
        code,
        reauth: typeof accountId === "string",
        callback: safeUrl(callback.address),
      });
      throw new AppError(status, code, message);
    };
    if (!flow) rejectStart("unsupported_flow", "This vendor does not support this kind of sign-in.", 422);
    if (input.confirmed !== true) rejectStart("not_confirmed", "Confirm the statement about this account first.", 422);
    if (accountId !== null && typeof accountId !== "string") throw new AppError(400, "invalid_field", '"accountId" must be a string.');
    const known = accountId === null ? null : this.accounts.registration(accountId, vendor.info.id);
    const label = known ? known.label : parseLabel(input.label);
    if (flow === "callback" && callback.problem !== null) rejectStart("callback_unreachable", callback.problem, 409);

    const owner = digest(requester.session);
    const reconsentKey = this.retainedKey(owner, vendor.info.id);
    const reconsent = this.reconsentVendors.get(reconsentKey);
    let forceConsent = false;
    if (reconsent && !reconsent.isLive()) {
      this.reconsentVendors.delete(reconsentKey);
    } else if (reconsent) {
      forceConsent = true;
    }
    let reusedIssuedClient = false;
    let clientId: string;
    if (vendor.client.kind === "registered") {
      const app = this.accounts.app(vendor.info.id);
      if (!app) rejectStart("app_required", "Register an application at the vendor and enter its client ID first.", 409);
      if (flow !== "device" && !vendor.fixedRedirect && app!.callback !== callback.address) {
        rejectStart("callback_changed", `The public address changed, so the vendor would refuse the sign-in. Enter ${callback.address} as the callback address at the vendor, then save the application here again.`, 409);
      }
      clientId = app!.clientId;
    } else if (vendor.client.kind === "public") {
      const override = vendor.client.allowOverride ? this.accounts.app(vendor.info.id) : null;
      clientId = override ? override.clientId : vendor.client.clientId;
    } else {
      if (!vendor.fixedRedirect && known?.redirect && new URL(known.redirect).pathname !== new URL(callback.address).pathname) {
        rejectStart("callback_changed", `This account was registered with the path ${new URL(known.redirect).pathname}, and the vendor accepts no other. Return to that public address, or add the account again as a new one.`, 409);
      }
      if (known) {
        clientId = known.clientId;
      } else {
        const key = this.retainedKey(owner, vendor.info.id);
        const retained = this.retainedClients.get(key);
        if (retained && !retained.isLive()) {
          this.retainedClients.delete(key);
          clientId = vendor.client.entry;
        } else if (retained) {
          reusedIssuedClient = true;
          clientId = retained.clientId;
        } else {
          clientId = vendor.client.entry;
        }
      }
    }
    const app = this.accounts.credentials(vendor, clientId);

    this.sweep();
    // Another sign-in of the same admin at the same vendor was given up.
    for (const entry of this.entries.values()) if (isOpen(entry) && entry.vendor === vendor && sameDigest(entry.owner, owner)) this.end(entry, "canceled", "Replaced by a newer sign-in.");
    this.prune();
    if ([...this.entries.values()].filter(isOpen).length >= MAX_WAITING) rejectStart("too_many_authorizations", "Too many sign-ins are in progress. Finish or cancel one of them.", 409);

    const verifier = vendor.pkce === false ? "" : vendor.pkceBytes ? randomBytes(vendor.pkceBytes).toString("base64url") : generateRandomCodeVerifier();
    const pending: Pending = { state: generateRandomState(), nonce: generateRandomNonce(), verifier, app };
    // Counted from before the vendor is asked, like the lifetime of its code.
    const began = this.options.now();
    const device = flow === "device" ? await this.askForDeviceCode(vendor, app) : null;
    if (!requester.isLive()) throw new AppError(401, "unauthenticated", "Sign in to continue.");

    let listener: LoopbackListener | null = null;
    const holder: { entry: Entry | null } = { entry: null };
    if (flow === "callback" && vendor.fixedRedirect) {
      listener = await startLoopbackListener(
        vendor.fixedRedirect,
        async (params) => {
          const current = holder.entry;
          this.logger.info("loopback.request", {
            authId: current?.view.id,
            vendor: vendor.info.id,
            paramKeys: paramKeys(params),
            hasCode: params.has("code"),
            hasError: params.has("error"),
            hasState: params.has("state"),
            hasClientId: params.has("client_id"),
            callbackScope: params.get("scope") ?? undefined,
          });
          if (!current?.pending || this.hasLapsed(current)) {
            this.logger.warn("loopback.rejected", { authId: current?.view.id, vendor: vendor.info.id, reason: "inactive", status: 409 });
            return { ok: false, status: 409, message: "This sign-in is no longer active." };
          }
          if (!sameDigest(digest(params.get("state") ?? ""), digest(current.pending.state))) {
            this.logger.warn("loopback.rejected", { authId: current.view.id, vendor: vendor.info.id, reason: "state_mismatch", status: 400 });
            return { ok: false, status: 400, message: "The state parameter does not match the active sign-in." };
          }
          await this.complete(current, params);
          return { ok: current.view.state === "completed", message: current.view.state === "completed" ? "The account is signed in." : current.view.message ?? "The sign-in was not completed." };
        },
        { vendor: vendor.info.id, log: this.logger },
      );
    }

    const redirect = device ? null : listener ? listener.redirectUri : callback.address;
    let url: string;
    try {
      url = device ? device.url : await this.authorizationUrl(vendor, pending, redirect!, known !== null || forceConsent);
    } catch (error) {
      if (listener) await listener.close();
      throw error;
    }
    if (!requester.isLive()) {
      if (listener) await listener.close();
      throw new AppError(401, "unauthenticated", "Sign in to continue.");
    }
    const expiresAt = began + (device ? Math.min(device.expiresInMs, MAX_DEVICE_MS) : this.options.lifetimeMs);
    const entry: Entry = {
      view: {
        id: randomUUID(), vendor: vendor.info.id, flow: flow!, state: "waiting", url, userCode: device?.userCode ?? null,
        paste: flow === "paste" ? vendor.paste : null,
        pasteAcceptsCode: flow === "paste" && Boolean(vendor.pasteAcceptsCode),
        redirectHint: flow === "paste" ? redirect : null,
        expiresAt, message: null, accountId: null, revocation: null,
      },
      vendor, owner, isLive: requester.isLive, accountId, label, redirect, reusedIssuedClient, pending, listener, ended: new AbortController(),
      timer: setTimeout(() => this.expire(entry), Math.max(0, expiresAt - this.options.now())).unref(),
    };
    holder.entry = entry;
    this.entries.set(entry.view.id, entry);
    this.logger.info("auth.started", {
      authId: entry.view.id,
      vendor: vendor.info.id,
      flow,
      reauth: known !== null,
      forceConsent: forceConsent ? true : undefined,
      reusedIssuedClient: reusedIssuedClient ? true : undefined,
      accountId: accountId ?? undefined,
      clientKind: vendor.client.kind,
      clientId: maskClientId(app.clientId),
      redirect: redirect ? safeUrl(redirect) : undefined,
      authorizeEndpoint: device ? undefined : safeUrl(url),
      pkce: vendor.pkce !== false,
      openid: String(vendor.openid),
      hasHostParam: Boolean(vendor.hostParameter),
      paramKeys: device ? undefined : paramKeys(new URL(url).searchParams),
      expiresInSec: Math.round((expiresAt - began) / 1000),
      intervalSec: device?.intervalSeconds,
    });
    this.logger.history("oauth.started", { vendor: vendor.info.id, flow: flow! });
    if (device) void this.track(this.poll(entry, device));
    return { ...entry.view };
  }

  get(id: string, session: string): Authorization {
    return { ...this.find(id, session).view };
  }

  cancel(id: string, session: string): Authorization {
    const entry = this.find(id, session);
    if (isOpen(entry)) this.end(entry, "canceled", "Canceled.");
    return { ...entry.view };
  }

  /** The query with which the browser arrived at the callback page. */
  async completeCallback(query: unknown, session: string): Promise<Authorization> {
    const parameters = new URLSearchParams(bounded(query));
    const presented = digest(parameters.get("state") ?? "");
    const owner = digest(session);
    const entry = [...this.entries.values()].find(({ pending, view, owner: other }) => pending !== null && view.flow === "callback" && sameDigest(other, owner) && sameDigest(digest(pending.state), presented));
    const matched = Boolean(entry && !this.hasLapsed(entry));
    this.logger.info("auth.callback_received", {
      matched,
      vendor: entry?.vendor.info.id,
      authId: entry?.view.id,
      paramKeys: paramKeys(parameters),
      hasCode: parameters.has("code"),
      hasError: parameters.has("error"),
      hasState: parameters.has("state"),
      callbackScope: parameters.get("scope") ?? undefined,
    });
    // The same answer for a wrong, foreign, used, canceled and expired one.
    if (!entry || !matched) {
      this.logger.warn("auth.callback_rejected", { vendor: entry?.vendor.info.id, authId: entry?.view.id, reason: "authorization_unknown" });
      throw new AppError(409, "authorization_unknown", "This sign-in is not known, was used already, was canceled, has expired, or was started in another session. Start again.");
    }
    return this.complete(entry, parameters);
  }

  /** What the admin copied from the vendor's page. An address is only taken apart here, never opened. */
  async completePaste(id: string, input: unknown, session: string): Promise<Authorization> {
    const entry = this.find(id, session);
    const text = bounded(input).trim();
    const isUrl = /^https?:\/\//i.test(text);
    this.logger.info("auth.paste_received", {
      authId: entry.view.id,
      vendor: entry.vendor.info.id,
      pasteMode: entry.view.paste,
      isUrl,
      inputLen: text.length,
    });
    const rejectPaste = (reason: string, extra: Record<string, unknown> = {}) => {
      this.logger.warn("auth.paste_rejected", {
        authId: entry.view.id,
        vendor: entry.vendor.info.id,
        reason,
        expectedRedirect: entry.redirect ? safeUrl(entry.redirect) : undefined,
        ...extra,
      });
    };
    if (entry.view.flow !== "paste") {
      rejectPaste("unsupported_flow");
      throw new AppError(409, "unsupported_flow", "Nothing can be entered for this sign-in.");
    }
    if (!entry.pending) {
      rejectPaste("not_pending");
      throw new AppError(409, "authorization_unknown", "This sign-in was used already, was canceled, or has expired. Start again.");
    }
    if (entry.view.paste === "code") {
      if (!/^[\x21-\x7e]{1,2048}$/.test(text)) {
        rejectPaste("invalid_code");
        throw new AppError(422, "invalid_code", "Enter the one-time code exactly as the vendor shows it.");
      }
      this.logger.info("auth.paste_accepted", { authId: entry.view.id, vendor: entry.vendor.info.id, hasCode: true, codeLen: text.length });
      return this.complete(entry, new URLSearchParams({ code: text, state: entry.pending.state }));
    }
    if (entry.vendor.pasteAcceptsCode && !isUrl) {
      if (!/^[\x21-\x7e]{1,2048}$/.test(text)) {
        rejectPaste("invalid_code");
        throw new AppError(422, "invalid_code", "Enter the one-time code or the complete callback URL.");
      }
      const hashAt = text.indexOf("#");
      if (hashAt !== -1) {
        const codeState = text.slice(hashAt + 1);
        if (!sameDigest(digest(codeState), digest(entry.pending.state))) {
          rejectPaste("code_state_mismatch", { hasHash: true });
          throw new AppError(409, "authorization_unknown", "This code belongs to another sign-in. Copy the code of the current one.");
        }
      }
      this.logger.info("auth.paste_accepted", { authId: entry.view.id, vendor: entry.vendor.info.id, hasCode: true, codeLen: text.length, hasHash: hashAt !== -1 });
      return this.complete(entry, new URLSearchParams({ code: text, state: entry.pending.state }));
    }
    const expected = new URL(entry.redirect!);
    const url = URL.canParse(text) ? new URL(text) : null;
    const allowClaudeHash = entry.vendor.tokenProtocol === "json-claude";
    const equivalentLoopback =
      entry.vendor.fixedRedirect != null &&
      url !== null &&
      url.protocol === "http:" &&
      expected.protocol === "http:" &&
      url.port === expected.port &&
      url.pathname === expected.pathname &&
      isLoopbackHost(url.hostname) &&
      isLoopbackHost(expected.hostname);
    const originMatches = url !== null && (equivalentLoopback || (url.origin === expected.origin && url.pathname === expected.pathname));
    if (!url || !originMatches || url.username !== "" || url.password !== "" || (!allowClaudeHash && url.hash !== "")) {
      rejectPaste("invalid_callback", {
        pastedUrl: url ? safeUrl(url.href) : undefined,
        paramKeys: url ? paramKeys(url.searchParams) : undefined,
        hasHash: url ? url.hash !== "" : undefined,
      });
      throw new AppError(422, "invalid_callback", `Copy the complete address that the browser shows at the end. It begins with ${entry.redirect}.`);
    }
    const params = new URLSearchParams(url.search);
    if (allowClaudeHash && url.hash.length > 1) {
      const hashState = url.hash.slice(1);
      if (!params.get("state")) params.set("state", hashState);
    }
    // A typing mistake or an address of an earlier attempt does not use up this one.
    if (!sameDigest(digest(params.get("state") ?? ""), digest(entry.pending.state))) {
      rejectPaste("state_mismatch", {
        pastedUrl: safeUrl(url.href),
        paramKeys: paramKeys(params),
        hasHash: url.hash !== "",
      });
      throw new AppError(409, "authorization_unknown", "This address belongs to another sign-in. Copy the address of the current one.");
    }
    const issuedClient = params.get("client_id");
    const code = params.get("code");
    this.logger.info("auth.paste_accepted", {
      authId: entry.view.id,
      vendor: entry.vendor.info.id,
      redirect: entry.redirect ? safeUrl(entry.redirect) : undefined,
      pastedUrl: safeUrl(url.href),
      paramKeys: paramKeys(params),
      hasCode: params.has("code"),
      codeLen: code !== null ? code.length : undefined,
      codeHasWhitespace: code !== null ? /\s/.test(code) : undefined,
      hasError: params.has("error"),
      hasClientId: params.has("client_id"),
      issuedClientId: issuedClient ? maskClientId(issuedClient) : undefined,
      callbackScope: params.get("scope") ?? undefined,
    });
    return this.complete(entry, params);
  }

  /** Ends the sign-ins of sessions that no longer exist, and those whose time is over. */
  sweep(): void {
    for (const entry of this.entries.values()) this.hasLapsed(entry);
    for (const [key, retained] of this.retainedClients) {
      if (!retained.isLive()) this.retainedClients.delete(key);
    }
    for (const [key, entry] of this.reconsentVendors) {
      if (!entry.isLive()) this.reconsentVendors.delete(key);
    }
  }

  async close(): Promise<void> {
    for (const entry of this.entries.values()) {
      if (isOpen(entry)) this.end(entry, "canceled", "The server stopped.");
      clearTimeout(entry.timer);
    }
    this.retainedClients.clear();
    this.reconsentVendors.clear();
    await Promise.all(this.tasks);
  }

  private async askForDeviceCode(vendor: VendorAdapter, app: AppCredentials): Promise<DeviceCode> {
    try {
      return await this.oauth.deviceCode(vendor, app);
    } catch (error) {
      const { code, kind, message } = toVendorError(error);
      this.logger.warn("auth.device_code_failed", { vendor: vendor.info.id, code, kind });
      this.logger.history("oauth.failed", { vendor: vendor.info.id, flow: "device", code });
      throw new AppError(kind === "temporary" ? 503 : 502, "authorization_failed", message);
    }
  }

  private async authorizationUrl(vendor: VendorAdapter, { state, nonce, verifier, app }: Pending, redirect: string, returning: boolean): Promise<string> {
    const endpoint = await this.oauth.authorizationEndpoint(vendor);
    const url = new URL(endpoint);
    const includeNonce = vendor.sendNonce ?? vendor.openid === true;
    const parameters: Record<string, string> = {
      ...vendor.parameters,
      ...vendor.authorizeParameters,
      ...(returning ? vendor.reauthParameters : undefined),
      response_type: "code",
      client_id: app.clientId,
      redirect_uri: redirect,
      scope: vendor.scope,
      state,
      ...(vendor.pkce === false ? {} : { code_challenge: await calculatePKCECodeChallenge(verifier), code_challenge_method: "S256" }),
      ...(includeNonce ? { nonce } : {}),
      ...(vendor.client.kind === "issued" && app.clientId === vendor.client.entry ? vendor.client.parameters : {}),
      ...(vendor.hostParameter ? { [vendor.hostParameter]: this.host() } : {}),
    };
    for (const [name, value] of Object.entries(parameters)) url.searchParams.set(name, value);
    // Encode spaces as %20 rather than + to match native OAuth clients (e.g. Codex, xAI).
    url.search = url.search.replaceAll("+", "%20");
    return url.href;
  }

  private async complete(entry: Entry, parameters: URLSearchParams): Promise<Authorization> {
    // Taken before anything is awaited, so that a second request finds nothing.
    const pending = entry.pending!;
    entry.pending = null;
    entry.view.state = "exchanging";
    const { vendor } = entry;
    await this.track(
      this.settle(entry, async () => {
        const issued = parameters.getAll("client_id");
        const isNew = vendor.client.kind === "issued" && pending.app.clientId === vendor.client.entry;
        let checked: URLSearchParams;
        try {
          checked = this.oauth.checkResponse(vendor, pending.app.clientId, parameters, pending.state);
        } catch (error) {
          if (
            error instanceof VendorError &&
            vendor.client.kind === "issued" &&
            entry.accountId === null &&
            entry.reusedIssuedClient &&
            (error.code === "invalid_client" || error.code === "unauthorized_client")
          ) {
            this.clearRetainedClient(entry.owner, vendor.info.id, entry.view.id, error.code);
          }
          throw error;
        }
        // A new registration brings its ID along. An existing one must not turn into another.
        if (isNew ? issued.length !== 1 || !isClientId(issued[0]) || issued[0] === pending.app.clientId : issued.some((id) => id !== pending.app.clientId)) {
          this.logger.warn("auth.callback_validation_failed", {
            authId: entry.view.id,
            vendor: vendor.info.id,
            reason: isNew ? "invalid_issued_client_id" : "client_id_mismatch",
            issuedClientCount: issued.length,
            issuedClientId: issued[0] ? maskClientId(issued[0]) : undefined,
          });
          throw new VendorError("vendor_answer_invalid", "refused", "The vendor's answer has no valid client ID, so it was not used.");
        }
        if (!checked.get("code")) {
          this.logger.warn("auth.callback_validation_failed", {
            authId: entry.view.id,
            vendor: vendor.info.id,
            reason: "missing_code",
            issuedClientCount: issued.length,
            issuedClientId: issued[0] ? maskClientId(issued[0]) : undefined,
          });
          throw new VendorError("vendor_answer_invalid", "refused", "The vendor's answer contains no code.");
        }
        const app = isNew ? { ...pending.app, clientId: issued[0]! } : pending.app;
        this.logger.info("auth.exchange_start", {
          authId: entry.view.id,
          vendor: vendor.info.id,
          flow: entry.view.flow,
          tokenProtocol: vendor.tokenProtocol ?? "oauth4webapi",
          isNewDynamicClient: isNew,
          clientId: maskClientId(app.clientId),
          redirect: entry.redirect ? safeUrl(entry.redirect) : undefined,
        });
        let tokens: IssuedTokens;
        try {
          tokens = await this.oauth.exchange(vendor, app, checked, entry.redirect!, pending.verifier, pending.nonce, pending.state);
        } catch (error) {
          if (error instanceof VendorError) {
            if (error.code === "reconsent_required" && vendor.reauthParameters) {
              this.markReconsentRequired(entry.owner, vendor.info.id, entry.isLive, entry.view.id);
            }
            if (vendor.client.kind === "issued" && entry.accountId === null) {
              if (isNew && error.code === "invalid_grant") {
                this.retainIssuedClient(entry.owner, vendor.info.id, app.clientId, entry.isLive, entry.view.id);
              } else if (entry.reusedIssuedClient && (error.code === "invalid_client" || error.code === "unauthorized_client")) {
                this.clearRetainedClient(entry.owner, vendor.info.id, entry.view.id, error.code);
              }
            }
          }
          throw error;
        }
        return { app, tokens };
      }),
    );
    return { ...entry.view };
  }

  /** Asks the vendor at the interval it wants until the code was entered. */
  private async poll(entry: Entry, { deviceCode, intervalSeconds }: DeviceCode): Promise<void> {
    const { vendor } = entry;
    const { app } = entry.pending!;
    let interval = Math.min(Math.max(intervalSeconds, POLL.shortest), POLL.longest);
    let pendingLogged = false;
    for (let failures = 0; ; ) {
      try {
        await delay(interval * this.options.secondMs, undefined, { signal: entry.ended.signal, ref: false });
      } catch {
        return;
      }
      if (this.hasLapsed(entry)) return;
      let tokens: IssuedTokens;
      try {
        tokens = await this.oauth.deviceTokens(vendor, app, deviceCode);
      } catch (error) {
        const failure = toVendorError(error);
        if (this.hasLapsed(entry)) return this.reportRevocation(entry, failure.revocation);
        if (failure.code === "authorization_pending") {
          if (!pendingLogged) {
            pendingLogged = true;
            this.logger.info("auth.device_poll_pending", { authId: entry.view.id, vendor: vendor.info.id, intervalSec: interval });
          }
          failures = 0;
          continue;
        }
        if (failure.code === "slow_down") {
          interval = Math.min(interval + 5, POLL.longest);
          this.logger.info("auth.device_poll_slow_down", { authId: entry.view.id, vendor: vendor.info.id, intervalSec: interval });
          continue;
        }
        if (failure.revocation === null && failure.kind === "temporary" && ++failures < POLL.failures) {
          interval = Math.min(interval * 2, POLL.longest);
          this.logger.warn("auth.device_poll_retry", { authId: entry.view.id, vendor: vendor.info.id, code: failure.code, attempt: failures, intervalSec: interval });
          continue;
        }
        this.logger.warn("auth.device_poll_failed", { authId: entry.view.id, vendor: vendor.info.id, code: failure.code, kind: failure.kind, revocation: failure.revocation });
        this.logger.history("oauth.failed", { vendor: vendor.info.id, flow: "device", code: failure.code });
        this.end(entry, failure.code === "expired_token" ? "expired" : "failed", failure.message);
        return this.reportRevocation(entry, failure.revocation);
      }
      this.logger.info("auth.device_poll_authorized", { authId: entry.view.id, vendor: vendor.info.id });
      if (isOpen(entry)) entry.view.state = "exchanging";
      entry.pending = null;
      return this.settle(entry, async () => ({ app, tokens }));
    }
  }

  /** Stores the tokens, unless the sign-in was canceled, or its session or time ended, while the vendor answered. */
  private async settle(entry: Entry, exchange: () => Promise<{ app: AppCredentials; tokens: IssuedTokens }>): Promise<void> {
    const { vendor, accountId, label, redirect } = entry;
    const assertOpen = () => {
      if (this.hasLapsed(entry)) throw new AppError(409, "authorization_ended", "The sign-in has ended.");
    };
    let issued: Awaited<ReturnType<typeof exchange>> | null = null;
    let kept = false;
    try {
      issued = await exchange();
      assertOpen();
      const { account, usable } = this.accounts.store(vendor, { accountId, label, clientId: issued.app.clientId, redirect }, issued.tokens, assertOpen);
      if (vendor.client.kind === "issued" && accountId === null) {
        this.retainedClients.delete(this.retainedKey(entry.owner, vendor.info.id));
      }
      kept = usable;
      entry.view.accountId = account.id;
      if (usable) {
        this.reconsentVendors.delete(this.retainedKey(entry.owner, vendor.info.id));
        this.logger.info("auth.completed", {
          authId: entry.view.id,
          vendor: vendor.info.id,
          flow: entry.view.flow,
          accountId: account.id,
          clientId: maskClientId(issued.app.clientId),
          scopeCount: issued.tokens.scopes.length,
          renewable: issued.tokens.refreshToken !== null,
          expiresInSec: Math.round((issued.tokens.expiresAt - this.options.now()) / 1000),
          hasSubject: issued.tokens.subject !== null,
          hasIdentity: issued.tokens.identity !== null,
          hasEarliestRefreshAt: issued.tokens.meta?.earliestRefreshAt !== undefined,
        });
        this.logger.history("oauth.completed", { vendor: vendor.info.id, flow: entry.view.flow });
        this.end(entry, "completed", null);
      } else {
        if (vendor.reauthParameters) {
          this.markReconsentRequired(entry.owner, vendor.info.id, entry.isLive, entry.view.id);
        }
        this.logger.warn("auth.permission_missing", {
          authId: entry.view.id,
          vendor: vendor.info.id,
          flow: entry.view.flow,
          accountId: account.id,
          grantedScopes: issued.tokens.scopes.join(","),
          requiredScopes: vendor.requiredScopes.join(","),
        });
        this.logger.history("oauth.failed", { vendor: vendor.info.id, flow: entry.view.flow, code: "permission_missing" });
        this.end(entry, "failed", "You are signed in, but the required permission was not granted. Sign in to this account again and allow it.");
      }
    } catch (error) {
      if (error instanceof VendorError) this.reportRevocation(entry, error.revocation);
      const code = error instanceof VendorError || error instanceof AppError ? error.code : "unexpected";
      const kind = error instanceof VendorError ? error.kind : undefined;
      const revocation = error instanceof VendorError ? error.revocation : undefined;
      const lapsed = this.hasLapsed(entry);
      const message = error instanceof AppError || error instanceof VendorError ? error.message : null;
      const logFields = {
        authId: entry.view.id,
        vendor: vendor.info.id,
        flow: entry.view.flow,
        code,
        kind,
        revocation,
        lapsed,
        ...summarizeError(error),
      };
      if (message === null) this.logger.error("auth.failed", logFields);
      else this.logger.warn("auth.failed", logFields);
      this.logger.history("oauth.failed", { vendor: vendor.info.id, flow: entry.view.flow, code });
      if (!lapsed) this.end(entry, "failed", message ?? "The sign-in could not be stored.");
      if (message === null) console.error("sign-in failed:", error instanceof Error ? error.name : "unknown error");
    } finally {
      if (issued && !kept) {
        this.reportRevocation(entry, "pending");
        const revocation = await this.oauth.revoke(vendor, issued.app, issued.tokens);
        this.reportRevocation(entry, revocation);
        this.logger.info("auth.cleanup_revoke", { authId: entry.view.id, vendor: vendor.info.id, revocation });
      }
    }
  }

  private track(task: Promise<void>): Promise<void> {
    this.tasks.add(task);
    return task.finally(() => this.tasks.delete(task));
  }

  private find(id: string, session: string): Entry {
    const entry = this.entries.get(id);
    if (!entry || !sameDigest(entry.owner, digest(session))) throw new AppError(404, "not_found", "Sign-in not found.");
    this.hasLapsed(entry);
    return entry;
  }

  /** Whether the sign-in has ended. One whose session or time is over ends here, even if its timer has not fired. */
  private hasLapsed(entry: Entry): boolean {
    if (!isOpen(entry)) return true;
    if (!entry.isLive()) this.end(entry, "canceled", "The admin session ended.");
    else if (this.options.now() >= entry.view.expiresAt) this.expire(entry);
    return !isOpen(entry);
  }

  private expire(entry: Entry): void {
    this.end(entry, "expired", "The sign-in was not finished in time. Start again.");
  }

  /** Only the fixed word is kept, nothing that the vendor wrote. */
  private reportRevocation(entry: Entry, revocation: Revocation | null): void {
    entry.view.revocation = revocation;
  }

  private end(entry: Entry, state: AuthorizationState, message: string | null): void {
    const wasOpen = isOpen(entry);
    if (wasOpen && (state === "canceled" || state === "expired")) {
      this.logger.info("auth.ended", { authId: entry.view.id, vendor: entry.vendor.info.id, flow: entry.view.flow, state, reason: message });
      this.logger.history("oauth.ended", { vendor: entry.vendor.info.id, flow: entry.view.flow, outcome: state });
    }
    entry.pending = null;
    entry.ended.abort();
    if (entry.listener) {
      const listener = entry.listener;
      entry.listener = null;
      void this.track(listener.close());
    }
    clearTimeout(entry.timer);
    // The address contains the state, and neither it nor the code is of any more use.
    Object.assign(entry.view, { state, message, url: "", userCode: null });
    entry.timer = setTimeout(() => this.entries.delete(entry.view.id), RESULT_MS).unref();
  }

  private retainedKey(owner: Buffer, vendorId: string): string {
    return `${owner.toString("hex")}|${vendorId}`;
  }

  private retainIssuedClient(owner: Buffer, vendorId: string, clientId: string, isLive: () => boolean, authId: string): void {
    const key = this.retainedKey(owner, vendorId);
    if (!this.retainedClients.has(key) && this.retainedClients.size >= MAX_KEPT) {
      const oldest = this.retainedClients.keys().next().value;
      if (oldest !== undefined) this.retainedClients.delete(oldest);
    }
    this.retainedClients.set(key, { clientId, owner, isLive });
    this.logger.info("auth.retained_issued_client", { authId, vendor: vendorId, clientId: maskClientId(clientId) });
  }

  private clearRetainedClient(owner: Buffer, vendorId: string, authId: string, reason: string): void {
    if (this.retainedClients.delete(this.retainedKey(owner, vendorId))) {
      this.logger.info("auth.cleared_retained_client", { authId, vendor: vendorId, reason });
    }
  }

  private markReconsentRequired(owner: Buffer, vendorId: string, isLive: () => boolean, authId: string): void {
    const key = this.retainedKey(owner, vendorId);
    if (!this.reconsentVendors.has(key) && this.reconsentVendors.size >= MAX_KEPT) {
      const oldest = this.reconsentVendors.keys().next().value;
      if (oldest !== undefined) this.reconsentVendors.delete(oldest);
    }
    this.reconsentVendors.set(key, { owner, isLive });
    this.logger.info("auth.reconsent_required", { authId, vendor: vendorId });
  }

  private prune(): void {
    for (const [id, entry] of this.entries) {
      if (this.entries.size < MAX_KEPT) return;
      if (!isOpen(entry)) {
        clearTimeout(entry.timer);
        this.entries.delete(id);
      }
    }
  }
}

function paramKeys(params: URLSearchParams): string {
  return [...new Set(params.keys())].sort().join(",");
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1";
}

function isOpen({ view }: Entry): boolean {
  return view.state === "waiting" || view.state === "exchanging";
}

function bounded(value: unknown): string {
  if (typeof value !== "string" || value === "" || value.length > ACCOUNT_LIMITS.pasted) throw new AppError(422, "invalid_callback", `Enter 1 to ${ACCOUNT_LIMITS.pasted} characters.`);
  return value;
}
