"use client";

import { useEffect, useState } from "react";
import type { Provider } from "../shared/provider-types.ts";
import { Card, ErrorText } from "./ui.tsx";
import { request } from "./use-request.ts";

export function ModelsPanel() {
  const [providers, setProviders] = useState<Provider[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    request<{ providers: Provider[] }>("GET", "providers").then((result) => setProviders(result.providers), (cause: Error) => setError(cause.message));
  }, []);
  const models = (providers ?? [])
    .flatMap((provider) => provider.models.map((model) => ({ ...model, provider })))
    .sort((a, b) => (a.alias < b.alias ? -1 : 1));
  return (
    <Card title="Public models">
      <ErrorText>{error}</ErrorText>
      {providers !== null && models.length === 0 && <p>No models yet. Open a provider to select some.</p>}
      {models.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-left">
            <thead>
              <tr className="border-b border-slate-300">{["Public name", "Provider", "Provider model", "Available"].map((heading) => <th key={heading} scope="col" className="py-2 pr-4">{heading}</th>)}</tr>
            </thead>
            <tbody>
              {models.map(({ alias, upstreamModel, provider }) => (
                <tr key={alias} className="border-b border-slate-200">
                  <td className="py-2 pr-4"><code className="break-all">{alias}</code></td>
                  <td className="py-2 pr-4"><a className="text-teal-800 underline" href={`./providers?id=${provider.id}`}>{provider.name}</a></td>
                  <td className="py-2 pr-4"><code className="break-all">{upstreamModel}</code></td>
                  <td className="py-2 pr-4">{provider.enabled && provider.credentialsReadable ? "yes" : "no"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
