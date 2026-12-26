import { Card, LINK, PageSection, PageTitle } from "../../../components/ui.tsx";
import { relativeHref } from "../../../shared/pages.ts";
import { pageContext } from "../../page-context.ts";

export default async function OverviewPage() {
  const { publicUrl } = await pageContext();
  return (
    <PageSection width="narrow">
      <PageTitle>Overview</PageTitle>
      <Card title="Getting started">
        <p>Add a provider and select its models, or sign in to an account and refresh its models. Then connect a client with an API key. A Combo tries several models in order under one name.</p>
        <ul className="mt-200 list-disc space-y-100 pl-300">
          <li>
            Public base URL: <code className="break-all">{publicUrl.effective}</code>
            {!publicUrl.configured && " (default)"}
          </li>
          <li>
            <a className={LINK} href={relativeHref("/settings")}>Change the public URL or password</a>
          </li>
          <li>
            <a className={LINK} href={relativeHref("/providers")}>Add a provider</a>
          </li>
          <li>
            <a className={LINK} href={relativeHref("/combos")}>Create a Combo</a>
          </li>
          <li>
            <a className={LINK} href={relativeHref("/endpoint#api-keys")}>Create an API key</a>
          </li>
          <li>
            <a className={LINK} href={relativeHref("/pricing")}>Enter prices</a>, then see the <a className={LINK} href={relativeHref("/usage")}>usage</a>
          </li>
        </ul>
      </Card>
    </PageSection>
  );
}
