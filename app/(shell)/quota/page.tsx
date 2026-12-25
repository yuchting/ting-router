import { QuotaPanel } from "../../../components/quota-panel.tsx";
import { PageTitle } from "../../../components/ui.tsx";

export default function QuotaPage() {
  return (
    <>
      <PageTitle>Quota tracker</PageTitle>
      <QuotaPanel />
    </>
  );
}
