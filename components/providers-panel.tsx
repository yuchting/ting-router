"use client";

import { useEffect, useState } from "react";
import { FORMAT_LABELS, type Provider, type SecretKeyState } from "../shared/provider-types.ts";
import { usePanelLoading } from "./page-sections.tsx";
import { DRAFT_KINDS, ProviderDraftDialog, type DraftKind } from "./provider-draft-dialog.tsx";
import { ProviderEditor } from "./provider-editor.tsx";
import { Button, Card, DataTable, ErrorText, LINK, Notice, SectionHeader, TABLE_CELL, TABLE_ROW } from "./ui.tsx";
import { request } from "./use-request.ts";

const KEY_PROBLEMS: Partial<Record<SecretKeyState, string>> = {
  missing: "The provider key file is missing.",
  mismatch: "The provider key file does not belong to the stored credentials.",
  unusable: "The provider key file is damaged or readable by other users.",
};

export function ProvidersPanel({ selected }: { selected: string | null }) {
  const [providers, setProviders] = useState<Provider[] | null>(null);
  const [keyState, setKeyState] = useState<SecretKeyState>("unused");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<DraftKind | null>(null);

  useEffect(() => {
    request<{ keyState: SecretKeyState; providers: Provider[] }>("GET", "providers").then(
      (result) => {
        setKeyState(result.keyState);
        setProviders(result.providers);
      },
      (cause: Error) => setLoadError(cause.message),
    );
  }, []);

  usePanelLoading(providers !== null || loadError !== null);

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
          <SectionHeader id="custom-providers" title="Custom Providers">
            {DRAFT_KINDS.map((kind) => <Button key={kind.action} onClick={() => setDraft(kind)}>{kind.action}</Button>)}
          </SectionHeader>
          {/* Those that use an account are listed with it, on the page of its vendor. */}
          <ProviderList providers={providers?.filter(({ account }) => account === null) ?? null} />
          {draft && <ProviderDraftDialog kind={draft} onClose={() => setDraft(null)} />}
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

function ProviderList({ providers }: { providers: Provider[] | null }) {
  return (
    <Card title="Configured providers">
      {providers?.length === 0 && <p>No custom providers yet.</p>}
      {providers !== null && providers.length > 0 && (
        <DataTable headings={["Name", "API format", "Base URL", "Models", "Status"]}>
          {providers.map((provider) => (
            <tr key={provider.id} className={TABLE_ROW}>
              <td className={`${TABLE_CELL} whitespace-nowrap`}><a className={LINK} href={`./providers?id=${provider.id}`}>{provider.name}</a></td>
              <td className={`${TABLE_CELL} whitespace-nowrap`}>{FORMAT_LABELS[provider.format]}</td>
              <td className={`${TABLE_CELL} whitespace-nowrap`}><code>{provider.baseUrl}</code></td>
              <td className={`${TABLE_CELL} tabular-nums`}>{provider.models.length}</td>
              <td className={`${TABLE_CELL} whitespace-nowrap`}>{!provider.credentialsReadable ? "credential unreadable" : provider.enabled ? "enabled" : "disabled"}</td>
            </tr>
          ))}
        </DataTable>
      )}
    </Card>
  );
}
