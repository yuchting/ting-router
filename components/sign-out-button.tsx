"use client";

import { request, useAction } from "./use-request.ts";

export function SignOutButton() {
  const { busy, error, run } = useAction();
  return (
    <>
      <p role="alert" className="px-3 text-sm text-red-200 empty:hidden">{error}</p>
      <button
        type="button"
        disabled={busy}
        className="rounded px-3 py-2 text-left hover:bg-slate-700 disabled:opacity-60"
        onClick={() =>
          void run(async () => {
            await request("POST", "logout", {});
            window.location.assign("./login");
          })
        }
      >
        Sign out
      </button>
    </>
  );
}
