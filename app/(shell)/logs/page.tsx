import { ConsolePanel } from "../../../components/console-panel.tsx";
import { PageHeader } from "../../../components/ui.tsx";
import { EVENT_LEVELS } from "../../../shared/usage-types.ts";

export default async function LogsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { level } = await searchParams;
  return (
    <>
      <PageHeader
        title="Console log"
        description="Structured server events without request or response content."
      />
      <ConsolePanel level={EVENT_LEVELS.find((known) => known === level) ?? null} />
    </>
  );
}
