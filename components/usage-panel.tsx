"use client";

import { useEffect, useState, type ReactNode } from "react";
import type { ApiKey } from "../shared/api-types.ts";
import type { Provider } from "../shared/provider-types.ts";
import { REQUEST_OUTCOMES, USAGE_GROUPS, type CostState, type UsageBucket, type UsageGroup, type UsageReport, type UsageRequestRow, type UsageScope, type UsageTotals } from "../shared/usage-types.ts";
import { Button, Card, DataTable, ErrorText, Field, Select } from "./ui.tsx";
import { cost, duration, LINK, time, tokens } from "./usage-format.ts";
import { request, useAction } from "./use-request.ts";

const HOUR = 60 * 60 * 1000;
const RANGES: Record<string, [label: string, ms: number]> = {
  "1h": ["Last hour", HOUR], "24h": ["Last 24 hours", 24 * HOUR], "7d": ["Last 7 days", 7 * 24 * HOUR], "30d": ["Last 30 days", 30 * 24 * HOUR], "366d": ["Last 366 days", 366 * 24 * HOUR],
};
const FILTERS = ["key", "alias", "provider", "model", "outcome"] as const;
const GROUP_LABELS: Record<UsageGroup, string> = { model: "By model at the provider", provider: "By provider", key: "By API key" };

type Query = Record<string, string>;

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
      {!report && busy && <p role="status">Loading</p>}
      {report && (
        <>
          <Overview report={report} />
          {USAGE_GROUPS.map((group) => (
            <Card key={group} title={GROUP_LABELS[group]}>
              {report.groups[group].rows.length === 0 && <p>Nothing in this period.</p>}
              {report.groups[group].rows.length > 0 && (
                <DataTable headings={["Name", "Requests", "Attempts", "Input tokens", "Output tokens", "Known cost"]}>
                  {report.groups[group].rows.map((row) => (
                    <tr key={row.id ?? ""} className="border-b border-slate-200">
                      <td className="py-2 pr-4">{row.id === null ? "none" : <a className={LINK} href={filtered(group, row.id)}>{row.label ?? row.id}</a>}</td>
                      <td className="py-2 pr-4">{row.requests}</td>
                      <td className="py-2 pr-4">{row.attempts}</td>
                      <td className="py-2 pr-4"><Sum total={row} name="input" /></td>
                      <td className="py-2 pr-4"><Sum total={row} name="output" /></td>
                      <td className="py-2 pr-4">{costOf(row)}</td>
                    </tr>
                  ))}
                </DataTable>
              )}
              {report.groups[group].more && <p className="mt-2">Only the 100 entries with the most attempts are shown.</p>}
            </Card>
          ))}
        </>
      )}
      <Card title="Requests">
        {report && rows.length === 0 && <p>No requests in this period.</p>}
        {isPart && rows.length > 0 && <p className="mb-2 text-sm">Tokens and costs cover only the attempts that match the filter, as in the overview. Open a request to see all of its attempts.</p>}
        {rows.length > 0 && (
          <DataTable headings={["Time", "Name", "Last provider", "Outcome", ...(isPart ? ["Matching attempts", "Matching input", "Matching output", "Matching cost"] : ["Attempts", "Input", "Output", "Cost"]), "Duration"]}>
            {rows.map((row) => (
              <tr key={row.traceId} className="border-b border-slate-200">
                <td className="py-2 pr-4"><a className="text-teal-800 underline" href={`./usage?request=${row.traceId}`}>{time(row.at)}</a></td>
                <td className="py-2 pr-4 break-all">{row.route?.alias ?? "none"}</td>
                <td className="py-2 pr-4 break-all">{row.provider === null ? "none" : `${row.model ?? "unknown model"} (${row.provider})`}</td>
                <td className="py-2 pr-4">{row.outcome}{row.code && ` (${row.code})`}</td>
                <td className="py-2 pr-4">{isPart ? `${row.matching} of ${row.attempts}` : row.attempts}</td>
                <td className="py-2 pr-4"><Counted row={row} name="input" /></td>
                <td className="py-2 pr-4"><Counted row={row} name="output" /></td>
                <td className="py-2 pr-4">{cost(row.cost)}</td>
                <td className="py-2 pr-4">{duration(row.durationMs)}</td>
              </tr>
            ))}
          </DataTable>
        )}
        {next && <div className="mt-4"><Button quiet disabled={busy} onClick={() => void run(() => load(filter, next))}>Load older requests</Button></div>}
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
  return <>{tokens(row[name])}{isPartial && <span className="text-sm">{`, ${row.unknownAttempts} attempts not fully known`}</span>}</>;
}

/** The sum of the known counts, and how many attempts it does not cover. */
function Sum<Name extends keyof UsageTotals["tokens"]>({ total, name }: { total: { attempts: number; tokens: Pick<UsageTotals["tokens"], Name> }; name: Name }) {
  const { known, unknownAttempts } = total.tokens[name];
  if (total.attempts > 0 && unknownAttempts === total.attempts) return <>unknown</>;
  return <>{tokens(known)}{unknownAttempts > 0 && <span className="text-sm">{`, unknown for ${unknownAttempts} of ${total.attempts}`}</span>}</>;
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
      {scope === "matching" && <p className="mb-4 text-sm">Requests are counted if at least one of their attempts matches the filter. Attempts, tokens and costs are those of the matching attempts only. The outcomes are those of the whole requests.</p>}
      <dl data-testid="totals" className="grid grid-cols-3 gap-4">
        {figures.map(([label, value]) => <div key={label}><dt className="text-sm">{label}</dt><dd className="font-semibold break-all">{value}</dd></div>)}
      </dl>
      <p className="mt-4">
        {REQUEST_OUTCOMES.filter((outcome) => outcomes[outcome]).map((outcome) => `${outcome}: ${outcomes[outcome]}`).join(", ")}
      </p>
      {states.partial + states.unknown + states.assumed > 0 && (
        <p className="mt-2 text-sm">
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
  const count = Math.floor((to - 1) / bucketMs) - first + 1;
  const highest = Math.max(1, ...buckets.map(({ requests }) => requests));
  const label = ({ from: at }: UsageBucket) => (bucketMs === HOUR ? time(at) : `${new Date(at).toISOString().slice(0, 10)} UTC`);
  return (
    <figure className="mt-6">
      <figcaption className="mb-2 font-medium">{`Requests per ${bucketMs === HOUR ? "hour" : "day"}, at most ${highest}. The dark part did not complete.`}</figcaption>
      {/* Attributes instead of styles, which the content security policy refuses. */}
      <svg viewBox={`0 0 ${count * 10} 100`} preserveAspectRatio="none" className="h-32 w-full border-b border-slate-500" role="img" aria-label="Requests over time. The table below has the same data.">
        {buckets.map((bucket) => {
          const x = (Math.round(bucket.from / bucketMs) - first) * 10 + 1;
          const [all, problems] = [(bucket.requests / highest) * 96, (bucket.problems / highest) * 96];
          return (
            <g key={bucket.from}>
              <rect x={x} y={100 - all} width={8} height={all} className="fill-teal-500" />
              <rect x={x} y={100 - problems} width={8} height={problems} className="fill-slate-800" />
            </g>
          );
        })}
      </svg>
      <details className="mt-2">
        <summary>Values</summary>
        <DataTable headings={["From", "Requests", "Not completed", "Known input", "Known output", "Known cost"]}>
          {buckets.map((bucket) => (
            <tr key={bucket.from} className="border-b border-slate-200">
              {[label(bucket), bucket.requests, bucket.problems, <Sum key="i" total={bucket} name="input" />, <Sum key="o" total={bucket} name="output" />, costOf(bucket)].map((value, index) => <td key={index} className="py-1 pr-4">{value}</td>)}
            </tr>
          ))}
        </DataTable>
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
      <form method="get" action="./usage" className="grid grid-cols-3 gap-4">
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
        <div className="col-span-3 flex items-center gap-4">
          <Button type="submit">Apply</Button>
          <a className="text-teal-800 underline" href="./usage">Reset</a>
        </div>
      </form>
    </Card>
  );
}
