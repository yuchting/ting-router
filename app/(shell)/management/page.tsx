import { Card, PageTitle } from "../../../components/ui.tsx";
import { relativeHref } from "../../../shared/pages.ts";
import { pageContext } from "../../page-context.ts";

export default async function OverviewPage() {
  const { publicUrl } = await pageContext();
  return (
    <>
      <PageTitle>Overview</PageTitle>
      <Card title="Getting started">
        <p>Add a provider, select its models, then connect a client with an API key. A Combo tries several models in order under one name.</p>
        <ul className="mt-4 list-disc space-y-1 pl-5">
          <li>
            Public base URL: <code className="break-all">{publicUrl.effective}</code>
            {!publicUrl.configured && " (default)"}
          </li>
          <li>
            <a className="text-teal-800 underline" href={relativeHref("/settings")}>Change the public URL or password</a>
          </li>
          <li>
            <a className="text-teal-800 underline" href={relativeHref("/providers")}>Add a provider</a>
          </li>
          <li>
            <a className="text-teal-800 underline" href={relativeHref("/combos")}>Create a Combo</a>
          </li>
          <li>
            <a className="text-teal-800 underline" href={relativeHref("/keys")}>Create an API key</a>
          </li>
          <li>
            <a className="text-teal-800 underline" href={relativeHref("/pricing")}>Enter prices</a>, then see the <a className="text-teal-800 underline" href={relativeHref("/usage")}>usage</a>
          </li>
        </ul>
      </Card>
    </>
  );
}
