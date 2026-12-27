import { PricingPanel } from "../../../components/pricing-panel.tsx";
import { PageHeader } from "../../../components/ui.tsx";

export default async function PricingPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { id, provider, model } = await searchParams;
  const text = (value: string | string[] | undefined) => (typeof value === "string" ? value : "");
  return (
    <>
      <PageHeader
        title="System pricing"
        description="Configure versioned USD-per-million-token rates per provider and billed model name."
      />
      <PricingPanel selected={text(id) || null} provider={text(provider)} model={text(model)} />
    </>
  );
}
