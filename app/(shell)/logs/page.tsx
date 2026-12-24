import { ConsolePanel } from "../../../components/console-panel.tsx";
import { PageTitle } from "../../../components/ui.tsx";
import { EVENT_LEVELS } from "../../../shared/usage-types.ts";

export default async function LogsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { level } = await searchParams;
  return (
    <>
      <PageTitle>Console log</PageTitle>
      <ConsolePanel level={EVENT_LEVELS.find((known) => known === level) ?? null} />
    </>
  );
}
