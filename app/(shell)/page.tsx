import { Card, PageTitle } from "../../components/ui.tsx";
import { relativeHref } from "../../shared/pages.ts";
import { pageContext } from "../page-context.ts";

export default async function OverviewPage() {
  const { publicUrl } = await pageContext();
  return (
    <>
      <PageTitle>Overview</PageTitle>
      <Card title="Foundation release">
        <p>
          Admin access, API keys and the public address work. Request routing and provider connections are not available yet.
        </p>
        <ul className="mt-4 list-disc space-y-1 pl-5">
          <li>
            Public base URL: <code className="break-all">{publicUrl.effective}</code>
            {!publicUrl.configured && " (default)"}
          </li>
          <li>
            <a className="text-teal-800 underline" href={relativeHref("/settings")}>Change the public URL or password</a>
          </li>
          <li>
            <a className="text-teal-800 underline" href={relativeHref("/keys")}>Create an API key</a>
          </li>
        </ul>
      </Card>
    </>
  );
}
