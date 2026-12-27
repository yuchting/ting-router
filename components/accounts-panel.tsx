"use client";

import { Ban, Bot, Check, CheckCircle2, ChevronDown, ChevronUp, Copy, ExternalLink, FlaskConical, KeyRound, Loader2, Plus, RefreshCw, SlidersHorizontal, Trash2, X, XCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { accountTag, type Account, type Capability, type CapabilityState, type RefreshResult, type Revocation, type Vendor, type VendorHeaderEntry } from "../shared/account-types.ts";
import { PROVIDER_LIMITS, unservedReason, type ModelMapping, type ModelTestResult, type Provider, type SecretKeyState } from "../shared/provider-types.ts";
import { AuthorizationDialog } from "./authorization-dialog.tsx";
import { Dialog } from "./dialog.tsx";
import { usePanelLoading } from "./page-sections.tsx";
import { REVOCATIONS } from "./revocations.ts";
import { Badge, Button, Card, DataTable, ErrorText, Field, Notice, SectionHeader, SectionTitle, Select, Switch, TABLE_CELL, TABLE_ROW } from "./ui.tsx";
import { LINK, time } from "./usage-format.ts";
import { formValue, request, useAction } from "./use-request.ts";
import { VendorIcon } from "./vendor-icon.tsx";

interface State {
  keyState: SecretKeyState;
  vendors: Vendor[];
  accounts: Account[];
  /** Registered applications of vendors that this release does not have. */
  unusedApps: { vendor: string; clientId: string }[];
}

const STATUS: Record<Account["status"], string> = { active: "signed in", authentication_required: "sign-in required", unsupported: "unavailable, this release cannot use it" };
const CAPABILITY: Record<CapabilityState, string> = { supported: "supported", documented: "exists, not used here", unavailable: "not available" };
const TEST_OUTCOMES: Record<ModelTestResult["outcome"], string> = { passed: "Test passed", incomplete: "Test incomplete", failed: "Test failed" };

/** The label, with a part of the account's ID if another account has the same one, as after two sign-ins with the suggested name. */
function nameOf({ id, label }: Account, all: readonly Account[]): string {
  return all.some((other) => other.id !== id && other.label === label) ? `${label} (${accountTag(id)})` : label;
}

/** Loads what is stored here. No vendor is asked. */
function useAccounts(withProviders = false) {
  const { busy, error, run } = useAction();
  const [state, setState] = useState<State | null>(null);
  const [providers, setProviders] = useState<Provider[] | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const load = async () => {
    if (withProviders) {
      const [accountsData, providersData] = await Promise.all([
        request<State>("GET", "accounts"),
        request<{ keyState: SecretKeyState; providers: Provider[] }>("GET", "providers"),
      ]);
      setState(accountsData);
      setProviders(providersData.providers);
    } else {
      setState(await request<State>("GET", "accounts"));
    }
  };
  const act = (action: () => Promise<string | null>) =>
    void run(async () => {
      setMessage(null);
      const text = await action();
      await load();
      setMessage(text);
    });
  useEffect(() => {
    void run(load);
  }, []);
  return { state, providers, busy, error, message, act, reload: () => run(load), setProviders };
}

const KEY_FILE_PROBLEM = "The provider key file is missing or unusable, so stored sign-ins cannot be used and new ones cannot be stored.";

/** The section of the Providers page. Everything about one vendor is on a view of its own. */
export function OAuthProviders() {
  const { state, busy, error, message, act } = useAccounts();
  usePanelLoading(state !== null || error !== null);
  const usable = state?.vendors.filter((vendor) => vendor.signIn) ?? [];
  const others = state?.vendors.filter((vendor) => !vendor.signIn) ?? [];
  // Left by another release. They can still be ended and removed.
  const leftover = state?.accounts.filter((account) => !usable.some(({ id }) => id === account.vendor)) ?? [];
  return (
    <>
      <SectionHeader id="oauth-providers" title="OAuth Providers" />
      <ErrorText>{error}</ErrorText>
      <div role="status">{message && <Notice>{message}</Notice>}</div>
      {state && usable.length === 0 && <p className="mb-200 max-w-narrow">Account sign-in is unavailable in this release.</p>}
      {usable.length > 0 && (
        <ul aria-labelledby="oauth-providers" className="mb-300 grid grid-cols-1 gap-150 xs:grid-cols-2 md:grid-cols-4 md:gap-200">
          {usable.map(({ id, name }) => {
            const activeCount = state?.accounts.filter((account) => account.vendor === id && account.status === "active").length ?? 0;
            return (
              <li key={id}>
                <a href={`./providers?vendor=${id}`} className="flex h-full min-h-touch items-center gap-150 rounded-lg border border-line bg-surface p-200 font-medium text-ink shadow-raised transition-colors hover:border-line-input hover:bg-surface-sunken">
                  <VendorIcon vendor={id} />
                  <span className="min-w-0 flex-1">
                    <span className="block break-words">{name}</span>
                    {activeCount > 0 && (
                      <span className="mt-050 block">
                        <Badge tone="success">{activeCount} Connected</Badge>
                      </span>
                    )}
                  </span>
                </a>
              </li>
            );
          })}
        </ul>
      )}
      {others.length > 0 && (
        <Card title="Unavailable vendors">
          <p className="mb-200">Their accounts cannot be used. Each page says why, and what works instead.</p>
          <ul className="flex flex-wrap gap-x-200 gap-y-100">
            {others.map(({ id, name }) => <li key={id}><a className={LINK} href={`./providers?vendor=${id}`}>{name}</a></li>)}
          </ul>
        </Card>
      )}
      {leftover.length > 0 && (
        <Card title="Accounts that this release cannot use">
          <ul className="space-y-300">
            {leftover.map((account) => (
              <AccountItem key={account.id} account={account} index={0} name={nameOf(account, state!.accounts)} vendor={null} provider={null} busy={busy} act={act} onSignIn={() => undefined} />
            ))}
          </ul>
        </Card>
      )}
      {state && state.unusedApps.length > 0 && (
        <Card title="Unused registered applications">
          <p className="mb-200">This release cannot use them. Their secrets are still stored until you delete them here.</p>
          <ul className="space-y-100">
            {state.unusedApps.map(({ vendor, clientId }) => (
              <li key={vendor} className="flex flex-wrap items-center gap-100">
                <span>{vendor}: <code className="break-all">{clientId}</code></span>
                <Button quiet size="sm" disabled={busy} aria-label={`Delete the application of ${vendor}`} onClick={() => act(async () => {
                  await request("DELETE", `accounts/apps/${vendor}`);
                  return "The application was deleted.";
                })}>Delete</Button>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </>
  );
}

/** One vendor: consolidated single-page view of Connections, Custom Headers, Available Models, and capabilities. */
export function VendorDetail({ id }: { id: string }) {
  const { state, providers, busy, error, message, act, reload } = useAccounts(true);
  /** The account to sign in again, or null for a new one, while the dialog is open. */
  const [signingIn, setSigningIn] = useState<{ account: Account | null } | null>(null);
  const [addingModel, setAddingModel] = useState(false);

  const vendor = state?.vendors.find((candidate) => candidate.id === id) ?? null;
  const signIn = vendor?.signIn ?? null;
  const accounts = state?.accounts.filter((account) => account.vendor === id) ?? [];
  const activeAccounts = accounts.filter((account) => account.status === "active");
  const vendorProviders = (providers ?? []).filter((provider) => provider.account?.vendor === id);
  const isMissingApp = signIn !== null && signIn.needsApp && !signIn.appOptional && !signIn.app;

  return (
    <>
      <p className="mb-200"><a className={LINK} href="./providers">All providers</a></p>
      <ErrorText>{error}</ErrorText>
      {state && !vendor && accounts.length === 0 && <p>This vendor does not exist.</p>}
      {/* Its providers link here, so what an earlier release has stored can still be looked at and removed. */}
      {state && !vendor && accounts.length > 0 && (
        <>
          <SectionTitle>{id}</SectionTitle>
          <div role="status">{message && <Notice>{message}</Notice>}</div>
          <Card title="Accounts that this release cannot use">
            <p className="mb-200">This release does not know the vendor of these accounts, so their models are not served. To remove an account, first delete the providers that use it.</p>
            <ul className="space-y-300">
              {accounts.map((account, index) => (
                <AccountItem key={account.id} account={account} index={index} name={nameOf(account, state.accounts)} vendor={null} provider={null} busy={busy} act={act} onSignIn={() => undefined} />
              ))}
            </ul>
          </Card>
        </>
      )}
      {vendor && (
        <>
          <div className="mb-200 flex flex-wrap items-center gap-150">
            <VendorIcon vendor={vendor.id} />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-150">
                <h2 className="min-w-0 break-words text-heading-md font-semibold text-ink">{vendor.name}</h2>
                {signIn?.manageUrl && (
                  <a className={`${LINK} inline-flex items-center gap-050 text-body-sm`} href={signIn.manageUrl} target="_blank" rel="noopener noreferrer">
                    Manage usage
                    <ExternalLink aria-hidden="true" className="size-150 shrink-0" />
                  </a>
                )}
              </div>
              <p className="text-body-sm text-ink-subtle tabular-nums">
                {accounts.length} {accounts.length === 1 ? "connection" : "connections"}
              </p>
            </div>
          </div>

          <div role="status">{message && <Notice>{message}</Notice>}</div>
          {signIn?.riskNotice && <Notice>{signIn.riskNotice}</Notice>}
          {signIn && state && !["unused", "ready"].includes(state.keyState) && <Notice>{KEY_FILE_PROBLEM}</Notice>}

          {!signIn ? (
            <Card title="Unavailable">
              <p className="mb-200">{vendor.summary}</p>
              <VendorFacts vendor={vendor} defaultOpen />
            </Card>
          ) : (
            <>
              <Card title="Connections">
                {accounts.length === 0 ? (
                  <p className="mb-200 text-body-md text-ink-subtle">No accounts yet.</p>
                ) : (
                  <ul className="mb-200 divide-y divide-line-subtle">
                    {accounts.map((account, index) => {
                      const primaryProvider = vendorProviders.find((provider) => provider.account?.id === account.id) ?? null;
                      return (
                        <AccountItem
                          key={account.id}
                          account={account}
                          index={index}
                          name={nameOf(account, state!.accounts)}
                          vendor={vendor}
                          provider={primaryProvider}
                          busy={busy}
                          act={act}
                          onSignIn={() => setSigningIn({ account })}
                        />
                      );
                    })}
                  </ul>
                )}

                <div className="space-y-200">
                  {signIn.needsApp && !signIn.appOptional && <AppForm key={signIn.app?.clientId ?? ""} vendor={vendor} busy={busy} act={act} />}
                  {isMissingApp ? (
                    <p className="text-body-sm text-ink-subtle">Save the registered application first. Then you can sign in.</p>
                  ) : (
                    <Button disabled={busy} onClick={() => setSigningIn({ account: null })}>
                      <Plus aria-hidden="true" className="size-200 shrink-0" />
                      {signIn.action}
                    </Button>
                  )}
                  {signIn.needsApp && signIn.appOptional && (
                    <details className="rounded-md border border-line-subtle bg-surface-sunken p-150">
                      <summary className="cursor-pointer font-medium text-ink">Custom OAuth client (optional)</summary>
                      <div className="mt-150 space-y-150">
                        <p className="text-body-sm text-ink-subtle">Built-in desktop client credentials are used by default. Save a custom client ID and secret here only if you want to override them.</p>
                        <AppForm key={signIn.app?.clientId ?? ""} vendor={vendor} busy={busy} act={act} />
                        {signIn.app && (
                          <Button quiet disabled={busy} onClick={() => act(async () => {
                            await request("DELETE", `accounts/apps/${vendor.id}`);
                            return "Reset to the built-in OAuth client.";
                          })}>Reset to built-in client</Button>
                        )}
                      </div>
                    </details>
                  )}
                </div>
              </Card>

              {signIn.inference && (
                <VendorCustomHeaders vendor={vendor} busy={busy} act={act} />
              )}

              {signIn.inference && (
                <VendorModelsCard
                  accounts={activeAccounts}
                  allAccounts={state!.accounts}
                  vendorProviders={vendorProviders}
                  busy={busy}
                  act={act}
                  onAddModel={() => setAddingModel(true)}
                />
              )}

              <section className="mb-300 rounded-lg border border-line bg-surface p-200 shadow-raised md:p-300">
                <p className="mb-150 text-body-sm text-ink-subtle">{vendor.summary}</p>
                <VendorFacts vendor={vendor} defaultOpen={false} />
              </section>
            </>
          )}
        </>
      )}

      {vendor && signingIn && (
        <AuthorizationDialog
          vendor={vendor}
          account={signingIn.account}
          onClose={(done) => {
            setSigningIn(null);
            act(async () => done);
          }}
        />
      )}
      {vendor && addingModel && activeAccounts.length > 0 && (
        <AddCustomModelDialog
          vendor={vendor}
          activeAccounts={activeAccounts}
          allAccounts={state!.accounts}
          onAdded={async () => {
            setAddingModel(false);
            await reload();
          }}
          onClose={() => setAddingModel(false)}
        />
      )}
    </>
  );
}

/** What a refresh has done, in one sentence for each thing that matters to the admin. */
function describeRefresh(name: string, { outcome, found, added, message, provider }: RefreshResult): string {
  const reason = provider && unservedReason(provider);
  const unchanged = added === 0 ? "Nothing was changed." : null;
  const stored = provider && added > 0 ? `New models are stored with the provider "${provider.name}"` : null;
  const parts = outcome === "failed" || outcome === "unsupported"
    ? [outcome === "failed" ? "The refresh failed." : null, message, unchanged]
    : [`${found} models found, ${added} added.`, stored && (reason === null ? `${stored}. They can be used now with an active API key, and selected on the Combo Models page.` : `${stored}, but not served, because ${reason}.`), message];
  return `${name}: ${parts.filter((part) => part !== null).join(" ")}`;
}

const REFRESH_NOTE = "refresh-note";

interface ActionProps {
  busy: boolean;
  act(action: () => Promise<string | null>): void;
}

function AccountItem({
  account,
  index,
  name: label,
  vendor,
  provider,
  busy,
  act,
  onSignIn,
}: ActionProps & { account: Account; index: number; name: string; vendor: Vendor | null; provider: Provider | null; onSignIn(): void }) {
  const [naming, setNaming] = useState(false);
  /** Shown with the account, because the top of the page can be out of sight. */
  const [refreshed, setRefreshed] = useState<string | null>(null);
  const { id, status, signedIn } = account;
  const refresh = async () => {
    setRefreshed(null);
    try {
      setRefreshed(describeRefresh(label, await request<RefreshResult>("POST", `accounts/${id}/models`, {})));
    } catch (cause) {
      setRefreshed(`${label}: ${cause instanceof Error ? cause.message : "The request failed."}`);
    }
    return null;
  };
  const isActive = status === "active";
  const facts: [string, string][] = [
    ["Account", account.identity ?? "not reported"],
    ["Last checked", account.checkedAt === null ? "never" : time(account.checkedAt)],
    ["Access until", !isActive || account.expiresAt === null ? "no access" : `${time(account.expiresAt)}${account.renewable ? ", renewed automatically when used" : ", then a new sign-in is needed"}`],
  ];
  return (
    <li data-testid="account" aria-label={label} className="py-200 first:pt-0 last:pb-0">
      <div className="mb-100 flex flex-wrap items-center justify-between gap-100">
        <div className="flex flex-wrap items-center gap-100">
          <KeyRound aria-hidden="true" className="size-200 shrink-0 text-ink-subtle" />
          <h3 className="text-heading-xs font-semibold text-ink">{label}</h3>
          <Badge tone={isActive ? "success" : status === "unsupported" ? "neutral" : "warning"}>{STATUS[status]}</Badge>
          <Badge tone="neutral" dot={false}>OAuth</Badge>
          <span className="text-body-sm text-ink-subtle tabular-nums">#{index + 1}</span>
        </div>
        {provider && (
          <Switch
            ariaLabel={`Toggle ${provider.name}`}
            checked={provider.enabled}
            disabled={busy}
            onChange={(next) => act(async () => {
              await request("PATCH", `providers/${provider.id}`, { enabled: next });
              return null;
            })}
          />
        )}
      </div>
      <dl className="mb-150 grid grid-cols-1 gap-x-200 gap-y-050 sm:grid-cols-facts">
        {facts.map(([name, value]) => (
          <div key={name} className="contents">
            <dt className="text-ink-subtle">{name}</dt>
            <dd className="break-words text-ink">{value}</dd>
          </div>
        ))}
        <dt className="text-ink-subtle">Providers</dt>
        <dd className="text-ink">{account.providers.length === 0 ? "none" : account.providers.map(({ id: providerId, name }) => (
          <span key={providerId} className="mr-150">
            <a className={LINK} href={`./providers?id=${providerId}`}>{name}</a>{account.disabledProviders.includes(providerId) && " (disabled, not served)"}
          </span>
        ))}</dd>
      </dl>
      {account.problem && <Notice>{account.problem.message}</Notice>}
      <div className="flex flex-wrap items-center gap-100">
        {vendor && !isActive && <Button disabled={busy} onClick={onSignIn}>Sign in again</Button>}
        {isActive && vendor?.signIn?.inference && <Button disabled={busy} aria-label={`Refresh Models for ${label}`} aria-describedby={REFRESH_NOTE} onClick={() => act(refresh)}>Refresh Models</Button>}
        {isActive && vendor?.signIn?.inference && account.providers.length === 0 && !naming && <Button quiet disabled={busy} onClick={() => setNaming(true)}>Use as provider</Button>}
        {isActive && account.renewable && <Button quiet disabled={busy} aria-label={`Check ${label} now`} onClick={() => act(async () => {
          const { account: next } = await request<{ account: Account }>("POST", `accounts/${id}/check`, {});
          return next.status === "active" && !next.problem ? "The vendor confirmed the account." : null;
        })}>Check now</Button>}
        {signedIn && <Button quiet disabled={busy} aria-label={`Disconnect ${label}`} onClick={() => {
          if (!window.confirm(`Disconnect "${label}"? Its models stop working, and its stored tokens are deleted. Answers that are being sent are finished.`)) return;
          act(async () => `Disconnected. ${REVOCATIONS[(await request<{ revocation: Revocation }>("POST", `accounts/${id}/disconnect`, {})).revocation]}`);
        }}>Disconnect</Button>}
        {account.providers.length === 0 && <Button quiet disabled={busy} aria-label={`Remove ${label}`} onClick={() => {
          if (!window.confirm(`Remove "${label}"?`)) return;
          act(async () => {
            const { revocation } = await request<{ revocation: Revocation }>("DELETE", `accounts/${id}`);
            return revocation === "nothing" ? "Removed." : `Removed. ${REVOCATIONS[revocation]}`;
          });
        }}>Remove</Button>}
      </div>
      <div role="status">{refreshed && <Notice>{refreshed}</Notice>}</div>
      {naming && (
        <form
          method="post"
          className="mt-200 flex max-w-form-md flex-wrap items-end gap-100"
          onSubmit={(event) => {
            event.preventDefault();
            const name = formValue(event.currentTarget, "name");
            act(async () => {
              const { provider: created } = await request<{ provider: Provider }>("POST", `accounts/${id}/provider`, { name });
              window.location.assign(`./providers?id=${created.id}`);
              return null;
            });
          }}
        >
          <div className="min-w-0 flex-1">
            <Field label="Name of the new provider" name="name" defaultValue={account.label} maxLength={80} autoComplete="off" required />
          </div>
          <Button type="submit" disabled={busy}>Create provider</Button>
        </form>
      )}
    </li>
  );
}

interface EditableHeaderRow {
  key: number;
  name: string;
  value: string;
}

function VendorCustomHeaders({ vendor, busy, act }: ActionProps & { vendor: Vendor }) {
  const signIn = vendor.signIn!;
  const [expanded, setExpanded] = useState(false);
  const [rows, setRows] = useState<EditableHeaderRow[]>(() => signIn.customHeaders.map((entry, key) => ({ ...entry, key })));
  const [localError, setLocalError] = useState<string | null>(null);
  const defaultMap = new Map(signIn.defaultHeaders.map((entry) => [entry.name.toLowerCase(), entry.value]));

  const syncFromVendor = (entries: readonly VendorHeaderEntry[]) => {
    setRows(entries.map((entry, key) => ({ ...entry, key })));
    setLocalError(null);
  };

  useEffect(() => {
    syncFromVendor(signIn.customHeaders);
  }, [vendor.id, signIn.customHeaders]);

  const editRow = (key: number, change: Partial<EditableHeaderRow>) => {
    setRows((all) => all.map((row) => (row.key === key ? { ...row, ...change } : row)));
  };

  return (
    <section className="mb-300 rounded-lg border border-line bg-surface p-200 shadow-raised md:p-300">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((open) => !open)}
        className="flex w-full items-center justify-between gap-150 text-left"
      >
        <span className="flex items-center gap-100">
          <SlidersHorizontal aria-hidden="true" className="size-200 shrink-0 text-ink-subtle" />
          <h2 className="text-heading-sm font-semibold text-ink">Custom Headers</h2>
          {signIn.hasCustomHeaders && <Badge tone="success">Active</Badge>}
        </span>
        {expanded ? <ChevronUp aria-hidden="true" className="size-200 shrink-0 text-ink-subtle" /> : <ChevronDown aria-hidden="true" className="size-200 shrink-0 text-ink-subtle" />}
      </button>

      {expanded && (
        <div className="mt-200 border-t border-line-subtle pt-200">
          <p className="mb-200 text-body-sm text-ink-subtle">
            Built-in headers for {vendor.name} are pre-populated below. Edit, remove, or add headers for all accounts of this vendor. Untouched defaults follow future updates.
          </p>
          <div className="space-y-100">
            {rows.map((row, index) => {
              const lower = row.name.trim().toLowerCase();
              const isModified = defaultMap.has(lower) && row.value !== defaultMap.get(lower);
              return (
                <div key={row.key} className="flex flex-wrap items-center gap-100">
                  <input
                    aria-label={`Header name ${index + 1}`}
                    value={row.name}
                    placeholder="Header-Name"
                    spellCheck={false}
                    onChange={(event) => editRow(row.key, { name: event.target.value })}
                    className="h-control-md w-full rounded-md border border-line-input bg-surface px-150 font-mono text-body-md text-ink placeholder:text-ink-subtle sm:w-fact-label"
                  />
                  <input
                    aria-label={`Header value ${index + 1}`}
                    value={row.value}
                    placeholder="Value"
                    spellCheck={false}
                    onChange={(event) => editRow(row.key, { value: event.target.value })}
                    className={`h-control-md min-w-0 flex-1 rounded-md border bg-surface px-150 font-mono text-body-md text-ink placeholder:text-ink-subtle ${
                      isModified ? "border-line-warning" : "border-line-input"
                    }`}
                  />
                  <button
                    type="button"
                    aria-label={`Remove header ${row.name || index + 1}`}
                    title="Remove header"
                    onClick={() => setRows((all) => all.filter((entry) => entry.key !== row.key))}
                    className="inline-flex size-400 shrink-0 items-center justify-center rounded-md text-ink-subtle transition-colors hover:bg-danger-subtle hover:text-danger"
                  >
                    <Trash2 aria-hidden="true" className="size-200" />
                  </button>
                </div>
              );
            })}
          </div>
          {rows.length === 0 && (
            <p className="mb-100 rounded-md border border-dashed border-line bg-surface-sunken px-200 py-150 text-body-sm text-ink-subtle">
              All built-in headers are removed. Save to apply, or Reset to restore defaults.
            </p>
          )}
          <ErrorText>{localError}</ErrorText>
          <div className="mt-200 flex flex-wrap items-center justify-between gap-100">
            <Button
              quiet
              size="sm"
              disabled={busy || rows.length >= PROVIDER_LIMITS.headers}
              onClick={() => setRows((all) => [...all, { key: Math.max(-1, ...all.map((entry) => entry.key)) + 1, name: "", value: "" }])}
            >
              <Plus aria-hidden="true" className="size-200 shrink-0" />
              Add header
            </Button>
            <div className="flex flex-wrap gap-100">
              <Button quiet size="sm" disabled={busy} onClick={() => syncFromVendor(signIn.defaultHeaders)}>Reset</Button>
              <Button
                size="sm"
                disabled={busy}
                onClick={() => {
                  const headers = rows.filter((row) => row.name.trim() !== "" || row.value.trim() !== "").map(({ name, value }) => ({ name: name.trim(), value: value.trim() }));
                  setLocalError(null);
                  act(async () => {
                    await request("PUT", `accounts/vendors/${vendor.id}/headers`, { headers });
                    return "Custom headers saved.";
                  });
                }}
              >
                Save
              </Button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function VendorModelsCard({
  accounts,
  allAccounts,
  vendorProviders,
  busy,
  act,
  onAddModel,
}: ActionProps & { accounts: Account[]; allAccounts: Account[]; vendorProviders: Provider[]; onAddModel(): void }) {
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, ModelTestResult & { alias: string }>>({});
  const [lastTestId, setLastTestId] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const entries: { provider: Provider; model: ModelMapping }[] = vendorProviders.flatMap((provider) =>
    provider.models.map((model) => ({ provider, model })),
  );
  const anyEnabled = vendorProviders.some((provider) => provider.enabled);

  const copyAlias = async (model: ModelMapping) => {
    try {
      await navigator.clipboard.writeText(model.alias);
      setCopiedId(model.id);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopiedId(null), 1500);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  };

  const refreshAll = () =>
    act(async () => {
      setRefreshingAll(true);
      try {
        const lines: string[] = [];
        for (const account of accounts) {
          const result = await request<RefreshResult>("POST", `accounts/${account.id}/models`, {});
          lines.push(describeRefresh(nameOf(account, allAccounts), result));
        }
        return lines.join(" ");
      } finally {
        setRefreshingAll(false);
      }
    });

  const toggleAll = () =>
    act(async () => {
      const targetEnabled = !anyEnabled;
      for (const provider of vendorProviders) {
        if (provider.enabled !== targetEnabled) {
          await request("PATCH", `providers/${provider.id}`, { enabled: targetEnabled });
        }
      }
      return targetEnabled ? "All providers for this vendor were enabled." : "All providers for this vendor were disabled.";
    });

  const testEntry = (provider: Provider, model: ModelMapping) => {
    setTestingId(model.id);
    setLastTestId(model.id);
    act(async () => {
      try {
        const result = await request<ModelTestResult>("POST", `providers/${provider.id}/test`, { upstreamModel: model.upstreamModel, acceptCost: true });
        setTestResults((current) => ({ ...current, [model.id]: { ...result, alias: model.alias } }));
      } finally {
        setTestingId(null);
      }
      return null;
    });
  };

  const lastTest = lastTestId ? testResults[lastTestId] : null;

  return (
    <Card
      title="Available Models"
      action={(
        <>
          <Button quiet size="sm" disabled={busy || refreshingAll || accounts.length === 0} onClick={refreshAll}>
            <RefreshCw aria-hidden="true" className={`size-200 shrink-0 ${refreshingAll ? "animate-spin" : ""}`} />
            {refreshingAll ? "Refreshing..." : "Refresh"}
          </Button>
          {vendorProviders.length > 0 && (
            <Button quiet size="sm" disabled={busy} onClick={toggleAll}>
              <Ban aria-hidden="true" className="size-200 shrink-0" />
              {anyEnabled ? "Disable All" : "Enable All"}
            </Button>
          )}
        </>
      )}
    >
      {accounts.length > 0 && (
        <p id={REFRESH_NOTE} className="mb-200 text-body-sm text-ink-subtle">
          Refresh Models asks the vendor for the models of one account and stores new ones with its provider. Not everything that is found has to be served: active API keys can use a model, directly or in a Combo, only if it was stored and its provider is enabled. Models of a disabled provider can be selected in Combos, but are skipped. A refresh never enables a provider.
        </p>
      )}
      {lastTest && (
        <Notice tone={lastTest.outcome === "passed" ? "success" : "warning"}>
          <span data-testid="model-test" className="text-body-sm">
            {TEST_OUTCOMES[lastTest.outcome]} for {lastTest.alias}: {lastTest.message} ({lastTest.status === null ? "no response" : `status ${lastTest.status}`}, {lastTest.durationMs} ms)
          </span>
        </Notice>
      )}
      <div className="grid grid-cols-1 gap-150 sm:grid-cols-2 lg:grid-cols-3">
        {entries.map(({ provider, model }) => {
          const test = testResults[model.id];
          const isTesting = testingId === model.id;
          const borderTone = test?.outcome === "passed"
            ? "border-success-line"
            : test?.outcome === "failed"
              ? "border-danger-line"
              : test?.outcome === "incomplete"
                ? "border-line-warning"
                : "border-line";
          return (
            <div
              key={model.id}
              data-testid="vendor-model"
              className={`flex min-w-0 items-start gap-100 rounded-md border bg-surface px-150 py-100 transition-colors ${borderTone} ${provider.enabled ? "" : "opacity-70"}`}
            >
              {test?.outcome === "passed" ? (
                <CheckCircle2 aria-hidden="true" className="mt-025 size-200 shrink-0 text-success-ink" />
              ) : test?.outcome === "failed" ? (
                <XCircle aria-hidden="true" className="mt-025 size-200 shrink-0 text-danger" />
              ) : (
                <Bot aria-hidden="true" className="mt-025 size-200 shrink-0 text-ink-subtle" />
              )}
              <div className="min-w-0 flex-1">
                <code className="block truncate rounded-sm bg-surface-sunken px-075 py-025 text-body-sm text-ink" title={model.alias}>
                  {model.alias}
                </code>
                <p className="mt-050 truncate text-body-sm text-ink-subtle" title={model.upstreamModel}>
                  {model.upstreamModel}{vendorProviders.length > 1 ? ` · ${provider.name}` : ""}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-050">
                <button
                  type="button"
                  aria-label={`Test ${model.alias}`}
                  title="Test model"
                  disabled={busy || !provider.credentialsReadable}
                  onClick={() => testEntry(provider, model)}
                  className="inline-flex size-300 items-center justify-center rounded-sm text-ink-subtle transition-colors hover:bg-surface-subtle hover:text-ink disabled:opacity-50"
                >
                  {isTesting ? <Loader2 aria-hidden="true" className="size-200 animate-spin" /> : <FlaskConical aria-hidden="true" className="size-200" />}
                </button>
                <button
                  type="button"
                  aria-label={`Copy ${model.alias}`}
                  title="Copy public name"
                  onClick={() => void copyAlias(model)}
                  className="inline-flex size-300 items-center justify-center rounded-sm text-ink-subtle transition-colors hover:bg-surface-subtle hover:text-ink"
                >
                  {copiedId === model.id ? <Check aria-hidden="true" className="size-200 text-success-ink" /> : <Copy aria-hidden="true" className="size-200" />}
                </button>
                <button
                  type="button"
                  aria-label={`Remove ${model.alias}`}
                  title="Remove model"
                  disabled={busy}
                  onClick={() => act(async () => {
                    await request("DELETE", `providers/${provider.id}/models/${model.id}`);
                    return null;
                  })}
                  className="inline-flex size-300 items-center justify-center rounded-sm text-ink-subtle transition-colors hover:bg-danger-subtle hover:text-danger disabled:opacity-50"
                >
                  <X aria-hidden="true" className="size-200" />
                </button>
              </div>
            </div>
          );
        })}

        <button
          type="button"
          disabled={busy || accounts.length === 0}
          onClick={onAddModel}
          className="flex min-h-touch items-center justify-center gap-075 rounded-md border border-dashed border-line-input bg-surface-sunken px-150 py-100 text-body-md font-medium text-ink-subtle transition-colors hover:border-line hover:text-ink disabled:opacity-50"
        >
          <Plus aria-hidden="true" className="size-200 shrink-0" />
          Add Model
        </button>
      </div>
    </Card>
  );
}

function AddCustomModelDialog({
  vendor,
  activeAccounts,
  allAccounts,
  onAdded,
  onClose,
}: {
  vendor: Vendor;
  activeAccounts: Account[];
  allAccounts: Account[];
  onAdded(): Promise<void>;
  onClose(): void;
}) {
  const { busy, error, run } = useAction();
  const [accountId, setAccountId] = useState(activeAccounts[0]!.id);
  const [modelId, setModelId] = useState("");
  const [alias, setAlias] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ModelTestResult | null>(null);

  const trimmed = modelId.trim();

  const runTest = () => {
    if (!trimmed || busy) return;
    void run(async () => {
      setTestResult(null);
      setTesting(true);
      try {
        const result = await request<ModelTestResult>("POST", `accounts/${accountId}/models/test`, { upstreamModel: trimmed, acceptCost: true });
        setTestResult(result);
      } finally {
        setTesting(false);
      }
    });
  };

  return (
    <Dialog title="Add Custom Model" onCancel={onClose} isLocked={busy}>
      <form
        method="post"
        className="space-y-200"
        onSubmit={(event) => {
          event.preventDefault();
          if (!trimmed || busy) return;
          void run(async () => {
            await request("POST", `accounts/${accountId}/models/custom`, {
              upstreamModel: trimmed,
              ...(alias.trim() ? { alias: alias.trim() } : {}),
            });
            await onAdded();
          });
        }}
      >
        {activeAccounts.length > 1 && (
          <Select label="Account" value={accountId} onChange={(event) => setAccountId(event.target.value)}>
            {activeAccounts.map((account) => (
              <option key={account.id} value={account.id}>{nameOf(account, allAccounts)}</option>
            ))}
          </Select>
        )}

        <div className="space-y-050">
          <div className="flex flex-col gap-100 sm:flex-row sm:items-end">
            <div className="min-w-0 sm:flex-1">
              <Field
                label="Model ID"
                name="upstreamModel"
                value={modelId}
                maxLength={256}
                placeholder={`e.g. ${vendor.id === "codex" ? "gpt-5.3-codex" : "claude-opus-4-5"}`}
                autoComplete="off"
                autoFocus
                onChange={(event) => {
                  setModelId(event.target.value);
                  setTestResult(null);
                }}
                required
              />
            </div>
            <div className="shrink-0">
              <Button quiet disabled={busy || !trimmed} onClick={runTest}>
                {testing ? <Loader2 aria-hidden="true" className="size-200 animate-spin" /> : <FlaskConical aria-hidden="true" className="size-200 shrink-0" />}
                {testing ? "Testing..." : "Test"}
              </Button>
            </div>
          </div>
          <p className="text-body-sm text-ink-subtle">
            Sent to provider as: <code className="rounded-sm bg-surface-sunken px-075 py-025 text-ink">{trimmed || "model-id"}</code>
          </p>
        </div>

        <Field
          label="Public name (optional)"
          name="alias"
          value={alias}
          maxLength={128}
          placeholder="automatic"
          autoComplete="off"
          onChange={(event) => setAlias(event.target.value)}
        />

        {testResult && (
          <Notice tone={testResult.outcome === "passed" ? "success" : "warning"}>
            <span data-testid="modal-model-test" className="text-body-sm">
              {TEST_OUTCOMES[testResult.outcome]}: {testResult.message} ({testResult.status === null ? "no response" : `status ${testResult.status}`}, {testResult.durationMs} ms)
            </span>
          </Notice>
        )}

        <ErrorText>{error}</ErrorText>
        <div className="flex flex-wrap gap-100">
          <Button quiet disabled={busy} onClick={onClose}>Cancel</Button>
          <Button type="submit" disabled={busy || !trimmed}>Add Model</Button>
        </div>
      </form>
    </Dialog>
  );
}

function VendorFacts({ vendor, defaultOpen }: { vendor: Vendor; defaultOpen: boolean }) {
  return (
    <details open={defaultOpen}>
      <summary className="mb-100 cursor-pointer font-medium text-ink">What is supported</summary>
      <DataTable headings={["Area", "State", "Details"]}>
        {vendor.capabilities.map((capability: Capability) => (
          <tr key={capability.area} className={TABLE_ROW}>
            <td className={TABLE_CELL}>{capability.area}</td>
            <td className={`${TABLE_CELL} whitespace-nowrap`}>{CAPABILITY[capability.state]}</td>
            <td className={TABLE_CELL}>{capability.detail}</td>
          </tr>
        ))}
      </DataTable>
      <p className="mt-200"><span className="font-medium">Instead of an account: </span>{vendor.alternative}</p>
      <p className="mt-100 text-body-sm text-ink-subtle">Sources: {vendor.sources.map(({ label, url }) => <a key={url} className={`${LINK} mr-150`} href={url} target="_blank" rel="noopener noreferrer">{label}</a>)}</p>
    </details>
  );
}

function AppForm({ vendor, busy, act }: ActionProps & { vendor: Vendor }) {
  const { app, callback, needsAppSecret, appOptional, flows } = vendor.signIn!;
  const returns = flows.some((flow) => flow !== "device");
  return (
    <form
      method="post"
      className="max-w-form-md space-y-200"
      onSubmit={(event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const clientSecret = formValue(form, "clientSecret");
        const input = { clientId: formValue(form, "clientId").trim(), ...(clientSecret ? { clientSecret } : {}) };
        act(async () => {
          await request("PUT", `accounts/apps/${vendor.id}`, input);
          form.reset();
          return "The application was saved.";
        });
      }}
    >
      {returns && !appOptional && <p>Register an application at the vendor with exactly this callback address: <code data-testid="callback" className="break-all">{callback}</code></p>}
      {returns && !appOptional && app && !app.callbackCurrent && <Notice>The public address changed. The vendor still has <code className="break-all">{app.callback}</code> and refuses new sign-ins. Change it there to the address above, then save here again. Accounts that are signed in keep working.</Notice>}
      <Field label="Client ID" name="clientId" defaultValue={app?.clientId ?? ""} autoComplete="off" maxLength={256} required />
      {needsAppSecret && <Field label="Client secret" name="clientSecret" type="password" autoComplete="new-password" maxLength={1024} placeholder={app?.hasSecret ? "A secret is stored. Leave empty to keep it." : ""} required={!app?.hasSecret} />}
      <Button type="submit" quiet disabled={busy}>Save application</Button>
    </form>
  );
}
