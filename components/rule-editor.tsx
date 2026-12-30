"use client";

import { useEffect, useState } from "react";
import { MODIFIER_LIMITS, type RuleDescriptor } from "../shared/combo-types.ts";
import type { PromptPack, PromptPackVersion } from "../shared/prompt-pack-types.ts";
import { Button, ErrorText, LINK, Select, TextArea } from "./ui.tsx";
import { request } from "./use-request.ts";

/** The pack that a rule adds, or null for any other rule. Without a version, saving takes the active one. */
export function packOf({ type, version, options }: RuleDescriptor): { slug: string; version: number | null } | null {
  if (type !== "prompt-pack" || version !== 1 || typeof options?.pack !== "string") return null;
  return { slug: options.pack, version: typeof options.version === "number" ? options.version : null };
}

/** A short text for lists. */
export function describeRule(rule: RuleDescriptor): string {
  const pack = packOf(rule);
  return pack ? `${pack.slug} (version ${pack.version ?? "active"})` : rule.type;
}

/** Null if the text is no list of objects. What the rules mean is for the server to say. */
function readRules(text: string): RuleDescriptor[] | null {
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) && value.every((entry) => typeof entry === "object" && entry !== null) ? (value as RuleDescriptor[]) : null;
  } catch {
    return null;
  }
}

/**
 * The rules of a profile. The JSON text is what counts and what is saved; the
 * list above it only reads and writes that text, and knows prompt packs. So a
 * rule that this page does not know can be edited too.
 */
export function RuleEditor({ text, onChange }: { text: string; onChange(text: string): void }) {
  const [packs, setPacks] = useState<PromptPack[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [next, setNext] = useState("");
  useEffect(() => {
    request<{ packs: PromptPack[] }>("GET", "prompt-packs").then((result) => setPacks(result.packs), (cause: Error) => setError(cause.message));
  }, []);
  const rules = readRules(text);
  const write = (changed: RuleDescriptor[]) => onChange(JSON.stringify(changed, null, 2));
  const move = (from: number, to: number) => write(rules!.toSpliced(from, 1).toSpliced(to, 0, rules![from]!));

  return (
    <>
      <fieldset className="space-y-100">
        <legend className="mb-050 font-medium text-ink">Rules, in the order in which they run</legend>
        <ErrorText>{error}</ErrorText>
        {rules === null && <p className="text-body-sm text-ink-subtle">The JSON below is not a list of rules yet, so the rules cannot be shown here.</p>}
        {rules?.length === 0 && <p className="text-body-sm text-ink-subtle">No rules. Requests are not changed.</p>}
        <ol className="space-y-100" data-testid="rules">
          {rules?.map((rule, position) => {
            const used = packOf(rule);
            const pack = packs.find(({ slug }) => slug === used?.slug);
            const name = used?.slug ?? String(rule.type ?? "unknown");
            return (
              <li key={`${position} ${name}`} className="flex flex-wrap items-center gap-100 rounded-md border border-line bg-surface-sunken p-100">
                <span className="w-rank text-right text-body-sm font-medium text-ink-subtle tabular-nums">{position + 1}.</span>
                <div className="min-w-0 flex-1">
                  {used && pack ? (
                    <VersionSelect
                      pack={pack}
                      version={used.version}
                      // Without the old digest: the server adds the one of the chosen version.
                      onChange={(version) => write(rules.with(position, { ...rule, options: { pack: used.slug, version } }))}
                    />
                  ) : (
                    <p><code className="break-all">{name}</code> <span className="text-body-sm text-ink-subtle">Edit it as JSON below.</span></p>
                  )}
                </div>
                {/* On a narrow screen in a line of its own, so that the choice of the version keeps its width. */}
                <div className="flex w-full flex-wrap gap-100 sm:w-auto">
                  <Button quiet size="sm" disabled={position === 0} aria-label={`Move rule ${position + 1}, ${name}, up`} onClick={() => move(position, position - 1)}>Up</Button>
                  <Button quiet size="sm" disabled={position === rules.length - 1} aria-label={`Move rule ${position + 1}, ${name}, down`} onClick={() => move(position, position + 1)}>Down</Button>
                  <Button quiet size="sm" aria-label={`Remove rule ${position + 1}, ${name}`} onClick={() => write(rules.toSpliced(position, 1))}>Remove</Button>
                </div>
              </li>
            );
          })}
        </ol>
        <div className="flex flex-wrap items-end gap-100">
          <div className="min-w-0 flex-1">
            <Select label="Add a prompt pack" value={next} onChange={(event) => setNext(event.target.value)}>
              <option value="">Choose a prompt pack</option>
              {packs.map(({ slug, name, activeVersion }) => <option key={slug} value={slug}>{`${name} (${slug}, version ${activeVersion})`}</option>)}
            </Select>
          </div>
          <Button
            quiet
            disabled={next === "" || rules === null || rules.length >= MODIFIER_LIMITS.rules}
            onClick={() => {
              write([...rules!, { type: "prompt-pack", version: 1, options: { pack: next, version: packs.find(({ slug }) => slug === next)!.activeVersion } }]);
              setNext("");
            }}
          >
            Add to the end
          </Button>
        </div>
        <p className="text-body-sm text-ink-subtle">Texts and versions are under <a className={LINK} href="./modifiers#prompt-packs">Prompt packs</a>.</p>
      </fieldset>
      <TextArea label="Rules, as a JSON list" name="rules" rows={8} spellCheck={false} value={text} onChange={(event) => onChange(event.target.value)} />
    </>
  );
}

function VersionSelect({ pack, version, onChange }: { pack: PromptPack; version: number | null; onChange(version: number): void }) {
  const [versions, setVersions] = useState<number[]>([]);
  const [error, setError] = useState<string | null>(null);
  const { id, slug, name, activeVersion } = pack;
  useEffect(() => {
    request<{ versions: PromptPackVersion[] }>("GET", `prompt-packs/${id}`).then((result) => setVersions(result.versions.map((entry) => entry.version)), (cause: Error) => setError(cause.message));
  }, [id]);
  // The one in use is there from the beginning, and stays if the list does not come.
  const choices = [...new Set([...versions, activeVersion, ...(version === null ? [] : [version])])].sort((a, b) => b - a);
  return (
    <>
      <Select label={`${name}, version`} value={version ?? ""} onChange={(event) => onChange(Number(event.target.value))}>
        {version === null && <option value="">The active one when you save</option>}
        {choices.map((choice) => <option key={choice} value={choice}>{`Version ${choice}${choice === activeVersion ? " (active)" : ""}`}</option>)}
      </Select>
      {version !== null && version !== activeVersion && <p className="mt-050 text-body-sm text-ink-subtle">{`Version ${activeVersion} of ${slug} is the active one. Choose it here and save the profile to use it in new sessions.`}</p>}
      <ErrorText>{error}</ErrorText>
    </>
  );
}
