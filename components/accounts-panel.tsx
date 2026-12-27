"use client";

import { useEffect, useState } from "react";
import { accountTag, type Account, type Capability, type CapabilityState, type RefreshResult, type Revocation, type Vendor } from "../shared/account-types.ts";
import { unservedReason, type Provider, type SecretKeyState } from "../shared/provider-types.ts";
import { AuthorizationDialog } from "./authorization-dialog.tsx";
import { usePanelLoading } from "./page-sections.tsx";
import { REVOCATIONS } from "./revocations.ts";
import { Badge, Button, Card, DataTable, ErrorText, Field, Notice, SectionHeader, SectionTitle, TABLE_CELL, TABLE_ROW } from "./ui.tsx";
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

/** The label, with a part of the account's ID if another account has the same one, as after two sign-ins with the suggested name. */
function nameOf({ id, label }: Account, all: readonly Account[]): string {
  return all.some((other) => other.id !== id && other.label === label) ? `${label} (${accountTag(id)})` : label;
}

/** Loads what is stored here. No vendor is asked. */
function useAccounts() {
  const { busy, error, run } = useAction();
  const [state, setState] = useState<State | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const load = async () => setState(await request<State>("GET", "accounts"));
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
  return { state, busy, error, message, act };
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
          {usable.map(({ id, name }) => (
            <li key={id}>
              <a href={`./providers?vendor=${id}`} className="flex h-full min-h-touch items-center gap-150 rounded-lg border border-line bg-surface p-200 font-medium text-ink shadow-raised transition-colors hover:border-line-input hover:bg-surface-sunken">
                <VendorIcon vendor={id} />
                <span className="min-w-0 break-words">{name}</span>
              </a>
            </li>
          ))}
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
            {leftover.map((account) => <AccountItem key={account.id} account={account} name={nameOf(account, state!.accounts)} vendor={null} busy={busy} act={act} onSignIn={() => undefined} />)}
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

/** One vendor: its accounts, their sign-in, and what is supported. */
export function VendorDetail({ id }: { id: string }) {
  const { state, busy, error, message, act } = useAccounts();
  /** The account to sign in again, or null for a new one, while the dialog is open. */
  const [signingIn, setSigningIn] = useState<{ account: Account | null } | null>(null);
  const vendor = state?.vendors.find((candidate) => candidate.id === id) ?? null;
  const signIn = vendor?.signIn ?? null;
  const accounts = state?.accounts.filter((account) => account.vendor === id) ?? [];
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
              {accounts.map((account) => <AccountItem key={account.id} account={account} name={nameOf(account, state.accounts)} vendor={null} busy={busy} act={act} onSignIn={() => undefined} />)}
            </ul>
          </Card>
        </>
      )}
      {vendor && (
        <>
          <div className="mb-200 flex items-center gap-150">
            <VendorIcon vendor={vendor.id} />
            <h2 className="min-w-0 break-words text-heading-md font-semibold text-ink">{vendor.name}</h2>
          </div>
          <div role="status">{message && <Notice>{message}</Notice>}</div>
          {signIn && state && !["unused", "ready"].includes(state.keyState) && <Notice>{KEY_FILE_PROBLEM}</Notice>}
          {(signIn || accounts.length > 0) && (
            <Card title="Accounts">
              {accounts.length === 0 && <p>No accounts yet.</p>}
              {signIn?.inference && accounts.some(({ status }) => status === "active") && (
                <p id={REFRESH_NOTE} className="mb-200">
                  Refresh Models asks the vendor for the models of one account and stores new ones with its provider. Not everything that is found has to be served: active API keys can use a model, directly or in a Combo, only if it was stored and its provider is enabled. Models of a disabled provider can be selected in Combos, but are skipped. A refresh never enables a provider.
                </p>
              )}
              <ul className="space-y-300">
                {accounts.map((account) => (
                  <AccountItem key={account.id} account={account} name={nameOf(account, state!.accounts)} vendor={signIn && vendor} busy={busy} act={act} onSignIn={() => setSigningIn({ account })} />
                ))}
              </ul>
            </Card>
          )}
          <Card title={signIn ? "Add an account" : "Unavailable"}>
            <p className="mb-200">{vendor.summary}</p>
            {signIn && (
              <div className="mb-200 space-y-200">
                {signIn.needsApp && !signIn.appOptional && <AppForm key={signIn.app?.clientId ?? ""} vendor={vendor} busy={busy} act={act} />}
                {signIn.riskNotice && <Notice>{signIn.riskNotice}</Notice>}
                {isMissingApp ? (
                  <p>Save the registered application first. Then you can sign in.</p>
                ) : (
                  <Button disabled={busy} onClick={() => setSigningIn({ account: null })}>{signIn.action}</Button>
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
            )}
            <VendorFacts vendor={vendor} />
          </Card>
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

function AccountItem({ account, name: label, vendor, busy, act, onSignIn }: ActionProps & { account: Account; name: string; vendor: Vendor | null; onSignIn(): void }) {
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
    ["Vendor", account.vendorName],
    ["Account", account.identity ?? "not reported"],
    ["Last checked", account.checkedAt === null ? "never" : time(account.checkedAt)],
    ["Access until", !isActive || account.expiresAt === null ? "no access" : `${time(account.expiresAt)}${account.renewable ? ", renewed automatically when used" : ", then a new sign-in is needed"}`],
  ];
  return (
    <li data-testid="account" aria-label={label} className="border-b border-line-subtle pb-300 last:border-b-0 last:pb-0">
      <div className="mb-100 flex flex-wrap items-center gap-100">
        <h3 className="text-heading-xs font-semibold text-ink">{label}</h3>
        <Badge tone={isActive ? "success" : status === "unsupported" ? "neutral" : "warning"}>{STATUS[status]}</Badge>
      </div>
      <dl className="mb-150 grid grid-cols-1 gap-x-200 gap-y-050 sm:grid-cols-facts">
        {facts.map(([name, value]) => (
          <div key={name} className="contents">
            <dt className="text-ink-subtle">{name}</dt>
            <dd className="break-words text-ink">{value}</dd>
          </div>
        ))}
        <dt className="text-ink-subtle">Providers</dt>
        <dd className="text-ink">{account.providers.length === 0 ? "none" : account.providers.map(({ id: provider, name }) => (
          <span key={provider} className="mr-150">
            <a className={LINK} href={`./providers?id=${provider}`}>{name}</a>{account.disabledProviders.includes(provider) && " (disabled, not served)"}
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
        {vendor?.signIn?.manageUrl && <a className={`${LINK} inline-flex min-h-control-md items-center px-100`} href={vendor.signIn.manageUrl} target="_blank" rel="noopener noreferrer">Manage usage</a>}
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
              const { provider } = await request<{ provider: Provider }>("POST", `accounts/${id}/provider`, { name });
              window.location.assign(`./providers?id=${provider.id}`);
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

function VendorFacts({ vendor }: { vendor: Vendor }) {
  return (
    <details open={!vendor.signIn}>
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
