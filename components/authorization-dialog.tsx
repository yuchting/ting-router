"use client";

import { useEffect, useRef, useState } from "react";
import { ACCOUNT_LIMITS, type Account, type Authorization, type FlowKind, type Vendor } from "../shared/account-types.ts";
import { REVOCATIONS } from "./revocations.ts";
import { Button, ErrorText, Field, Notice, Select } from "./ui.tsx";
import { LINK, time } from "./usage-format.ts";
import { formValue, request, useAction } from "./use-request.ts";

const POLL_MS = 1_500;
const FLOW_LABELS: Record<FlowKind, string> = {
  device: "Enter a device code on the vendor's page",
  paste: "Sign in in browser and paste the completed localhost URL",
  callback: "Automatic localhost callback (on this machine)",
};

const isOpen = (authorization: Authorization) => authorization.state === "waiting" || authorization.state === "exchanging";

interface Props {
  vendor: Vendor;
  /** The account to sign in again, or null for a new one. */
  account: Account | null;
  /** With a message for the page, or null if nothing changed. */
  onClose(message: string | null): void;
}

/** One sign-in, for every kind that a vendor supports. Codes and tokens are never kept in the page or the browser's storage. */
export function AuthorizationDialog({ vendor, account, onClose }: Props) {
  const signIn = vendor.signIn!;
  const { busy, error, run } = useAction();
  const dialog = useRef<HTMLDialogElement>(null);
  const flows = signIn.flows.filter((flow) => flow !== "callback" || signIn.callbackProblem === null);
  const [flow, setFlow] = useState<FlowKind | null>(flows[0] ?? null);
  const [current, setCurrent] = useState<Authorization | null>(null);
  const failures = useRef(0);
  const path = current && `accounts/authorizations/${current.id}`;

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  // The vendor's page is open in another tab, so this one asks how far it is.
  useEffect(() => {
    if (!current || !isOpen(current)) return;
    let stopped = false;
    const timer = setTimeout(() => {
      request<{ authorization: Authorization }>("GET", path!).then(
        ({ authorization }) => {
          failures.current = 0;
          if (!stopped) setCurrent(authorization);
        },
        (cause: Error) => {
          failures.current += 1;
          if (!stopped) setCurrent(failures.current < 3 ? { ...current } : { ...current, state: "failed", message: cause.message });
        },
      );
    }, POLL_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [current]);

  const close = () => {
    if (current && isOpen(current)) void request("DELETE", path!).catch(() => undefined);
    dialog.current?.close();
    onClose(current?.state === "completed" ? `${account ? account.label : "The account"} is signed in.` : null);
  };

  return (
    <dialog
      ref={dialog}
      aria-labelledby="authorization-title"
      className="m-auto w-dialog rounded-xl border border-line bg-surface p-200 text-ink shadow-overlay backdrop:bg-nav/50 md:p-300"
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <h2 id="authorization-title" className="mb-200 text-heading-sm font-semibold text-ink">{account ? `Sign in to ${account.label} again` : `Add an account: ${vendor.name}`}</h2>
      {!current && flows.length === 0 && signIn.callbackProblem && <Notice>{signIn.callbackProblem}</Notice>}
      {!current && flow && (
        <form
          method="post"
          className="space-y-200"
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const input = { vendor: vendor.id, flow, confirmed: formValue(form, "confirmed") === "on", ...(account ? { accountId: account.id } : { label: formValue(form, "label") }) };
            void run(async () => setCurrent((await request<{ authorization: Authorization }>("POST", "accounts/authorizations", input)).authorization));
          }}
        >
          {!account && <Field label="Name of the account in ting-router" name="label" defaultValue={vendor.name} maxLength={ACCOUNT_LIMITS.label} autoComplete="off" required />}
          {flows.length > 1 && (
            <Select label="Kind of sign-in" value={flow} onChange={(event) => setFlow(flows.find((kind) => kind === event.target.value) ?? null)}>
              {flows.map((kind) => <option key={kind} value={kind}>{FLOW_LABELS[kind]}</option>)}
            </Select>
          )}
          {signIn.riskNotice && <Notice>{signIn.riskNotice}</Notice>}
          <label className="flex items-start gap-100"><input type="checkbox" name="confirmed" className="mt-050" required /> <span>{signIn.confirmation}</span></label>
          <ErrorText>{error}</ErrorText>
          <div className="flex flex-wrap gap-100">
            <Button type="submit" disabled={busy}>Continue</Button>
            <Button quiet onClick={close}>Cancel</Button>
          </div>
        </form>
      )}
      {!current && !flow && <Button quiet onClick={close}>Close</Button>}
      {current && isOpen(current) && (
        <div className="space-y-200">
          <Steps authorization={current} />
          {current.paste && current.state === "waiting" && (
            <form
              method="post"
              autoComplete="off"
              className="space-y-200"
              onSubmit={(event) => {
                event.preventDefault();
                const form = event.currentTarget;
                const pasted = formValue(form, "pasted");
                form.reset();
                void run(async () => setCurrent((await request<{ authorization: Authorization }>("POST", `${path!}/complete`, { pasted })).authorization));
              }}
            >
              <Field label={current.paste === "url" ? "Complete address from the browser's address bar" : "One-time authorization code"} name="pasted" maxLength={ACCOUNT_LIMITS.pasted} autoComplete="off" spellCheck={false} required />
              <Button type="submit" disabled={busy}>Finish sign-in</Button>
            </form>
          )}
          <p role="status">{current.state === "exchanging" ? "Finishing the sign-in." : `Waiting for the sign-in, until ${time(current.expiresAt)}.`}</p>
          <ErrorText>{error}</ErrorText>
          <Button quiet onClick={close}>Cancel sign-in</Button>
        </div>
      )}
      {current && !isOpen(current) && (
        <div className="space-y-200">
          {current.state === "completed" ? (
            <p role="status">The account is signed in.{signIn.manageUrl && <> Requests with its models use the plan of this account. <a className={LINK} href={signIn.manageUrl} target="_blank" rel="noopener noreferrer">Manage usage</a></>}</p>
          ) : (
            <p role="alert" className="font-medium text-danger">{current.message ?? "The sign-in was not finished."}{current.revocation && ` The vendor had already issued access, which was not stored. ${REVOCATIONS[current.revocation]}`}</p>
          )}
          <Button onClick={close}>Close</Button>
        </div>
      )}
    </dialog>
  );
}

function Steps({ authorization: { url, flow, userCode, paste, pasteAcceptsCode, redirectHint } }: { authorization: Authorization }) {
  if (url === "") return null;
  return (
    <>
      <p>
        {flow === "callback" && "Open the vendor's page in this browser and sign in there. The browser then returns to this server."}
        {flow === "device" && "Open the vendor's page on any device and enter the code there. Enter it only on that page."}
        {flow === "paste" && (paste === "url"
          ? `Open the vendor's page and sign in there. The final browser redirect (${redirectHint ?? "to localhost"}) does not need to load — copy its complete URL from the address bar and paste it below.${pasteAcceptsCode ? " You can also paste the one-time code or code#state." : ""}`
          : "Open the vendor's page and sign in there. Copy the one-time code that it shows at the end.")}
      </p>
      {userCode && <p>Code: <code data-testid="user-code" className="rounded-sm bg-surface-sunken px-150 py-100 text-metric-sm font-bold tracking-widest text-ink">{userCode}</code></p>}
      <p><a data-testid="authorization-url" className={LINK} href={url} target="_blank" rel="noopener noreferrer">Open the sign-in page at {new URL(url).host}</a></p>
    </>
  );
}
