"use client";

import { Plus, SlidersHorizontal } from "lucide-react";
import { useEffect, useState } from "react";
import type { ModifierProfile, ModifierRevision, RuleInfo } from "../shared/combo-types.ts";
import { Dialog } from "./dialog.tsx";
import { Badge, Button, Card, DataTable, EmptyState, ErrorText, Field, LINK, Notice, SectionHeader, SectionTitle, TABLE_CELL, TABLE_ROW, TextArea } from "./ui.tsx";
import { formValue, request, useAction } from "./use-request.ts";

const STATUS_TONE: Record<ModifierProfile["status"], "success" | "neutral" | "warning"> = {
  active: "success",
  disabled: "neutral",
  archived: "warning",
};

export function ModifiersPanel({ selected }: { selected: string | null }) {
  const [profiles, setProfiles] = useState<ModifierProfile[] | null>(null);
  const [rules, setRules] = useState<RuleInfo[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    request<{ profiles: ModifierProfile[]; availableRules: RuleInfo[] }>("GET", "modifiers").then(
      (result) => {
        setRules(result.availableRules);
        setProfiles(result.profiles);
      },
      (cause: Error) => setLoadError(cause.message),
    );
  }, []);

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
          key={current.updatedAt}
          profile={current}
          rules={rules}
          onChange={(next) => setProfiles((all) => all?.map((item) => (item.id === next.id ? next : item)) ?? null)}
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
              <td className={TABLE_CELL}><Badge tone={STATUS_TONE[profile.status]}>{profile.status}</Badge></td>
              <td className={`${TABLE_CELL} tabular-nums`}>{profile.current.revision}</td>
              <td className={`${TABLE_CELL} text-ink-subtle`}>{profile.current.rules.length === 0 ? "none" : profile.current.rules.map(({ type }) => type).join(", ")}</td>
            </tr>
          ))}
        </DataTable>
      )}
    </Card>
  );
}

function ProfileEditor({ profile, rules, onChange }: { profile: ModifierProfile; rules: RuleInfo[]; onChange(profile: ModifierProfile): void }) {
  const { busy, error, run } = useAction();
  const archived = profile.status === "archived";
  const patch = (input: () => object) => run(async () => onChange((await request<{ profile: ModifierProfile }>("PATCH", `modifiers/${profile.id}`, input())).profile));
  return (
    <>
      <SectionTitle>{profile.name}</SectionTitle>
      <Card title="Settings">
        <p className="mb-200 flex flex-wrap items-center gap-100">
          <span>ID: <code className="break-all">{profile.id}</code></span>
          <Badge tone={STATUS_TONE[profile.status]}>{profile.status}</Badge>
        </p>
        {archived ? (
          <p>An archived profile cannot be changed. Sessions that started with it keep their revision.</p>
        ) : (
          <form
            method="post"
            className="max-w-form-md space-y-200"
            onSubmit={(event) => {
              event.preventDefault();
              const form = event.currentTarget;
              void patch(() => ({ name: formValue(form, "name"), ...(rules.length === 0 ? {} : { rules: parseList(formValue(form, "rules")) }) }));
            }}
          >
            <Field label="Profile name" name="name" defaultValue={profile.name} maxLength={80} autoComplete="off" required />
            {rules.length > 0 && (
              <TextArea label="Rules, as a JSON list" name="rules" rows={8} spellCheck={false} defaultValue={JSON.stringify(profile.current.rules, null, 2)} />
            )}
            <p className="text-body-sm text-ink-subtle">Changed rules become a new revision for new sessions. A new name does not. Without an active profile, new sessions start with &quot;change nothing&quot; and keep that.</p>
            <ErrorText>{error}</ErrorText>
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
      <Revisions id={profile.id} />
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

function Revisions({ id }: { id: string }) {
  const [revisions, setRevisions] = useState<ModifierRevision[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    request<{ revisions: ModifierRevision[] }>("GET", `modifiers/${id}`).then((result) => setRevisions(result.revisions), (cause: Error) => setError(cause.message));
  }, [id]);
  return (
    <Card title="Revisions">
      <p className="mb-200 text-body-sm text-ink-subtle">Revisions never change. The newest one applies to new sessions.</p>
      <ErrorText>{error}</ErrorText>
      <ul className="divide-y divide-line-subtle" data-testid="revisions">
        {revisions.map(({ revision, rules, createdAt }) => (
          <li key={revision} className="py-100">
            Revision {revision}, <span className="text-ink-subtle tabular-nums">{new Date(createdAt).toLocaleString()}</span>: {rules.length === 0 ? "no rules" : <code className="break-all">{JSON.stringify(rules)}</code>}
          </li>
        ))}
      </ul>
    </Card>
  );
}
