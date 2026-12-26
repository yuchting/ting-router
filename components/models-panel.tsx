"use client";

import { useEffect, useState } from "react";
import { unservedReason, type Provider } from "../shared/provider-types.ts";
import { usePanelLoading } from "./page-sections.tsx";
import { Card, DataTable, ErrorText, LINK, TABLE_CELL, TABLE_ROW } from "./ui.tsx";
import { request } from "./use-request.ts";

export function ModelsPanel() {
  const [providers, setProviders] = useState<Provider[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    request<{ providers: Provider[] }>("GET", "providers").then((result) => setProviders(result.providers), (cause: Error) => setError(cause.message));
  }, []);
  usePanelLoading(providers !== null || error !== null);
  const models = (providers ?? [])
    .flatMap((provider) => provider.models.map((model) => ({ ...model, provider })))
    .sort((a, b) => (a.alias < b.alias ? -1 : 1));
  return (
    <Card title="Direct models">
      <ErrorText>{error}</ErrorText>
      {providers !== null && models.length === 0 && <p>No models yet. Open a provider to select some, or refresh the models of an account.</p>}
      {models.length > 0 && (
        <DataTable headings={["Public name", "Provider", "Provider model", "Available"]}>
          {models.map(({ alias, upstreamModel, provider }) => (
            <tr key={alias} className={TABLE_ROW}>
              <td className={`${TABLE_CELL} whitespace-nowrap`}><code>{alias}</code></td>
              <td className={`${TABLE_CELL} whitespace-nowrap`}><a className={LINK} href={`./providers?id=${provider.id}`}>{provider.name}</a>{provider.account && provider.account.label !== provider.name && ` (account ${provider.account.label})`}</td>
              <td className={`${TABLE_CELL} whitespace-nowrap`}><code>{upstreamModel}</code></td>
              <td className={TABLE_CELL}>{unservedReason(provider) === null ? "yes" : "no"}</td>
            </tr>
          ))}
        </DataTable>
      )}
    </Card>
  );
}
