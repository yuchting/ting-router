"use client";

import { useEffect, useState } from "react";
import { KEY_LIMITS, type ApiKey } from "../shared/api-types.ts";
import { Button, Card, ErrorText, Field } from "./ui.tsx";
import { formValue, request, useAction } from "./use-request.ts";

const FILTERS = [
  { status: null, label: "All", href: "./keys" },
  { status: "active", label: "Active", href: "./keys?status=active" },
  { status: "disabled", label: "Disabled", href: "./keys?status=disabled" },
  { status: "revoked", label: "Revoked", href: "./keys?status=revoked" },
] as const;

export function KeysPanel({ filter }: { filter: ApiKey["status"] | null }) {
  const { busy, error, run } = useAction();
  const [keys, setKeys] = useState<ApiKey[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);

  useEffect(() => {
    request<{ keys: ApiKey[] }>("GET", "keys").then(
      (result) => setKeys(result.keys),
      (cause: Error) => setLoadError(cause.message),
    );
  }, []);

  const visible = keys?.filter((key) => filter === null || key.status === filter) ?? null;

  const change = (method: string, id: string, body?: unknown) =>
    run(async () => {
      const { key } = await request<{ key: ApiKey }>(method, `keys/${id}`, body);
      setKeys((current) => current?.map((item) => (item.id === id ? key : item)) ?? null);
    });

  return (
    <>
      <Card title="Create a key">
        <form
          method="post"
          className="max-w-md space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const name = formValue(form, "name");
            void run(async () => {
              const created = await request<{ secret: string; key: ApiKey }>("POST", "keys", { name });
              setSecret(created.secret);
              setKeys((current) => [created.key, ...(current ?? [])]);
              form.reset();
            });
          }}
        >
          <Field label="Key name" name="name" maxLength={80} autoComplete="off" required />
          <Button type="submit" disabled={busy}>Create key</Button>
        </form>
        {secret && (
          <div role="status" className="mt-4 rounded bg-amber-100 p-4">
            <p className="mb-2 font-medium">Copy this key now. It is not shown again.</p>
            <code data-testid="new-key" className="break-all">{secret}</code>
          </div>
        )}
        <ErrorText>{error}</ErrorText>
      </Card>
      <Card title="Existing keys">
        <nav aria-label="Filter keys">
          <ul className="mb-4 flex gap-4">
            {FILTERS.map(({ status, label, href }) => (
              <li key={label}>
                <a href={href} aria-current={status === filter ? "true" : undefined} className="text-teal-800 underline aria-[current=true]:font-semibold">{label}</a>
              </li>
            ))}
          </ul>
        </nav>
        <p className="mb-4">
          Revoked keys do not count toward the limit of {KEY_LIMITS.usable} keys. Only the {KEY_LIMITS.revoked} most recently revoked keys stay listed.
        </p>
        <ErrorText>{loadError}</ErrorText>
        {visible?.length === 0 && <p>{filter === null ? "No keys yet." : `No ${filter} keys.`}</p>}
        {visible !== null && visible.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full text-left">
              <thead>
                <tr className="border-b border-slate-300">
                  {["Name", "Ends with", "Status", "Created", "Actions"].map((heading) => <th key={heading} scope="col" className="py-2 pr-4">{heading}</th>)}
                </tr>
              </thead>
              <tbody>
                {visible.map((key) => (
                  <tr key={key.id} className="border-b border-slate-200">
                    <td className="py-2 pr-4">{key.name}</td>
                    <td className="py-2 pr-4"><code>{key.hint}</code></td>
                    <td className="py-2 pr-4">{key.status}</td>
                    <td className="py-2 pr-4">{new Date(key.createdAt).toLocaleString()}</td>
                    <td className="flex gap-2 py-2">
                      {key.status !== "revoked" && (
                        <>
                          <Button quiet disabled={busy} aria-label={`${key.status === "active" ? "Disable" : "Enable"} ${key.name}`} onClick={() => void change("PATCH", key.id, { enabled: key.status !== "active" })}>
                            {key.status === "active" ? "Disable" : "Enable"}
                          </Button>
                          <Button quiet disabled={busy} aria-label={`Revoke ${key.name}`} onClick={() => {
                            if (window.confirm(`Revoke "${key.name}"? This cannot be undone.`)) void change("DELETE", key.id);
                          }}>
                            Revoke
                          </Button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}
