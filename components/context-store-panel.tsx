"use client";

import { RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ContextCleared, ContextStats, ContextStoreState } from "../shared/context-types.ts";
import type { SecretKeyState } from "../shared/provider-types.ts";
import { Dialog } from "./dialog.tsx";
import { usePanelLoading } from "./page-sections.tsx";
import { Button, Card, ErrorText, Notice, SectionHeader } from "./ui.tsx";
import { size } from "./usage-format.ts";
import { request, useAction } from "./use-request.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

const KEY_PROBLEMS: Partial<Record<SecretKeyState, string>> = {
  missing: "The provider key file is missing",
  mismatch: "The provider key file is not the one that the entries were encrypted with",
  unusable: "The provider key file is damaged, or other users can read it",
};

export function ContextStorePanel() {
  const [state, setState] = useState<ContextStoreState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  /** Only the latest question counts, because an earlier one can be answered later. */
  const latest = useRef(0);

  const load = async () => {
    const turn = ++latest.current;
    setLoading(true);
    try {
      const next = await request<ContextStoreState>("GET", "context-store");
      if (turn !== latest.current) return;
      setState(next);
      setError(null);
    } catch (cause) {
      if (turn !== latest.current) return;
      // Old numbers beside an error could be taken for the present ones.
      setState(null);
      setError((cause as Error).message);
    }
    setLoading(false);
  };
  useEffect(() => void load(), []);
  usePanelLoading(state !== null || error !== null);

  const isMissing = state !== null && state.stats === null;
  return (
    <>
      <SectionHeader id="context-store" title="Context store" description="Encrypted, disposable state of conversations, such as the signed thinking that a Combo keeps for later turns.">
        <Button quiet disabled={loading} onClick={() => void load()}>
          <RefreshCw aria-hidden="true" className="size-200 shrink-0" />
          Refresh
        </Button>
        <Button variant="danger" disabled={isMissing || (state === null && error === null)} onClick={() => { setResult(null); setClearing(true); }}>Clear context store</Button>
      </SectionHeader>
      {result && <Notice tone="success">{result}</Notice>}
      <Card title="Stored now">
        <ErrorText>{error}</ErrorText>
        {isMissing && <p data-testid="context-store">There is no context store yet. It is created with the first entry that a Combo has to keep.</p>}
        {state?.stats && <Facts stats={state.stats} maxBytes={state.maxBytes} ttlMs={state.ttlMs} />}
      </Card>
      {clearing && (
        <ClearDialog
          onCancel={() => setClearing(false)}
          onCleared={({ deleted }) => {
            setClearing(false);
            setResult(deleted ? `The context store was cleared: ${deleted.entries.toLocaleString()} entries with ${size(deleted.bytes)} were deleted. Requests that ran meanwhile can have stored new ones.` : "There was no context store, so nothing was deleted.");
            void load();
          }}
        />
      )}
    </>
  );
}

function Facts({ stats, maxBytes, ttlMs }: { stats: ContextStats; maxBytes: number; ttlMs: number }) {
  const { rows } = stats;
  const problem = KEY_PROBLEMS[stats.key];
  const facts: [string, string][] = [
    ["Encrypted payloads", `${size(stats.payloadBytes)} of ${size(maxBytes)}`],
    ["Files on disk", `${size(stats.fileBytes)}, with indexes and free space`],
    ["Signatures", rows.signature_sidecar.toLocaleString()],
    ["Response chains", rows.response_chains.toLocaleString()],
    ["Prefix snapshots", rows.prefix_snapshots.toLocaleString()],
    ["Prefix lineages", rows.prefix_lineages.toLocaleString()],
    ["CCR entries", rows.ccr_entries.toLocaleString()],
    ["Expired", `${stats.expired.toLocaleString()} of them, waiting for the hourly cleanup`],
    ["Kept for", `${ttlMs / DAY_MS} days. If there is no room, the oldest entries go earlier.`],
  ];
  return (
    <>
      {problem && <Notice>{`${problem}, so the entries cannot be used. Put the original file back, or clear the context store.`}</Notice>}
      <dl data-testid="context-store" className="grid grid-cols-1 gap-x-200 gap-y-100 sm:grid-cols-facts">
        {facts.map(([name, value]) => (
          <div key={name} className="contents">
            <dt className="font-medium text-ink-subtle">{name}</dt>
            <dd className="text-ink tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

function ClearDialog({ onCancel, onCleared }: { onCancel(): void; onCleared(result: ContextCleared): void }) {
  const { busy, error, run } = useAction();
  const [accepted, setAccepted] = useState(false);
  return (
    <Dialog title="Clear the context store" onCancel={onCancel} isLocked={busy}>
      <form
        method="post"
        className="space-y-200"
        onSubmit={(event) => {
          event.preventDefault();
          void run(async () => onCleared(await request<ContextCleared>("POST", "context-store/clear", { acceptContextLoss: true })));
        }}
      >
        <p>This deletes all entries for every API key and Combo. It cannot be undone, and there is no backup of them.</p>
        <ul className="list-disc space-y-050 pl-300">
          <li>Running conversations go on, but without their earlier signed thinking and encrypted reasoning. Their next answers can be worse, and the prompt cache of the provider can start anew.</li>
          <li>Settings, keys, Combos, profiles, prompt packs, pinned sessions, usage and logs stay as they are.</li>
        </ul>
        <label className="flex items-start gap-100">
          <input type="checkbox" className="mt-050" checked={accepted} disabled={busy} onChange={(event) => setAccepted(event.target.checked)} />
          <span>I want to delete all entries of the context store.</span>
        </label>
        <ErrorText>{error}</ErrorText>
        <div className="flex flex-wrap gap-100">
          <Button type="submit" variant="danger" disabled={busy || !accepted}>{busy ? "Deleting…" : "Delete all entries"}</Button>
          <Button quiet disabled={busy} onClick={onCancel}>Cancel</Button>
        </div>
      </form>
    </Dialog>
  );
}
