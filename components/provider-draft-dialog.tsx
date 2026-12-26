"use client";

import { useEffect, useRef, useState } from "react";
import { PROVIDER_LIMITS, type DraftTestResult, type Protocol, type Provider } from "../shared/provider-types.ts";
import { Dialog } from "./dialog.tsx";
import { BaseUrlHint, FormatSelect } from "./provider-fields.tsx";
import { Button, ErrorText, Field } from "./ui.tsx";
import { formValue, request, useAction } from "./use-request.ts";

export interface DraftKind {
  action: string;
  formats: readonly Protocol[];
  placeholder: string;
}

export const DRAFT_KINDS: readonly DraftKind[] = [
  { action: "Add Anthropic Compatible", formats: ["anthropic-messages"], placeholder: "https://api.example.com" },
  { action: "Add OpenAI Compatible", formats: ["openai-chat", "openai-responses"], placeholder: "https://api.example.com/v1" },
];

const OUTCOMES: Record<DraftTestResult["outcome"], string> = {
  authenticated: "Connection and API key accepted",
  reachable: "Connection works, no key confirmed",
  refused: "Access refused",
  unsupported: "Not testable",
  failed: "Test failed",
};

/** A new provider. Testing it stores nothing; what comes after the first saving is done on the provider's own page. */
export function ProviderDraftDialog({ kind, onClose }: { kind: DraftKind; onClose(): void }) {
  const { busy, error, run } = useAction();
  const form = useRef<HTMLFormElement>(null);
  /** Counts changes, so that a late answer is not shown for values that it does not belong to. */
  const revision = useRef(0);
  const [result, setResult] = useState<DraftTestResult | null>(null);
  /** From the click until the server has refused it, or the page of the new provider opens. */
  const [saving, setSaving] = useState(false);
  const running = useRef<AbortController | null>(null);
  // A test changes nothing, so it ends with the dialog.
  useEffect(() => () => running.current?.abort(), []);

  const draft = (element: HTMLFormElement) => ({
    format: kind.formats.length > 1 ? formValue(element, "format") : kind.formats[0],
    baseUrl: formValue(element, "baseUrl").trim(),
    apiKey: formValue(element, "apiKey") || null,
  });
  const test = () => {
    const element = form.current!;
    // A test needs no name, so only the address is checked here.
    const address = element.elements.namedItem("baseUrl") as HTMLInputElement;
    if (!address.reportValidity()) return;
    const tested = (revision.current += 1);
    setResult(null);
    const { signal } = (running.current = new AbortController());
    void run(async () => {
      const answer = await request<DraftTestResult>("POST", "providers/test", draft(element), signal);
      if (revision.current === tested) setResult(answer);
    });
  };

  return (
    <Dialog title={kind.action} onCancel={onClose} isLocked={saving}>
      <form
        ref={form}
        method="post"
        autoComplete="off"
        className="space-y-200"
        onChange={() => {
          revision.current += 1;
          setResult(null);
        }}
        onSubmit={(event) => {
          event.preventDefault();
          const element = event.currentTarget;
          setSaving(true);
          void run(async () => {
            try {
              const { provider } = await request<{ provider: Provider }>("POST", "providers", { name: formValue(element, "name"), ...draft(element) });
              window.location.assign(`./providers?id=${provider.id}`);
            } catch (cause) {
              setSaving(false);
              throw cause;
            }
          });
        }}
      >
        <Field label="Name" name="name" maxLength={80} autoComplete="off" required />
        {kind.formats.length > 1 && <FormatSelect formats={kind.formats} />}
        <div className="space-y-050">
          <Field label="API URL" name="baseUrl" type="url" placeholder={kind.placeholder} autoComplete="off" required />
          <BaseUrlHint formats={kind.formats} />
        </div>
        <div className="space-y-050">
          <Field label="API Key" name="apiKey" type="password" autoComplete="new-password" maxLength={PROVIDER_LIMITS.secret} />
          <p className="text-body-sm text-ink-subtle">Leave it empty if the server needs none.</p>
        </div>
        <p className="text-body-sm text-ink-subtle">Test reads the list of models with these values. It saves nothing, and it does not ask a model.</p>
        <div role="status" data-testid="draft-test">
          {result && (
            <div className="rounded-md border border-line bg-surface-sunken px-150 py-100">
              <p className="font-semibold text-ink">{OUTCOMES[result.outcome]}</p>
              <p className="break-words text-ink">{result.message}</p>
              <p className="text-body-sm text-ink-subtle tabular-nums">{result.status === null ? "No response" : `Status ${result.status}`}, {result.durationMs} ms</p>
            </div>
          )}
        </div>
        <ErrorText>{error}</ErrorText>
        <p role="status" className="text-body-sm text-ink-subtle empty:hidden">{saving && "The provider is being saved. This dialog stays open until the server has answered."}</p>
        <div className="flex flex-wrap gap-100">
          <Button quiet disabled={busy || saving} onClick={test}>Test</Button>
          <Button type="submit" disabled={busy || saving}>{saving ? "Saving\u2026" : "Save"}</Button>
          <Button quiet disabled={saving} onClick={onClose}>Cancel</Button>
        </div>
      </form>
    </Dialog>
  );
}
