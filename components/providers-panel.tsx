"use client";

import { useEffect, useState } from "react";
import { FORMAT_LABELS, PROVIDER_LIMITS, type Provider, type SecretKeyState } from "../shared/provider-types.ts";
import { ProviderEditor } from "./provider-editor.tsx";
import { FormatSelect } from "./provider-fields.tsx";
import { Button, Card, DataTable, ErrorText, Field, LINK, Notice, TABLE_CELL, TABLE_ROW } from "./ui.tsx";
import { formValue, request, useAction } from "./use-request.ts";

const KEY_PROBLEMS: Partial<Record<SecretKeyState, string>> = {
  missing: "The provider key file is missing.",
  mismatch: "The provider key file does not belong to the stored credentials.",
  unusable: "The provider key file is damaged or readable by other users.",
};

export function ProvidersPanel({ selected }: { selected: string | null }) {
  const [providers, setProviders] = useState<Provider[] | null>(null);
  const [keyState, setKeyState] = useState<SecretKeyState>("unused");
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    request<{ keyState: SecretKeyState; providers: Provider[] }>("GET", "providers").then(
      (result) => {
        setKeyState(result.keyState);
        setProviders(result.providers);
      },
      (cause: Error) => setLoadError(cause.message),
    );
  }, []);

  const problem = KEY_PROBLEMS[keyState];
  const current = providers?.find((provider) => provider.id === selected);
  return (
    <>
      <ErrorText>{loadError}</ErrorText>
      {problem && (
        <Notice>
          {problem} Stored API keys, header values and proxy credentials cannot be used until the original file is back. If it is lost, run{" "}
          <code>npm run admin -- discard-provider-secrets --accept-secret-loss</code> on the server and enter them again.
        </Notice>
      )}
      {selected === null ? (
        <>
          <CreateProvider />
          <ProviderList providers={providers} />
        </>
      ) : (
        <>
          <p className="mb-200"><a className={LINK} href="./providers">All providers</a></p>
          {providers !== null && !current && <p>This provider does not exist.</p>}
          {current && <ProviderEditor provider={current} onChange={(next) => setProviders((all) => all?.map((item) => (item.id === next.id ? next : item)) ?? null)} />}
        </>
      )}
    </>
  );
}

function CreateProvider() {
  const { busy, error, run } = useAction();
  return (
    <Card title="Add a provider">
      <form
        method="post"
        className="max-w-form-md space-y-200"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const input = {
            name: formValue(form, "name"),
            format: formValue(form, "format"),
            baseUrl: formValue(form, "baseUrl"),
            apiKey: formValue(form, "apiKey") || null,
          };
          void run(async () => {
            const { provider } = await request<{ provider: Provider }>("POST", "providers", input);
            window.location.assign(`./providers?id=${provider.id}`);
          });
        }}
      >
        <Field label="Provider name" name="name" maxLength={80} autoComplete="off" required />
        <FormatSelect />
        <Field label="Base URL" name="baseUrl" type="url" placeholder="https://api.example.com/v1" autoComplete="off" required />
        <Field label="API key (leave empty if the server needs none)" name="apiKey" type="password" autoComplete="new-password" maxLength={PROVIDER_LIMITS.secret} />
        <ErrorText>{error}</ErrorText>
        <Button type="submit" disabled={busy}>Add provider</Button>
      </form>
    </Card>
  );
}

function ProviderList({ providers }: { providers: Provider[] | null }) {
  return (
    <Card title="Configured providers">
      {providers?.length === 0 && <p>No providers yet.</p>}
      {providers !== null && providers.length > 0 && (
        <DataTable headings={["Name", "API format", "Base URL", "Models", "Status"]}>
          {providers.map((provider) => (
            <tr key={provider.id} className={TABLE_ROW}>
              <td className={`${TABLE_CELL} whitespace-nowrap`}><a className={LINK} href={`./providers?id=${provider.id}`}>{provider.name}</a></td>
              <td className={`${TABLE_CELL} whitespace-nowrap`}>{FORMAT_LABELS[provider.format]}</td>
              <td className={`${TABLE_CELL} whitespace-nowrap`}><code>{provider.baseUrl}</code></td>
              <td className={`${TABLE_CELL} tabular-nums`}>{provider.models.length}</td>
              <td className={`${TABLE_CELL} whitespace-nowrap`}>{provider.account?.available === false ? "account unavailable" : !provider.credentialsReadable ? "credential unreadable" : provider.enabled ? "enabled" : "disabled"}</td>
            </tr>
          ))}
        </DataTable>
      )}
    </Card>
  );
}
