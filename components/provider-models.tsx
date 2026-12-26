"use client";

import { useState } from "react";
import { unservedReason, type DiscoveryResult, type ModelTestResult, type Provider, type ReplacedModels } from "../shared/provider-types.ts";
import type { EditorProps } from "./provider-editor.tsx";
import { Button, Card, ErrorText, Field, Notice } from "./ui.tsx";
import { formValue, request, RequestError, useAction } from "./use-request.ts";

interface Row {
  selected: boolean;
  alias: string;
}

const OUTCOMES: Record<DiscoveryResult["outcome"], string> = {
  complete: "Discovery finished.",
  partial: "Discovery was only partly successful.",
  unsupported: "Discovery is not supported.",
  failed: "Discovery failed.",
};

const TEST_OUTCOMES: Record<ModelTestResult["outcome"], string> = { passed: "Test passed", incomplete: "Test incomplete", failed: "Test failed" };

const fromProvider = (provider: Provider) => new Map<string, Row>(provider.models.map(({ alias, upstreamModel }) => [upstreamModel, { selected: true, alias }]));

/** Discovery only extends the list on screen. Saving stores the selected rows and nothing else. */
export function ProviderModels({ provider, onChange }: EditorProps) {
  const { busy, error, run } = useAction();
  const [rows, setRows] = useState(() => fromProvider(provider));
  /** What the rows were made from. The provider itself can be newer, for example after it was renamed. */
  const [base, setBase] = useState(provider.models);
  const [isStale, setStale] = useState(false);
  const [filter, setFilter] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [test, setTest] = useState<(ModelTestResult & { model: string }) | null>(null);

  const isUsable = provider.credentialsReadable && provider.account?.available !== false;
  const visible = [...rows].filter(([model, { alias }]) => `${model}\n${alias}`.toLowerCase().includes(filter.trim().toLowerCase()));
  const chosen = [...rows.values()].filter((row) => row.selected).length;
  const allVisible = visible.length > 0 && visible.every(([, row]) => row.selected);
  const edit = (models: readonly string[], change: Partial<Row>) =>
    setRows((current) => {
      const next = new Map(current);
      for (const model of models) next.set(model, { selected: false, alias: "", ...next.get(model), ...change });
      return next;
    });

  const show = (next: Provider) => {
    setRows((current) => new Map([...[...current].map(([model]) => [model, { selected: false, alias: "" }] as const), ...fromProvider(next)]));
    setBase(next.models);
    setStale(false);
    onChange(next);
  };

  const discover = () =>
    run(async () => {
      setMessage(null);
      const result = await request<DiscoveryResult>("POST", `providers/${provider.id}/discover`, {});
      edit(result.models, {});
      setMessage([OUTCOMES[result.outcome], `${result.models.length} models found.`, result.builtIn && "They are the built-in names of this release, not a list of the vendor.", result.message].filter(Boolean).join(" "));
    });
  const save = () =>
    run(async () => {
      setMessage(null);
      const models = [...rows].filter(([, row]) => row.selected).map(([upstreamModel, { alias }]) => ({ upstreamModel, ...(alias.trim() ? { alias: alias.trim() } : {}) }));
      try {
        const result = await request<ReplacedModels>("PUT", `providers/${provider.id}/models`, { models, base });
        show(result.provider);
        const reason = unservedReason(result.provider);
        setMessage(`Saved. ${models.length} models are ${reason === null ? "public" : `stored, but not served, because ${reason}`}.`);
      } catch (cause) {
        setStale(cause instanceof RequestError && cause.code === "models_changed");
        throw cause;
      }
    });
  const reload = () =>
    run(async () => {
      const { providers } = await request<{ providers: Provider[] }>("GET", "providers");
      const current = providers.find(({ id }) => id === provider.id);
      if (!current) throw new Error("This provider does not exist any more.");
      show(current);
      setMessage("This is the current list. Make your changes again, then save.");
    });
  const runTest = (model: string) => {
    if (!window.confirm(`Send a real request to "${model}"? The provider can bill it.`)) return;
    void run(async () => {
      setTest(null);
      setTest({ model, ...(await request<ModelTestResult>("POST", `providers/${provider.id}/test`, { upstreamModel: model, acceptCost: true })) });
    });
  };

  return (
    <Card title="Models">
      <p className="mb-200">
        Clients see only the public names of the models you select. An empty public name is filled in when you save and then stays the same.
      </p>
      <div className="mb-200 flex flex-wrap items-end gap-150">
        <Button quiet disabled={busy || !isUsable} onClick={() => void discover()}>Discover models</Button>
        <form
          method="post"
          className="flex min-w-0 flex-wrap items-end gap-100"
          onSubmit={(event) => {
            event.preventDefault();
            const model = formValue(event.currentTarget, "model").trim();
            if (model) edit([model], { selected: true });
            event.currentTarget.reset();
          }}
        >
          <Field label="Add a model name manually" name="model" maxLength={256} autoComplete="off" required />
          <Button type="submit" quiet>Add</Button>
        </form>
      </div>
      <ErrorText>{error}</ErrorText>
      <p role="status">{message}</p>
      {test && (
        <Notice>
          <span data-testid="model-test">
            {TEST_OUTCOMES[test.outcome]} for {test.model}: {test.message} ({test.status === null ? "no response" : `status ${test.status}`}, {test.durationMs} ms)
          </span>
        </Notice>
      )}
      {rows.size === 0 ? (
        <p className="my-200">No models yet. Discover them, or add names manually.</p>
      ) : (
        <>
          <div className="my-200 flex flex-wrap items-end gap-200">
            <Field label="Filter" type="search" value={filter} onChange={(event) => setFilter(event.target.value)} />
            <label className="flex h-control-md items-center gap-100">
              <input type="checkbox" checked={allVisible} disabled={visible.length === 0} onChange={() => edit(visible.map(([model]) => model), { selected: !allVisible })} />
              Select all shown ({visible.length})
            </label>
            <p className="flex h-control-md items-center text-body-sm text-ink-subtle tabular-nums">{chosen} selected</p>
          </div>
          <div className="max-h-scroll-table overflow-auto rounded-md border border-line">
            <table className="w-full border-collapse text-left">
              <thead className="sticky top-0 bg-surface">
                <tr className="border-b border-line">
                  {["Use", "Provider model", "Public name", "Test"].map((heading) => (
                    <th key={heading} scope="col" className="px-150 py-100 text-heading-xs font-semibold whitespace-nowrap text-ink-subtle">
                      {heading}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {visible.map(([model, row]) => (
                  <tr key={model} className="border-t border-line-subtle align-middle">
                    <td className="px-150 py-100"><input type="checkbox" aria-label={`Use ${model}`} checked={row.selected} onChange={() => edit([model], { selected: !row.selected })} /></td>
                    <td className="px-150 py-100"><code className="break-all">{model}</code></td>
                    <td className="px-150 py-100">
                      <input
                        aria-label={`Public name for ${model}`}
                        className="h-control-sm w-full rounded-md border border-line-input bg-surface px-100 text-body-md text-ink disabled:bg-surface-sunken disabled:text-ink-subtle"
                        value={row.alias}
                        disabled={!row.selected}
                        maxLength={128}
                        placeholder="automatic"
                        onChange={(event) => edit([model], { alias: event.target.value })}
                      />
                    </td>
                    <td className="px-150 py-100"><Button quiet size="sm" aria-label={`Test ${model}`} disabled={busy || !isUsable} onClick={() => runTest(model)}>Test</Button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      <div className="mt-200 flex flex-wrap gap-100">
        <Button disabled={busy || isStale} onClick={() => void save()}>Save models</Button>
        {isStale && <Button quiet disabled={busy} onClick={() => void reload()}>Load current models</Button>}
      </div>
    </Card>
  );
}
