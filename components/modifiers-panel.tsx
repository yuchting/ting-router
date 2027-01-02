"use client";

import { Plus, SlidersHorizontal } from "lucide-react";
import { useEffect, useState } from "react";
import type { ModifierProfile, ModifierRevision, RuleInfo } from "../shared/combo-types.ts";
import { Dialog } from "./dialog.tsx";
import { ModifierPreview } from "./modifier-preview.tsx";
import { usePanelLoading } from "./page-sections.tsx";
import { describeRule, packOf, RuleEditor } from "./rule-editor.tsx";
import { Badge, Button, Card, DataTable, EmptyState, ErrorText, Field, LINK, Notice, SectionHeader, SectionTitle, Switch, TABLE_CELL, TABLE_ROW } from "./ui.tsx";
import { formValue, request, useAction } from "./use-request.ts";

const STATUS_TONE: Record<ModifierProfile["status"], "success" | "neutral" | "warning"> = {
  active: "success",
  disabled: "neutral",
  archived: "warning",
};

export function ModifiersPanel({
  selected,
  effectiveUrl,
  configured,
}: {
  selected: string | null;
  effectiveUrl: string;
  configured: boolean;
}) {
  const [profiles, setProfiles] = useState<ModifierProfile[] | null>(null);
  const [rules, setRules] = useState<RuleInfo[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  /** The number of the revision that was just made here. */
  const [added, setAdded] = useState<number | null>(null);

  useEffect(() => {
    request<{ profiles: ModifierProfile[]; availableRules: RuleInfo[] }>("GET", "modifiers").then(
      (result) => {
        setRules(result.availableRules);
        setProfiles(result.profiles);
      },
      (cause: Error) => setLoadError(cause.message),
    );
  }, []);

  usePanelLoading(profiles !== null || loadError !== null);

  const current = profiles?.find((profile) => profile.id === selected);
  return (
    <>
      <ErrorText>{loadError}</ErrorText>
      {profiles !== null && <RulesNotice rules={rules} />}
      {selected === null && (
        <>
          <SectionHeader id="profiles" title="Profiles">
            <Button disabled={profiles === null} onClick={() => setCreating(true)}>
              <Plus aria-hidden="true" className="size-200 shrink-0" />
              Create profile
            </Button>
          </SectionHeader>
          {profiles !== null && (
            <>
              <ProfileList profiles={profiles} onCreate={() => setCreating(true)} />
              {creating && <CreateProfileDialog onCancel={() => setCreating(false)} />}
            </>
          )}
        </>
      )}
      {selected !== null && <p className="mb-200"><a className={LINK} href="./modifiers">All profiles</a></p>}
      {profiles !== null && selected !== null && !current && <p>This profile does not exist.</p>}
      {current && (
        <ProfileEditor
          key={current.id}
          profile={current}
          rules={rules}
          added={added}
          effectiveUrl={effectiveUrl}
          configured={configured}
          onChange={(next) => {
            setAdded(next.current.revision === current.current.revision ? null : next.current.revision);
            setProfiles((all) => all?.map((item) => (item.id === next.id ? next : item)) ?? null);
          }}
        />
      )}
    </>
  );
}

function RulesNotice({ rules }: { rules: RuleInfo[] }) {
  if (rules.length === 0) {
    return (
      <Notice tone="info">
        <strong>No rules are available in this release.</strong> Profiles, revisions and session pinning work, but a profile cannot change a request yet. Requests pass through unchanged, and no tokens are saved.
      </Notice>
    );
  }
  return (
    <Card title="Available rules">
      <ul className="list-disc space-y-100 pl-300">
        {rules.map(({ type, version, description }) => <li key={`${type} ${version}`}><code>{type}</code>, version {version}: {description}</li>)}
      </ul>
    </Card>
  );
}

function CreateProfileDialog({ onCancel }: { onCancel(): void }) {
  const { busy, error, run } = useAction();
  return (
    <Dialog title="Create a profile" onCancel={onCancel} isLocked={busy}>
      <p className="mb-200 text-body-sm text-ink-subtle">Choose a profile in the settings of a Combo. Each client session keeps the revision that was current at its first request.</p>
      <form
        method="post"
        className="space-y-200"
        onSubmit={(event) => {
          event.preventDefault();
          const name = formValue(event.currentTarget, "name");
          void run(async () => {
            const { profile } = await request<{ profile: ModifierProfile }>("POST", "modifiers", { name });
            window.location.assign(`./modifiers?id=${profile.id}`);
          });
        }}
      >
        <Field label="Profile name" name="name" maxLength={80} autoComplete="off" autoFocus required />
        <ErrorText>{error}</ErrorText>
        <div className="flex flex-wrap gap-100">
          <Button type="submit" disabled={busy}>Create profile</Button>
          <Button quiet disabled={busy} onClick={onCancel}>Cancel</Button>
        </div>
      </form>
    </Dialog>
  );
}

function ProfileList({ profiles, onCreate }: { profiles: ModifierProfile[]; onCreate(): void }) {
  return (
    <Card title="Configured profiles">
      {profiles.length === 0 && (
        <EmptyState
          icon={<SlidersHorizontal aria-hidden="true" className="size-250" />}
          title="No profiles yet."
          description="Create a context modifier profile to attach immutable revisions to Combos."
          action={<Button onClick={onCreate}><Plus aria-hidden="true" className="size-200 shrink-0" />Create profile</Button>}
        />
      )}
      {profiles.length > 0 && (
        <DataTable headings={["Name", "Status", "Current revision", "Rules"]}>
          {profiles.map((profile) => (
            <tr key={profile.id} className={TABLE_ROW}>
              <td className={`${TABLE_CELL} font-medium`}><a className={LINK} href={`./modifiers?id=${profile.id}`}>{profile.name}</a></td>
              <td className={TABLE_CELL}>
                <div className="flex flex-wrap items-center gap-075">
                  <Badge tone={STATUS_TONE[profile.status]}>{profile.status}</Badge>
                  {!profile.strictMcpCheck && <Badge tone="warning" dot={false}>MCP: warn</Badge>}
                </div>
              </td>
              <td className={`${TABLE_CELL} tabular-nums`}>{profile.current.revision}</td>
              <td className={`${TABLE_CELL} text-ink-subtle`}>{profile.current.rules.length === 0 ? "none" : profile.current.rules.map((rule, position) => (
                <span key={position}>{position > 0 && ", "}<span className="whitespace-nowrap">{describeRule(rule)}</span></span>
              ))}</td>
            </tr>
          ))}
        </DataTable>
      )}
    </Card>
  );
}

function ProfileEditor({
  profile,
  rules,
  added,
  effectiveUrl,
  configured,
  onChange,
}: {
  profile: ModifierProfile;
  rules: RuleInfo[];
  added: number | null;
  effectiveUrl: string;
  configured: boolean;
  onChange(profile: ModifierProfile): void;
}) {
  const { busy, error, run } = useAction();
  const [text, setText] = useState(() => JSON.stringify(profile.current.rules, null, 2));
  const [syncedRevision, setSyncedRevision] = useState(profile.current.revision);
  const [strictStatus, setStrictStatus] = useState<string | null>(null);
  const archived = profile.status === "archived";

  // Refresh the draft text only when a new saved revision lands, never when strictMcpCheck toggles.
  if (syncedRevision !== profile.current.revision) {
    setSyncedRevision(profile.current.revision);
    setText(JSON.stringify(profile.current.rules, null, 2));
  }

  const patch = (input: () => object, after?: (next: ModifierProfile) => void) =>
    run(async () => {
      const next = (await request<{ profile: ModifierProfile }>("PATCH", `modifiers/${profile.id}`, input())).profile;
      onChange(next);
      after?.(next);
    });
  return (
    <>
      <SectionTitle>{profile.name}</SectionTitle>
      <Card title="Settings">
        <p className="mb-200 flex flex-wrap items-center gap-100">
          <span>ID: <code className="break-all">{profile.id}</code></span>
          <Badge tone={STATUS_TONE[profile.status]}>{profile.status}</Badge>
          {!profile.strictMcpCheck && <Badge tone="warning" dot={false}>MCP: warn</Badge>}
        </p>
        {archived ? (
          <div className="space-y-100">
            <p>An archived profile cannot be changed. Sessions that started with it keep their revision.</p>
            <p className="text-body-sm text-ink-subtle">Strict MCP check: <strong>{profile.strictMcpCheck ? "On" : "Off (warn and proceed)"}</strong></p>
          </div>
        ) : (
          <form
            method="post"
            className="max-w-form-lg space-y-200"
            onSubmit={(event) => {
              event.preventDefault();
              const form = event.currentTarget;
              setStrictStatus(null);
              void patch(() => ({ name: formValue(form, "name"), ...(rules.length === 0 ? {} : { rules: parseList(text) }) }));
            }}
          >
            <Field label="Profile name" name="name" defaultValue={profile.name} maxLength={80} autoComplete="off" required />
            <div className="rounded-md border border-line bg-surface-sunken p-150">
              <div className="flex flex-wrap items-center justify-between gap-100">
                <span className="font-medium text-ink">Strict MCP check</span>
                <Switch
                  checked={profile.strictMcpCheck}
                  disabled={busy}
                  ariaLabel="Strict MCP check"
                  onChange={(next) => {
                    void patch(
                      () => ({ strictMcpCheck: next }),
                      (updated) => {
                        setStrictStatus(
                          `Strict MCP check is now ${updated.strictMcpCheck ? "on" : "off"}. Applies immediately to the next request, including already-pinned sessions.`,
                        );
                      },
                    );
                  }}
                />
              </div>
              <p className="mt-075 text-body-sm text-ink-subtle">
                When enabled, requests with a recognized session to a Combo using recallable skills or Headroom fail fast with HTTP 400 if the client did not register the required MCP tools. Toggling this does not create a revision and applies immediately, also to already-pinned sessions.
              </p>
              <p role="status" className="mt-075 text-body-sm font-medium text-success-ink empty:hidden">{strictStatus}</p>
            </div>
            {rules.length > 0 && <RuleEditor text={text} available={rules} onChange={setText} />}
            <p className="text-body-sm text-ink-subtle">Changed rules become a new revision for new sessions. A new name does not. Without an active profile, new sessions start with &quot;change nothing&quot; and keep that.</p>
            <p className="text-body-sm text-ink-subtle">A session that has started keeps its revision for good, with the exact version of each prompt pack. Neither an upgrade of a pack nor a new revision changes it. To use new rules, start a new session in the client.</p>
            <ErrorText>{error}</ErrorText>
            <p role="status" className="empty:hidden">{added !== null && `Revision ${added} was saved. New sessions use it, and those that have started keep theirs.`}</p>
            <div className="flex flex-wrap gap-100">
              <Button type="submit" disabled={busy}>Save profile</Button>
              <Button quiet disabled={busy} onClick={() => void patch(() => ({ enabled: profile.status !== "active" }))}>{profile.status === "active" ? "Disable profile" : "Enable profile"}</Button>
              <Button
                variant="danger"
                disabled={busy}
                onClick={() => {
                  if (!window.confirm(`Archive "${profile.name}"? This cannot be undone. Existing sessions keep their revision.`)) return;
                  void run(async () => {
                    await request("DELETE", `modifiers/${profile.id}`);
                    window.location.assign("./modifiers");
                  });
                }}
              >
                Archive profile
              </Button>
            </div>
          </form>
        )}
      </Card>
      <ModifierPreview
        profileId={profile.id}
        revision={profile.current.revision}
        archived={archived}
        draftText={text}
        effectiveUrl={effectiveUrl}
        configured={configured}
      />
      <Revisions id={profile.id} revision={profile.current.revision} />
    </>
  );
}

function parseList(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("The rules are not valid JSON.");
  }
}

function Revisions({ id, revision }: { id: string; revision: number }) {
  const [revisions, setRevisions] = useState<ModifierRevision[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    request<{ revisions: ModifierRevision[] }>("GET", `modifiers/${id}`).then((result) => setRevisions(result.revisions), (cause: Error) => setError(cause.message));
  }, [id, revision]);
  return (
    <Card title="Revisions">
      <p className="mb-200 text-body-sm text-ink-subtle">Revisions never change. The newest one applies to new sessions.</p>
      <ErrorText>{error}</ErrorText>
      <ul className="divide-y divide-line-subtle" data-testid="revisions">
        {revisions.map(({ revision, rules, createdAt }) => (
          <li key={revision} className="py-100">
            Revision {revision}, <span className="text-ink-subtle tabular-nums">{new Date(createdAt).toLocaleString()}</span>: {rules.length === 0 ? "no rules" : rules.map((rule, position) => (
              <span key={position}>{position > 0 && ", "}{packOf(rule) ? describeRule(rule) : <code className="break-all">{JSON.stringify(rule)}</code>}</span>
            ))}
          </li>
        ))}
      </ul>
    </Card>
  );
}
