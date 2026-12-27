import { CombosPanel } from "../../../components/combos-panel.tsx";
import { ModelsPanel } from "../../../components/models-panel.tsx";
import { PageSections } from "../../../components/page-sections.tsx";
import { PageHeader, SectionHeader } from "../../../components/ui.tsx";

export default async function CombosPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { id } = await searchParams;
  const selected = typeof id === "string" ? id : null;
  return (
    <PageSections>
      <PageHeader
        title="Combo Models"
        description="Define ordered fallback aliases across providers and inspect exposed direct models."
      />
      <CombosPanel selected={selected} />
      {selected === null && (
        <>
          <SectionHeader id="public-models" title="Public Models" />
          <ModelsPanel />
        </>
      )}
    </PageSections>
  );
}
