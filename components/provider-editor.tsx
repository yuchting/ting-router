"use client";

import { useState } from "react";
import { PROVIDER_LIMITS, type HeaderMode, type Provider } from "../shared/provider-types.ts";
import { FormatSelect } from "./provider-fields.tsx";
import { ProviderModels } from "./provider-models.tsx";
import { Button, Card, ErrorText, Field, Select } from "./ui.tsx";
import { formValue, request, useAction } from "./use-request.ts";

export interface EditorProps {
  provider: Provider;
  onChange(provider: Provider): void;
}

export function ProviderEditor({ provider, onChange }: EditorProps) {
  return (
    <>
      <h2 className="mb-4 text-xl font-semibold">{provider.name}</h2>
      <Connection provider={provider} onChange={onChange} />
      <ProviderModels provider={provider} onChange={onChange} />
      <Headers key={provider.updatedAt} provider={provider} onChange={onChange} />
    </>
  );
}

/** The scheme, host and port that stored credentials belong to, or null while the address is incomplete. */
function originOf(url: string): string | null {
  return URL.canParse(url) ? new URL(url).origin : null;
}

function Connection({ provider, onChange }: EditorProps) {
  const { busy, error, run } = useAction();
  const [saved, setSaved] = useState(false);
  const [baseUrl, setBaseUrl] = useState(provider.baseUrl);
  const origin = originOf(baseUrl);
  const moved = origin !== null && origin !== originOf(provider.baseUrl);
  const patch = (input: object) =>
    run(async () => {
      setSaved(false);
      const next = (await request<{ provider: Provider }>("PATCH", `providers/${provider.id}`, input)).provider;
      setBaseUrl(next.baseUrl);
      onChange(next);
      setSaved(true);
    });
  return (
    <Card title="Connection">
      <form
        method="post"
        className="max-w-xl space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const apiKey = formValue(form, "apiKey");
          const remove = formValue(form, "removeKey") === "on";
          // One request, so that the server stores the new address with its credentials or changes nothing.
          void patch({
            name: formValue(form, "name"),
            format: formValue(form, "format"),
            baseUrl,
            ...(moved
              ? {
                  apiKey: remove ? null : apiKey,
                  headers: provider.headers.flatMap(({ name, mode }) => (formValue(form, `remove:${name}`) === "on" ? [] : [{ name, mode, value: formValue(form, `value:${name}`) }])),
                }
              : apiKey ? { apiKey } : remove ? { apiKey: null } : {}),
          });
        }}
      >
        <Field label="Provider name" name="name" defaultValue={provider.name} maxLength={80} autoComplete="off" required />
        <FormatSelect value={provider.format} />
        <Field label="Base URL" name="baseUrl" type="url" value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} autoComplete="off" required />
        {/* Remounted after saving and for every other host, so that nothing entered for one host is sent to another. */}
        {moved ? (
          <NewHostCredentials key={origin} provider={provider} origin={origin} />
        ) : (
          <div key={provider.updatedAt} className="space-y-4">
            <Field
              label={provider.hasApiKey ? "Replace API key" : "API key"}
              name="apiKey"
              type="password"
              autoComplete="new-password"
              maxLength={PROVIDER_LIMITS.secret}
              placeholder={provider.hasApiKey ? "A key is stored. Leave empty to keep it." : "No key is stored."}
            />
            {provider.hasApiKey && <label className="flex items-center gap-2"><input type="checkbox" name="removeKey" /> Remove the stored API key</label>}
          </div>
        )}
        <ErrorText>{error}</ErrorText>
        <p role="status">{saved && "Saved."}</p>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={busy}>{moved ? "Change host and save" : "Save connection"}</Button>
          <Button quiet disabled={busy} onClick={() => void patch({ enabled: !provider.enabled })}>{provider.enabled ? "Disable provider" : "Enable provider"}</Button>
          <Button
            quiet
            disabled={busy}
            onClick={() => {
              if (!window.confirm(`Delete "${provider.name}" and its ${provider.models.length} public models? This cannot be undone.`)) return;
              void run(async () => {
                await request("DELETE", `providers/${provider.id}`);
                window.location.assign("./providers");
              });
            }}
          >
            Delete provider
          </Button>
        </div>
      </form>
    </Card>
  );
}

/** Stored values stay with the old host. Each one is either entered again or removed, never carried over. */
function NewHostCredentials({ provider, origin }: { provider: Provider; origin: string }) {
  return (
    <fieldset className="space-y-4 rounded border border-amber-600 p-4">
      <legend className="px-1 font-medium">Credentials for {origin}</legend>
      <p>
        The host changes. Stored credentials are not sent to the new host: enter each value again, or remove it. The address and all values are saved together, or not at all. The public models stay as they are.
      </p>
      <Replacement label="API key for the new host" name="apiKey" removeName="removeKey" removeLabel="The new host needs no API key" maxLength={PROVIDER_LIMITS.secret} />
      {provider.headers.map(({ name }) => (
        <Replacement key={name} label={`New value for header ${name}`} name={`value:${name}`} removeName={`remove:${name}`} removeLabel={`Remove header ${name}`} maxLength={PROVIDER_LIMITS.headerValue} />
      ))}
      {provider.hasHeaders && !provider.credentialsReadable && (
        <label className="flex items-center gap-2"><input type="checkbox" required /> The stored headers cannot be read. Remove all of them.</label>
      )}
    </fieldset>
  );
}

function Replacement({ label, name, removeName, removeLabel, maxLength }: { label: string; name: string; removeName: string; removeLabel: string; maxLength: number }) {
  const [removed, setRemoved] = useState(false);
  return (
    <div className="space-y-2">
      <Field label={label} name={name} type="password" autoComplete="new-password" maxLength={maxLength} disabled={removed} required={!removed} />
      <label className="flex items-center gap-2"><input type="checkbox" name={removeName} checked={removed} onChange={(event) => setRemoved(event.target.checked)} /> {removeLabel}</label>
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
  const { busy, error, run } = useAction();
  const [rows, setRows] = useState<HeaderRow[]>(() => provider.headers.map((header, key) => ({ ...header, key, value: "", stored: true })));
  const edit = (key: number, change: Partial<HeaderRow>) => setRows((all) => all.map((row) => (row.key === key ? { ...row, ...change } : row)));
  return (
    <Card title="Headers">
      <p className="mb-4">
        A default is sent unless the client sends the same protocol header. An override always wins. Values are stored encrypted and are not shown again.
      </p>
      <form
        method="post"
        onSubmit={(event) => {
          event.preventDefault();
          const headers = rows.map(({ name, mode, value }) => ({ name, mode, ...(value === "" ? {} : { value }) }));
          void run(async () => onChange((await request<{ provider: Provider }>("PATCH", `providers/${provider.id}`, { headers })).provider));
        }}
      >
        {rows.map((row, index) => (
          <fieldset key={row.key} className="mb-4 grid items-end gap-2 sm:grid-cols-[2fr_1fr_2fr_auto]">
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
        <div className="flex gap-2">
          <Button quiet disabled={rows.length >= PROVIDER_LIMITS.headers} onClick={() => setRows((all) => [...all, { key: Math.max(-1, ...all.map(({ key }) => key)) + 1, name: "", mode: "default", value: "", stored: false }])}>
            Add header
          </Button>
          <Button type="submit" disabled={busy || !provider.credentialsReadable}>Save headers</Button>
        </div>
      </form>
      <h3 className="mt-6 mb-2 font-semibold">Headers sent to this provider</h3>
      <div className="overflow-x-auto">
        <table className="w-full text-left" data-testid="effective-headers">
          <thead>
            <tr className="border-b border-slate-300">{["Name", "Value", "Set by"].map((heading) => <th key={heading} scope="col" className="py-2 pr-4">{heading}</th>)}</tr>
          </thead>
          <tbody>
            {provider.effectiveHeaders.map((header) => (
              <tr key={header.name} className="border-b border-slate-200">
                <td className="py-2 pr-4"><code>{header.name}</code></td>
                <td className="py-2 pr-4">{header.value}</td>
                <td className="py-2 pr-4">{{ protocol: "protocol default", client: "client", managed: "your setting", protected: "ting-router" }[header.source]}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
