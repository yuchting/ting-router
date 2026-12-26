"use client";

import { useEffect, useState } from "react";
import { KEY_LIMITS, type ApiKey } from "../shared/api-types.ts";
import { usePanelLoading } from "./page-sections.tsx";
import { Button, Card, DataTable, ErrorText, Field, LINK, Notice, TABLE_CELL, TABLE_ROW } from "./ui.tsx";
import { formValue, request, useAction } from "./use-request.ts";

const FILTERS = [
  { status: null, label: "All", href: "./endpoint#api-keys" },
  { status: "active", label: "Active", href: "./endpoint?status=active#api-keys" },
  { status: "disabled", label: "Disabled", href: "./endpoint?status=disabled#api-keys" },
  { status: "revoked", label: "Revoked", href: "./endpoint?status=revoked#api-keys" },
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

  usePanelLoading(keys !== null || loadError !== null);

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
          className="max-w-form-sm space-y-200"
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
          <Notice>
            <p className="mb-100 font-medium">Copy this key now. It is not shown again.</p>
            <code data-testid="new-key" className="break-all">{secret}</code>
          </Notice>
        )}
        <ErrorText>{error}</ErrorText>
      </Card>
      <Card title="Existing keys">
        <nav aria-label="Filter keys">
          <ul className="mb-200 flex flex-wrap gap-200">
            {FILTERS.map(({ status, label, href }) => (
              <li key={label}>
                <a href={href} aria-current={status === filter ? "true" : undefined} className={`${LINK} aria-[current=true]:font-semibold`}>{label}</a>
              </li>
            ))}
          </ul>
        </nav>
        <p className="mb-200 text-body-sm text-ink-subtle">
          Revoked keys do not count toward the limit of {KEY_LIMITS.usable} keys. Only the {KEY_LIMITS.revoked} most recently revoked keys stay listed.
        </p>
        <ErrorText>{loadError}</ErrorText>
        {visible?.length === 0 && <p>{filter === null ? "No keys yet." : `No ${filter} keys.`}</p>}
        {visible !== null && visible.length > 0 && (
          <DataTable headings={["Name", "Ends with", "Status", "Created", "Actions"]}>
            {visible.map((key) => (
              <tr key={key.id} className={TABLE_ROW}>
                <td className={`${TABLE_CELL} whitespace-nowrap`}>{key.name}</td>
                <td className={TABLE_CELL}><code>{key.hint}</code></td>
                <td className={TABLE_CELL}>{key.status}</td>
                <td className={`${TABLE_CELL} whitespace-nowrap tabular-nums`}>{new Date(key.createdAt).toLocaleString()}</td>
                <td className="py-100">
                  <div className="flex flex-wrap gap-100">
                    {key.status !== "revoked" && (
                      <>
                        <Button quiet size="sm" disabled={busy} aria-label={`${key.status === "active" ? "Disable" : "Enable"} ${key.name}`} onClick={() => void change("PATCH", key.id, { enabled: key.status !== "active" })}>
                          {key.status === "active" ? "Disable" : "Enable"}
                        </Button>
                        <Button quiet size="sm" disabled={busy} aria-label={`Revoke ${key.name}`} onClick={() => {
                          if (window.confirm(`Revoke "${key.name}"? This cannot be undone.`)) void change("DELETE", key.id);
                        }}>
                          Revoke
                        </Button>
                      </>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </DataTable>
        )}
      </Card>
    </>
  );
}
