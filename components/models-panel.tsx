"use client";

import { Boxes } from "lucide-react";
import { useEffect, useState } from "react";
import { unservedReason, type Provider } from "../shared/provider-types.ts";
import { usePanelLoading } from "./page-sections.tsx";
import { Badge, Card, DataTable, EmptyState, ErrorText, LINK, TABLE_CELL, TABLE_ROW } from "./ui.tsx";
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
      {providers !== null && models.length === 0 && (
        <EmptyState
          icon={<Boxes aria-hidden="true" className="size-250" />}
          title="No models yet."
          description="Open a provider to select models, or refresh the models of an account."
        />
      )}
      {models.length > 0 && (
        <DataTable headings={["Public name", "Provider", "Provider model", "Available"]}>
          {models.map(({ alias, upstreamModel, provider }) => {
            const available = unservedReason(provider) === null;
            return (
              <tr key={alias} className={TABLE_ROW}>
                <td className={`${TABLE_CELL} whitespace-nowrap`}><code>{alias}</code></td>
                <td className={`${TABLE_CELL} whitespace-nowrap`}><a className={LINK} href={`./providers?id=${provider.id}`}>{provider.name}</a>{provider.account && provider.account.label !== provider.name && ` (account ${provider.account.label})`}</td>
                <td className={`${TABLE_CELL} whitespace-nowrap`}><code>{upstreamModel}</code></td>
                <td className={TABLE_CELL}><Badge tone={available ? "success" : "neutral"}>{available ? "yes" : "no"}</Badge></td>
              </tr>
            );
          })}
        </DataTable>
      )}
    </Card>
  );
}
