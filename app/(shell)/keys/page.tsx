import { KeysPanel } from "../../../components/keys-panel.tsx";
import { PageTitle } from "../../../components/ui.tsx";
import type { ApiKey } from "../../../shared/api-types.ts";

const STATUSES: readonly ApiKey["status"][] = ["active", "disabled", "revoked"];

export default async function KeysPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { status } = await searchParams;
  return (
    <>
      <PageTitle>API keys</PageTitle>
      <KeysPanel filter={STATUSES.find((candidate) => candidate === status) ?? null} />
    </>
  );
}
