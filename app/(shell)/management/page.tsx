import { Plus } from "lucide-react";
import { OverviewPanel } from "../../../components/overview-panel.tsx";
import { PageHeader, PageSection } from "../../../components/ui.tsx";
import { relativeHref } from "../../../shared/pages.ts";
import { pageContext } from "../../page-context.ts";

export default async function OverviewPage() {
  const { publicUrl } = await pageContext();
  return (
    <PageSection width="wide">
      <PageHeader
        title="Overview"
        description="Operational summary of providers, inference keys, routing, and recent usage."
      >
        <a
          href={relativeHref("/endpoint#api-keys")}
          className="inline-flex min-h-control-md items-center justify-center rounded-md border border-line bg-surface px-200 py-100 text-body-md font-medium whitespace-nowrap text-ink transition-colors hover:bg-surface-subtle"
        >
          API keys
        </a>
        <a
          href={relativeHref("/providers")}
          className="inline-flex min-h-control-md items-center justify-center gap-075 rounded-md bg-brand px-200 py-100 text-body-md font-medium whitespace-nowrap text-ink-on-brand transition-colors hover:bg-brand-hover"
        >
          <Plus aria-hidden="true" className="size-200 shrink-0" />
          Providers
        </a>
      </PageHeader>
      <OverviewPanel effectiveUrl={publicUrl.effective} configured={publicUrl.configured !== null} />
    </PageSection>
  );
}
