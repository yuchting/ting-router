import { ProvidersPanel } from "../../../components/providers-panel.tsx";
import { PageTitle } from "../../../components/ui.tsx";

export default async function ProvidersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { id } = await searchParams;
  return (
    <>
      <PageTitle>Providers</PageTitle>
      <ProvidersPanel selected={typeof id === "string" ? id : null} />
    </>
  );
}
