"use client";

import { Bot, Check, CheckCircle2, Copy, Download, FlaskConical, Loader2, Plus, Trash2, XCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { unservedReason, type DiscoveryResult, type ModelMapping, type ModelTestResult, type Provider } from "../shared/provider-types.ts";
import type { EditorProps } from "./provider-editor.tsx";
import { Button, Card, ErrorText, Field, Notice } from "./ui.tsx";
import { request, useAction } from "./use-request.ts";

interface ImportResponse {
  provider: Provider;
  outcome: DiscoveryResult["outcome"];
  found: number;
  added: number;
  omitted: number;
  message: string | null;
  builtIn?: true;
}

const TEST_OUTCOMES: Record<ModelTestResult["outcome"], string> = {
  passed: "Test passed",
  incomplete: "Test incomplete",
  failed: "Test failed",
};

/**
 * Available Models card with immediate add, import from /models, copy alias,
 * direct inline test (no confirm prompt), and immediate delete.
 */
export function ProviderModels({ provider, onChange }: EditorProps) {
  const { busy, error, run } = useAction();
  const [modelInput, setModelInput] = useState("");
  const [importing, setImporting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, ModelTestResult>>({});
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const isAnthropic = provider.format === "anthropic-messages";
  const hasEnabledConnection = provider.account !== null || provider.connections.length === 0 || provider.connections.some((conn) => conn.enabled);
  const isUsable = provider.credentialsReadable && provider.account?.available !== false && hasEnabledConnection;
  const canEdit = provider.account?.available !== false;

  const copyAlias = async (model: ModelMapping) => {
    try {
      await navigator.clipboard.writeText(model.alias);
      setCopiedId(model.id);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopiedId(null), 1500);
    } catch {
      setMessage("Could not copy to clipboard.");
    }
  };

  const addSingle = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const upstreamModel = modelInput.trim();
    if (!upstreamModel || busy || !canEdit) return;
    void run(async () => {
      setMessage(null);
      const result = await request<{ provider: Provider; model: ModelMapping }>("POST", `providers/${provider.id}/models`, { upstreamModel });
      setModelInput("");
      onChange(result.provider);
      const reason = unservedReason(result.provider);
      setMessage(reason === null ? `Added ${result.model.alias}.` : `Added ${result.model.alias}, but not served, because ${reason}.`);
    });
  };

  const importModels = () =>
    run(async () => {
      setMessage(null);
      setImporting(true);
      try {
        const result = await request<ImportResponse>("POST", `providers/${provider.id}/models/import`, {});
        onChange(result.provider);
        const notes = [
          `${result.found} found, ${result.added} added.`,
          result.omitted > 0 ? `${result.omitted} omitted due to limit.` : null,
          result.builtIn ? "Used built-in model names." : null,
          result.message,
        ].filter(Boolean);
        setMessage(notes.join(" "));
      } finally {
        setImporting(false);
      }
    });

  const removeModel = (model: ModelMapping) =>
    run(async () => {
      setMessage(null);
      const result = await request<{ provider: Provider; removed: string }>("DELETE", `providers/${provider.id}/models/${model.id}`);
      onChange(result.provider);
      setTestResults((current) => {
        const next = { ...current };
        delete next[model.id];
        return next;
      });
    });

  const testOne = (model: ModelMapping) =>
    void run(async () => {
      setMessage(null);
      setTestingId(model.id);
      try {
        const result = await request<ModelTestResult>("POST", `providers/${provider.id}/test`, { upstreamModel: model.upstreamModel, acceptCost: true });
        setTestResults((current) => ({ ...current, [model.id]: result }));
      } finally {
        setTestingId(null);
      }
    });

  const description = provider.account
    ? "Add models manually or import them from this account's model catalog."
    : `Add ${isAnthropic ? "Anthropic" : "OpenAI"}-compatible models manually or import them from the /models endpoint.`;

  return (
    <Card title="Available Models" description={description}>
      <form method="post" className="mb-200 flex flex-col gap-100 sm:flex-row sm:items-end" onSubmit={addSingle}>
        <div className="min-w-0 sm:flex-1">
          <Field
            label="Model ID"
            name="model"
            placeholder={isAnthropic ? "claude-3-opus-20240229" : "gpt-4o"}
            maxLength={256}
            autoComplete="off"
            value={modelInput}
            onChange={(event) => setModelInput(event.target.value)}
            disabled={!canEdit}
          />
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-100">
          <Button type="submit" disabled={busy || !modelInput.trim() || !canEdit}>
            <Plus aria-hidden="true" className="size-200 shrink-0" />
            Add
          </Button>
          <Button quiet disabled={busy || !isUsable} onClick={() => void importModels()}>
            <Download aria-hidden="true" className="size-200 shrink-0" />
            {importing ? "Importing..." : "Import from /models"}
          </Button>
        </div>
      </form>

      <ErrorText>{error}</ErrorText>
      {message && <p role="status" className="mb-200 text-body-sm text-ink-subtle">{message}</p>}

      {provider.models.length === 0 ? (
        <p className="rounded-md border border-dashed border-line bg-surface-sunken px-200 py-300 text-center text-body-md text-ink-subtle">
          No models yet. Enter a Model ID above or import from /models.
        </p>
      ) : (
        <ul className="space-y-150">
          {provider.models.map((model) => {
            const test = testResults[model.id];
            const isTesting = testingId === model.id;
            const borderTone = test?.outcome === "passed"
              ? "border-success-line"
              : test?.outcome === "failed"
                ? "border-danger-line"
                : test?.outcome === "incomplete"
                  ? "border-line-warning"
                  : "border-line";
            return (
              <li key={model.id} className={`rounded-md border bg-surface px-150 py-150 transition-colors ${borderTone}`}>
                <div className="flex items-start justify-between gap-150">
                  <div className="flex min-w-0 flex-1 items-start gap-150">
                    {test?.outcome === "passed" ? (
                      <CheckCircle2 aria-hidden="true" className="mt-025 size-200 shrink-0 text-success-ink" />
                    ) : test?.outcome === "failed" ? (
                      <XCircle aria-hidden="true" className="mt-025 size-200 shrink-0 text-danger" />
                    ) : (
                      <Bot aria-hidden="true" className="mt-025 size-200 shrink-0 text-ink-subtle" />
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="break-all text-body-md font-medium text-ink">{model.upstreamModel}</p>
                      <div className="mt-050 flex flex-wrap items-center gap-075">
                        <code className="break-all rounded-sm bg-surface-sunken px-075 py-025 text-body-sm text-ink-subtle">{model.alias}</code>
                        <button
                          type="button"
                          aria-label={`Copy ${model.alias}`}
                          title="Copy public name"
                          onClick={() => void copyAlias(model)}
                          className="inline-flex size-300 items-center justify-center rounded-sm text-ink-subtle transition-colors hover:bg-surface-subtle hover:text-ink"
                        >
                          {copiedId === model.id ? (
                            <Check aria-hidden="true" className="size-200 text-success-ink" />
                          ) : (
                            <Copy aria-hidden="true" className="size-200" />
                          )}
                        </button>
                        <button
                          type="button"
                          aria-label={`Test ${model.upstreamModel}`}
                          title="Test model"
                          disabled={busy || !isUsable}
                          onClick={() => testOne(model)}
                          className="inline-flex size-300 items-center justify-center rounded-sm text-ink-subtle transition-colors hover:bg-surface-subtle hover:text-ink disabled:opacity-50"
                        >
                          {isTesting ? (
                            <Loader2 aria-hidden="true" className="size-200 animate-spin" />
                          ) : (
                            <FlaskConical aria-hidden="true" className="size-200" />
                          )}
                        </button>
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label={`Delete ${model.upstreamModel}`}
                    title="Delete model"
                    disabled={busy || !canEdit}
                    onClick={() => void removeModel(model)}
                    className="inline-flex size-400 shrink-0 items-center justify-center rounded-md text-danger transition-colors hover:bg-danger-subtle disabled:opacity-50"
                  >
                    <Trash2 aria-hidden="true" className="size-200" />
                  </button>
                </div>
                {test && (
                  <Notice tone={test.outcome === "passed" ? "success" : "warning"}>
                    <span data-testid="model-test" className="text-body-sm">
                      {TEST_OUTCOMES[test.outcome]} for {model.upstreamModel}: {test.message} ({test.status === null ? "no response" : `status ${test.status}`}, {test.durationMs} ms)
                    </span>
                  </Notice>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
