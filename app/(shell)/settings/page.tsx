import { EgressForm } from "../../../components/egress-form.tsx";
import { HistoryForm } from "../../../components/history-form.tsx";
import { PasswordForm } from "../../../components/password-form.tsx";
import { PublicUrlForm } from "../../../components/public-url-form.tsx";
import { LogoutForm } from "../../../components/sign-out-button.tsx";
import { Card, PageHeader, PageSection } from "../../../components/ui.tsx";
import { pageContext } from "../../page-context.ts";

export default async function SettingsPage() {
  const { publicUrl } = await pageContext();
  return (
    <PageSection width="narrow">
      <PageHeader
        title="Settings"
        description="Configure the runtime public URL, outgoing proxy, log retention, and admin access."
      />
      <Card title="Public address" description="Changes apply immediately without rebuilding and sign out active sessions."><PublicUrlForm configured={publicUrl.configured} /></Card>
      <Card title="Provider network access" description="Optional global SOCKS5 or HTTPS proxy with strict fail-closed behavior."><EgressForm /></Card>
      <Card title="Detail logs and retention" description="Control opt-in redacted detail storage and retention limits."><HistoryForm /></Card>
      <Card title="Admin password"><PasswordForm /></Card>
      <Card title="Logout"><LogoutForm /></Card>
    </PageSection>
  );
}
