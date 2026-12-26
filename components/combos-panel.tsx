"use client";

import { useEffect, useState } from "react";
import { COMBO_LIMITS, type CandidateState, type Combo, type ModifierProfile, type SelectableModel } from "../shared/combo-types.ts";
import { usePanelLoading } from "./page-sections.tsx";
import { Button, Card, DataTable, ErrorText, Field, LINK, SectionTitle, Select, TABLE_CELL, TABLE_ROW } from "./ui.tsx";
import { formValue, request, useAction } from "./use-request.ts";

interface ComboData {
  combos: Combo[];
  models: SelectableModel[];
  profiles: ModifierProfile[];
}

const STATES: Record<CandidateState, string> = { available: "available", provider_disabled: "provider disabled, skipped", account_unavailable: "account unavailable in this release, skipped", removed: "removed, skipped" };

export function CombosPanel({ selected }: { selected: string | null }) {
  const [data, setData] = useState<ComboData | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  useEffect(() => {
    request<ComboData>("GET", "combos").then(setData, (cause: Error) => setLoadError(cause.message));
  }, []);

  usePanelLoading(data !== null || loadError !== null);

  const current = data?.combos.find((combo) => combo.id === selected);
  return (
    <>
      <ErrorText>{loadError}</ErrorText>
      {data !== null && selected === null && (
        <>
          <ComboForm data={data} combo={null} onSaved={(combo) => window.location.assign(`./combos?id=${combo.id}`)} />
          <ComboList combos={data.combos} profiles={data.profiles} />
        </>
      )}
      {selected !== null && <p className="mb-200"><a className={LINK} href="./combos">All Combos</a></p>}
      {data !== null && selected !== null && !current && <p>This Combo does not exist.</p>}
      {data !== null && current && (
        <>
          <SectionTitle>{current.alias}</SectionTitle>
          <ComboForm
            key={current.updatedAt}
            data={data}
            combo={current}
            onSaved={(combo) => setData({ ...data, combos: data.combos.map((item) => (item.id === combo.id ? combo : item)) })}
          />
        </>
      )}
    </>
  );
}

/** Where a model comes from. Two accounts of one vendor can offer the same models, so the account is always named. */
function sourceOf({ provider, account }: SelectableModel): string {
  if (account === null) return provider;
  return account === provider ? `account ${account}` : `${provider}, account ${account}`;
}

function profileName(profiles: ModifierProfile[], id: string | null): string {
  const profile = profiles.find((item) => item.id === id);
  if (!profile) return "none";
  return profile.status === "active" ? profile.name : `${profile.name} (${profile.status}, no effect on new sessions)`;
}

function ComboForm({ data, combo, onSaved }: { data: ComboData; combo: Combo | null; onSaved(combo: Combo): void }) {
  const { busy, error, run } = useAction();
  const [order, setOrder] = useState<string[]>(() => combo?.candidates.map(({ modelId }) => modelId) ?? []);
  const [next, setNext] = useState("");
  const { models, profiles } = data;
  const known = new Map(models.map((model) => [model.id, model]));
  const stored = new Map(combo?.candidates.map((candidate) => [candidate.modelId, candidate]));
  const free = models.filter((model) => !order.includes(model.id));
  const hasRemoved = order.some((id) => !known.has(id));
  const reordered = order.join() !== combo?.candidates.map(({ modelId }) => modelId).join();
  const labelOf = (id: string, position: number) => known.get(id)?.alias ?? stored.get(id)?.alias ?? `removed model ${position + 1}`;
  const stateOf = (id: string): CandidateState => (!known.has(id) ? (stored.get(id)?.state === "account_unavailable" ? "account_unavailable" : "removed") : known.get(id)!.enabled ? "available" : "provider_disabled");
  const move = (from: number, to: number) =>
    setOrder((all) => {
      const changed = [...all];
      changed.splice(to, 0, ...changed.splice(from, 1));
      return changed;
    });
  const patch = (input: object) => run(async () => onSaved((await request<{ combo: Combo }>("PATCH", `combos/${combo!.id}`, input)).combo));

  return (
    <Card title={combo ? "Settings" : "Create a Combo"}>
      <p className="mb-200">
        Clients use a Combo like a model. Its models are tried from top to bottom. The next one is used only for a temporary failure, or if a model is unavailable or cannot express the request, and only before the client has received anything.
      </p>
      <form
        method="post"
        className="max-w-form-lg space-y-200"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const input = { alias: formValue(form, "alias").trim(), profileId: formValue(form, "profileId") || null };
          // An unchanged list is not sent: it can contain removed models, which the server accepts in no new list.
          if (combo) void patch(reordered ? { ...input, candidates: order } : input);
          else void run(async () => onSaved((await request<{ combo: Combo }>("POST", "combos", { ...input, candidates: order })).combo));
        }}
      >
        <Field label="Public name" name="alias" defaultValue={combo?.alias} maxLength={128} autoComplete="off" required />
        <fieldset className="space-y-100">
          <legend className="mb-050 font-medium text-ink">Models, in the order in which they are tried</legend>
          {order.length === 0 && <p className="text-body-sm text-ink-subtle">No models chosen yet.</p>}
          <ol className="space-y-100" data-testid="candidates">
            {order.map((id, position) => {
              const label = labelOf(id, position);
              return (
                <li key={id} className="flex flex-wrap items-center gap-100 rounded-md border border-line bg-surface-sunken p-100">
                  <span className="w-rank text-right text-body-sm font-medium text-ink-subtle tabular-nums">{position + 1}.</span>
                  <code className="break-all">{label}</code>
                  <span className="min-w-0 flex-1 text-body-sm text-ink-subtle">{known.has(id) && `${sourceOf(known.get(id)!)}, `}{STATES[stateOf(id)]}</span>
                  <div className="flex flex-wrap gap-100">
                    <Button quiet size="sm" disabled={position === 0} aria-label={`Move ${label} up`} onClick={() => move(position, position - 1)}>Up</Button>
                    <Button quiet size="sm" disabled={position === order.length - 1} aria-label={`Move ${label} down`} onClick={() => move(position, position + 1)}>Down</Button>
                    <Button quiet size="sm" aria-label={`Remove ${label}`} onClick={() => setOrder((all) => all.filter((item) => item !== id))}>Remove</Button>
                  </div>
                </li>
              );
            })}
          </ol>
          {hasRemoved && <p className="text-body-sm text-ink-subtle">Models that no longer exist, or whose account is unavailable, are skipped. {reordered ? "Remove them to save the changed list." : "You can keep them while you change other settings."}</p>}
          {models.length === 0 ? (
            <p>There are no direct models yet. <a className={LINK} href="./providers">Select some of a provider, or refresh those of an account, first.</a></p>
          ) : (
            <div className="flex flex-wrap items-end gap-100">
              <div className="min-w-0 flex-1">
                <Select label="Add a model" value={next} onChange={(event) => setNext(event.target.value)}>
                  <option value="">Choose a model</option>
                  {free.map((model) => <option key={model.id} value={model.id}>{`${model.alias} (${sourceOf(model)}${model.enabled ? "" : ", disabled"})`}</option>)}
                </Select>
              </div>
              <Button
                quiet
                disabled={next === "" || order.length >= COMBO_LIMITS.candidates}
                onClick={() => {
                  setOrder((all) => [...all, next]);
                  setNext("");
                }}
              >
                Add to the end
              </Button>
            </div>
          )}
        </fieldset>
        <Select label="Context modifier profile" name="profileId" defaultValue={combo?.profileId ?? ""}>
          <option value="">None</option>
          {profiles.filter(({ id, status }) => status !== "archived" || id === combo?.profileId).map(({ id }) => <option key={id} value={id}>{profileName(profiles, id)}</option>)}
        </Select>
        <p className="text-body-sm text-ink-subtle">A change of the profile applies to new sessions. {combo && `${combo.sessions} sessions keep what they started with.`}</p>
        <ErrorText>{error}</ErrorText>
        <div className="flex flex-wrap gap-100">
          <Button type="submit" disabled={busy || order.length === 0 || (reordered && hasRemoved)}>{combo ? "Save Combo" : "Create Combo"}</Button>
          {combo && (
            <>
              <Button quiet disabled={busy} onClick={() => void patch({ enabled: !combo.enabled })}>{combo.enabled ? "Disable Combo" : "Enable Combo"}</Button>
              <Button
                quiet
                disabled={busy}
                onClick={() => {
                  if (!window.confirm(`Delete "${combo.alias}" and its ${combo.sessions} pinned sessions? This cannot be undone. A new Combo of the same name starts without them.`)) return;
                  void run(async () => {
                    await request("DELETE", `combos/${combo.id}`);
                    window.location.assign("./combos");
                  });
                }}
              >
                Delete Combo
              </Button>
            </>
          )}
        </div>
      </form>
    </Card>
  );
}

function ComboList({ combos, profiles }: { combos: Combo[]; profiles: ModifierProfile[] }) {
  return (
    <Card title="Configured Combos">
      {combos.length === 0 && <p>No Combos yet.</p>}
      {combos.length > 0 && (
        <DataTable headings={["Public name", "Models in order", "Context modifier", "Status"]}>
          {combos.map((combo) => (
            <tr key={combo.id} className={TABLE_ROW}>
              <td className={`${TABLE_CELL} whitespace-nowrap`}><a className={LINK} href={`./combos?id=${combo.id}`}>{combo.alias}</a></td>
              <td className={TABLE_CELL}>{combo.candidates.map(({ alias, state }) => (state === "available" ? alias : `${alias ?? "removed model"} (skipped)`)).join(", ")}</td>
              <td className={TABLE_CELL}>{profileName(profiles, combo.profileId)}</td>
              <td className={TABLE_CELL}>{combo.enabled ? "enabled" : "disabled"}</td>
            </tr>
          ))}
        </DataTable>
      )}
    </Card>
  );
}
