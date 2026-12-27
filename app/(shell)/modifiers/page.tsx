import { ModifiersPanel } from "../../../components/modifiers-panel.tsx";
import { PageHeader } from "../../../components/ui.tsx";

export default async function ModifiersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { id } = await searchParams;
  return (
    <>
      <PageHeader
        title="Context modifiers"
        description="Manage versioned modifier profiles pinned per session inside Combos."
      />
      <ModifiersPanel selected={typeof id === "string" ? id : null} />
    </>
  );
}
