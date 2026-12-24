"use client";

import { Button, ErrorText, Field } from "./ui.tsx";
import { formValue, request, useAction } from "./use-request.ts";

export function LoginForm() {
  const { busy, error, run } = useAction();
  return (
    <form
      method="post"
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        const password = formValue(event.currentTarget, "password");
        void run(async () => {
          await request("POST", "login", { password });
          window.location.assign("./");
        });
      }}
    >
      <Field label="Password" name="password" type="password" autoComplete="current-password" required />
      <ErrorText>{error}</ErrorText>
      <Button type="submit" disabled={busy}>Sign in</Button>
    </form>
  );
}
