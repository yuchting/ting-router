import { OAuthProviders, VendorDetail } from "../../../components/accounts-panel.tsx";
import { PageSections } from "../../../components/page-sections.tsx";
import { ProvidersPanel } from "../../../components/providers-panel.tsx";
import { PageTitle } from "../../../components/ui.tsx";

export default async function ProvidersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { id, vendor } = await searchParams;
  return (
    <PageSections>
      <PageTitle>Providers</PageTitle>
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
