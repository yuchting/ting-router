import { notFound } from "next/navigation";
import { Card, PageTitle } from "../../../components/ui.tsx";
import { PAGES } from "../../../shared/pages.ts";

export default async function PlannedPage({ params }: { params: Promise<{ section: string }> }) {
  const { section } = await params;
  const page = PAGES.find((candidate) => !candidate.built && candidate.path === `/${section}`);
  if (!page) notFound();
  return (
    <>
      <PageTitle>{page.label}</PageTitle>
      <Card title="Not built yet"><p>This page is planned for a later release and has no function today.</p></Card>
    </>
  );
}
