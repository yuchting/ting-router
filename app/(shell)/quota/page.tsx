import { QuotaPanel } from "../../../components/quota-panel.tsx";
import { PageHeader } from "../../../components/ui.tsx";

export default function QuotaPage() {
  return (
    <>
      <PageHeader
        title="Quota tracker"
        description="Vendor-reported limits for signed-in OAuth accounts, shown without estimation."
      />
      <QuotaPanel />
    </>
  );
}
