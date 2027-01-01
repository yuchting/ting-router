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
  if (!pack) return rule.type;
  const mode = rule.options?.mode === "recallable" ? ", recallable" : "";
  return `${pack.slug} (version ${pack.version ?? "active"}${mode})`;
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
              <PackRuleRow
                key={`${position} ${name}`}
                position={position}
                total={rules.length}
                name={name}
                rule={rule}
                used={used}
                pack={pack}
                onMove={move}
                onRemove={() => write(rules.toSpliced(position, 1))}
                onChange={(nextRule) => write(rules.with(position, nextRule))}
              />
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

function PackRuleRow({
  position,
  total,
  name,
  rule,
  used,
  pack,
  onMove,
  onRemove,
  onChange,
}: {
  position: number;
  total: number;
  name: string;
  rule: RuleDescriptor;
  used: { slug: string; version: number | null } | null;
  pack: PromptPack | undefined;
  onMove(from: number, to: number): void;
  onRemove(): void;
  onChange(nextRule: RuleDescriptor): void;
}) {
  const [versions, setVersions] = useState<number[]>([]);
  const [versionError, setVersionError] = useState<string | null>(null);
  const packId = pack?.id ?? null;

  useEffect(() => {
    if (!packId) return;
    request<{ versions: PromptPackVersion[] }>("GET", `prompt-packs/${packId}`).then(
      (result) => setVersions(result.versions.map((entry) => entry.version)),
      (cause: Error) => setVersionError(cause.message),
    );
  }, [packId]);

  const choices = pack
    ? [...new Set([...versions, pack.activeVersion, ...(used?.version === null || used?.version === undefined ? [] : [used.version])])].sort((a, b) => b - a)
    : [];
  const showActiveNote = Boolean(pack && used && used.version !== null && used.version !== pack.activeVersion);

  return (
    <li className="space-y-075 rounded-md border border-line bg-surface-sunken p-100">
      <div className="flex flex-wrap items-end gap-100">
        <span className="flex h-control-md w-rank shrink-0 items-center justify-end text-body-sm font-medium text-ink-subtle tabular-nums">{position + 1}.</span>
        <div className="min-w-0 flex-1">
          {used && pack ? (
            <div className="grid grid-cols-1 gap-100 sm:grid-cols-2">
              <Select
                label={`${pack.name}, version`}
                value={used.version ?? ""}
                onChange={(event) => onChange({
                  ...rule,
                  options: {
                    pack: used.slug,
                    version: Number(event.target.value),
                    ...(typeof rule.options?.mode === "string" ? { mode: rule.options.mode } : {}),
                  },
                })}
              >
                {used.version === null && <option value="">The active one when you save</option>}
                {choices.map((choice) => (
                  <option key={choice} value={choice}>{`Version ${choice}${choice === pack.activeVersion ? " (active)" : ""}`}</option>
                ))}
              </Select>
              <Select
                label={`${pack.name}, delivery mode`}
                value={rule.options?.mode === "recallable" ? "recallable" : "inline"}
                onChange={(event) => {
                  const mode = event.target.value;
                  const nextOptions: Record<string, unknown> = {
                    ...rule.options,
                    pack: used.slug,
                    ...(used.version === null ? {} : { version: used.version }),
                  };
                  if (mode === "recallable") nextOptions.mode = "recallable";
                  else delete nextOptions.mode;
                  onChange({ ...rule, options: nextOptions });
                }}
              >
                <option value="inline">Inline (in system prompt)</option>
                <option value="recallable">Recallable (index + MCP)</option>
              </Select>
            </div>
          ) : (
            <p className="flex min-h-control-md items-center gap-075">
              <code className="break-all">{name}</code>
              <span className="text-body-sm text-ink-subtle">Edit it as JSON below.</span>
            </p>
          )}
        </div>
        {/* On a narrow screen in a line of its own, so that the choice of the version keeps its width. */}
        <div className="flex w-full flex-wrap items-end gap-100 sm:w-auto">
          <Button quiet size="sm" disabled={position === 0} aria-label={`Move rule ${position + 1}, ${name}, up`} onClick={() => onMove(position, position - 1)}>Up</Button>
          <Button quiet size="sm" disabled={position === total - 1} aria-label={`Move rule ${position + 1}, ${name}, down`} onClick={() => onMove(position, position + 1)}>Down</Button>
          <Button quiet size="sm" aria-label={`Remove rule ${position + 1}, ${name}`} onClick={onRemove}>Remove</Button>
        </div>
      </div>
      {(showActiveNote || versionError) && (
        <div className="space-y-050 sm:pl-400">
          {showActiveNote && pack && (
            <p className="text-body-sm text-ink-subtle">{`Version ${pack.activeVersion} of ${pack.slug} is the active one. Choose it here and save the profile to use it in new sessions.`}</p>
          )}
          <ErrorText>{versionError}</ErrorText>
        </div>
      )}
    </li>
  );
}
