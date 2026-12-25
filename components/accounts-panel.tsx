"use client";

import { useEffect, useState, type ReactNode } from "react";
import type { Account, Capability, CapabilityState, Revocation, Vendor } from "../shared/account-types.ts";
import type { Provider, SecretKeyState } from "../shared/provider-types.ts";
import { AuthorizationDialog } from "./authorization-dialog.tsx";
import { REVOCATIONS } from "./revocations.ts";
import { Button, Card, DataTable, ErrorText, Field, Notice } from "./ui.tsx";
import { LINK, time } from "./usage-format.ts";
import { formValue, request, useAction } from "./use-request.ts";

interface State {
  keyState: SecretKeyState;
  vendors: Vendor[];
  accounts: Account[];
  /** Registered applications of vendors that this release does not have. */
  unusedApps: { vendor: string; clientId: string }[];
}

const STATUS: Record<Account["status"], string> = { active: "signed in", authentication_required: "sign-in required", unsupported: "unavailable, this release cannot use it" };
const CAPABILITY: Record<CapabilityState, string> = { supported: "supported", documented: "exists, not used here", unavailable: "not available" };

export function AccountsPanel() {
  const { busy, error, run } = useAction();
  const [state, setState] = useState<State | null>(null);
  const [dialog, setDialog] = useState<{ vendor: Vendor; account: Account | null } | null>(null);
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

  const usable = state?.vendors.filter((vendor) => vendor.signIn) ?? [];
  const others = state?.vendors.filter((vendor) => !vendor.signIn) ?? [];
  return (
    <>
      <p className="mb-4 max-w-4xl">
        {usable.length === 0 ? "Account sign-in is unavailable in this release. Below is why, for each vendor, and what works instead." : "An account is used instead of an API key."} Providers with API keys are on the <a className={LINK} href="./providers">Providers</a> page.
      </p>
      <ErrorText>{error}</ErrorText>
      <div role="status">{message && <Notice>{message}</Notice>}</div>
      {state && !["unused", "ready"].includes(state.keyState) && <Notice>The provider key file is missing or unusable, so stored sign-ins cannot be used and new ones cannot be stored.</Notice>}
      {state && (
        <Card title="Accounts">
          {state.accounts.length === 0 && <p>No accounts yet.</p>}
          <ul className="space-y-6">
            {state.accounts.map((account) => (
              <AccountItem key={account.id} account={account} vendor={usable.find(({ id }) => id === account.vendor) ?? null} busy={busy} act={act} onSignIn={(vendor) => setDialog({ vendor, account })} />
            ))}
          </ul>
        </Card>
      )}
      {usable.map((vendor) => (
        <VendorCard key={vendor.id} vendor={vendor}>
          {vendor.signIn!.needsApp && !vendor.signIn!.appOptional && <AppForm key={vendor.signIn!.app?.clientId ?? ""} vendor={vendor} busy={busy} act={act} />}
          {vendor.signIn!.riskNotice && <Notice>{vendor.signIn!.riskNotice}</Notice>}
          {vendor.signIn!.needsApp && !vendor.signIn!.appOptional && !vendor.signIn!.app ? (
            <p>Save the registered application first. Then you can sign in.</p>
          ) : (
            <Button disabled={busy} onClick={() => setDialog({ vendor, account: null })}>{vendor.signIn!.action}</Button>
          )}
          {vendor.signIn!.needsApp && vendor.signIn!.appOptional && (
            <details className="rounded border border-slate-200 p-3">
              <summary className="cursor-pointer font-medium">Custom OAuth client (optional)</summary>
              <div className="mt-3 space-y-3">
                <p className="text-sm text-slate-600">Built-in desktop client credentials are used by default. Save a custom client ID and secret here only if you want to override them.</p>
                <AppForm key={vendor.signIn!.app?.clientId ?? ""} vendor={vendor} busy={busy} act={act} />
                {vendor.signIn!.app && (
                  <Button quiet disabled={busy} onClick={() => act(async () => {
                    await request("DELETE", `accounts/apps/${vendor.id}`);
                    return "Reset to the built-in OAuth client.";
                  })}>Reset to built-in client</Button>
                )}
              </div>
            </details>
          )}
        </VendorCard>
      ))}
      {state && state.unusedApps.length > 0 && (
        <Card title="Unused registered applications">
          <p className="mb-4">This release cannot use them. Their secrets are still stored until you delete them here.</p>
          <ul className="space-y-2">
            {state.unusedApps.map(({ vendor, clientId }) => (
              <li key={vendor}>{vendor}: <code className="break-all">{clientId}</code>{" "}
                <Button quiet disabled={busy} aria-label={`Delete the application of ${vendor}`} onClick={() => act(async () => {
                  await request("DELETE", `accounts/apps/${vendor}`);
                  return "The application was deleted.";
                })}>Delete</Button>
              </li>
            ))}
          </ul>
        </Card>
      )}
      {others.length > 0 && <h2 className="mb-4 text-xl font-semibold">Unavailable vendors</h2>}
      {others.map((vendor) => <VendorCard key={vendor.id} vendor={vendor} />)}
      {dialog && (
        <AuthorizationDialog
          vendor={dialog.vendor}
          account={dialog.account}
          onClose={(done) => {
            setDialog(null);
            act(async () => done);
          }}
        />
      )}
    </>
  );
}

interface ActionProps {
  busy: boolean;
  act(action: () => Promise<string | null>): void;
}

function AccountItem({ account, vendor, busy, act, onSignIn }: ActionProps & { account: Account; vendor: Vendor | null; onSignIn(vendor: Vendor): void }) {
  const [naming, setNaming] = useState(false);
  const { id, label, status, signedIn } = account;
  const isActive = status === "active";
  const facts: [string, string][] = [
    ["Vendor", account.vendorName],
    ["Account", account.identity ?? "not reported"],
    ["Status", STATUS[status]],
    ["Last checked", account.checkedAt === null ? "never" : time(account.checkedAt)],
    ["Access until", !isActive || account.expiresAt === null ? "no access" : `${time(account.expiresAt)}${account.renewable ? ", renewed automatically when used" : ", then a new sign-in is needed"}`],
  ];
  return (
    <li data-testid="account" aria-label={label} className="border-b border-slate-200 pb-6 last:border-0 last:pb-0">
      <h3 className="mb-2 font-semibold">{label}</h3>
      <dl className="mb-2 grid gap-x-4 sm:grid-cols-[10rem_1fr]">
        {facts.map(([name, value]) => (
          <div key={name} className="contents"><dt className="text-slate-600">{name}</dt><dd className="break-words">{value}</dd></div>
        ))}
        <dt className="text-slate-600">Providers</dt>
        <dd>{account.providers.length === 0 ? "none" : account.providers.map(({ id: provider, name }) => <a key={provider} className={`${LINK} mr-3`} href={`./providers?id=${provider}`}>{name}</a>)}</dd>
      </dl>
      {account.problem && <Notice>{account.problem.message}</Notice>}
      <div className="flex flex-wrap gap-2">
        {vendor && !isActive && <Button disabled={busy} onClick={() => onSignIn(vendor)}>Sign in again</Button>}
        {isActive && vendor?.signIn?.inference && account.providers.length === 0 && !naming && <Button disabled={busy} onClick={() => setNaming(true)}>Use as provider</Button>}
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
        {vendor?.signIn?.manageUrl && <a className={`${LINK} py-2`} href={vendor.signIn.manageUrl} target="_blank" rel="noopener noreferrer">Manage usage</a>}
      </div>
      {naming && (
        <form
          method="post"
          className="mt-4 flex max-w-xl items-end gap-2"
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
          <Field label="Name of the new provider" name="name" defaultValue={label} maxLength={80} autoComplete="off" required />
          <Button type="submit" disabled={busy}>Create provider</Button>
        </form>
      )}
    </li>
  );
}

function VendorCard({ vendor, children }: { vendor: Vendor; children?: ReactNode }) {
  return (
    <Card title={vendor.name}>
      <p className="mb-4">{vendor.summary}</p>
      {children && <div className="mb-4 space-y-4">{children}</div>}
      <details open={!vendor.signIn}>
        <summary className="cursor-pointer font-medium">What is supported</summary>
        <DataTable headings={["Area", "State", "Details"]}>
          {vendor.capabilities.map((capability: Capability) => (
            <tr key={capability.area} className="border-b border-slate-200 align-top">
              <td className="py-2 pr-4">{capability.area}</td>
              <td className="py-2 pr-4 whitespace-nowrap">{CAPABILITY[capability.state]}</td>
              <td className="py-2 pr-4">{capability.detail}</td>
            </tr>
          ))}
        </DataTable>
        <p className="mt-4"><span className="font-medium">Instead of an account: </span>{vendor.alternative}</p>
        <p className="mt-2">Sources: {vendor.sources.map(({ label, url }) => <a key={url} className={`${LINK} mr-3`} href={url} target="_blank" rel="noopener noreferrer">{label}</a>)}</p>
      </details>
    </Card>
  );
}

function AppForm({ vendor, busy, act }: ActionProps & { vendor: Vendor }) {
  const { app, callback, needsAppSecret, appOptional, flows } = vendor.signIn!;
  const returns = flows.some((flow) => flow !== "device");
  return (
    <form
      method="post"
      className="max-w-xl space-y-4"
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
