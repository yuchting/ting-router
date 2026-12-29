"use client";

import { useEffect, useId, useRef, useState } from "react";
import { FORMAT_LABELS, PROVIDER_LIMITS, suggestsThinkingCompat, type DraftTestResult, type Protocol, type Provider } from "../shared/provider-types.ts";
import { Dialog } from "./dialog.tsx";
import { BaseUrlHint, FormatSelect } from "./provider-fields.tsx";
import { Button, ErrorText, Field, Switch } from "./ui.tsx";
import { formValue, request, useAction } from "./use-request.ts";

export interface DraftKind {
  action: string;
  /** The first one is selected in a new dialog. */
  formats: readonly Protocol[];
  placeholder: string;
}

export const DRAFT_KINDS: readonly DraftKind[] = [
  { action: "Add Anthropic Compatible", formats: ["anthropic-messages"], placeholder: "https://api.example.com" },
  { action: "Add OpenAI Compatible", formats: ["openai-responses", "openai-chat"], placeholder: "https://api.example.com/v1" },
];

/** Only for the choice in a new provider. Everywhere else the formats keep their usual names. */
const DRAFT_FORMAT_LABELS: Record<Protocol, string> = {
  ...FORMAT_LABELS,
  "openai-responses": "Responses API",
  "openai-chat": "Chat Completions API (Old)",
};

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
  const formatHintId = useId();
  /** Counts changes, so that a late answer is not shown for values that it does not belong to. */
  const revision = useRef(0);
  const [result, setResult] = useState<DraftTestResult | null>(null);
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [format, setFormat] = useState<Protocol>(kind.formats[0]!);
  const [thinkingCompat, setThinkingCompat] = useState(false);
  const thinkingCompatTouched = useRef(false);
  /** From the click until the server has refused it, or the page of the new provider opens. */
  const [saving, setSaving] = useState(false);
  const running = useRef<AbortController | null>(null);
  // A test changes nothing, so it ends with the dialog.
  useEffect(() => () => running.current?.abort(), []);

  const syncSuggestion = (nextFormat: Protocol, nextBaseUrl: string, nextName: string) => {
    if (nextFormat === "openai-chat" && !thinkingCompatTouched.current) {
      setThinkingCompat(suggestsThinkingCompat(nextBaseUrl, nextName));
    }
  };

  const draft = (element: HTMLFormElement) => ({
    format: kind.formats.length > 1 ? format : kind.formats[0],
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
              const { provider } = await request<{ provider: Provider }>("POST", "providers", {
                name: formValue(element, "name"),
                ...draft(element),
                thinkingCompat: format === "openai-chat" ? thinkingCompat : false,
              });
              window.location.assign(`./providers?id=${provider.id}`);
            } catch (cause) {
              setSaving(false);
              throw cause;
            }
          });
        }}
      >
        <Field
          label="Name"
          name="name"
          maxLength={80}
          value={name}
          onChange={(event) => {
            const next = event.target.value;
            setName(next);
            syncSuggestion(format, baseUrl, next);
          }}
          autoComplete="off"
          required
        />
        {kind.formats.length > 1 && (
          <div className="space-y-050">
            <FormatSelect
              value={format}
              formats={kind.formats}
              labels={DRAFT_FORMAT_LABELS}
              describedBy={formatHintId}
              onChange={(next) => {
                setFormat(next);
                syncSuggestion(next, baseUrl, name);
              }}
            />
            <p id={formatHintId} className="text-body-sm text-ink-subtle">
              Responses API is recommended for new integrations and supports more features. Chat Completions API has fewer features but offers broader compatibility with older OpenAI-compatible endpoints.
            </p>
          </div>
        )}
        <div className="space-y-050">
          <Field
            label="API URL"
            name="baseUrl"
            type="url"
            placeholder={kind.placeholder}
            value={baseUrl}
            onChange={(event) => {
              const next = event.target.value;
              setBaseUrl(next);
              syncSuggestion(format, next, name);
            }}
            autoComplete="off"
            required
          />
          <BaseUrlHint formats={kind.formats} />
        </div>
        {format === "openai-chat" && (
          <div className="space-y-050 rounded-md border border-line bg-surface-sunken px-150 py-100">
            <div className="flex items-center justify-between gap-100">
              <span className="text-body-md font-medium text-ink">Thinking history compatibility</span>
              <Switch
                ariaLabel="Thinking history compatibility"
                checked={thinkingCompat}
                disabled={busy || saving}
                onChange={(next) => {
                  thinkingCompatTouched.current = true;
                  setThinkingCompat(next);
                }}
              />
            </div>
            <p className="text-body-sm text-ink-subtle">
              Echo assistant <code>reasoning_content</code> history during cross-protocol translation and require it on tool loops when thinking is not disabled. Enabled automatically for DeepSeek, Kimi, GLM, and MiniMax; leave off for strict OpenAI endpoints.
            </p>
          </div>
        )}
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
