"use client";

import { useEffect, useId, useState } from "react";
import { MODIFIER_LIMITS, type RuleDescriptor, type RuleInfo } from "../shared/combo-types.ts";
import type { PromptPack, PromptPackVersion } from "../shared/prompt-pack-types.ts";
import { HEADROOM_COMPRESS_DEFAULTS, HEADROOM_COMPRESS_LIMITS, HEADROOM_MODE_DESCRIPTIONS } from "../shared/sidecar-types.ts";
import { Button, ErrorText, Field, LINK, Select, TextArea } from "./ui.tsx";
import { request } from "./use-request.ts";

const HEADROOM_RULE = { type: "headroom-compress", version: 1 } as const;
const isHeadroom = ({ type, version }: Pick<RuleDescriptor, "type" | "version">) => type === HEADROOM_RULE.type && version === HEADROOM_RULE.version;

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
 * list above it reads and writes that text. A rule that this page does not
 * know can still be edited as JSON.
 */
export function RuleEditor({ text, available, onChange }: { text: string; available: readonly RuleInfo[]; onChange(text: string): void }) {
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
        {available.some(isHeadroom) && !rules?.some(isHeadroom) && (
          <Button quiet disabled={rules === null || rules.length >= MODIFIER_LIMITS.rules} onClick={() => write([...rules!, { ...HEADROOM_RULE, options: {} }])}>
            Add Headroom compression
          </Button>
        )}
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
            <p className="flex min-h-control-md flex-wrap items-center gap-075">
              <code className="break-all">{name}</code>
              {isHeadroom(rule) ? <span className="text-body-sm text-ink-subtle">Version {rule.version}</span> : <span className="text-body-sm text-ink-subtle">Edit it as JSON below.</span>}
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
      {isHeadroom(rule) && <HeadroomOptions rule={rule} onChange={onChange} />}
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

function HeadroomOptions({ rule, onChange }: { rule: RuleDescriptor; onChange(rule: RuleDescriptor): void }) {
  const id = useId();
  const options = rule.options ?? {};
  const {
    mode = HEADROOM_COMPRESS_DEFAULTS.mode,
    timeoutMs = HEADROOM_COMPRESS_DEFAULTS.timeoutMs,
    minLiveBytes = HEADROOM_COMPRESS_DEFAULTS.minLiveBytes,
    allowFailOpenOnSidecarError = HEADROOM_COMPRESS_DEFAULTS.allowFailOpenOnSidecarError,
  } = options;
  const selected = HEADROOM_MODE_DESCRIPTIONS.find((entry) => entry.mode === mode);
  const change = (key: string, value: string | number | boolean) => onChange({ ...rule, options: { ...options, [key]: value } });
  return (
    <div className="space-y-150 p-100 sm:pl-400">
      <Select label="Compression mode" value={selected?.mode ?? ""} required aria-describedby={`${id}-mode`} onChange={(event) => change("mode", event.currentTarget.value)}>
        {!selected && <option value="">Choose a supported mode</option>}
        {HEADROOM_MODE_DESCRIPTIONS.map((entry) => <option key={entry.mode} value={entry.mode}>{entry.label}</option>)}
      </Select>
      <div id={`${id}-mode`} className="space-y-050 text-body-sm text-ink-subtle">
        {HEADROOM_MODE_DESCRIPTIONS.filter((entry) => entry.recommended || entry.mode === HEADROOM_COMPRESS_DEFAULTS.mode).map((entry) => (
          <p key={entry.mode}>
            <strong className="font-medium text-ink">{entry.label}</strong> is the {entry.recommended ? "recommended " : ""}{entry.mode === HEADROOM_COMPRESS_DEFAULTS.mode ? "default" : "mode"}.
          </p>
        ))}
        {selected && (
          <dl className="space-y-050">
            {[["Keeps", selected.keeps], ["Loses", selected.loses], ["Saves", selected.saves]].map(([label, description]) => (
              <div key={label}>
                <dt className="inline font-medium text-ink">{label}: </dt>
                <dd className="inline">{description}</dd>
              </div>
            ))}
          </dl>
        )}
        <p>Every mode requires <code className="text-body-sm">ting-router-mcp</code>, even when no retrieval guide is injected.</p>
      </div>
      <div className="grid grid-cols-1 gap-100 sm:grid-cols-2">
        <Field label="Timeout (ms)" type="number" required min={HEADROOM_COMPRESS_LIMITS.minTimeoutMs} max={HEADROOM_COMPRESS_LIMITS.maxTimeoutMs} value={typeof timeoutMs === "number" ? timeoutMs : ""} onChange={(event) => change("timeoutMs", event.currentTarget.valueAsNumber)} />
        <div className="min-w-0 space-y-050">
          <Field label="Minimum live bytes" type="number" required min={HEADROOM_COMPRESS_LIMITS.minLiveBytes} max={HEADROOM_COMPRESS_LIMITS.maxLiveBytes} value={typeof minLiveBytes === "number" ? minLiveBytes : ""} aria-describedby={`${id}-threshold`} onChange={(event) => change("minLiveBytes", event.currentTarget.valueAsNumber)} />
          <p id={`${id}-threshold`} className="text-body-sm text-ink-subtle">Skip the sidecar call when eligible new tool output is below this size.</p>
        </div>
      </div>
      <div className="space-y-050 rounded-md border border-line-warning bg-warning-subtle p-100">
        <label className="flex items-start gap-100 font-medium">
          <input type="checkbox" className="mt-050" checked={allowFailOpenOnSidecarError === true} aria-describedby={`${id}-fail-open`} onChange={(event) => change("allowFailOpenOnSidecarError", event.currentTarget.checked)} />
          <span>Allow fail-open on sidecar error</span>
        </label>
        <p id={`${id}-fail-open`} className="text-body-sm text-ink-subtle">
          Off by default: a sidecar error rejects the request with HTTP 503. Turning this on sends the new content upstream uncompressed, which can increase token use and cost. The request is marked degraded, and any saved prefix keeps those uncompressed bytes.
        </p>
      </div>
    </div>
  );
}
