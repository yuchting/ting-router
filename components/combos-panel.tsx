"use client";

import { useEffect, useState } from "react";
import { COMBO_LIMITS, type CandidateState, type Combo, type ModifierProfile, type SelectableModel } from "../shared/combo-types.ts";
import { Button, Card, ErrorText, Field, Select } from "./ui.tsx";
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
      {selected !== null && <p className="mb-4"><a className="text-teal-800 underline" href="./combos">All Combos</a></p>}
      {data !== null && selected !== null && !current && <p>This Combo does not exist.</p>}
      {data !== null && current && (
        <>
          <h2 className="mb-4 text-xl font-semibold">{current.alias}</h2>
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
      <p className="mb-4">
        Clients use a Combo like a model. Its models are tried from top to bottom. The next one is used only for a temporary failure, or if a model is unavailable or cannot express the request, and only before the client has received anything.
      </p>
      <form
        method="post"
        className="max-w-2xl space-y-4"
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
        <fieldset className="space-y-2">
          <legend className="mb-1 font-medium">Models, in the order in which they are tried</legend>
          {order.length === 0 && <p>No models chosen yet.</p>}
          <ol className="space-y-2" data-testid="candidates">
            {order.map((id, position) => {
              const label = labelOf(id, position);
              return (
                <li key={id} className="flex flex-wrap items-center gap-2 rounded border border-slate-300 p-2">
                  <span className="w-6 text-right">{position + 1}.</span>
                  <code className="break-all">{label}</code>
                  <span className="flex-1 text-sm">{known.has(id) && `${known.get(id)!.provider}, `}{STATES[stateOf(id)]}</span>
                  <Button quiet disabled={position === 0} aria-label={`Move ${label} up`} onClick={() => move(position, position - 1)}>Up</Button>
                  <Button quiet disabled={position === order.length - 1} aria-label={`Move ${label} down`} onClick={() => move(position, position + 1)}>Down</Button>
                  <Button quiet aria-label={`Remove ${label}`} onClick={() => setOrder((all) => all.filter((item) => item !== id))}>Remove</Button>
                </li>
              );
            })}
          </ol>
          {hasRemoved && <p>Models that no longer exist, or whose account is unavailable, are skipped. {reordered ? "Remove them to save the changed list." : "You can keep them while you change other settings."}</p>}
          {models.length === 0 ? (
            <p>There are no direct models yet. <a className="text-teal-800 underline" href="./providers">Select some of a provider first.</a></p>
          ) : (
            <div className="flex items-end gap-2">
              <div className="flex-1">
                <Select label="Add a model" value={next} onChange={(event) => setNext(event.target.value)}>
                  <option value="">Choose a model</option>
                  {free.map((model) => <option key={model.id} value={model.id}>{`${model.alias} (${model.provider}${model.enabled ? "" : ", disabled"})`}</option>)}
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
        <p className="text-sm">A change of the profile applies to new sessions. {combo && `${combo.sessions} sessions keep what they started with.`}</p>
        <ErrorText>{error}</ErrorText>
        <div className="flex flex-wrap gap-2">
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
        <div className="overflow-x-auto">
          <table className="w-full text-left">
            <thead>
              <tr className="border-b border-slate-300">
                {["Public name", "Models in order", "Context modifier", "Status"].map((heading) => <th key={heading} scope="col" className="py-2 pr-4">{heading}</th>)}
              </tr>
            </thead>
            <tbody>
              {combos.map((combo) => (
                <tr key={combo.id} className="border-b border-slate-200">
                  <td className="py-2 pr-4"><a className="break-all text-teal-800 underline" href={`./combos?id=${combo.id}`}>{combo.alias}</a></td>
                  <td className="py-2 pr-4">{combo.candidates.map(({ alias, state }) => (state === "available" ? alias : `${alias ?? "removed model"} (skipped)`)).join(", ")}</td>
                  <td className="py-2 pr-4">{profileName(profiles, combo.profileId)}</td>
                  <td className="py-2 pr-4">{combo.enabled ? "enabled" : "disabled"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
