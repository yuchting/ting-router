"use client";

import { Plus } from "lucide-react";
import { useEffect, useState } from "react";
import { PACK_LIMITS, type PromptPack, type PromptPackVersion } from "../shared/prompt-pack-types.ts";
import { Dialog } from "./dialog.tsx";
import { usePanelLoading } from "./page-sections.tsx";
import { Badge, Button, Card, DataTable, ErrorText, Field, LINK, Notice, SectionHeader, SectionTitle, TABLE_CELL, TABLE_ROW, TextArea } from "./ui.tsx";
import { size, time } from "./usage-format.ts";
import { formValue, request, RequestError, useAction } from "./use-request.ts";

interface Upgraded {
  pack: PromptPack;
  changed: boolean;
}

interface PackDetail {
  pack: PromptPack;
  versions: PromptPackVersion[];
}

const PINNED = "A version never changes, and a new one changes no profile and no session. To use it, choose it in the rules of a profile and save. That makes a new revision for new sessions; sessions that have started keep the exact text they began with.";

export function PromptPacksPanel() {
  const [packs, setPacks] = useState<PromptPack[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [upgrading, setUpgrading] = useState<PromptPack | null>(null);
  const [upgraded, setUpgraded] = useState<Upgraded | null>(null);
  useEffect(() => {
    request<{ packs: PromptPack[] }>("GET", "prompt-packs").then((result) => setPacks(result.packs), (cause: Error) => setError(cause.message));
  }, []);
  usePanelLoading(packs !== null || error !== null);
  return (
    <>
      <SectionHeader id="prompt-packs" title="Prompt packs" description="Texts with numbered versions that a profile can add to the instructions of a session.">
        <Button disabled={packs === null} onClick={() => setCreating(true)}>
          <Plus aria-hidden="true" className="size-200 shrink-0" />
          Create prompt pack
        </Button>
      </SectionHeader>
      {upgraded && <UpgradeResult {...upgraded} />}
      <Card title="Installed packs">
        <ErrorText>{error}</ErrorText>
        <p className="mb-200 text-body-sm text-ink-subtle">{PINNED} Nothing is fetched until you upgrade a preset.</p>
        {packs !== null && (
          <DataTable headings={["Name", "Short name", "Source", "Active version", "Actions"]} testId="packs">
            {packs.map((pack) => (
              <tr key={pack.id} className={TABLE_ROW}>
                <td className={`${TABLE_CELL} font-medium`}><a className={LINK} href={`./modifiers?pack=${pack.id}`}>{pack.name}</a></td>
                <td className={`${TABLE_CELL} whitespace-nowrap`}><code>{pack.slug}</code></td>
                <td className={TABLE_CELL}>{pack.sourceUrl ? <SourceLink url={pack.sourceUrl} /> : "Your own text"}</td>
                <td className={`${TABLE_CELL} tabular-nums`}>{pack.activeVersion}</td>
                <td className="px-200 py-100">
                  {pack.sourceKind === "preset" && <Button quiet size="sm" aria-label={`Upgrade ${pack.name}`} onClick={() => { setUpgraded(null); setUpgrading(pack); }}>Upgrade</Button>}
                </td>
              </tr>
            ))}
          </DataTable>
        )}
      </Card>
      {creating && <CreatePackDialog onCancel={() => setCreating(false)} />}
      {upgrading && (
        <UpgradeDialog
          pack={upgrading}
          onCancel={() => setUpgrading(null)}
          onDone={(result) => {
            setUpgrading(null);
            setUpgraded(result);
            setPacks((all) => all?.map((item) => (item.id === result.pack.id ? result.pack : item)) ?? null);
          }}
        />
      )}
    </>
  );
}

export function PromptPackDetail({ id }: { id: string }) {
  const [detail, setDetail] = useState<PackDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [upgrading, setUpgrading] = useState(false);
  const [upgraded, setUpgraded] = useState<Upgraded | null>(null);
  const [reading, setReading] = useState<PromptPackVersion | null>(null);
  const load = () => request<PackDetail>("GET", `prompt-packs/${encodeURIComponent(id)}`).then(setDetail, (cause: Error) => setError(cause.message));
  useEffect(() => void load(), [id]);
  usePanelLoading(detail !== null || error !== null);
  const pack = detail?.pack;
  return (
    <>
      <p className="mb-200"><a className={LINK} href="./modifiers#prompt-packs">All prompt packs</a></p>
      <ErrorText>{error}</ErrorText>
      {detail && pack && (
        <>
          <SectionTitle>{pack.name}</SectionTitle>
          {upgraded && <UpgradeResult {...upgraded} />}
          {pack.sourceKind === "preset" ? (
            <Card title="Source" action={<Button quiet onClick={() => { setUpgraded(null); setUpgrading(true); }}>{`Upgrade ${pack.name}`}</Button>}>
              <dl className="grid grid-cols-1 gap-x-200 gap-y-100 sm:grid-cols-facts">
                <dt className="font-medium text-ink-subtle">Short name</dt>
                <dd><code>{pack.slug}</code></dd>
                <dt className="font-medium text-ink-subtle">Approved repository</dt>
                <dd><SourceLink url={pack.sourceUrl!} /></dd>
                <dt className="font-medium text-ink-subtle">File</dt>
                <dd><code className="break-all">{pack.sourcePath}</code></dd>
              </dl>
              <p className="mt-200 text-body-sm text-ink-subtle">A preset cannot be edited. For a text of your own, create a custom pack.</p>
            </Card>
          ) : (
            <Card title="Settings"><PackEditor pack={pack} onSaved={() => void load()} /></Card>
          )}
          <Card title="Versions">
            <p className="mb-200 text-body-sm text-ink-subtle">{PINNED}</p>
            <DataTable headings={["Version", "Stored", "Size", ...(pack.sourceKind === "preset" ? ["Commit or tag"] : []), "SHA-256", "Actions"]} testId="versions">
              {detail.versions.map((entry) => (
                <tr key={entry.version} className={TABLE_ROW}>
                  <td className={`${TABLE_CELL} whitespace-nowrap tabular-nums`}>{entry.version}{entry.version === pack.activeVersion && <span className="ml-100"><Badge tone="success">active</Badge></span>}</td>
                  <td className={`${TABLE_CELL} whitespace-nowrap text-ink-subtle tabular-nums`}>{time(entry.createdAt)}</td>
                  <td className={`${TABLE_CELL} whitespace-nowrap tabular-nums`}>{size(entry.bytes)}</td>
                  {pack.sourceKind === "preset" && <td className={TABLE_CELL}><code title={entry.upstreamRef ?? undefined}>{entry.upstreamRef?.slice(0, 12)}</code></td>}
                  <td className={TABLE_CELL}><code title={entry.sha256}>{entry.sha256.slice(0, 12)}</code></td>
                  <td className="px-200 py-100"><Button quiet size="sm" aria-label={`Read version ${entry.version}`} onClick={() => setReading(entry)}>Read</Button></td>
                </tr>
              ))}
            </DataTable>
          </Card>
          {reading && <ReadDialog pack={pack} entry={reading} onCancel={() => setReading(null)} />}
          {upgrading && (
            <UpgradeDialog
              pack={pack}
              onCancel={() => setUpgrading(false)}
              onDone={(result) => {
                setUpgrading(false);
                setUpgraded(result);
                void load();
              }}
            />
          )}
        </>
      )}
    </>
  );
}

function SourceLink({ url }: { url: string }) {
  return <a className={LINK} href={url} target="_blank" rel="noopener noreferrer">{url.replace("https://", "")}</a>;
}

function UpgradeResult({ pack, changed }: Upgraded) {
  return (
    <Notice tone={changed ? "success" : "info"}>
      {changed ? (
        <>{`Version ${pack.activeVersion} of ${pack.name} is the active one now. No profile was changed. `}<a className={LINK} href={`./modifiers?pack=${pack.id}`}>Read the text</a> before you choose it in a profile.</>
      ) : (
        `The fetched text is the one of version ${pack.activeVersion}, which is active already. Nothing was changed.`
      )}
    </Notice>
  );
}

function UpgradeDialog({ pack, onCancel, onDone }: { pack: PromptPack; onCancel(): void; onDone(result: Upgraded): void }) {
  const { busy, error, run } = useAction();
  return (
    <Dialog title={`Upgrade ${pack.name}`} onCancel={onCancel} isLocked={busy}>
      <form
        method="post"
        className="space-y-200"
        onSubmit={(event) => {
          event.preventDefault();
          const ref = formValue(event.currentTarget, "ref").trim();
          void run(async () => {
            const result = await request<Upgraded>("POST", `prompt-packs/${pack.id}/upgrade`, { ref }).catch((cause: unknown) => {
              if (cause instanceof RequestError && cause.code === "pack_fetch_failed") throw new Error(`${cause.message} Nothing was changed. Check the network access and the proxy on the Settings page, and try again.`);
              throw cause;
            });
            onDone(result);
          });
        }}
      >
        <p>This fetches one file from GitHub, through the proxy of the Settings page if there is one, and makes its text the active version:</p>
        {/* No link: a dialog gives the focus to the first element that can have it, which has to be the field. */}
        <p className="rounded-md border border-line bg-surface-sunken p-150"><code className="break-all">{pack.sourceUrl!.replace("https://", "")}</code><br /><code className="break-all">{pack.sourcePath}</code></p>
        <Field label="Commit SHA or release tag" name="ref" placeholder="v1.2.3" maxLength={64} autoComplete="off" spellCheck={false} autoFocus required />
        <p className="text-body-sm text-ink-subtle">Enter all 40 characters of a commit, or a tag. Branch names are not possible. Profiles and sessions keep the version that they have.</p>
        <ErrorText>{error}</ErrorText>
        <div className="flex flex-wrap gap-100">
          <Button type="submit" disabled={busy}>{busy ? "Fetching…" : "Fetch and activate"}</Button>
          <Button quiet disabled={busy} onClick={onCancel}>Cancel</Button>
        </div>
      </form>
    </Dialog>
  );
}

function CreatePackDialog({ onCancel }: { onCancel(): void }) {
  const { busy, error, run } = useAction();
  const [content, setContent] = useState("");
  return (
    <Dialog title="Create a prompt pack" onCancel={onCancel} isLocked={busy}>
      <form
        method="post"
        className="space-y-200"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const description = formValue(form, "description").trim();
          void run(async () => {
            const { pack } = await request<{ pack: PromptPack }>("POST", "prompt-packs", {
              name: formValue(form, "name"),
              slug: formValue(form, "slug").trim(),
              content,
              ...(description ? { description } : {}),
            });
            window.location.assign(`./modifiers?pack=${pack.id}`);
          });
        }}
      >
        <Field label="Name" name="name" maxLength={80} autoComplete="off" autoFocus required />
        <Field label="Short name" name="slug" placeholder="my-rules" maxLength={40} autoComplete="off" spellCheck={false} required />
        <p className="text-body-sm text-ink-subtle">Lowercase letters, digits and inner hyphens. Rules and requests name the pack by it, so it can never be changed.</p>
        <Field label="Description" name="description" maxLength={PACK_LIMITS.descriptionChars} autoComplete="off" />
        <p className="text-body-sm text-ink-subtle">Short summary for recallable skills. Optional if the text has a YAML frontmatter description.</p>
        <PackText value={content} onChange={setContent} />
        <ErrorText>{error}</ErrorText>
        <div className="flex flex-wrap gap-100">
          <Button type="submit" disabled={busy}>Create prompt pack</Button>
          <Button quiet disabled={busy} onClick={onCancel}>Cancel</Button>
        </div>
      </form>
    </Dialog>
  );
}

function PackText({ value, onChange }: { value: string; onChange(value: string): void }) {
  return (
    <div>
      <TextArea label="Text" name="content" rows={10} spellCheck={false} value={value} onChange={(event) => onChange(event.target.value)} required />
      <p className="mt-050 text-body-sm text-ink-subtle tabular-nums">{`${new TextEncoder().encode(value).length.toLocaleString()} of ${PACK_LIMITS.contentBytes.toLocaleString()} bytes. Providers get this text, so leave out secrets.`}</p>
    </div>
  );
}

function PackEditor({ pack, onSaved }: { pack: PromptPack; onSaved(): void }) {
  const { busy, error, run } = useAction();
  /** The text and description of the active version, once loaded, and then those saved last. */
  const [stored, setStored] = useState<string | null>(null);
  const [storedDescription, setStoredDescription] = useState("");
  const [content, setContent] = useState("");
  const [description, setDescription] = useState("");
  const [saved, setSaved] = useState<string | null>(null);
  useEffect(() => {
    void run(async () => {
      const version = await request<{ content: string; description: string | null }>("GET", `prompt-packs/${pack.id}/versions/${pack.activeVersion}`);
      const loadedDescription = version.description ?? "";
      setStored(version.content);
      setContent(version.content);
      setStoredDescription(loadedDescription);
      setDescription(loadedDescription);
    });
    // Only once: a later version comes from this form, and must not replace what is being written.
  }, [pack.id]);
  return (
    <form
      method="post"
      className="max-w-form-lg space-y-200"
      onSubmit={(event) => {
        event.preventDefault();
        const name = formValue(event.currentTarget, "name");
        const contentChanged = content !== stored;
        const trimmedDescription = description.trim();
        const descriptionChanged = trimmedDescription !== storedDescription;
        setSaved(null);
        void run(async () => {
          const { pack: next } = await request<{ pack: PromptPack }>("PATCH", `prompt-packs/${pack.id}`, {
            name,
            ...(contentChanged ? { content } : {}),
            ...(descriptionChanged ? { description: trimmedDescription } : {}),
          });
          const persisted = await request<{ content: string; description: string | null }>("GET", `prompt-packs/${pack.id}/versions/${next.activeVersion}`);
          const nextDescription = persisted.description ?? "";
          setStored(persisted.content);
          setContent(persisted.content);
          setStoredDescription(nextDescription);
          setDescription(nextDescription);
          setSaved(next.activeVersion === pack.activeVersion ? "Saved." : `Version ${next.activeVersion} is the active one now. No profile was changed.`);
          onSaved();
        });
      }}
    >
      <Field label="Name" name="name" defaultValue={pack.name} maxLength={80} autoComplete="off" required />
      <p className="text-body-sm text-ink-subtle">Short name: <code>{pack.slug}</code></p>
      {stored !== null && (
        <>
          <Field label="Description" name="description" maxLength={PACK_LIMITS.descriptionChars} autoComplete="off" value={description} onChange={(event) => setDescription(event.target.value)} />
          <p className="text-body-sm text-ink-subtle">Short summary for recallable skills. Optional if the text has a YAML frontmatter description.</p>
          <PackText value={content} onChange={setContent} />
        </>
      )}
      <p className="text-body-sm text-ink-subtle">A changed text or description is stored as a new version, which becomes the active one. A text and description that an earlier version has makes that one active again. A new name is no new version.</p>
      <ErrorText>{error}</ErrorText>
      <p role="status" className="empty:hidden">{saved}</p>
      <div className="flex flex-wrap gap-100">
        <Button type="submit" disabled={busy || stored === null}>Save prompt pack</Button>
        <Button
          variant="danger"
          disabled={busy}
          onClick={() => {
            if (!window.confirm(`Delete "${pack.name}" and all its versions? This cannot be undone.`)) return;
            void run(async () => {
              await request("DELETE", `prompt-packs/${pack.id}`);
              window.location.assign("./modifiers#prompt-packs");
            });
          }}
        >
          Delete prompt pack
        </Button>
      </div>
    </form>
  );
}

function ReadDialog({ pack, entry, onCancel }: { pack: PromptPack; entry: PromptPackVersion; onCancel(): void }) {
  const [content, setContent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    request<{ content: string }>("GET", `prompt-packs/${pack.id}/versions/${entry.version}`).then((result) => setContent(result.content), (cause: Error) => setError(cause.message));
  }, [pack.id, entry.version]);
  return (
    <Dialog title={`${pack.name}, version ${entry.version}`} onCancel={onCancel}>
      <ErrorText>{error}</ErrorText>
      {content !== null && (
        // It can be focused, so that the keyboard can scroll it.
        <pre tabIndex={0} aria-label="Text of this version" data-testid="pack-text" className="max-h-scroll-table overflow-y-auto rounded-md border border-line bg-surface-sunken p-150 break-words whitespace-pre-wrap">{content}</pre>
      )}
      <p className="mt-150 text-body-sm break-all text-ink-subtle">SHA-256: <code>{entry.sha256}</code></p>
      {entry.upstreamRef && <p className="mt-050 text-body-sm break-all text-ink-subtle">Commit or tag: <code>{entry.upstreamRef}</code></p>}
    </Dialog>
  );
}
