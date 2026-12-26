"use client";

import { useEffect, useState } from "react";
import type { EgressState, EgressTestResult } from "../shared/provider-types.ts";
import { Button, ErrorText, Field, Notice } from "./ui.tsx";
import { formValue, request, useAction } from "./use-request.ts";

export function EgressForm() {
  const { busy, error, run } = useAction();
  const [state, setState] = useState<EgressState | null>(null);
  const [saves, setSaves] = useState(0);
  const [saved, setSaved] = useState(false);
  const [result, setResult] = useState<EgressTestResult | null>(null);

  useEffect(() => {
    void run(async () => setState(await request<EgressState>("GET", "egress")));
  }, []);

  if (!state) return <ErrorText>{error}</ErrorText>;
  return (
    <form
      method="post"
      className="max-w-form-md space-y-200"
      onSubmit={(event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const username = formValue(form, "username");
        const password = formValue(form, "password");
        const input = {
          enabled: formValue(form, "enabled") === "on",
          proxyUrl: formValue(form, "proxyUrl").trim() || null,
          testUrl: formValue(form, "testUrl").trim(),
          ...(username || password ? { credential: { username, password } } : formValue(form, "removeCredential") === "on" ? { credential: null } : {}),
        };
        setSaved(false);
        setResult(null);
        void run(async () => {
          setState(await request<EgressState>("PUT", "egress", input));
          setSaved(true);
          setSaves((count) => count + 1);
        });
      }}
    >
      <p>
        Everything ting-router sends to providers uses this setting: requests, model discovery and tests. If the proxy fails, requests fail; they never go out directly.
      </p>
      {!state.credentialReadable && <Notice>The stored proxy credential cannot be decrypted. Requests are blocked. Put the original key file back, or remove the stored credential.</Notice>}
      {state.credentialRequired && (
        <Notice>
          The stored proxy credential was discarded. {state.enabled ? "All provider requests are blocked" : "The proxy cannot be enabled"} until you enter it again below, or confirm that the proxy needs none.
        </Notice>
      )}
      <label className="flex items-center gap-100"><input type="checkbox" name="enabled" defaultChecked={state.enabled} /> Send provider traffic through a proxy</label>
      <Field label="Proxy address" name="proxyUrl" defaultValue={state.proxyUrl ?? ""} placeholder="socks5://127.0.0.1:1080 or https://proxy.example:443" autoComplete="off" />
      {/* Remounted after saving, so that entered credentials leave the page. */}
      <div key={saves} className="space-y-200">
        <Field label="Proxy user name" name="username" autoComplete="off" placeholder={state.hasCredential ? "A credential is stored. Leave empty to keep it." : "Optional"} />
        <Field label="Proxy password" name="password" type="password" autoComplete="new-password" />
        {(state.hasCredential || state.credentialRequired) && (
          <label className="flex items-center gap-100">
            <input type="checkbox" name="removeCredential" /> {state.hasCredential ? "Remove the stored proxy credential" : "This proxy needs no credential"}
          </label>
        )}
      </div>
      <p className="text-body-sm text-ink-subtle">SOCKS5 sends its credential and the target name unencrypted to the proxy. Use it on this machine or over a trusted network. The proxy resolves host names.</p>
      <Field label="Test URL" name="testUrl" type="url" defaultValue={state.testUrl} required />
      <ErrorText>{error}</ErrorText>
      <p role="status">{saved && "Saved."}</p>
      <div className="flex flex-wrap gap-100">
        <Button type="submit" disabled={busy}>Save proxy settings</Button>
        <Button
          quiet
          disabled={busy}
          onClick={() =>
            void run(async () => {
              setResult(null);
              setResult(await request<EgressTestResult>("POST", "egress/test", {}));
            })
          }
        >
          Test saved settings
        </Button>
      </div>
      {result && (
        <Notice>
          <span data-testid="egress-test">
            {result.error === null ? `Reached the test URL ${result.via === "proxy" ? "through the proxy" : "directly"}: status ${result.status}, ${result.durationMs} ms.` : `Failed after ${result.durationMs} ms (${result.via === "proxy" ? "through the proxy" : "direct"}): ${result.error}`}
          </span>
        </Notice>
      )}
    </form>
  );
}
