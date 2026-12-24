import { CombosPanel } from "../../../components/combos-panel.tsx";
import { PageTitle } from "../../../components/ui.tsx";

export default async function CombosPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { id } = await searchParams;
  return (
    <>
      <PageTitle>Combos</PageTitle>
      <CombosPanel selected={typeof id === "string" ? id : null} />
    </>
  );
}
