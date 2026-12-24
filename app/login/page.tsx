import { BootstrapForm } from "../../components/bootstrap-form.tsx";
import { LoginForm } from "../../components/login-form.tsx";
import { Card } from "../../components/ui.tsx";
import { pageContext } from "../page-context.ts";

export default async function LoginPage() {
  const { initialized, signInAllowed } = await pageContext();
  const title = !signInAllowed ? "Secure connection required" : initialized ? "Sign in" : "First-time setup";
  return (
    <main className="mx-auto max-w-lg p-8">
      <h1 className="mb-6 text-2xl font-semibold">ting-router</h1>
      <Card title={title}>
        {!signInAllowed ? <InsecureNotice /> : initialized ? <LoginForm /> : <BootstrapForm />}
      </Card>
    </main>
  );
}

function InsecureNotice() {
  return (
    <p>
      Sign-in is disabled on this connection because it may not be encrypted. Open the configured HTTPS address, or connect
      through an SSH tunnel and use the loopback address of this server.
    </p>
  );
}
