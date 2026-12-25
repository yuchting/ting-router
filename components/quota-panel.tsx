"use client";

import { useEffect, useState } from "react";
import type { QuotaReport, QuotaState } from "../shared/account-types.ts";
import { Button, Card, DataTable, ErrorText } from "./ui.tsx";
import { LINK, time } from "./usage-format.ts";
import { request, useAction } from "./use-request.ts";

const STATES: Record<QuotaState, string> = {
  unsupported: "Unknown", never: "Not read yet", current: "Current", stale: "Old numbers", expired: "Period ended", rate_limited: "Too many readings", authentication_required: "Sign-in required", failed: "Reading failed",
};

export function QuotaPanel() {
  const { busy, error, run } = useAction();
  const [reports, setReports] = useState<QuotaReport[] | null>(null);
  const [supported, setSupported] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    void run(async () => {
      const result = await request<{ supported: boolean; reports: QuotaReport[] }>("GET", "quota");
      setSupported(result.supported);
      setReports(result.reports);
    });
    const timer = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, []);

  const refresh = (id: string) =>
    void run(async () => {
      const { report } = await request<{ report: QuotaReport }>("POST", `quota/${id}/refresh`, {});
      setNow(Date.now());
      setReports((all) => all?.map((item) => (item.account.id === id ? report : item)) ?? null);
    });

  return (
    <>
      <p className="mb-4 max-w-4xl">
        Limits that vendors report for signed-in accounts, exactly as reported. Nothing here is estimated. Requests, tokens and estimated costs that ting-router has recorded are on the <a className={LINK} href="./usage">Usage</a> page.
      </p>
      <ErrorText>{error}</ErrorText>
      {reports !== null && !supported && <Card title="Unavailable"><p>This release cannot read the quota of any vendor, so all quotas are unknown and no numbers are shown. The <a className={LINK} href="./accounts">Accounts</a> page says why. The console of the vendor shows the limits of an API key.</p></Card>}
      {reports?.length === 0 && supported && <Card title="No accounts"><p>Quotas belong to accounts. Add one on the <a className={LINK} href="./accounts">Accounts</a> page. For providers with an API key, use the console of the vendor.</p></Card>}
      {reports?.map(({ account, state, message, items, readAt, nextAt, manageUrl }) => (
        <Card key={account.id} title={account.label}>
          <div data-testid="quota" aria-label={account.label} role="group">
            <p className="mb-2">{account.vendorName}{account.identity && `, ${account.identity}`}</p>
            <p role="status" className="mb-2"><span className="font-medium">{STATES[state]}.</span> {message}</p>
            {items.length > 0 && (
              <DataTable headings={["Quota", "Period", "Limit", "Used", "Remaining", "Unit", "Resets"]}>
                {items.map((item, index) => (
                  <tr key={index} className="border-b border-slate-200">
                    <td className="py-2 pr-4">{item.name}</td>
                    {[item.window, item.limit, item.used, item.remaining, item.unit].map((value, column) => <td key={column} className="py-2 pr-4">{value ?? "not reported"}</td>)}
                    <td className="py-2 pr-4">{item.resetsAt === null ? "not reported" : time(item.resetsAt)}</td>
                  </tr>
                ))}
              </DataTable>
            )}
            {readAt !== null && <p className="mt-2 text-sm">Read {time(readAt)}.</p>}
            <div className="mt-4 flex items-center gap-4">
              {!["unsupported", "authentication_required"].includes(state) && <Button quiet aria-label={`Refresh ${account.label}`} disabled={busy || (nextAt !== null && nextAt > now)} onClick={() => refresh(account.id)}>Refresh</Button>}
              {nextAt !== null && nextAt > now && <span className="text-sm">Possible again at {time(nextAt)}.</span>}
              {manageUrl && <a className={LINK} href={manageUrl} target="_blank" rel="noopener noreferrer">Manage usage at the vendor</a>}
            </div>
          </div>
        </Card>
      ))}
    </>
  );
}
