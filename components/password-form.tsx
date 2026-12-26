"use client";

import { useState } from "react";
import { Button, ErrorText, Field } from "./ui.tsx";
import { formValue, request, useAction } from "./use-request.ts";

export function PasswordForm() {
  const { busy, error, run } = useAction();
  const [changed, setChanged] = useState(false);
  return (
    <form
      method="post"
      className="max-w-form-sm space-y-200"
      onSubmit={(event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const input = { currentPassword: formValue(form, "currentPassword"), newPassword: formValue(form, "newPassword") };
        setChanged(false);
        void run(async () => {
          await request("POST", "password", input);
          form.reset();
          setChanged(true);
        });
      }}
    >
      <Field label="Current password" name="currentPassword" type="password" autoComplete="current-password" required />
      <Field label="New password" name="newPassword" type="password" autoComplete="new-password" minLength={12} required />
      <ErrorText>{error}</ErrorText>
      <p role="status" className="text-body-md text-ink">{changed && "Password changed. All other sessions were signed out."}</p>
      <Button type="submit" disabled={busy}>Change password</Button>
    </form>
  );
}
