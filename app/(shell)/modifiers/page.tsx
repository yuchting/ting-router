import { ContextStorePanel } from "../../../components/context-store-panel.tsx";
import { HeadroomSidecarPanel } from "../../../components/headroom-sidecar-panel.tsx";
import { ModifiersPanel } from "../../../components/modifiers-panel.tsx";
import { PageSections } from "../../../components/page-sections.tsx";
import { PromptPackDetail, PromptPacksPanel } from "../../../components/prompt-packs-panel.tsx";
import { PageHeader } from "../../../components/ui.tsx";
import { pageContext } from "../../page-context.ts";

export default async function ModifiersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { id, pack } = await searchParams;
  const { publicUrl } = await pageContext();
  const selected = typeof id === "string" ? id : null;
  return (
    <PageSections>
      <PageHeader
        title="Context modifiers"
        description="Manage versioned modifier profiles pinned per session inside Combos, and the prompt packs that they add."
      />
      {typeof pack === "string" ? (
        <PromptPackDetail id={pack} />
      ) : (
        <>
          <ModifiersPanel
            selected={selected}
            effectiveUrl={publicUrl.effective}
            configured={publicUrl.configured !== null}
          />
          {selected === null && (
            <>
              <HeadroomSidecarPanel />
              <PromptPacksPanel />
              <ContextStorePanel />
            </>
          )}
        </>
      )}
    </PageSections>
  );
}
