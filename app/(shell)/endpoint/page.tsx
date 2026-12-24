import { Card, PageTitle } from "../../../components/ui.tsx";
import { pageContext } from "../../page-context.ts";

export default async function EndpointPage() {
  const { publicUrl } = await pageContext();
  return (
    <>
      <PageTitle>Endpoint</PageTitle>
      <Card title="Client base URLs">
        <dl className="space-y-4">
          <div>
            <dt className="font-medium">OpenAI-compatible clients</dt>
            <dd><code data-testid="openai-base" className="break-all">{`${publicUrl.effective}/v1`}</code></dd>
          </div>
          <div>
            <dt className="font-medium">Anthropic-compatible clients</dt>
            <dd><code data-testid="anthropic-base" className="break-all">{publicUrl.effective}</code></dd>
          </div>
        </dl>
        <p className="mt-4">
          Use an API key from this console and a public model name. Keys are accepted over the HTTPS public address and from this machine only.
        </p>
        {!publicUrl.configured && <p className="mt-4">No public URL is configured, so the loopback default is shown.</p>}
      </Card>
    </>
  );
}
