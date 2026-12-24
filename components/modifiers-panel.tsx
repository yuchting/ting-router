"use client";

import { useEffect, useState } from "react";
import type { ModifierProfile, ModifierRevision, RuleInfo } from "../shared/combo-types.ts";
import { Button, Card, ErrorText, Field, Notice } from "./ui.tsx";
import { formValue, request, useAction } from "./use-request.ts";

export function ModifiersPanel({ selected }: { selected: string | null }) {
  const [profiles, setProfiles] = useState<ModifierProfile[] | null>(null);
  const [rules, setRules] = useState<RuleInfo[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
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
      {profiles !== null && selected === null && (
        <>
          <CreateProfile />
          <ProfileList profiles={profiles} />
        </>
      )}
      {selected !== null && <p className="mb-4"><a className="text-teal-800 underline" href="./modifiers">All profiles</a></p>}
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
      <Notice>
        <strong>No rules are available in this release.</strong> Profiles, revisions and session pinning work, but a profile cannot change a request yet. Requests pass through unchanged, and no tokens are saved.
      </Notice>
    );
  }
  return (
    <Card title="Available rules">
      <ul className="list-disc pl-5">
        {rules.map(({ type, version, description }) => <li key={`${type} ${version}`}><code>{type}</code>, version {version}: {description}</li>)}
      </ul>
    </Card>
  );
}

function CreateProfile() {
  const { busy, error, run } = useAction();
  return (
    <Card title="Create a profile">
      <p className="mb-4">Choose a profile in the settings of a Combo. Each client session keeps the revision that was current at its first request.</p>
      <form
        method="post"
        className="max-w-md space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          const name = formValue(event.currentTarget, "name");
          void run(async () => {
            const { profile } = await request<{ profile: ModifierProfile }>("POST", "modifiers", { name });
            window.location.assign(`./modifiers?id=${profile.id}`);
          });
        }}
      >
        <Field label="Profile name" name="name" maxLength={80} autoComplete="off" required />
        <ErrorText>{error}</ErrorText>
        <Button type="submit" disabled={busy}>Create profile</Button>
      </form>
    </Card>
  );
}

function ProfileList({ profiles }: { profiles: ModifierProfile[] }) {
  return (
    <Card title="Profiles">
      {profiles.length === 0 && <p>No profiles yet.</p>}
      {profiles.length > 0 && (
        <table className="w-full text-left">
          <thead>
            <tr className="border-b border-slate-300">{["Name", "Status", "Current revision", "Rules"].map((heading) => <th key={heading} scope="col" className="py-2 pr-4">{heading}</th>)}</tr>
          </thead>
          <tbody>
            {profiles.map((profile) => (
              <tr key={profile.id} className="border-b border-slate-200">
                <td className="py-2 pr-4"><a className="text-teal-800 underline" href={`./modifiers?id=${profile.id}`}>{profile.name}</a></td>
                <td className="py-2 pr-4">{profile.status}</td>
                <td className="py-2 pr-4">{profile.current.revision}</td>
                <td className="py-2 pr-4">{profile.current.rules.length === 0 ? "none" : profile.current.rules.map(({ type }) => type).join(", ")}</td>
              </tr>
            ))}
          </tbody>
        </table>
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
      <h2 className="mb-4 text-xl font-semibold">{profile.name}</h2>
      <Card title="Settings">
        <p className="mb-4">ID: <code className="break-all">{profile.id}</code>. Status: {profile.status}.</p>
        {archived ? (
          <p>An archived profile cannot be changed. Sessions that started with it keep their revision.</p>
        ) : (
          <form
            method="post"
            className="max-w-xl space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              const form = event.currentTarget;
              void patch(() => ({ name: formValue(form, "name"), ...(rules.length === 0 ? {} : { rules: parseList(formValue(form, "rules")) }) }));
            }}
          >
            <Field label="Profile name" name="name" defaultValue={profile.name} maxLength={80} autoComplete="off" required />
            {rules.length > 0 && (
              <label className="block">
                <span className="mb-1 block font-medium">Rules, as a JSON list</span>
                <textarea name="rules" rows={8} spellCheck={false} className="w-full rounded border border-slate-500 px-3 py-2 font-mono" defaultValue={JSON.stringify(profile.current.rules, null, 2)} />
              </label>
            )}
            <p className="text-sm">Changed rules become a new revision for new sessions. A new name does not. Without an active profile, new sessions start with &quot;change nothing&quot; and keep that.</p>
            <ErrorText>{error}</ErrorText>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={busy}>Save profile</Button>
              <Button quiet disabled={busy} onClick={() => void patch(() => ({ enabled: profile.status !== "active" }))}>{profile.status === "active" ? "Disable profile" : "Enable profile"}</Button>
              <Button
                quiet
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
      <p className="mb-4">Revisions never change. The newest one applies to new sessions.</p>
      <ErrorText>{error}</ErrorText>
      <ul className="space-y-2" data-testid="revisions">
        {revisions.map(({ revision, rules, createdAt }) => (
          <li key={revision}>
            Revision {revision}, {new Date(createdAt).toLocaleString()}: {rules.length === 0 ? "no rules" : <code className="break-all">{JSON.stringify(rules)}</code>}
          </li>
        ))}
      </ul>
    </Card>
  );
}
