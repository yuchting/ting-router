import { EgressError, type Egress } from "../egress.ts";
import { AppError } from "../errors.ts";
import { closeBody } from "../inference/sse.ts";
import { USER_AGENT } from "../outbound-headers.ts";
import { readBounded } from "../provider-client.ts";
import type { Account, QuotaItem, QuotaReport, QuotaState } from "../../shared/account-types.ts";
import type { Accounts } from "./accounts.ts";
import { parseVendorUrl } from "./oauth-client.ts";
import type { VendorAdapter } from "./vendor.ts";

const TIMEOUT_MS = 30_000;
const MAX_BYTES = 256 * 1024;
const MAX_ITEMS = 50;
/** Between two readings of one account, whoever asks for them. */
const INTERVAL_MS = 60_000;
const BACKOFF_MS = { first: 60_000, longest: 60 * 60_000 };

interface Reading {
  items: QuotaItem[];
  readAt: number | null;
  problem: { state: "rate_limited" | "failed" | "authentication_required"; message: string } | null;
  failures: number;
  nextAt: number;
}

/**
 * Quantities that vendors report about their accounts. They are read only when
 * an admin asks, kept in memory, and shown as reported: nothing is estimated
 * from the usage records, and what is missing stays missing.
 */
export class Quotas {
  private readonly egress: Egress;
  private readonly accounts: Accounts;
  private readonly vendors: ReadonlyMap<string, VendorAdapter>;
  private readonly now: () => number;
  private readonly readings = new Map<string, Reading>();
  private readonly running = new Map<string, Promise<void>>();

  constructor(egress: Egress, accounts: Accounts, vendors: ReadonlyMap<string, VendorAdapter>, now: () => number = Date.now) {
    this.egress = egress;
    this.accounts = accounts;
    this.vendors = vendors;
    this.now = now;
  }

  /** Whether any vendor of this server reports a quota. */
  get isSupported(): boolean {
    return [...this.vendors.values()].some(({ quota }) => quota !== null);
  }

  list(): QuotaReport[] {
    const accounts = this.accounts.list();
    for (const id of this.readings.keys()) if (!accounts.some((account) => account.id === id)) this.readings.delete(id);
    return accounts.map((account) => this.report(account));
  }

  /** Before the earliest time, the last result is returned again. */
  async refresh(id: string): Promise<QuotaReport> {
    const account = this.accounts.get(id);
    const source = this.vendors.get(account.vendor)?.quota;
    if (source && account.status === "active" && (this.readings.get(id)?.nextAt ?? 0) <= this.now()) {
      let reading = this.running.get(id);
      if (!reading) {
        reading = this.read(id, source).finally(() => this.running.delete(id));
        this.running.set(id, reading);
      }
      await reading;
    }
    return this.report(this.accounts.get(id));
  }

  private async read(id: string, source: NonNullable<VendorAdapter["quota"]>): Promise<void> {
    const before = this.readings.get(id);
    const failed = (state: NonNullable<Reading["problem"]>["state"], message: string, wait = 0) => {
      const failures = (before?.failures ?? 0) + 1;
      const backoff = Math.min(BACKOFF_MS.first * 2 ** (failures - 1), BACKOFF_MS.longest);
      this.readings.set(id, { items: before?.items ?? [], readAt: before?.readAt ?? null, problem: { state, message }, failures, nextAt: this.now() + Math.min(Math.max(backoff, wait), BACKOFF_MS.longest) });
    };
    try {
      const access = await this.accounts.access(id);
      const spec = source.buildRequest?.({ token: access.token, refreshToken: access.grant.refreshToken, meta: access.grant.meta });
      const rawUrl = spec?.url ?? source.url;
      const baseOrigin = new URL(source.url).origin;
      if (!URL.canParse(rawUrl) || new URL(rawUrl).origin !== baseOrigin) {
        return failed("failed", "The quota endpoint did not match the vendor origin.");
      }
      const response = await this.egress.request({
        url: parseVendorUrl(rawUrl),
        method: spec?.method ?? source.method ?? "GET",
        headers: { accept: "application/json", authorization: `Bearer ${access.token}`, "user-agent": USER_AGENT, "accept-encoding": "identity", ...spec?.headers },
        ...(spec?.body === undefined ? {} : { body: spec.body }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      response.body.on("error", () => undefined);
      const { statusCode: status } = response;
      if (status !== 200) await closeBody(response.body);
      if (status === 429) return failed("rate_limited", "The vendor asks for fewer readings.", retryAfter(response.headers["retry-after"], this.now()));
      if (status === 401 || status === 403) return failed("authentication_required", `The vendor refused to report quotas for this account (status ${status}). Sign in again if this does not change.`);
      if (status !== 200) return failed("failed", `The vendor answered with status ${status}.`);
      let items: QuotaItem[];
      try {
        items = source.parse(JSON.parse(await readBounded(response.body, MAX_BYTES)) as Record<string, unknown>);
        if (items.length > MAX_ITEMS || !items.every(isPlain)) throw new Error("unexpected quantities");
      } catch (error) {
        if (error instanceof EgressError) throw error;
        return failed("failed", "The vendor's answer does not have the documented form, so nothing is shown from it.");
      }
      const now = this.now();
      this.readings.set(id, { items, readAt: now, problem: null, failures: 0, nextAt: now + INTERVAL_MS });
    } catch (error) {
      if (error instanceof AppError && error.code === "account_authentication_required") return failed("authentication_required", error.message);
      if (error instanceof AppError || error instanceof EgressError) return failed("failed", error.message);
      throw error;
    }
  }

  private report({ id, label, identity, vendor: vendorId, vendorName, status }: Account): QuotaReport {
    const vendor = this.vendors.get(vendorId);
    const reading = this.readings.get(id);
    const now = this.now();
    const [state, message] = ((): [QuotaState, string | null] => {
      if (!vendor?.quota) return ["unsupported", vendor?.info.capabilities.find(({ area }) => area === "Quota")?.detail ?? "This release cannot use accounts of this vendor, so nothing is known about its quota."];
      if (status !== "active") return ["authentication_required", "Sign in to this account again on the Providers page."];
      if (!reading) return ["never", null];
      if (reading.problem && reading.readAt === null) return [reading.problem.state, reading.problem.message];
      const isExpired = reading.items.length > 0 && reading.items.every(({ resetsAt }) => resetsAt !== null && resetsAt <= now);
      if (isExpired) return ["expired", "The reported periods have ended, so these numbers no longer apply."];
      if (reading.problem) return [reading.problem.state === "failed" ? "stale" : reading.problem.state, `${reading.problem.message} The numbers are from the last successful reading.`];
      if (now - reading.readAt! > vendor.quota.freshMs) return ["stale", "These numbers are old. Read them again."];
      return ["current", reading.items.length === 0 ? "The vendor reported no quantities for this account." : null];
    })();
    return { account: { id, label, identity, vendor: vendorId, vendorName }, state, message, items: vendor?.quota ? (reading?.items ?? []) : [], readAt: reading?.readAt ?? null, nextAt: reading && reading.nextAt > now ? reading.nextAt : null, manageUrl: vendor?.manageUrl ?? null };
  }
}

function retryAfter(value: unknown, now: number): number {
  if (typeof value !== "string") return 0;
  if (/^\d{1,7}$/.test(value)) return Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? 0 : Math.max(0, at - now);
}

/** Names and units are shown to the admin, and quantities are plain decimal numbers. */
function isPlain({ name, window, unit, limit, used, remaining, resetsAt }: QuotaItem): boolean {
  const isText = (text: string | null) => text === null || (text.length >= 1 && text.length <= 100 && !/\p{C}/u.test(text));
  const isAmount = (text: string | null) => text === null || /^-?\d{1,30}(?:\.\d{1,30})?$/.test(text);
  return name !== null && [name, window, unit].every(isText) && [limit, used, remaining].every(isAmount) && (resetsAt === null || (Number.isSafeInteger(resetsAt) && resetsAt > 0));
}
