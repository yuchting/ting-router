import { PageHeader } from "../../../components/ui.tsx";
import { UsagePanel } from "../../../components/usage-panel.tsx";
import { UsageRequestPanel } from "../../../components/usage-request.tsx";

export default async function UsagePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const query = await searchParams;
  const single = Object.fromEntries(Object.entries(query).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  return (
    <>
      <PageHeader
        title="Usage"
        description="Track requests, Combo attempts, token counts, and estimated USD costs."
      />
      {single.request ? <UsageRequestPanel traceId={single.request} /> : <UsagePanel query={single} />}
    </>
  );
}
