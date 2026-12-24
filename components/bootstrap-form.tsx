"use client";

import { Button, ErrorText, Field } from "./ui.tsx";
import { formValue, request, useAction } from "./use-request.ts";

export function BootstrapForm() {
  const { busy, error, run } = useAction();
  return (
    <form
      method="post"
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const input = {
          token: formValue(form, "token"),
          initialPassword: formValue(form, "initialPassword"),
          newPassword: formValue(form, "newPassword"),
        };
        void run(async () => {
          await request("POST", "bootstrap", input);
          window.location.reload();
        });
      }}
    >
      <p>
        On the server, run <code>npm run admin -- bootstrap-token</code>. Then replace the initial password.
      </p>
      <Field label="Bootstrap token" name="token" type="password" autoComplete="off" required />
      <Field label="Initial password" name="initialPassword" type="password" autoComplete="off" required />
      <Field label="New password (at least 12 characters)" name="newPassword" type="password" autoComplete="new-password" minLength={12} required />
      <ErrorText>{error}</ErrorText>
      <Button type="submit" disabled={busy}>Set admin password</Button>
    </form>
  );
}
