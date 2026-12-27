"use client";

import { CircleDollarSign, Plus } from "lucide-react";
import { useEffect, useState } from "react";
import { PRICE_LIMITS, RATE_LABELS, RATE_NAMES, type PriceTemplate, type PriceVersion } from "../shared/pricing-types.ts";
import type { Provider } from "../shared/provider-types.ts";
import { Dialog } from "./dialog.tsx";
import { Button, Card, DataTable, EmptyState, ErrorText, Field, SectionHeader, SectionTitle, Select, TABLE_CELL, TABLE_ROW } from "./ui.tsx";
import { LINK, time } from "./usage-format.ts";
import { formValue, request, useAction } from "./use-request.ts";

const rate = (value: string | null) => (value === null ? "unknown" : `$${value}`);

export function PricingPanel({ selected, provider, model }: { selected: string | null; provider: string; model: string }) {
  return selected === null ? <PriceList provider={provider} model={model} /> : <PriceEditor id={selected} />;
}

function PriceList({ provider, model }: { provider: string; model: string }) {
  const [providers, setProviders] = useState<Provider[]>([]);
  const [prices, setPrices] = useState<PriceTemplate[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    const search = new URLSearchParams({ ...(provider ? { provider } : {}), ...(model ? { model } : {}) }).toString();
    Promise.all([request<{ providers: Provider[] }>("GET", "providers"), request<{ prices: PriceTemplate[] }>("GET", `pricing?${search}`)]).then(
      ([known, found]) => {
        // The use of an account counts against a plan and has no price.
        setProviders(known.providers.filter(({ account }) => account === null));
        setPrices(found.prices);
      },
      (cause: Error) => setLoadError(cause.message),
    );
  }, []);

  const options = providers.map(({ id, name }) => <option key={id} value={id}>{name}</option>);
  return (
    <>
      <ErrorText>{loadError}</ErrorText>
      <SectionHeader id="prices" title="Prices">
        <Button onClick={() => setCreating(true)}>
          <Plus aria-hidden="true" className="size-200 shrink-0" />
          Add price
        </Button>
      </SectionHeader>
      <Card title="Configured rates">
        <form method="get" action="./pricing" className="mb-200 grid grid-cols-1 gap-150 sm:flex sm:flex-wrap sm:items-end">
          <div className="min-w-0 sm:flex-1">
            <Select key={providers.length} label="Show provider" name="provider" defaultValue={provider}><option value="">All</option>{options}</Select>
          </div>
          <div className="min-w-0 sm:flex-1">
            <Field label="Model name contains" name="model" defaultValue={model} maxLength={256} autoComplete="off" />
          </div>
          <div>
            <Button type="submit" quiet>Filter</Button>
          </div>
        </form>
        {prices?.length === 0 && (
          <EmptyState
            icon={<CircleDollarSign aria-hidden="true" className="size-250" />}
            title={provider || model ? "No price matches." : "No prices yet."}
            description={provider || model ? "Try clearing the filter." : "Costs are shown as unknown until you add some."}
            action={!(provider || model) ? <Button onClick={() => setCreating(true)}><Plus aria-hidden="true" className="size-200 shrink-0" />Add price</Button> : undefined}
          />
        )}
        {prices !== null && prices.length > 0 && (
          <DataTable headings={["Provider", "Model", "Version", ...RATE_NAMES.map((name) => RATE_LABELS[name])]}>
            {prices.map((price) => (
              <tr key={price.id} className={TABLE_ROW}>
                <td className={`${TABLE_CELL} whitespace-nowrap text-ink-subtle`}>{price.provider}</td>
                <td className={`${TABLE_CELL} font-medium whitespace-nowrap`}><a className={LINK} href={`./pricing?id=${price.id}`}>{price.model}</a></td>
                <td className={`${TABLE_CELL} tabular-nums`}>{price.current.version}</td>
                {RATE_NAMES.map((name) => <td key={name} className={`${TABLE_CELL} whitespace-nowrap tabular-nums`}>{rate(price.current.rates[name])}</td>)}
              </tr>
            ))}
          </DataTable>
        )}
        {prices?.length === PRICE_LIMITS.templates && <p className="mt-150 text-body-sm text-ink-subtle">The limit of {PRICE_LIMITS.templates} prices is reached.</p>}
      </Card>
      <section className="mb-300 rounded-lg border border-line bg-surface p-200 shadow-raised md:p-300">
        <details>
          <summary className="cursor-pointer text-heading-sm font-semibold text-ink">How prices are used</summary>
          <ul className="mt-150 list-disc space-y-100 pl-300 text-body-md text-ink-subtle">
            <li>A price belongs to a provider and to the model name that this provider bills. Names of Combos and public names have no price.</li>
            <li>The model name in the provider&apos;s answer is looked up first, then the configured one. Both must match exactly. There is no other fallback.</li>
            <li>All rates are US dollars per million tokens. A rate that is left empty is unknown, and so is the cost of tokens that need it. Enter 0 for tokens that are free.</li>
            <li>Each change is a new version. A request keeps the version that was in force when its attempt ended, so earlier costs never change.</li>
            <li>One rate per kind of token. Tiers by context size, region, service level or batch, and prices of tools are not supported yet.</li>
          </ul>
        </details>
      </section>
      {creating && <AddPriceDialog providers={providers} onCancel={() => setCreating(false)} />}
    </>
  );
}

function AddPriceDialog({ providers, onCancel }: { providers: Provider[]; onCancel(): void }) {
  const { busy, error, run } = useAction();
  const [chosen, setChosen] = useState("");
  const options = providers.map(({ id, name }) => <option key={id} value={id}>{name}</option>);
  return (
    <Dialog title="Add a price" onCancel={onCancel} isLocked={busy}>
      <form
        method="post"
        className="space-y-200"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const input = { providerId: formValue(form, "providerId"), model: formValue(form, "model").trim(), ...readRates(form) };
          void run(async () => {
            const { price } = await request<{ price: PriceTemplate }>("POST", "pricing", input);
            window.location.assign(`./pricing?id=${price.id}`);
          });
        }}
      >
        <div className="grid grid-cols-1 gap-200 xs:grid-cols-2">
          <Select label="Provider" name="providerId" required value={chosen} onChange={(event) => setChosen(event.target.value)}>
            <option value="">Choose a provider</option>
            {options}
          </Select>
          <Field label="Model name at the provider" name="model" list="models" maxLength={256} autoComplete="off" required />
          <datalist id="models">{providers.find(({ id }) => id === chosen)?.models.map(({ upstreamModel }) => <option key={upstreamModel} value={upstreamModel} />)}</datalist>
        </div>
        <RateFields version={null} />
        <ErrorText>{error}</ErrorText>
        <div className="flex flex-wrap gap-100">
          <Button type="submit" disabled={busy}>Add price</Button>
          <Button quiet disabled={busy} onClick={onCancel}>Cancel</Button>
        </div>
      </form>
    </Dialog>
  );
}

function PriceEditor({ id }: { id: string }) {
  const { busy, error, run } = useAction();
  const [data, setData] = useState<{ price: PriceTemplate; versions: PriceVersion[] } | null>(null);
  const load = async () => setData(await request("GET", `pricing/${encodeURIComponent(id)}`));
  useEffect(() => {
    void run(load);
  }, []);
  return (
    <>
      <p className="mb-200"><a className={LINK} href="./pricing">All prices</a></p>
      <ErrorText>{error}</ErrorText>
      {data && (
        <>
          <SectionTitle>{`${data.price.model} (${data.price.provider})`}</SectionTitle>
          <Card title="Rates">
            <form
              // Remounted for a new version, so that the fields show what is stored.
              key={data.price.current.version}
              method="post"
              className="space-y-200"
              onSubmit={(event) => {
                event.preventDefault();
                const input = { ...readRates(event.currentTarget), basedOn: data.price.current.version };
                void run(async () => {
                  await request("PUT", `pricing/${data.price.id}`, input);
                  await load();
                });
              }}
            >
              <RateFields version={data.price.current} />
              <p className="text-body-sm text-ink-subtle">Saving creates a new version for attempts that end from now on. Costs that are recorded already stay as they are.</p>
              <Button type="submit" disabled={busy}>Save as a new version</Button>
            </form>
          </Card>
          <Card title="Versions">
            <DataTable headings={["Version", "In force from", ...RATE_NAMES.map((name) => RATE_LABELS[name]), "Unreported cache use"]} testId="versions">
              {data.versions.map((version) => (
                <tr key={version.id} className={TABLE_ROW}>
                  <td className={`${TABLE_CELL} tabular-nums`}>{version.version}</td>
                  <td className={`${TABLE_CELL} whitespace-nowrap tabular-nums`}>{time(version.createdAt)}</td>
                  {RATE_NAMES.map((name) => <td key={name} className={`${TABLE_CELL} whitespace-nowrap tabular-nums`}>{rate(version.rates[name])}</td>)}
                  <td className={TABLE_CELL}>{version.assumeUncached ? "counts as none" : "unknown"}</td>
                </tr>
              ))}
            </DataTable>
          </Card>
        </>
      )}
    </>
  );
}

function RateFields({ version }: { version: PriceVersion | null }) {
  return (
    <fieldset className="max-w-form-lg">
      <legend className="mb-100 font-medium text-ink">US dollars per million tokens. Leave a field empty if you do not know the rate.</legend>
      <div className="grid grid-cols-1 gap-200 xs:grid-cols-2">
        {RATE_NAMES.map((name) => <Field key={name} label={RATE_LABELS[name]} name={name} defaultValue={version?.rates[name] ?? ""} inputMode="decimal" placeholder="unknown" autoComplete="off" />)}
      </div>
      <label className="mt-200 flex items-start gap-100">
        <input type="checkbox" name="assumeUncached" defaultChecked={version?.assumeUncached ?? false} className="mt-050" />
        <span className="text-body-sm text-ink-subtle">If this provider does not report cache use, count all input as not cached. Such costs are marked. Otherwise the cost of this input is unknown.</span>
      </label>
    </fieldset>
  );
}

function readRates(form: HTMLFormElement) {
  return { rates: Object.fromEntries(RATE_NAMES.map((name) => [name, formValue(form, name).trim() || null])), assumeUncached: formValue(form, "assumeUncached") === "on" };
}
