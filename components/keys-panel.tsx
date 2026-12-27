"use client";

import { KeyRound, Plus, Search } from "lucide-react";
import { useEffect, useState } from "react";
import { KEY_LIMITS, type ApiKey } from "../shared/api-types.ts";
import { CopyButton } from "./copy-button.tsx";
import { Dialog } from "./dialog.tsx";
import { usePanelLoading } from "./page-sections.tsx";
import { Badge, Button, Card, DataTable, EmptyState, ErrorText, Field, Notice, SectionHeader, SegmentedNav, TABLE_CELL, TABLE_ROW } from "./ui.tsx";
import { formValue, request, useAction } from "./use-request.ts";

const FILTERS = [
  { status: null, label: "All", href: "./endpoint#api-keys" },
  { status: "active", label: "Active", href: "./endpoint?status=active#api-keys" },
  { status: "disabled", label: "Disabled", href: "./endpoint?status=disabled#api-keys" },
  { status: "revoked", label: "Revoked", href: "./endpoint?status=revoked#api-keys" },
] as const;

const STATUS_TONE: Record<ApiKey["status"], "success" | "neutral" | "danger"> = {
  active: "success",
  disabled: "neutral",
  revoked: "danger",
};

export function KeysPanel({ filter }: { filter: ApiKey["status"] | null }) {
  const { busy, error, run } = useAction();
  const [keys, setKeys] = useState<ApiKey[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [query, setQuery] = useState("");

  useEffect(() => {
    request<{ keys: ApiKey[] }>("GET", "keys").then(
      (result) => setKeys(result.keys),
      (cause: Error) => setLoadError(cause.message),
    );
  }, []);

  usePanelLoading(keys !== null || loadError !== null);

  const term = query.trim().toLowerCase();
  const visible = keys?.filter((key) => (filter === null || key.status === filter) && (!term || `${key.name} ${key.hint}`.toLowerCase().includes(term))) ?? null;

  const change = (method: string, id: string, body?: unknown) =>
    run(async () => {
      const { key } = await request<{ key: ApiKey }>(method, `keys/${id}`, body);
      setKeys((current) => current?.map((item) => (item.id === id ? key : item)) ?? null);
    });

  return (
    <>
      <SectionHeader
        id="api-keys"
        title="API Keys"
        description={`Revoked keys do not count toward the limit of ${KEY_LIMITS.usable} keys. Only the ${KEY_LIMITS.revoked} most recently revoked keys stay listed.`}
      >
        <Button onClick={() => setCreating(true)}>
          <Plus aria-hidden="true" className="size-200 shrink-0" />
          Create key
        </Button>
      </SectionHeader>
      {secret && (
        <Notice tone="warning">
          <div className="flex flex-wrap items-center justify-between gap-150">
            <div className="min-w-0">
              <p className="mb-050 font-medium">Copy this key now. It is not shown again.</p>
              <code data-testid="new-key" className="break-all">{secret}</code>
            </div>
            <CopyButton value={secret} label="Copy key" ariaLabel="Copy new API key" />
          </div>
        </Notice>
      )}
      <Card title="Existing keys">
        <div className="mb-200 flex flex-wrap items-center justify-between gap-150">
          <SegmentedNav
            label="Filter keys"
            items={FILTERS.map(({ status, label, href }) => ({ label, href, active: status === filter }))}
          />
          <label className="relative flex min-w-0 items-center">
            <span className="sr-only">Search keys</span>
            <Search aria-hidden="true" className="pointer-events-none absolute left-150 size-200 text-ink-subtle" />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search keys…"
              className="h-control-md w-full rounded-md border border-line-input bg-surface pr-150 pl-500 text-body-md text-ink placeholder:text-ink-subtle"
            />
          </label>
        </div>
        <ErrorText>{loadError}</ErrorText>
        {visible?.length === 0 && (
          <EmptyState
            icon={<KeyRound aria-hidden="true" className="size-250" />}
            title={filter === null && !term ? "No keys yet." : term ? "No keys match your search." : `No ${filter} keys.`}
            description={filter === null && !term ? "Create a scoped inference key to connect OpenAI or Anthropic clients." : undefined}
            action={filter === null && !term ? <Button onClick={() => setCreating(true)}><Plus aria-hidden="true" className="size-200 shrink-0" />Create key</Button> : undefined}
          />
        )}
        {visible !== null && visible.length > 0 && (
          <DataTable headings={["Name", "Ends with", "Status", "Created", "Actions"]}>
            {visible.map((key) => (
              <tr key={key.id} className={TABLE_ROW}>
                <td className={`${TABLE_CELL} font-medium whitespace-nowrap`}>{key.name}</td>
                <td className={TABLE_CELL}><code className="rounded-sm border border-line bg-surface-sunken px-100 py-025">{key.hint}</code></td>
                <td className={TABLE_CELL}><Badge tone={STATUS_TONE[key.status]}>{key.status}</Badge></td>
                <td className={`${TABLE_CELL} whitespace-nowrap text-ink-subtle tabular-nums`}>{new Date(key.createdAt).toLocaleString()}</td>
                <td className="px-200 py-100">
                  <div className="flex flex-wrap gap-100">
                    {key.status !== "revoked" && (
                      <>
                        <Button quiet size="sm" disabled={busy} aria-label={`${key.status === "active" ? "Disable" : "Enable"} ${key.name}`} onClick={() => void change("PATCH", key.id, { enabled: key.status !== "active" })}>
                          {key.status === "active" ? "Disable" : "Enable"}
                        </Button>
                        <Button variant="danger" size="sm" disabled={busy} aria-label={`Revoke ${key.name}`} onClick={() => {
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
      {creating && (
        <Dialog title="Create a key" onCancel={() => setCreating(false)} isLocked={busy}>
          <form
            method="post"
            className="space-y-200"
            onSubmit={(event) => {
              event.preventDefault();
              const form = event.currentTarget;
              const name = formValue(form, "name");
              void run(async () => {
                const created = await request<{ secret: string; key: ApiKey }>("POST", "keys", { name });
                setSecret(created.secret);
                setKeys((current) => [created.key, ...(current ?? [])]);
                form.reset();
                setCreating(false);
              });
            }}
          >
            <Field label="Key name" name="name" maxLength={80} autoComplete="off" autoFocus required />
            <ErrorText>{error}</ErrorText>
            <div className="flex flex-wrap gap-100">
              <Button type="submit" disabled={busy}>Create key</Button>
              <Button quiet disabled={busy} onClick={() => setCreating(false)}>Cancel</Button>
            </div>
          </form>
        </Dialog>
      )}
    </>
  );
}
