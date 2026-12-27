import { EndpointUrls } from "../../../components/endpoint-urls.tsx";
import { KeysPanel } from "../../../components/keys-panel.tsx";
import { PageSections } from "../../../components/page-sections.tsx";
import { PageHeader, PageSection } from "../../../components/ui.tsx";
import type { ApiKey } from "../../../shared/api-types.ts";
import { pageContext } from "../../page-context.ts";

const STATUSES: readonly ApiKey["status"][] = ["active", "disabled", "revoked"];

export default async function EndpointPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { status } = await searchParams;
  const { publicUrl } = await pageContext();
  return (
    <PageSection width="wide">
      <PageHeader
        title="Endpoint"
        description="Client base URLs, SDK quickstart snippets, and scoped inference API keys."
      />
      <EndpointUrls effectiveUrl={publicUrl.effective} configured={publicUrl.configured !== null} />
      <PageSections>
        <KeysPanel filter={STATUSES.find((candidate) => candidate === status) ?? null} />
      </PageSections>
    </PageSection>
  );
}
