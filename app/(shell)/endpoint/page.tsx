import { KeysPanel } from "../../../components/keys-panel.tsx";
import { PageSections } from "../../../components/page-sections.tsx";
import { Card, PageSection, PageTitle, SectionHeader } from "../../../components/ui.tsx";
import type { ApiKey } from "../../../shared/api-types.ts";
import { pageContext } from "../../page-context.ts";

const STATUSES: readonly ApiKey["status"][] = ["active", "disabled", "revoked"];

export default async function EndpointPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { status } = await searchParams;
  const { publicUrl } = await pageContext();
  return (
    <PageSection width="narrow">
      <PageTitle>Endpoint</PageTitle>
      <Card title="Client base URLs">
        <dl className="space-y-200">
          <div>
            <dt className="mb-050 font-medium text-ink">OpenAI-compatible clients</dt>
            <dd><code data-testid="openai-base" className="inline-block break-all rounded-sm border border-line-subtle bg-surface-sunken px-150 py-075">{`${publicUrl.effective}/v1`}</code></dd>
          </div>
          <div>
            <dt className="mb-050 font-medium text-ink">Anthropic-compatible clients</dt>
            <dd><code data-testid="anthropic-base" className="inline-block break-all rounded-sm border border-line-subtle bg-surface-sunken px-150 py-075">{publicUrl.effective}</code></dd>
          </div>
        </dl>
        <p className="mt-200">
          Use an API key from this console and a public model name. Over plain HTTP, everyone on the network between can read keys and prompts.
        </p>
        {!publicUrl.configured && <p className="mt-200 text-body-sm text-ink-subtle">No public URL is configured, so the loopback default is shown. For access from other machines, set the public URL in the settings.</p>}
      </Card>
      <SectionHeader id="api-keys" title="API Keys" />
      <PageSections>
        <KeysPanel filter={STATUSES.find((candidate) => candidate === status) ?? null} />
      </PageSections>
    </PageSection>
  );
}
