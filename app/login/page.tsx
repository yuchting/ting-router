import { BootstrapForm } from "../../components/bootstrap-form.tsx";
import { LoginForm } from "../../components/login-form.tsx";
import { BrandMark } from "../../components/shell-frame.tsx";
import { ThemeToggle } from "../../components/theme-toggle.tsx";
import { Card } from "../../components/ui.tsx";
import { pageContext } from "../page-context.ts";

export default async function LoginPage() {
  const { initialized, publicUrl, signInAllowed } = await pageContext();
  const title = !signInAllowed ? "Sign-in is not available here" : initialized ? "Sign in" : "First-time setup";
  return (
    <main className="mx-auto flex min-h-screen w-full max-w-auth flex-col justify-center px-200 py-400 md:py-600">
      <div className="mb-300 flex items-center justify-between gap-200">
        <h1 className="inline-flex items-center gap-150 text-heading-xl font-bold tracking-tight text-ink">
          <BrandMark />
          <span>ting-router</span>
        </h1>
        <ThemeToggle />
      </div>
      <Card title={title}>
        {!signInAllowed ? <AddressNotice /> : initialized ? <LoginForm /> : <BootstrapForm configured={publicUrl.configured} />}
      </Card>
    </main>
  );
}

function AddressNotice() {
  return (
    <p className="text-body-md text-ink-subtle">
      Open the configured public URL or, if there is none, the IP address of the server. You can also connect through an SSH
      tunnel and use the loopback address of the server.
    </p>
  );
}
