"use client";

import { useEffect } from "react";
import type { SessionState } from "../shared/api-types.ts";
import { HOME_PATH, relativeHref, RESET_COMMAND } from "../shared/pages.ts";
import { Button, ErrorText, Field } from "./ui.tsx";
import { formValue, request, useAction } from "./use-request.ts";

export function LoginForm() {
  const { busy, error, run } = useAction();
  // After a link from another site, the browser leaves the session cookie out of the first request, but not out of this one.
  useEffect(() => {
    request<SessionState>("GET", "session").then(({ authenticated }) => authenticated && window.location.replace(relativeHref(HOME_PATH)), () => undefined);
  }, []);
  return (
    <form
      method="post"
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        const password = formValue(event.currentTarget, "password");
        void run(async () => {
          await request("POST", "login", { password });
          window.location.assign(relativeHref(HOME_PATH));
        });
      }}
    >
      <Field label="Password" name="password" type="password" autoComplete="current-password" required />
      <ErrorText>{error}</ErrorText>
      <Button type="submit" disabled={busy}>Sign in</Button>
      <details>
        <summary className="cursor-pointer">Help</summary>
        <p className="mt-2">To reset a lost password, run this on the server, at the top of the checkout:</p>
        <p className="my-2"><code className="break-all">{RESET_COMMAND}</code></p>
        <p>It signs everybody out and brings back the first setup. Set a new password there at once: until then, everybody who can open the console can do that. All other data is kept.</p>
      </details>
    </form>
  );
}
