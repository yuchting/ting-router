"use client";

import { Activity, ArrowRight, CircleDollarSign, KeyRound, Server } from "lucide-react";
import { useEffect, useState } from "react";
import type { ApiKey } from "../shared/api-types.ts";
import type { Combo } from "../shared/combo-types.ts";
import type { Provider } from "../shared/provider-types.ts";
import type { CostState, UsageReport } from "../shared/usage-types.ts";
import { CopyButton } from "./copy-button.tsx";
import { Card, ErrorText, LINK } from "./ui.tsx";
import { request } from "./use-request.ts";

interface Snapshot {
  providers: Provider[];
  keys: ApiKey[];
  combos: Combo[];
  usage: UsageReport | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function formatKnownCost(attempts: number, cost: { known: string; attempts: Record<CostState, number> }): string {
  if (attempts === 0) return "none";
  if (cost.attempts.unknown === attempts) return "unknown";
  const missing = cost.attempts.partial + cost.attempts.unknown;
  return `$${cost.known}${missing > 0 ? " (partial)" : ""}`;
}

export function OverviewPanel({ effectiveUrl, configured }: { effectiveUrl: string; configured: boolean }) {
  const [data, setData] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const to = Date.now() + 1;
    const search = new URLSearchParams({ from: String(to - DAY_MS), to: String(to) }).toString();
    Promise.all([
      request<{ providers: Provider[] }>("GET", "providers"),
      request<{ keys: ApiKey[] }>("GET", "keys"),
      request<{ combos: Combo[] }>("GET", "combos"),
      request<UsageReport>("GET", `usage?${search}`).catch(() => null),
    ]).then(
      ([providers, keys, combos, usage]) => {
        setData({ providers: providers.providers, keys: keys.keys, combos: combos.combos, usage });
      },
      (cause: Error) => setError(cause.message),
    );
  }, []);

  const enabledProviders = data?.providers.filter((p) => p.enabled && p.credentialsReadable && p.account?.available !== false).length ?? 0;
  const totalProviders = data?.providers.length ?? 0;
  const activeKeys = data?.keys.filter((k) => k.status === "active").length ?? 0;
  const totalModels = data?.providers.reduce((sum, p) => sum + p.models.length, 0) ?? 0;
  const enabledCombos = data?.combos.filter((c) => c.enabled).length ?? 0;
  const openaiBase = `${effectiveUrl}/v1`;

  const metrics = [
    {
      label: "Active providers",
      value: data ? `${enabledProviders} / ${totalProviders}` : "—",
      hint: data ? `${totalModels} direct models configured` : "Loading",
      Icon: Server,
    },
    {
      label: "Active API keys",
      value: data ? String(activeKeys) : "—",
      hint: data ? `${data.keys.length} total listed` : "Loading",
      Icon: KeyRound,
    },
    {
      label: "24h requests",
      value: data ? (data.usage ? String(data.usage.totals.requests) : "unknown") : "—",
      hint: data?.usage ? `${data.usage.totals.attempts} provider attempts` : data ? "Usage store unavailable" : "Loading",
      Icon: Activity,
    },
    {
      label: "24h known cost",
      value: data ? (data.usage ? formatKnownCost(data.usage.totals.attempts, data.usage.totals.cost) : "unknown") : "—",
      hint: "Based on configured USD prices",
      Icon: CircleDollarSign,
    },
  ];

  const steps = [
    { done: totalProviders > 0, label: "Add a provider or OAuth account", href: "./providers" },
    { done: totalModels > 0, label: "Expose provider or account models", href: "./combos#public-models" },
    { done: activeKeys > 0, label: "Create an inference API key", href: "./endpoint#api-keys" },
    { done: (data?.combos.length ?? 0) > 0, label: "Create an ordered fallback Combo", href: "./combos" },
    { done: configured, label: "Configure public base URL & egress proxy", href: "./settings" },
  ];

  return (
    <div className="space-y-300">
      <ErrorText>{error}</ErrorText>
      <div className="grid grid-cols-1 gap-200 xs:grid-cols-2 md:grid-cols-4">
        {metrics.map(({ label, value, hint, Icon }) => (
          <div key={label} className="rounded-lg border border-line bg-surface p-200 shadow-raised">
            <div className="mb-150 flex items-center justify-between gap-100">
              <p className="text-body-sm font-medium text-ink-subtle">{label}</p>
              <span className="inline-flex size-400 shrink-0 items-center justify-center rounded-md border border-line bg-surface-sunken text-ink-subtle">
                <Icon aria-hidden="true" className="size-200" />
              </span>
            </div>
            <p className="text-metric-md font-bold tracking-tight text-ink tabular-nums">{value}</p>
            <p className="mt-050 text-body-sm text-ink-subtle">{hint}</p>
          </div>
        ))}
      </div>
      <div className="grid grid-cols-1 gap-300 md:grid-cols-12">
        <div className="md:col-span-7">
          <Card title="Client endpoints" description="Connect OpenAI- and Anthropic-compatible SDKs using an API key from this console.">
            <dl className="space-y-150">
              <div className="flex flex-wrap items-center justify-between gap-100 rounded-md border border-line bg-surface-sunken px-150 py-100">
                <div className="min-w-0">
                  <dt className="text-body-sm font-medium text-ink-subtle">OpenAI base URL</dt>
                  <dd><code className="break-all text-ink">{openaiBase}</code></dd>
                </div>
                <CopyButton value={openaiBase} ariaLabel="Copy OpenAI base URL" />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-100 rounded-md border border-line bg-surface-sunken px-150 py-100">
                <div className="min-w-0">
                  <dt className="text-body-sm font-medium text-ink-subtle">Anthropic base URL</dt>
                  <dd><code className="break-all text-ink">{effectiveUrl}</code></dd>
                </div>
                <CopyButton value={effectiveUrl} ariaLabel="Copy Anthropic base URL" />
              </div>
            </dl>
            {!configured && <p className="mt-150 text-body-sm text-ink-subtle">Loopback default shown. Set a public base URL in <a className={LINK} href="./settings">Settings</a> for remote access.</p>}
            <ul className="mt-250 divide-y divide-line-subtle border-t border-line-subtle">
              {steps.map((step) => (
                <li key={step.href} className="flex items-center justify-between gap-150 py-100">
                  <span className="flex min-w-0 items-center gap-100 text-body-md text-ink">
                    <span aria-hidden="true" className={`size-100 shrink-0 rounded-full ${step.done ? "bg-success-ink" : "border border-line-input bg-surface"}`} />
                    <span className={step.done ? "text-ink-subtle" : "font-medium text-ink"}>{step.label}</span>
                  </span>
                  <a href={step.href} className="inline-flex shrink-0 items-center gap-050 text-body-sm font-medium text-link hover:text-link-hover">
                    <span>Open</span>
                    <ArrowRight aria-hidden="true" className="size-150" />
                  </a>
                </li>
              ))}
            </ul>
          </Card>
        </div>
        <div className="md:col-span-5">
          <Card title="Routing and observability" description="Current configuration summary and quick navigation.">
            <dl className="mb-200 grid grid-cols-2 gap-150">
              <div className="rounded-md border border-line bg-surface-sunken p-150">
                <dt className="text-body-sm text-ink-subtle">Enabled Combos</dt>
                <dd className="mt-050 text-metric-sm font-bold text-ink tabular-nums">{data ? enabledCombos : "—"}</dd>
              </div>
              <div className="rounded-md border border-line bg-surface-sunken p-150">
                <dt className="text-body-sm text-ink-subtle">Public models</dt>
                <dd className="mt-050 text-metric-sm font-bold text-ink tabular-nums">{data ? totalModels : "—"}</dd>
              </div>
            </dl>
            <ul className="space-y-100">
              {[
                { label: "Inspect usage & costs", href: "./usage" },
                { label: "Review pricing templates", href: "./pricing" },
                { label: "Stream live console log", href: "./logs" },
                { label: "Check vendor quota reports", href: "./quota" },
              ].map((link) => (
                <li key={link.href}>
                  <a
                    href={link.href}
                    className="flex min-h-control-md items-center justify-between rounded-md border border-line bg-surface-sunken px-150 text-body-md font-medium text-ink transition-colors hover:bg-surface-subtle"
                  >
                    <span>{link.label}</span>
                    <ArrowRight aria-hidden="true" className="size-150 text-ink-subtle" />
                  </a>
                </li>
              ))}
            </ul>
          </Card>
        </div>
      </div>
    </div>
  );
}
