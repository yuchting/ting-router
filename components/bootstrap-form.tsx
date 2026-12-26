"use client";

import { useState, useSyncExternalStore } from "react";
import type { PublicUrlState } from "../shared/api-types.ts";
import { LOGIN_PATH } from "../shared/pages.ts";
import { Button, ErrorText, Field, LINK } from "./ui.tsx";
import { formValue, request, useAction } from "./use-request.ts";

/** What the browser shows, without the path of this page. Only the browser knows it for certain. */
const openedAddress = () => window.location.origin + window.location.pathname.slice(0, -LOGIN_PATH.length);
const neverChanges = () => () => undefined;

export function BootstrapForm({ configured }: { configured: string | null }) {
  const { busy, error, run } = useAction();
  const [movedTo, setMovedTo] = useState<string | null>(null);
  const opened = useSyncExternalStore(neverChanges, openedAddress, () => "");
  // After a password reset there can be a public URL already. It is kept, also if this page was opened elsewhere.
  const address = configured ?? opened;

  if (movedTo !== null) {
    const entry = `${movedTo}/`;
    return (
      <p role="status">
        Admin password set. Sign in at <a className={`${LINK} break-all`} href={entry}>{entry}</a>
      </p>
    );
  }
  return (
    <form
      method="post"
      className="space-y-200"
      onSubmit={(event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const input = {
          initialPassword: formValue(form, "initialPassword"),
          newPassword: formValue(form, "newPassword"),
          publicUrl: formValue(form, "publicUrl"),
        };
        void run(async () => {
          const saved = await request<PublicUrlState>("POST", "bootstrap", input);
          if (saved.configured === null || saved.configured === opened) window.location.reload();
          else setMovedTo(saved.configured);
        });
      }}
    >
      <p className="rounded-lg border border-line-warning bg-warning-subtle px-200 py-150">First login password: 123456</p>
      <Field label="First login password" name="initialPassword" type="password" autoComplete="off" required />
      <Field label="New password (at least 12 characters)" name="newPassword" type="password" autoComplete="new-password" minLength={12} required />
      <Field key={address} label="Public base URL" name="publicUrl" type="url" defaultValue={address} required />
      <p className="text-body-sm text-ink-subtle">This is the address of the console in the browser. Correct it if clients will use another one.</p>
      <ErrorText>{error}</ErrorText>
      <Button type="submit" disabled={busy}>Set admin password</Button>
    </form>
  );
}
