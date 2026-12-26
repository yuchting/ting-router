"use client";

import { useState } from "react";
import type { PublicUrlState } from "../shared/api-types.ts";
import { Button, ErrorText, Field, LINK } from "./ui.tsx";
import { formValue, request, useAction } from "./use-request.ts";

export function PublicUrlForm({ configured }: { configured: string | null }) {
  const { busy, error, run } = useAction();
  const [saved, setSaved] = useState<(PublicUrlState & { changed: boolean }) | null>(null);
  const save = (url: string | null) => run(async () => setSaved(await request("PUT", "public-url", { url })));

  if (saved?.changed) {
    const entry = `${saved.effective}/`;
    return (
      <p role="status">
        Saved. This page has moved and you were signed out. Continue at <a className={`${LINK} break-all`} href={entry}>{entry}</a>
      </p>
    );
  }
  return (
    <form
      method="post"
      className="max-w-form-md space-y-200"
      onSubmit={(event) => {
        event.preventDefault();
        void save(formValue(event.currentTarget, "url"));
      }}
    >
      <Field label="Public base URL" name="url" type="url" defaultValue={configured ?? ""} placeholder="https://example.com/ting" required />
      <p className="text-body-sm text-ink-subtle">
        A reverse proxy must forward this path unchanged, or remove it and name it in <code>X-Forwarded-Prefix</code>. With <code>http://</code>, everyone on the network between can read passwords and keys. Saving signs out every session. If the address is wrong, open{" "}
        <code>/setup</code> on the server itself or through an SSH tunnel.
      </p>
      <ErrorText>{error}</ErrorText>
      <p role="status">{saved && "No change."}</p>
      <div className="flex flex-wrap gap-100">
        <Button type="submit" disabled={busy}>Save public URL</Button>
        <Button quiet disabled={busy || configured === null} onClick={() => void save(null)}>Reset to default</Button>
      </div>
    </form>
  );
}
