"use client";

import { ArrowDown, ArrowUp, ChevronDown, ChevronUp, KeyRound, Loader2, Pencil, Plus, RefreshCw, SlidersHorizontal, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { FORMAT_LABELS, PROVIDER_LIMITS, suggestsThinkingCompat, type ConnectionTestResult, type HeaderMode, type Protocol, type Provider, type ProviderConnection } from "../shared/provider-types.ts";
import { Dialog } from "./dialog.tsx";
import { BaseUrlHint, FormatSelect } from "./provider-fields.tsx";
import { ProviderModels } from "./provider-models.tsx";
import { Badge, Button, Card, DataTable, ErrorText, Field, LINK, Notice, SectionTitle, Select, Switch, TABLE_CELL, TABLE_ROW } from "./ui.tsx";
import { formValue, request, useAction } from "./use-request.ts";

export interface EditorProps {
  provider: Provider;
  onChange(provider: Provider): void;
}

export function ProviderEditor({ provider, onChange }: EditorProps) {
  return (
    <>
      <SectionTitle>{provider.name}</SectionTitle>
      {provider.account ? (
        <AccountConnection provider={provider} account={provider.account} onChange={onChange} />
      ) : (
        <CustomProviderDetailsAndConnections provider={provider} onChange={onChange} />
      )}
      <ProviderModels provider={provider} onChange={onChange} />
      {!provider.account && <Headers provider={provider} onChange={onChange} />}
    </>
  );
}

/** Address, format and credential come from the account, so only the rest can be changed. */
function AccountConnection({ provider, account, onChange }: EditorProps & { account: NonNullable<Provider["account"]> }) {
  const { busy, error, run } = useAction();
  const patch = (input: object) => run(async () => onChange((await request<{ provider: Provider }>("PATCH", `providers/${provider.id}`, input)).provider));
  return (
    <Card title="Connection">
      {!account.available && <Notice>Unavailable: this release cannot use accounts of this vendor. The models of this provider are neither listed nor served, and nothing is sent to it. You can delete it here, then remove the account.</Notice>}
      <p className="mb-200">
        This provider uses the account <a className={LINK} href={`./providers?vendor=${account.vendor}`}>{account.label}</a>. {account.available && <>Requests go to <code className="break-all">{provider.baseUrl}</code>. Anyone with an API key of this server can use its models.</>}
      </p>
      <form
        method="post"
        className="max-w-form-md space-y-200"
        onSubmit={(event) => {
          event.preventDefault();
          void patch({ name: formValue(event.currentTarget, "name") });
        }}
      >
        <Field label="Provider name" name="name" defaultValue={provider.name} maxLength={80} autoComplete="off" required />
        <ErrorText>{error}</ErrorText>
        <div className="flex flex-wrap gap-100">
          <Button type="submit" disabled={busy}>Save name</Button>
          <Button quiet disabled={busy} onClick={() => void patch({ enabled: !provider.enabled })}>{provider.enabled ? "Disable provider" : "Enable provider"}</Button>
          <DeleteProviderButton provider={provider} busy={busy} run={run} />
        </div>
      </form>
    </Card>
  );
}

function DeleteProviderButton({ provider, busy, run, label = "Delete provider" }: { provider: Provider; busy: boolean; run(action: () => Promise<void>): Promise<void>; label?: string }) {
  return (
    <Button
      variant="danger"
      disabled={busy}
      onClick={() => {
        if (!window.confirm(`Delete "${provider.name}" and its ${provider.models.length} public models? This cannot be undone.`)) return;
        void run(async () => {
          await request("DELETE", `providers/${provider.id}`);
          window.location.assign("./providers");
        });
      }}
    >
      <Trash2 aria-hidden="true" className="size-200 shrink-0" />
      {label}
    </Button>
  );
}

function CustomProviderDetailsAndConnections({ provider, onChange }: EditorProps) {
  const { busy, error, run } = useAction();
  const [editingProvider, setEditingProvider] = useState(false);
  const [addingConnection, setAddingConnection] = useState(false);
  const [editingConnection, setEditingConnection] = useState<ProviderConnection | null>(null);
  const [testingAll, setTestingAll] = useState(false);
  const [testingConnId, setTestingConnId] = useState<string | null>(null);
  const [connTests, setConnTests] = useState<Record<string, ConnectionTestResult>>({});

  const isAnthropic = provider.format === "anthropic-messages";
  const detailsTitle = isAnthropic ? "Anthropic Compatible Details" : "OpenAI Compatible Details";
  const noEnabledConn = provider.connections.length > 0 && provider.connections.every((conn) => !conn.enabled);
  const statusLabel = !provider.credentialsReadable ? "credential unreadable" : !provider.enabled ? "disabled" : noEnabledConn ? "all connections disabled" : "active";
  const statusTone = !provider.credentialsReadable || noEnabledConn ? "warning" : provider.enabled ? "success" : "neutral";
  const enabledConnections = provider.connections.filter((conn) => conn.enabled);

  const patchProvider = (input: object) =>
    run(async () => {
      const next = (await request<{ provider: Provider }>("PATCH", `providers/${provider.id}`, input)).provider;
      onChange(next);
    });

  const patchConnection = (connId: string, input: object) =>
    run(async () => {
      const next = (await request<{ provider: Provider }>("PATCH", `providers/${provider.id}/connections/${connId}`, input)).provider;
      onChange(next);
    });

  const deleteConnection = (conn: ProviderConnection) => {
    if (!window.confirm(`Delete connection "${conn.name}"?`)) return;
    void run(async () => {
      const next = (await request<{ provider: Provider }>("DELETE", `providers/${provider.id}/connections/${conn.id}`)).provider;
      onChange(next);
      setConnTests((current) => {
        const copy = { ...current };
        delete copy[conn.id];
        return copy;
      });
    });
  };

  const testOneByOne = () =>
    void run(async () => {
      setTestingAll(true);
      try {
        for (const conn of enabledConnections) {
          setTestingConnId(conn.id);
          const result = await request<ConnectionTestResult>("POST", `providers/${provider.id}/connections/${conn.id}/test`, {});
          setConnTests((current) => ({ ...current, [conn.id]: result }));
        }
      } finally {
        setTestingConnId(null);
        setTestingAll(false);
      }
    });

  return (
    <>
      <Card
        title={detailsTitle}
        description={`${FORMAT_LABELS[provider.format]} · ${provider.baseUrl}`}
        action={(
          <>
            <Button disabled={busy} onClick={() => setAddingConnection(true)}>
              <Plus aria-hidden="true" className="size-200 shrink-0" />
              Add API Key
            </Button>
            <Button quiet disabled={busy} onClick={() => setEditingProvider(true)}>
              <Pencil aria-hidden="true" className="size-200 shrink-0" />
              Edit
            </Button>
            <DeleteProviderButton provider={provider} busy={busy} run={run} label="Delete" />
          </>
        )}
      >
        <div className="flex flex-wrap items-center gap-100">
          <Badge tone={statusTone}>{statusLabel}</Badge>
          {provider.format === "openai-chat" && provider.thinkingCompat && <Badge tone="neutral" dot={false}>Thinking compat</Badge>}
          <span className="text-body-sm text-ink-subtle tabular-nums">
            {provider.connections.length} {provider.connections.length === 1 ? "connection" : "connections"}
          </span>
        </div>
        <ErrorText>{error}</ErrorText>
      </Card>

      <Card
        title="Connections"
        action={(
          <div className="flex flex-wrap items-center gap-200">
            <Button quiet size="sm" disabled={busy || testingAll || enabledConnections.length === 0} onClick={testOneByOne}>
              {testingAll ? <Loader2 aria-hidden="true" className="size-200 animate-spin" /> : <RefreshCw aria-hidden="true" className="size-200" />}
              {testingAll ? "Testing..." : "Test One-by-One"}
            </Button>
            <Switch
              label="Round Robin"
              checked={provider.roundRobin}
              disabled={busy}
              onChange={(next) => void patchProvider({ roundRobin: next })}
            />
          </div>
        )}
      >
        {provider.connections.length === 0 ? (
          <p className="rounded-md border border-dashed border-line bg-surface-sunken px-200 py-300 text-center text-body-md text-ink-subtle">
            No API key connections yet. Click Add API Key to add one.
          </p>
        ) : (
          <ul className="divide-y divide-line-subtle">
            {provider.connections.map((conn, index) => {
              const test = connTests[conn.id];
              const isTesting = testingConnId === conn.id;
              const connTone = !conn.credentialsReadable ? "warning" : conn.enabled ? "success" : "neutral";
              const connStatus = !conn.credentialsReadable ? "unreadable" : conn.enabled ? "active" : "disabled";
              return (
                <li key={conn.id} data-testid="provider-connection" className="py-150 first:pt-0 last:pb-0">
                  <div className="flex flex-wrap items-center justify-between gap-150">
                    <div className="flex min-w-0 items-center gap-150">
                      {provider.connections.length > 1 && (
                        <div className="flex flex-col">
                          <button
                            type="button"
                            aria-label={`Move ${conn.name} up`}
                            disabled={busy || index === 0}
                            onClick={() => void patchConnection(conn.id, { position: index - 1 })}
                            className="inline-flex size-200 items-center justify-center rounded-xs text-ink-subtle hover:bg-surface-subtle hover:text-ink disabled:opacity-40"
                          >
                            <ArrowUp aria-hidden="true" className="size-150" />
                          </button>
                          <button
                            type="button"
                            aria-label={`Move ${conn.name} down`}
                            disabled={busy || index === provider.connections.length - 1}
                            onClick={() => void patchConnection(conn.id, { position: index + 1 })}
                            className="inline-flex size-200 items-center justify-center rounded-xs text-ink-subtle hover:bg-surface-subtle hover:text-ink disabled:opacity-40"
                          >
                            <ArrowDown aria-hidden="true" className="size-150" />
                          </button>
                        </div>
                      )}
                      <KeyRound aria-hidden="true" className="size-200 shrink-0 text-ink-subtle" />
                      <div className="min-w-0">
                        <p className="break-words text-body-md font-medium text-ink">{conn.name}</p>
                        <div className="mt-050 flex flex-wrap items-center gap-075">
                          <Badge tone={connTone}>{connStatus}</Badge>
                          <Badge tone="neutral" dot={false}>{conn.hasApiKey ? "API Key" : "No Key"}</Badge>
                          <span className="text-body-sm text-ink-subtle tabular-nums">#{index + 1}</span>
                          {isTesting && <span className="text-body-sm text-ink-subtle">Testing...</span>}
                        </div>
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-100">
                      <Button quiet size="sm" aria-label={`Edit ${conn.name}`} disabled={busy} onClick={() => setEditingConnection(conn)}>
                        <Pencil aria-hidden="true" className="size-200 shrink-0" />
                        Edit
                      </Button>
                      <Button variant="danger" size="sm" aria-label={`Delete ${conn.name}`} disabled={busy} onClick={() => deleteConnection(conn)}>
                        <Trash2 aria-hidden="true" className="size-200 shrink-0" />
                        Delete
                      </Button>
                      <Switch
                        ariaLabel={`Toggle ${conn.name}`}
                        checked={conn.enabled}
                        disabled={busy}
                        onChange={(next) => void patchConnection(conn.id, { enabled: next })}
                      />
                    </div>
                  </div>
                  {test && (
                    <div data-testid="connection-test" className="mt-100 rounded-md border border-line bg-surface-sunken px-150 py-075 text-body-sm text-ink-subtle">
                      <span className={test.outcome === "authenticated" || test.outcome === "reachable" ? "font-medium text-success-ink" : "font-medium text-danger"}>
                        {test.outcome}
                      </span>
                      : {test.message} ({test.status === null ? "no response" : `status ${test.status}`}, {test.durationMs} ms)
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      {editingProvider && (
        <EditProviderDialog
          provider={provider}
          onChange={onChange}
          onClose={() => setEditingProvider(false)}
        />
      )}
      {addingConnection && (
        <ConnectionDialog
          providerId={provider.id}
          connection={null}
          onSaved={onChange}
          onClose={() => setAddingConnection(false)}
        />
      )}
      {editingConnection && (
        <ConnectionDialog
          providerId={provider.id}
          connection={editingConnection}
          onSaved={onChange}
          onClose={() => setEditingConnection(null)}
        />
      )}
    </>
  );
}

/** The scheme, host and port that stored credentials belong to, or null while the address is incomplete. */
function originOf(url: string): string | null {
  return URL.canParse(url) ? new URL(url).origin : null;
}

function EditProviderDialog({ provider, onChange, onClose }: EditorProps & { onClose(): void }) {
  const { busy, error, run } = useAction();
  const [name, setName] = useState(provider.name);
  const [format, setFormat] = useState<Protocol>(provider.format);
  const [baseUrl, setBaseUrl] = useState(provider.baseUrl);
  const [enabled, setEnabled] = useState(provider.enabled);
  const [thinkingCompat, setThinkingCompat] = useState(provider.thinkingCompat);
  const thinkingCompatTouched = useRef(false);
  const origin = originOf(baseUrl);
  const moved = origin !== null && origin !== originOf(provider.baseUrl);

  return (
    <Dialog title="Edit provider" onCancel={onClose} isLocked={busy}>
      <form
        method="post"
        className="space-y-200"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const basePayload = {
            name: formValue(form, "name"),
            format,
            baseUrl,
            enabled,
            thinkingCompat: format === "openai-chat" ? thinkingCompat : false,
          };
          const payload = moved
            ? {
                ...basePayload,
                ...(provider.connections.length > 0
                  ? {
                      connections: provider.connections.flatMap((conn) =>
                        formValue(form, `removeConn:${conn.id}`) === "on"
                          ? []
                          : [{ id: conn.id, apiKey: formValue(form, `noKeyConn:${conn.id}`) === "on" ? null : formValue(form, `conn:${conn.id}`) }],
                      ),
                    }
                  : {
                      apiKey: formValue(form, "removeKey") === "on" ? null : formValue(form, "apiKey"),
                    }),
                headers: provider.headers.flatMap(({ name, mode }) =>
                  formValue(form, `remove:${name}`) === "on" ? [] : [{ name, mode, value: formValue(form, `value:${name}`) }],
                ),
              }
            : basePayload;
          void run(async () => {
            const next = (await request<{ provider: Provider }>("PATCH", `providers/${provider.id}`, payload)).provider;
            onChange(next);
            onClose();
          });
        }}
      >
        <Field label="Provider name" name="name" value={name} onChange={(event) => setName(event.target.value)} maxLength={80} autoComplete="off" required />
        <FormatSelect
          value={format}
          onChange={(next) => {
            if (next === "openai-chat" && format !== "openai-chat" && !thinkingCompatTouched.current) {
              setThinkingCompat(provider.format === "openai-chat" ? provider.thinkingCompat : suggestsThinkingCompat(baseUrl, name));
            }
            setFormat(next);
          }}
        />
        <div className="space-y-050">
          <Field label="Base URL" name="baseUrl" type="url" value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} autoComplete="off" required />
          <BaseUrlHint />
        </div>
        {format === "openai-chat" && (
          <div className="space-y-050 rounded-md border border-line bg-surface-sunken px-150 py-100">
            <div className="flex items-center justify-between gap-100">
              <span className="text-body-md font-medium text-ink">Thinking history compatibility</span>
              <Switch
                ariaLabel="Thinking history compatibility"
                checked={thinkingCompat}
                disabled={busy}
                onChange={(next) => {
                  thinkingCompatTouched.current = true;
                  setThinkingCompat(next);
                }}
              />
            </div>
            <p className="text-body-sm text-ink-subtle">
              Echo assistant <code>reasoning_content</code> history during cross-protocol translation and require it on tool loops when thinking is not disabled. Enabled automatically for DeepSeek, Kimi, GLM, and MiniMax; leave off for strict OpenAI endpoints.
            </p>
          </div>
        )}
        <div className="flex items-center justify-between rounded-md border border-line bg-surface-sunken px-150 py-100">
          <span className="text-body-md font-medium text-ink">Provider enabled</span>
          <Switch ariaLabel="Provider enabled" checked={enabled} disabled={busy} onChange={setEnabled} />
        </div>
        {moved && <NewHostCredentials key={origin} provider={provider} origin={origin} />}
        <ErrorText>{error}</ErrorText>
        <div className="flex flex-wrap gap-100">
          <Button type="submit" disabled={busy}>{moved ? "Change host and save" : "Save changes"}</Button>
          <Button quiet disabled={busy} onClick={onClose}>Cancel</Button>
        </div>
      </form>
    </Dialog>
  );
}

function ConnectionDialog({
  providerId,
  connection,
  onSaved,
  onClose,
}: {
  providerId: string;
  connection: ProviderConnection | null;
  onSaved(provider: Provider): void;
  onClose(): void;
}) {
  const { busy, error, run } = useAction();
  const isNew = connection === null;
  return (
    <Dialog title={isNew ? "Add API Key" : `Edit connection "${connection.name}"`} onCancel={onClose} isLocked={busy}>
      <form
        method="post"
        className="space-y-200"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const name = formValue(form, "name").trim();
          const apiKey = formValue(form, "apiKey");
          const removeKey = formValue(form, "removeKey") === "on";
          void run(async () => {
            const next = isNew
              ? (await request<{ provider: Provider }>("POST", `providers/${providerId}/connections`, { name, apiKey: apiKey || null })).provider
              : (await request<{ provider: Provider }>("PATCH", `providers/${providerId}/connections/${connection.id}`, {
                  name,
                  ...(apiKey ? { apiKey } : removeKey ? { apiKey: null } : {}),
                })).provider;
            onSaved(next);
            onClose();
          });
        }}
      >
        <Field label="Connection name" name="name" defaultValue={connection?.name ?? ""} placeholder="default" maxLength={80} autoComplete="off" required />
        <Field
          label={connection?.hasApiKey ? "Replace API key" : "API key"}
          name="apiKey"
          type="password"
          autoComplete="new-password"
          maxLength={PROVIDER_LIMITS.secret}
          placeholder={connection?.hasApiKey ? "A key is stored. Leave empty to keep it." : "Leave empty if the server needs none."}
        />
        {connection?.hasApiKey && (
          <label className="flex items-center gap-100 text-body-sm text-ink">
            <input type="checkbox" name="removeKey" />
            Remove the stored API key
          </label>
        )}
        <ErrorText>{error}</ErrorText>
        <div className="flex flex-wrap gap-100">
          <Button type="submit" disabled={busy}>{isNew ? "Add API Key" : "Save"}</Button>
          <Button quiet disabled={busy} onClick={onClose}>Cancel</Button>
        </div>
      </form>
    </Dialog>
  );
}

/** Stored values stay with the old host. Each one is either entered again or removed, never carried over. */
function NewHostCredentials({ provider, origin }: { provider: Provider; origin: string }) {
  return (
    <fieldset className="space-y-200 rounded-lg border border-line-warning bg-warning-subtle p-200">
      <legend className="px-050 font-medium text-ink">Credentials for {origin}</legend>
      <p className="text-body-sm text-ink">
        The host changes. Stored credentials are not sent to the new host: enter each value again, or remove it. The address and all values are saved together, or not at all. The public models stay as they are.
      </p>
      {provider.connections.length === 0 ? (
        <Replacement label="API key for the new host" name="apiKey" removeName="removeKey" removeLabel="The new host needs no API key" maxLength={PROVIDER_LIMITS.secret} />
      ) : (
        provider.connections.map((conn) => (
          <ConnectionReplacement key={conn.id} connection={conn} />
        ))
      )}
      {provider.headers.map(({ name }) => (
        <Replacement key={name} label={`New value for header ${name}`} name={`value:${name}`} removeName={`remove:${name}`} removeLabel={`Remove header ${name}`} maxLength={PROVIDER_LIMITS.headerValue} />
      ))}
      {provider.hasHeaders && !provider.credentialsReadable && (
        <label className="flex items-center gap-100 text-body-sm"><input type="checkbox" required /> The stored headers cannot be read. Remove all of them.</label>
      )}
    </fieldset>
  );
}

function ConnectionReplacement({ connection }: { connection: ProviderConnection }) {
  const [action, setAction] = useState<"replace" | "nokey" | "remove">("replace");
  return (
    <div className="space-y-100 rounded-md border border-line bg-surface p-150">
      <p className="text-body-sm font-medium text-ink">Connection: {connection.name}</p>
      <Field
        label={`API key for ${connection.name}`}
        name={`conn:${connection.id}`}
        type="password"
        autoComplete="new-password"
        maxLength={PROVIDER_LIMITS.secret}
        disabled={action !== "replace"}
        required={action === "replace"}
      />
      <div className="flex flex-wrap gap-150 text-body-sm text-ink">
        <label className="flex items-center gap-075">
          <input
            type="checkbox"
            name={`noKeyConn:${connection.id}`}
            checked={action === "nokey"}
            onChange={(event) => setAction(event.target.checked ? "nokey" : "replace")}
          />
          Needs no API key
        </label>
        <label className="flex items-center gap-075">
          <input
            type="checkbox"
            name={`removeConn:${connection.id}`}
            checked={action === "remove"}
            onChange={(event) => setAction(event.target.checked ? "remove" : "replace")}
          />
          Remove connection
        </label>
      </div>
    </div>
  );
}

function Replacement({ label, name, removeName, removeLabel, maxLength }: { label: string; name: string; removeName: string; removeLabel: string; maxLength: number }) {
  const [removed, setRemoved] = useState(false);
  return (
    <div className="space-y-100">
      <Field label={label} name={name} type="password" autoComplete="new-password" maxLength={maxLength} disabled={removed} required={!removed} />
      <label className="flex items-center gap-100 text-body-sm"><input type="checkbox" name={removeName} checked={removed} onChange={(event) => setRemoved(event.target.checked)} /> {removeLabel}</label>
    </div>
  );
}

interface HeaderRow {
  key: number;
  name: string;
  mode: HeaderMode;
  value: string;
  stored: boolean;
}

function Headers({ provider, onChange }: EditorProps) {
  const [expanded, setExpanded] = useState(false);
  const { busy, error, run } = useAction();
  const [rows, setRows] = useState<HeaderRow[]>(() => provider.headers.map((header, key) => ({ ...header, key, value: "", stored: true })));
  const edit = (key: number, change: Partial<HeaderRow>) => setRows((all) => all.map((row) => (row.key === key ? { ...row, ...change } : row)));

  const resetRows = (next: Provider) => {
    setRows(next.headers.map((header, key) => ({ ...header, key, value: "", stored: true })));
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
          {provider.headers.length > 0 && <Badge tone="success">Active</Badge>}
        </span>
        {expanded ? <ChevronUp aria-hidden="true" className="size-200 shrink-0 text-ink-subtle" /> : <ChevronDown aria-hidden="true" className="size-200 shrink-0 text-ink-subtle" />}
      </button>

      {expanded && (
        <div className="mt-200 border-t border-line-subtle pt-200">
          <p className="mb-200 text-body-sm text-ink-subtle">
            A default is sent unless the client sends the same protocol header. An override always wins. Values are stored encrypted and are not shown again.
          </p>
          <form
            method="post"
            onSubmit={(event) => {
              event.preventDefault();
              const headers = rows.map(({ name, mode, value }) => ({ name, mode, ...(value === "" ? {} : { value }) }));
              void run(async () => {
                const next = (await request<{ provider: Provider }>("PATCH", `providers/${provider.id}`, { headers })).provider;
                resetRows(next);
                onChange(next);
              });
            }}
          >
            {rows.map((row, index) => (
              <fieldset key={row.key} className="mb-200 grid grid-cols-1 items-end gap-100 sm:grid-cols-header-row">
                <legend className="sr-only">Header {index + 1}</legend>
                <Field label="Name" value={row.name} readOnly={row.stored} onChange={(event) => edit(row.key, { name: event.target.value })} autoComplete="off" required />
                <Select label="Mode" value={row.mode} onChange={(event) => edit(row.key, { mode: event.target.value === "override" ? "override" : "default" })}>
                  <option value="default">Default</option>
                  <option value="override">Override</option>
                </Select>
                <Field label="Value" type="password" value={row.value} onChange={(event) => edit(row.key, { value: event.target.value })} placeholder={row.stored ? "Stored. Empty keeps it." : ""} autoComplete="new-password" required={!row.stored} />
                <Button quiet aria-label={`Remove header ${row.name || index + 1}`} onClick={() => setRows((all) => all.filter(({ key }) => key !== row.key))}>Remove</Button>
              </fieldset>
            ))}
            <ErrorText>{error}</ErrorText>
            <div className="flex flex-wrap gap-100">
              <Button quiet disabled={rows.length >= PROVIDER_LIMITS.headers} onClick={() => setRows((all) => [...all, { key: Math.max(-1, ...all.map(({ key }) => key)) + 1, name: "", mode: "default", value: "", stored: false }])}>
                Add header
              </Button>
              <Button type="submit" disabled={busy || !provider.credentialsReadable}>Save headers</Button>
            </div>
          </form>
          <h3 className="mt-300 mb-100 text-heading-xs font-semibold text-ink">Headers sent to this provider</h3>
          <DataTable headings={["Name", "Value", "Set by"]} testId="effective-headers">
            {provider.effectiveHeaders.map((header) => (
              <tr key={header.name} className={TABLE_ROW}>
                <td className={TABLE_CELL}><code>{header.name}</code></td>
                <td className={TABLE_CELL}>{header.value}</td>
                <td className={TABLE_CELL}>{{ protocol: "protocol default", client: "client", managed: "your setting", protected: "ting-router" }[header.source]}</td>
              </tr>
            ))}
          </DataTable>
        </div>
      )}
    </section>
  );
}
