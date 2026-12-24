import { PricingPanel } from "../../../components/pricing-panel.tsx";
import { PageTitle } from "../../../components/ui.tsx";

export default async function PricingPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { id, provider, model } = await searchParams;
  const text = (value: string | string[] | undefined) => (typeof value === "string" ? value : "");
  return (
    <>
      <PageTitle>System pricing</PageTitle>
      <PricingPanel selected={text(id) || null} provider={text(provider)} model={text(model)} />
    </>
  );
}
