"use client";

import { Fragment, useEffect, useState, type ReactNode } from "react";
import { RATE_LABELS, RATE_NAMES } from "../shared/pricing-types.ts";
import { FORMAT_LABELS } from "../shared/provider-types.ts";
import type { DetailState, UsageAttempt, UsageRequestDetail } from "../shared/usage-types.ts";
import { Card, ErrorText, LINK } from "./ui.tsx";
import { cost, duration, time, tokens } from "./usage-format.ts";
import { ModifierApplied, ModifierDegradations, ModifierSkipped } from "./usage-modifier.tsx";
import { request, useAction } from "./use-request.ts";

const DETAILS: Record<DetailState, string> = {
  none: "No detail was collected. Detail logs are off by default; they can be turned on in the settings.",
  stored: "Known credentials and binary data were removed, and long texts were shortened. The remaining text can still be private.",
  dropped: "Detail logs were on, but the detail of this request could not be stored.",
  expired: "The detail of this request was deleted because of its age or the size limit.",
};

export function UsageRequestPanel({ traceId }: { traceId: string }) {
  const { error, run } = useAction();
  const [data, setData] = useState<UsageRequestDetail | null>(null);
  useEffect(() => {
    void run(async () => setData(await request<UsageRequestDetail>("GET", `usage/requests/${encodeURIComponent(traceId)}`)));
  }, []);
  const entry = data?.request;
  return (
    <>
      <p className="mb-200"><a className={LINK} href="./usage">All requests</a></p>
      <ErrorText>{error}</ErrorText>
      {data && entry && (
        <>
          <Card title="Request">
            <Facts
              entries={[
                ["Trace ID", <code key="t">{entry.traceId}</code>],
                ["Time", time(entry.at)],
                ["Duration", duration(entry.durationMs)],
                ["Outcome", `${entry.outcome}${entry.code ? ` (${entry.code}${entry.status === null ? "" : `, status ${entry.status}`})` : ""}`],
                ["Public name", entry.route ? `${entry.route.alias} (${entry.route.kind === "combo" ? "Combo" : "direct model"})` : "none"],
                ["API key", entry.keyId === null ? "not authenticated" : (entry.keyName ?? entry.keyId)],
                ["Client protocol", `${FORMAT_LABELS[entry.protocol]}, ${entry.stream ? "streamed" : "not streamed"}`],
                ["Client session", entry.session ?? "none"],
                ["Context modifier", entry.modifierSkipReason
                  ? <ModifierSkipped reason={entry.modifierSkipReason} />
                  : (entry.modifierPipeline === "applied" || entry.modifier?.profileId)
                    ? <ModifierApplied profileId={entry.modifier?.profileId} revision={entry.modifier?.revision} />
                    : "none"],
              ]}
            />
          </Card>
          <ModifierDegradations detail={data.detail} />
          {data.attempts.map((attempt) => <Attempt key={attempt.position} attempt={attempt} />)}
          {data.attempts.length === 0 && <Card title="Attempts"><p>No provider was asked.</p></Card>}
          <Card title="Detail">
            <p>{DETAILS[entry.detail]}</p>
            {data.detail !== null && <pre data-testid="detail" tabIndex={0} aria-label="Recorded detail" className="mt-200 max-h-screen overflow-auto rounded-lg border border-line bg-surface-sunken p-200 font-mono text-code break-all whitespace-pre-wrap">{JSON.stringify(data.detail, null, 2)}</pre>}
          </Card>
        </>
      )}
    </>
  );
}

function Facts({ entries }: { entries: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-1 gap-x-200 gap-y-100 sm:grid-cols-facts">
      {entries.map(([label, value]) => (
        <Fragment key={label}>
          <dt className="text-ink-subtle">{label}</dt>
          <dd className="break-all text-ink tabular-nums">{value}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

function Attempt({ attempt }: { attempt: UsageAttempt }) {
  const { price, contacted } = attempt;
  const usage = attempt.usage === null ? "not reported by the provider" : attempt.usage === "partial" ? "reported in part, without a final count of the output" : "reported by the provider";
  return (
    <Card title={`Attempt ${attempt.position + 1}`}>
      <Facts
        entries={[
          ["Provider", attempt.provider ?? "unknown"],
          ["Configured model", attempt.upstreamModel ?? "unknown"],
          ...(contacted ? ([["Model in the answer", attempt.reportedModel ?? "not reported"]] as [string, string][]) : []),
          ["Outcome", `${attempt.outcome}${attempt.code ? ` (${attempt.code}, status ${attempt.status})` : ""}`],
          ["Duration", `${duration(attempt.durationMs)}${attempt.readyMs === null ? "" : `, answer began after ${duration(attempt.readyMs)}`}`],
          ...(contacted
            ? ([
                ["Usage", usage],
                ["Input tokens, total", tokens(attempt.input)],
                ["Not cached", tokens(attempt.uncachedInput)],
                ["Cache reads", tokens(attempt.cacheRead)],
                ["Cache writes", `${tokens(attempt.cacheWrite)}${attempt.cacheWrite5m === null && attempt.cacheWrite1h === null ? "" : `, of which ${tokens(attempt.cacheWrite5m)} for 5 minutes and ${tokens(attempt.cacheWrite1h)} for 1 hour`}`],
                ["Output tokens", `${tokens(attempt.output)}${attempt.reasoning === null ? "" : `, of which ${tokens(attempt.reasoning)} reasoning`}`],
                ["Cost", cost(attempt.cost)],
                ["Price", price ? `${price.model}, version ${price.version}` : "none was configured"],
              ] as [string, string][])
            : ([["Usage", "none, the provider was not contacted"]] as [string, string][])),
          ...(price ? RATE_NAMES.filter((name) => price.rates[name] !== null).map((name): [string, string] => [`Rate: ${RATE_LABELS[name]}`, `$${price.rates[name]} per million`]) : []),
        ]}
      />
    </Card>
  );
}
