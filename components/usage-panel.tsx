"use client";

import { Activity } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import type { ApiKey } from "../shared/api-types.ts";
import type { Provider } from "../shared/provider-types.ts";
import { REQUEST_OUTCOMES, USAGE_GROUPS, type CostState, type UsageBucket, type UsageGroup, type UsageReport, type UsageRequestRow, type UsageScope, type UsageTotals } from "../shared/usage-types.ts";
import { Badge, Button, Card, DataTable, EmptyState, ErrorText, Field, Select, TABLE_CELL, TABLE_CELL_COMPACT, TABLE_ROW } from "./ui.tsx";
import { cost, duration, LINK, time, tokens } from "./usage-format.ts";
import { ModifierApplied, ModifierSkipped } from "./usage-modifier.tsx";
import { request, useAction } from "./use-request.ts";

const HOUR = 60 * 60 * 1000;
const RANGES: Record<string, [label: string, ms: number]> = {
  "1h": ["Last hour", HOUR], "24h": ["Last 24 hours", 24 * HOUR], "7d": ["Last 7 days", 7 * 24 * HOUR], "30d": ["Last 30 days", 30 * 24 * HOUR], "366d": ["Last 366 days", 366 * 24 * HOUR],
};
const FILTERS = ["key", "alias", "provider", "model", "outcome"] as const;
const GROUP_LABELS: Record<UsageGroup, string> = { model: "By model at the provider", provider: "By provider", key: "By API key" };

type Query = Record<string, string>;

const OUTCOME_TONE = (outcome: string): "success" | "warning" | "danger" | "neutral" => {
  if (outcome === "completed") return "success";
  if (outcome === "denied" || outcome === "failed") return "danger";
  if (outcome === "canceled" || outcome === "incomplete") return "warning";
  return "neutral";
};

export function UsagePanel({ query }: { query: Query }) {
  const range = query.range && Object.hasOwn(RANGES, query.range) ? query.range : "24h";
  const { busy, error, run } = useAction();
  const [report, setReport] = useState<UsageReport | null>(null);
  const [rows, setRows] = useState<UsageRequestRow[]>([]);
  const [scope, setScope] = useState<UsageScope>("all");
  const [next, setNext] = useState<string | null>(null);
  /** Fixed when the page is opened, so that all parts and later pages describe one period. */
  const [filter, setFilter] = useState("");

  const load = async (search: string, before: string | null) => {
    const page = await request<{ requests: UsageRequestRow[]; next: string | null; scope: UsageScope }>("GET", `usage/requests?${search}${before === null ? "" : `&before=${before}`}`);
    setRows((known) => (before === null ? page.requests : [...known, ...page.requests]));
    setNext(page.next);
    setScope(page.scope);
  };
  useEffect(() => {
    const to = Date.now() + 1;
    const search = new URLSearchParams({ from: String(to - RANGES[range]![1]), to: String(to) });
    for (const name of FILTERS) if (query[name]) search.set(name, query[name]);
    setFilter(search.toString());
    void run(async () => {
      setReport(await request<UsageReport>("GET", `usage?${search.toString()}`));
      await load(search.toString(), null);
    });
  }, []);

  const filtered = (name: string, value: string) => `./usage?${new URLSearchParams({ ...query, range, [name]: value }).toString()}`;
  const isPart = scope === "matching";
  return (
    <>
      <UsageFilters query={query} range={range} />
      <ErrorText>{error}</ErrorText>
      {!report && busy && <p role="status" className="text-ink-subtle">Loading</p>}
      {report && (
        <>
          <Overview report={report} />
          {USAGE_GROUPS.map((group) => (
            <Card key={group} title={GROUP_LABELS[group]}>
              {report.groups[group].rows.length === 0 && <p className="text-ink-subtle">Nothing in this period.</p>}
              {report.groups[group].rows.length > 0 && (
                <DataTable headings={["Name", "Requests", "Attempts", "Input tokens", "Output tokens", "Known cost"]}>
                  {report.groups[group].rows.map((row) => (
                    <tr key={row.id ?? ""} className={TABLE_ROW}>
                      <td className={`${TABLE_CELL} font-medium whitespace-nowrap`}>{row.id === null ? "none" : <a className={LINK} href={filtered(group, row.id)}>{row.label ?? row.id}</a>}</td>
                      <td className={`${TABLE_CELL} tabular-nums`}>{row.requests}</td>
                      <td className={`${TABLE_CELL} tabular-nums`}>{row.attempts}</td>
                      <td className={`${TABLE_CELL} tabular-nums`}><Sum total={row} name="input" /></td>
                      <td className={`${TABLE_CELL} tabular-nums`}><Sum total={row} name="output" /></td>
                      <td className={`${TABLE_CELL} tabular-nums`}>{costOf(row)}</td>
                    </tr>
                  ))}
                </DataTable>
              )}
              {report.groups[group].more && <p className="mt-150 text-body-sm text-ink-subtle">Only the 100 entries with the most attempts are shown.</p>}
            </Card>
          ))}
        </>
      )}
      <Card title="Requests">
        {report && rows.length === 0 && (
          <EmptyState
            icon={<Activity aria-hidden="true" className="size-250" />}
            title="No requests in this period."
            description="Send a request through OpenAI- or Anthropic-compatible endpoints to populate usage metrics."
          />
        )}
        {isPart && rows.length > 0 && <p className="mb-150 text-body-sm text-ink-subtle">Tokens and costs cover only the attempts that match the filter, as in the overview. Open a request to see all of its attempts.</p>}
        {rows.length > 0 && (
          <DataTable dense headings={["Time", "Name", "Last provider", "Outcome", ...(isPart ? ["Matching attempts", "Matching input", "Matching output", "Matching cost"] : ["Attempts", "Input", "Output", "Cost"]), "Duration"]}>
            {rows.map((row) => (
              <tr key={row.traceId} className={TABLE_ROW}>
                <td className={`${TABLE_CELL_COMPACT} tabular-nums xs:whitespace-nowrap`}><a className={LINK} href={`./usage?request=${row.traceId}`}>{time(row.at)}</a></td>
                <td className={TABLE_CELL_COMPACT}>
                  <span className="font-medium whitespace-nowrap">{row.route?.alias ?? "none"}</span>
                  {row.modifierSkipReason
                    ? <div className="mt-050"><ModifierSkipped reason={row.modifierSkipReason} /></div>
                    : (row.modifierPipeline === "applied" || row.modifier?.profileId) && <div className="mt-050"><ModifierApplied /></div>}
                </td>
                <td className={TABLE_CELL_COMPACT}>{row.provider === null ? "none" : `${row.model ?? "unknown model"} (${row.provider})`}</td>
                <td className={TABLE_CELL_COMPACT}><Badge tone={OUTCOME_TONE(row.outcome)}>{row.outcome}{row.code && ` (${row.code})`}</Badge></td>
                <td className={`${TABLE_CELL_COMPACT} tabular-nums`}>{isPart ? `${row.matching} of ${row.attempts}` : row.attempts}</td>
                <td className={`${TABLE_CELL_COMPACT} tabular-nums`}><Counted row={row} name="input" /></td>
                <td className={`${TABLE_CELL_COMPACT} tabular-nums`}><Counted row={row} name="output" /></td>
                <td className={`${TABLE_CELL_COMPACT} tabular-nums`}>{cost(row.cost)}</td>
                <td className={`${TABLE_CELL_COMPACT} whitespace-nowrap text-ink-subtle tabular-nums`}>{duration(row.durationMs)}</td>
              </tr>
            ))}
          </DataTable>
        )}
        {next && <div className="mt-200"><Button quiet disabled={busy} onClick={() => void run(() => load(filter, next))}>Load older requests</Button></div>}
      </Card>
    </>
  );
}

/** What totals, groups and periods have in common. */
interface Amounts {
  attempts: number;
  cost: { known: string; attempts: Record<CostState, number> };
}

function costOf({ attempts, cost: { known, attempts: states } }: Amounts): string {
  if (attempts === 0) return "none";
  const missing = states.partial + states.unknown;
  if (attempts > 0 && states.unknown === attempts) return "unknown";
  return `$${known}${missing > 0 ? `, incomplete for ${missing} of ${attempts}` : ""}`;
}

function Counted({ row, name }: { row: UsageRequestRow; name: "input" | "output" }) {
  // Without a contacted provider there is nothing to count.
  if (row.cost.state === null) return <>none</>;
  const isPartial = row[name] !== null && row.unknownAttempts > 0;
  return <>{tokens(row[name])}{isPartial && <span className="text-body-sm text-ink-subtle">{`, ${row.unknownAttempts} attempts not fully known`}</span>}</>;
}

/** The sum of the known counts, and how many attempts it does not cover. */
function Sum<Name extends keyof UsageTotals["tokens"]>({ total, name }: { total: { attempts: number; tokens: Pick<UsageTotals["tokens"], Name> }; name: Name }) {
  const { known, unknownAttempts } = total.tokens[name];
  if (total.attempts > 0 && unknownAttempts === total.attempts) return <>unknown</>;
  return <>{tokens(known)}{unknownAttempts > 0 && <span className="text-body-sm text-ink-subtle">{`, unknown for ${unknownAttempts} of ${total.attempts}`}</span>}</>;
}

function Overview({ report: { totals, outcomes, buckets, bucketMs, from, to, scope } }: { report: UsageReport }) {
  const { cost: { attempts: states } } = totals;
  const figures: [string, ReactNode][] = [
    ["Requests", totals.requests],
    ["Attempts at providers", totals.attempts],
    ["Input tokens, total", <Sum key="i" total={totals} name="input" />],
    ["Not cached", <Sum key="u" total={totals} name="uncachedInput" />],
    ["Cache reads", <Sum key="r" total={totals} name="cacheRead" />],
    ["Cache writes", <Sum key="w" total={totals} name="cacheWrite" />],
    ["Output tokens", <Sum key="o" total={totals} name="output" />],
    ["Reasoning, part of output", <Sum key="t" total={totals} name="reasoning" />],
    ["Known cost", costOf(totals)],
  ];
  return (
    <Card title="Overview">
      {scope === "matching" && <p className="mb-200 text-body-sm text-ink-subtle">Requests are counted if at least one of their attempts matches the filter. Attempts, tokens and costs are those of the matching attempts only. The outcomes are those of the whole requests.</p>}
      <dl data-testid="totals" className="grid grid-cols-1 gap-150 xs:grid-cols-2 md:grid-cols-3">
        {figures.map(([label, value]) => (
          <div key={label} className="rounded-md border border-line bg-surface-sunken p-150">
            <dt className="mb-050 text-body-sm text-ink-subtle">{label}</dt>
            <dd className="break-all text-metric-sm font-bold text-ink tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-200 text-body-sm text-ink-subtle">
        {REQUEST_OUTCOMES.filter((outcome) => outcomes[outcome]).map((outcome) => `${outcome}: ${outcomes[outcome]}`).join(", ")}
      </p>
      {states.partial + states.unknown + states.assumed > 0 && (
        <p className="mt-100 text-body-sm text-ink-subtle">
          {`Cost of the ${totals.attempts} attempts: ${states.complete} complete, ${states.assumed} with unreported cache use counted as none, ${states.partial} known in part, ${states.unknown} unknown. `}
          Unknown counts and prices are never treated as zero.
        </p>
      )}
      <Series buckets={buckets} bucketMs={bucketMs} from={from} to={to} />
    </Card>
  );
}

function Series({ buckets, bucketMs, from, to }: Pick<UsageReport, "buckets" | "bucketMs" | "from" | "to">) {
  const first = Math.floor(from / bucketMs);
  const last = Math.floor((to - 1) / bucketMs);
  const count = Math.max(1, last - first + 1);
  const highest = Math.max(1, ...buckets.map(({ requests }) => requests));
  const mid = Math.ceil(highest / 2);
  const label = ({ from: at }: UsageBucket) => (bucketMs === HOUR ? time(at) : `${new Date(at).toISOString().slice(0, 10)} UTC`);
  const edgeLabel = (bucketIndex: number) => {
    const at = bucketIndex * bucketMs;
    return bucketMs === HOUR ? new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : new Date(at).toISOString().slice(0, 10);
  };
  return (
    <figure className="mt-300 rounded-md border border-line bg-surface-sunken p-200">
      <div className="mb-150 flex flex-wrap items-center justify-between gap-100">
        <figcaption className="text-body-md font-medium text-ink">{`Requests per ${bucketMs === HOUR ? "hour" : "day"}, at most ${highest}.`}</figcaption>
        <div className="flex flex-wrap items-center gap-150 text-body-sm text-ink-subtle">
          <span className="inline-flex items-center gap-075"><span aria-hidden="true" className="size-100 rounded-xs bg-chart-primary" />All requests</span>
          <span className="inline-flex items-center gap-075"><span aria-hidden="true" className="size-100 rounded-xs bg-chart-problem" />Not completed</span>
        </div>
      </div>
      <div className="flex items-stretch gap-150">
        <div aria-hidden="true" className="flex h-chart shrink-0 flex-col justify-between text-right text-body-sm text-ink-subtle tabular-nums">
          <span>{highest}</span>
          <span>{mid}</span>
          <span>0</span>
        </div>
        <div className="min-w-0 flex-1">
          {/* Attributes instead of styles, which the content security policy refuses. */}
          <svg viewBox={`0 0 ${count * 12} 100`} preserveAspectRatio="none" className="h-chart w-full border-b border-line-input" role="img" aria-label="Requests over time. The table below has the same data.">
            <line x1={0} y1={2} x2={count * 12} y2={2} strokeDasharray="3 3" className="stroke-chart-grid" strokeWidth={0.75} />
            <line x1={0} y1={50} x2={count * 12} y2={50} strokeDasharray="3 3" className="stroke-chart-grid" strokeWidth={0.75} />
            {buckets.map((bucket) => {
              const x = (Math.round(bucket.from / bucketMs) - first) * 12 + 2;
              const [all, problems] = [(bucket.requests / highest) * 96, (bucket.problems / highest) * 96];
              return (
                <g key={bucket.from}>
                  <rect x={x} y={100 - all} width={8} height={all} rx={2} className="fill-chart-primary" />
                  <rect x={x} y={100 - problems} width={8} height={problems} rx={2} className="fill-chart-problem" />
                </g>
              );
            })}
          </svg>
          <div aria-hidden="true" className="mt-075 flex justify-between text-body-sm text-ink-subtle tabular-nums">
            <span>{edgeLabel(first)}</span>
            <span>{edgeLabel(last)}</span>
          </div>
        </div>
      </div>
      <details className="mt-150">
        <summary className="cursor-pointer font-medium text-ink">Values</summary>
        <div className="mt-100">
          <DataTable headings={["From", "Requests", "Not completed", "Known input", "Known output", "Known cost"]}>
            {buckets.map((bucket) => (
              <tr key={bucket.from} className={TABLE_ROW}>
                {[label(bucket), bucket.requests, bucket.problems, <Sum key="i" total={bucket} name="input" />, <Sum key="o" total={bucket} name="output" />, costOf(bucket)].map((value, index) => <td key={index} className={`${TABLE_CELL} tabular-nums`}>{value}</td>)}
              </tr>
            ))}
          </DataTable>
        </div>
      </details>
    </figure>
  );
}

/** An ordinary form: the filters are in the address, so a view can be reloaded and shared. */
function UsageFilters({ query, range }: { query: Query; range: string }) {
  const [keys, setKeys] = useState<{ id: string; name: string }[]>([]);
  const [providers, setProviders] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    // Without the lists, the filters in the address still work.
    request<{ keys: ApiKey[] }>("GET", "keys").then((result) => setKeys(result.keys), () => undefined);
    request<{ providers: Provider[] }>("GET", "providers").then((result) => setProviders(result.providers), () => undefined);
  }, []);
  const choice = (label: string, name: "key" | "provider", options: { id: string; name: string }[]) => {
    const value = query[name] ?? "";
    const known = value === "" || options.some(({ id }) => id === value);
    return (
      // Remounted when the list arrives, so that the selected entry is found.
      <Select key={`${name} ${options.length}`} label={label} name={name} defaultValue={value}>
        <option value="">All</option>
        {!known && <option value={value}>{`no longer listed (${value.slice(0, 8)})`}</option>}
        {options.map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}
      </Select>
    );
  };
  return (
    <Card title="Filter">
      <form method="get" action="./usage" className="grid grid-cols-1 gap-150 xs:grid-cols-2 md:grid-cols-3">
        <Select label="Period" name="range" defaultValue={range}>
          {Object.entries(RANGES).map(([value, [label]]) => <option key={value} value={value}>{label}</option>)}
        </Select>
        {choice("API key", "key", keys)}
        {choice("Provider", "provider", providers)}
        <Field label="Public name" name="alias" defaultValue={query.alias} maxLength={128} autoComplete="off" />
        <Field label="Model at the provider" name="model" defaultValue={query.model} maxLength={256} autoComplete="off" />
        <Select label="Outcome" name="outcome" defaultValue={query.outcome ?? ""}>
          <option value="">All</option>
          {REQUEST_OUTCOMES.map((outcome) => <option key={outcome} value={outcome}>{outcome}</option>)}
        </Select>
        <div className="col-span-full flex flex-wrap items-center gap-200">
          <Button type="submit">Apply</Button>
          <a className={LINK} href="./usage">Reset</a>
        </div>
      </form>
    </Card>
  );
}
