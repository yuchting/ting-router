import { ModifiersPanel } from "../../../components/modifiers-panel.tsx";
import { PageTitle } from "../../../components/ui.tsx";

export default async function ModifiersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { id } = await searchParams;
  return (
    <>
      <PageTitle>Context modifiers</PageTitle>
      <ModifiersPanel selected={typeof id === "string" ? id : null} />
    </>
  );
}
