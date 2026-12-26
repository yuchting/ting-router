"use client";

import { useEffect, useState } from "react";
import { HISTORY_LIMITS, RETENTION_DAYS, type HistorySettings, type HistoryStatus, type RetentionDays } from "../shared/usage-types.ts";
import { Button, ErrorText, Notice, Select } from "./ui.tsx";
import { formValue, request, useAction } from "./use-request.ts";

interface HistoryData {
  settings: HistorySettings | null;
  status: HistoryStatus;
}

const mib = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
const amounts = ({ requests, details, events }: HistoryStatus["lost"]) => `${requests} requests, ${details} details, ${events} log entries`;

export function HistoryForm() {
  const { busy, error, run } = useAction();
  const [data, setData] = useState<HistoryData | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    void run(async () => setData(await request<HistoryData>("GET", "history")));
  }, []);
  if (!data) return <ErrorText>{error}</ErrorText>;
  const { settings, status } = data;
  return (
    <div className="space-y-200">
      {status.state !== "ok" && <Notice>{`Usage and logs are not being recorded reliably. ${status.problem ?? "The history file is not available."} Requests of clients are not affected.`}</Notice>}
      {status.pendingOff !== null && <Notice>{`Details are not being recorded any more, but the history file could not store that yet. The server keeps trying. ${status.pendingOff === "marked" ? "Details also stay off after a restart." : "If the server restarts before it succeeds, details can be on again."}`}</Notice>}
      {settings?.detailEnabled && !status.detailActive && <Notice>Details are turned on, but none are recorded until the storage works again.</Notice>}
      {status.stored?.pressure && <Notice>{`New details are not stored: ${status.stored.pressure === "disk" ? "the file system of the history file is almost full" : "changes could not be written back to the history file for a long time"}. Requests are still recorded as long as there is room.`}</Notice>}
      {settings && (
        <form
          key={`${settings.detailEnabled} ${settings.detailDays} ${settings.consoleDays}`}
          method="post"
          className="max-w-form-md space-y-200"
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const days = (name: string) => (formValue(form, name) === "" ? null : (Number(formValue(form, name)) as RetentionDays));
            const input: HistorySettings = { detailEnabled: formValue(form, "detailEnabled") === "on", detailDays: days("detailDays"), consoleDays: days("consoleDays") };
            const isShorter = (next: RetentionDays, now: RetentionDays) => next !== null && (now === null || next < now);
            if ((isShorter(input.detailDays, settings.detailDays) || isShorter(input.consoleDays, settings.consoleDays)) && !window.confirm("Entries that are older than the new period are deleted at once. This cannot be undone.")) return;
            setSaved(false);
            void run(async () => {
              try {
                setData(await request<HistoryData>("PUT", "history", input));
                setSaved(true);
              } catch (cause) {
                // What is in force now can differ from both the old and the wanted settings.
                await request<HistoryData>("GET", "history").then(setData, () => undefined);
                throw cause;
              }
            });
          }}
        >
          <label className="flex items-center gap-100"><input type="checkbox" name="detailEnabled" defaultChecked={settings.detailEnabled} /> Record details of each request</label>
          <p>
            Details contain shortened <strong>texts of prompts, tool calls and answers</strong>. Well-known forms of keys, tokens, cookies and session IDs are removed, as are binary data and the content of streams. Nothing can recognize every secret or private text, so turn this on only while you need it. Everyone with the admin password, and with access to the data directory, can read the details.
          </p>
          <p>Turning it off stops the recording at once, also for running requests. Details that are stored already stay until their time is over.</p>
          <Retention label="Keep details for" name="detailDays" value={settings.detailDays} />
          <Retention label="Keep the console log for" name="consoleDays" value={settings.consoleDays} />
          <p className="text-body-sm text-ink-subtle">
            {`Without a limit in time, entries still have a limit in size: ${mib(HISTORY_LIMITS.detailBytes)} of details, ${HISTORY_LIMITS.events.toLocaleString()} log entries and ${HISTORY_LIMITS.requests.toLocaleString()} requests. Beyond it, the oldest are deleted.`}
          </p>
          <ErrorText>{error}</ErrorText>
          <p role="status">{saved && "Saved."}</p>
          <Button type="submit" disabled={busy}>Save log settings</Button>
        </form>
      )}
      <dl data-testid="history-status" className="grid grid-cols-1 gap-x-200 gap-y-100 border-t border-line-subtle pt-200 text-body-sm sm:grid-cols-facts">
        <dt className="font-medium text-ink-subtle">Stored now</dt>
        <dd className="text-ink">{status.stored ? `${amounts(status.stored)}; ${mib(status.stored.detailBytes)} of details, ${mib(status.stored.fileBytes)} in the main file, ${mib(status.stored.walBytes)} waiting to be written back to it` : "unknown"}</dd>
        <dt className="font-medium text-ink-subtle">{`Since ${new Date(status.since).toLocaleString()}`}</dt>
        <dd className="text-ink">{`Not recorded because of storage problems: ${amounts(status.lost)}`}</dd>
        <dt className="hidden sm:block" />
        <dd className="text-ink">{`Deleted because of age or limits: ${amounts(status.purged)}`}</dd>
        <dt className="hidden sm:block" />
        <dd className="text-ink">{`Shortened details: ${status.shortened}. Refused requests that were only counted: ${status.suppressed}.`}</dd>
      </dl>
    </div>
  );
}

function Retention({ label, name, value }: { label: string; name: string; value: RetentionDays }) {
  return (
    <Select label={label} name={name} defaultValue={value ?? ""}>
      {RETENTION_DAYS.map((days) => <option key={days ?? "none"} value={days ?? ""}>{days === null ? "No limit in time" : `${days} days`}</option>)}
    </Select>
  );
}
