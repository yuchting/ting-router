import { BootstrapForm } from "../../components/bootstrap-form.tsx";
import { LoginForm } from "../../components/login-form.tsx";
import { Card } from "../../components/ui.tsx";
import { pageContext } from "../page-context.ts";

export default async function LoginPage() {
  const { initialized, publicUrl, signInAllowed } = await pageContext();
  const title = !signInAllowed ? "Sign-in is not available here" : initialized ? "Sign in" : "First-time setup";
  return (
    <main className="mx-auto max-w-lg p-8">
      <h1 className="mb-6 text-2xl font-semibold">ting-router</h1>
      <Card title={title}>
        {!signInAllowed ? <AddressNotice /> : initialized ? <LoginForm /> : <BootstrapForm configured={publicUrl.configured} />}
      </Card>
    </main>
  );
}

function AddressNotice() {
  return (
    <p>
      Open the configured public URL or, if there is none, the IP address of the server. You can also connect through an SSH
      tunnel and use the loopback address of the server.
    </p>
  );
}
