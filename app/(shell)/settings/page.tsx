import { EgressForm } from "../../../components/egress-form.tsx";
import { HistoryForm } from "../../../components/history-form.tsx";
import { PasswordForm } from "../../../components/password-form.tsx";
import { PublicUrlForm } from "../../../components/public-url-form.tsx";
import { LogoutForm } from "../../../components/sign-out-button.tsx";
import { Card, PageSection, PageTitle } from "../../../components/ui.tsx";
import { pageContext } from "../../page-context.ts";

export default async function SettingsPage() {
  const { publicUrl } = await pageContext();
  return (
    <PageSection width="narrow">
      <PageTitle>Settings</PageTitle>
      <Card title="Public address"><PublicUrlForm configured={publicUrl.configured} /></Card>
      <Card title="Provider network access"><EgressForm /></Card>
      <Card title="Detail logs and retention"><HistoryForm /></Card>
      <Card title="Admin password"><PasswordForm /></Card>
      <Card title="Logout"><LogoutForm /></Card>
    </PageSection>
  );
}
