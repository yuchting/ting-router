import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { calculatePKCECodeChallenge, generateRandomCodeVerifier, generateRandomNonce, generateRandomState } from "oauth4webapi";
import { AppError } from "../errors.ts";
import { digest, sameDigest } from "../secrets.ts";
import { ACCOUNT_LIMITS, FLOW_KINDS, type Authorization, type AuthorizationState, type Revocation } from "../../shared/account-types.ts";
import { parseLabel, type Accounts } from "./accounts.ts";
import { startLoopbackListener, type LoopbackListener } from "./loopback-listener.ts";
import { toVendorError, VendorError, type AppCredentials, type DeviceCode, type IssuedTokens, type OAuthClient } from "./oauth-client.ts";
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

interface Entry {
  view: Authorization;
  vendor: VendorAdapter;
  owner: Buffer;
  isLive(): boolean;
  accountId: string | null;
  label: string;
  redirect: string | null;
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
  private readonly options: Required<AuthorizationOptions>;
  private readonly entries = new Map<string, Entry>();
  private readonly tasks = new Set<Promise<void>>();

  constructor(accounts: Accounts, oauth: OAuthClient, host: () => string, { lifetimeMs = LIFETIME_MS, secondMs = 1_000, now = Date.now }: AuthorizationOptions = {}) {
    this.accounts = accounts;
    this.oauth = oauth;
    this.host = host;
    this.options = { lifetimeMs, secondMs, now };
  }

  async start(vendor: VendorAdapter, input: Record<string, unknown>, callback: CallbackAddress, requester: Requester): Promise<Authorization> {
    const flow = FLOW_KINDS.find((kind) => kind === input.flow && vendor.flows.includes(kind));
    if (!flow) throw new AppError(422, "unsupported_flow", "This vendor does not support this kind of sign-in.");
    if (input.confirmed !== true) throw new AppError(422, "not_confirmed", "Confirm the statement about this account first.");
    const accountId = input.accountId ?? null;
    if (accountId !== null && typeof accountId !== "string") throw new AppError(400, "invalid_field", '"accountId" must be a string.');
    const known = accountId === null ? null : this.accounts.registration(accountId, vendor.info.id);
    const label = known ? known.label : parseLabel(input.label);
    if (flow === "callback" && callback.problem !== null) throw new AppError(409, "callback_unreachable", callback.problem);

    let clientId: string;
    if (vendor.client.kind === "registered") {
      const app = this.accounts.app(vendor.info.id);
      if (!app) throw new AppError(409, "app_required", "Register an application at the vendor and enter its client ID first.");
      if (flow !== "device" && !vendor.fixedRedirect && app.callback !== callback.address) {
        throw new AppError(409, "callback_changed", `The public address changed, so the vendor would refuse the sign-in. Enter ${callback.address} as the callback address at the vendor, then save the application here again.`);
      }
      clientId = app.clientId;
    } else if (vendor.client.kind === "public") {
      const override = vendor.client.allowOverride ? this.accounts.app(vendor.info.id) : null;
      clientId = override ? override.clientId : vendor.client.clientId;
    } else {
      if (!vendor.fixedRedirect && known?.redirect && new URL(known.redirect).pathname !== new URL(callback.address).pathname) {
        throw new AppError(409, "callback_changed", `This account was registered with the path ${new URL(known.redirect).pathname}, and the vendor accepts no other. Return to that public address, or add the account again as a new one.`);
      }
      clientId = known ? known.clientId : vendor.client.entry;
    }
    const app = this.accounts.credentials(vendor, clientId);

    this.sweep();
    const owner = digest(requester.session);
    // Another sign-in of the same admin at the same vendor was given up.
    for (const entry of this.entries.values()) if (isOpen(entry) && entry.vendor === vendor && sameDigest(entry.owner, owner)) this.end(entry, "canceled", "Replaced by a newer sign-in.");
    this.prune();
    if ([...this.entries.values()].filter(isOpen).length >= MAX_WAITING) throw new AppError(409, "too_many_authorizations", "Too many sign-ins are in progress. Finish or cancel one of them.");

    const verifier = vendor.pkce === false ? "" : vendor.pkceBytes ? randomBytes(vendor.pkceBytes).toString("base64url") : generateRandomCodeVerifier();
    const pending: Pending = { state: generateRandomState(), nonce: generateRandomNonce(), verifier, app };
    // Counted from before the vendor is asked, like the lifetime of its code.
    const began = this.options.now();
    const device = flow === "device" ? await this.askForDeviceCode(vendor, app) : null;
    if (!requester.isLive()) throw new AppError(401, "unauthenticated", "Sign in to continue.");

    let listener: LoopbackListener | null = null;
    const holder: { entry: Entry | null } = { entry: null };
    if (flow === "callback" && vendor.fixedRedirect) {
      listener = await startLoopbackListener(vendor.fixedRedirect, async (params) => {
        const current = holder.entry;
        if (!current?.pending || this.hasLapsed(current)) {
          return { ok: false, status: 409, message: "This sign-in is no longer active." };
        }
        if (!sameDigest(digest(params.get("state") ?? ""), digest(current.pending.state))) {
          return { ok: false, status: 400, message: "The state parameter does not match the active sign-in." };
        }
        await this.complete(current, params);
        return { ok: current.view.state === "completed", message: current.view.state === "completed" ? "The account is signed in." : current.view.message ?? "The sign-in was not completed." };
      });
    }

    const redirect = device ? null : listener ? listener.redirectUri : callback.address;
    let url: string;
    try {
      url = device ? device.url : await this.authorizationUrl(vendor, pending, redirect!, known !== null);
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
        id: randomUUID(), vendor: vendor.info.id, flow, state: "waiting", url, userCode: device?.userCode ?? null,
        paste: flow === "paste" ? vendor.paste : null,
        pasteAcceptsCode: flow === "paste" && Boolean(vendor.pasteAcceptsCode),
        redirectHint: flow === "paste" ? redirect : null,
        expiresAt, message: null, accountId: null, revocation: null,
      },
      vendor, owner, isLive: requester.isLive, accountId, label, redirect, pending, listener, ended: new AbortController(),
      timer: setTimeout(() => this.expire(entry), Math.max(0, expiresAt - this.options.now())).unref(),
    };
    holder.entry = entry;
    this.entries.set(entry.view.id, entry);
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
    // The same answer for a wrong, foreign, used, canceled and expired one.
    if (!entry || this.hasLapsed(entry)) throw new AppError(409, "authorization_unknown", "This sign-in is not known, was used already, was canceled, has expired, or was started in another session. Start again.");
    return this.complete(entry, parameters);
  }

  /** What the admin copied from the vendor's page. An address is only taken apart here, never opened. */
  async completePaste(id: string, input: unknown, session: string): Promise<Authorization> {
    const entry = this.find(id, session);
    const text = bounded(input).trim();
    if (entry.view.flow !== "paste") throw new AppError(409, "unsupported_flow", "Nothing can be entered for this sign-in.");
    if (!entry.pending) throw new AppError(409, "authorization_unknown", "This sign-in was used already, was canceled, or has expired. Start again.");
    if (entry.view.paste === "code") {
      if (!/^[\x21-\x7e]{1,2048}$/.test(text)) throw new AppError(422, "invalid_code", "Enter the one-time code exactly as the vendor shows it.");
      return this.complete(entry, new URLSearchParams({ code: text, state: entry.pending.state }));
    }
    if (entry.vendor.pasteAcceptsCode && !/^https?:\/\//i.test(text)) {
      if (!/^[\x21-\x7e]{1,2048}$/.test(text)) throw new AppError(422, "invalid_code", "Enter the one-time code or the complete callback URL.");
      const hashAt = text.indexOf("#");
      if (hashAt !== -1) {
        const codeState = text.slice(hashAt + 1);
        if (!sameDigest(digest(codeState), digest(entry.pending.state))) {
          throw new AppError(409, "authorization_unknown", "This code belongs to another sign-in. Copy the code of the current one.");
        }
      }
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
      throw new AppError(422, "invalid_callback", `Copy the complete address that the browser shows at the end. It begins with ${entry.redirect}.`);
    }
    const params = new URLSearchParams(url.search);
    if (allowClaudeHash && url.hash.length > 1) {
      const hashState = url.hash.slice(1);
      if (!params.get("state")) params.set("state", hashState);
    }
    // A typing mistake or an address of an earlier attempt does not use up this one.
    if (!sameDigest(digest(params.get("state") ?? ""), digest(entry.pending.state))) {
      throw new AppError(409, "authorization_unknown", "This address belongs to another sign-in. Copy the address of the current one.");
    }
    return this.complete(entry, params);
  }

  /** Ends the sign-ins of sessions that no longer exist, and those whose time is over. */
  sweep(): void {
    for (const entry of this.entries.values()) this.hasLapsed(entry);
  }

  async close(): Promise<void> {
    for (const entry of this.entries.values()) {
      if (isOpen(entry)) this.end(entry, "canceled", "The server stopped.");
      clearTimeout(entry.timer);
    }
    await Promise.all(this.tasks);
  }

  private async askForDeviceCode(vendor: VendorAdapter, app: AppCredentials): Promise<DeviceCode> {
    try {
      return await this.oauth.deviceCode(vendor, app);
    } catch (error) {
      const { kind, message } = toVendorError(error);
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
      ...(vendor.client.kind === "issued" && !returning ? vendor.client.parameters : {}),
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
        const checked = this.oauth.checkResponse(vendor, pending.app.clientId, parameters, pending.state);
        // A new registration brings its ID along. An existing one must not turn into another.
        if (isNew ? issued.length !== 1 || !isClientId(issued[0]) || issued[0] === pending.app.clientId : issued.some((id) => id !== pending.app.clientId)) {
          throw new VendorError("vendor_answer_invalid", "refused", "The vendor's answer has no valid client ID, so it was not used.");
        }
        if (!checked.get("code")) throw new VendorError("vendor_answer_invalid", "refused", "The vendor's answer contains no code.");
        const app = isNew ? { ...pending.app, clientId: issued[0]! } : pending.app;
        return { app, tokens: await this.oauth.exchange(vendor, app, checked, entry.redirect!, pending.verifier, pending.nonce, pending.state) };
      }),
    );
    return { ...entry.view };
  }

  /** Asks the vendor at the interval it wants until the code was entered. */
  private async poll(entry: Entry, { deviceCode, intervalSeconds }: DeviceCode): Promise<void> {
    const { vendor } = entry;
    const { app } = entry.pending!;
    let interval = Math.min(Math.max(intervalSeconds, POLL.shortest), POLL.longest);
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
          failures = 0;
          continue;
        }
        if (failure.code === "slow_down") {
          interval = Math.min(interval + 5, POLL.longest);
          continue;
        }
        if (failure.revocation === null && failure.kind === "temporary" && ++failures < POLL.failures) {
          interval = Math.min(interval * 2, POLL.longest);
          continue;
        }
        this.end(entry, failure.code === "expired_token" ? "expired" : "failed", failure.message);
        return this.reportRevocation(entry, failure.revocation);
      }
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
      kept = usable;
      entry.view.accountId = account.id;
      if (usable) this.end(entry, "completed", null);
      else this.end(entry, "failed", "You are signed in, but the required permission was not granted. Sign in to this account again and allow it.");
    } catch (error) {
      if (error instanceof VendorError) this.reportRevocation(entry, error.revocation);
      const message = error instanceof AppError || error instanceof VendorError ? error.message : null;
      if (!this.hasLapsed(entry)) this.end(entry, "failed", message ?? "The sign-in could not be stored.");
      if (message === null) console.error("sign-in failed:", error instanceof Error ? error.name : "unknown error");
    } finally {
      if (issued && !kept) {
        this.reportRevocation(entry, "pending");
        this.reportRevocation(entry, await this.oauth.revoke(vendor, issued.app, issued.tokens));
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
