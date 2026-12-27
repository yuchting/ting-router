import { OAuthProviders, VendorDetail } from "../../../components/accounts-panel.tsx";
import { PageSections } from "../../../components/page-sections.tsx";
import { ProvidersPanel } from "../../../components/providers-panel.tsx";
import { PageHeader } from "../../../components/ui.tsx";

export default async function ProvidersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { id, vendor } = await searchParams;
  return (
    <PageSections>
      <PageHeader
        title="Providers"
        description="Manage API-key providers and OAuth subscription accounts used for routing."
      />
      {typeof id === "string" ? (
        <ProvidersPanel selected={id} />
      ) : typeof vendor === "string" ? (
        <VendorDetail id={vendor} />
      ) : (
        <>
          <ProvidersPanel selected={null} />
          <OAuthProviders />
        </>
      )}
    </PageSections>
  );
}
