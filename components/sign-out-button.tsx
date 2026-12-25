"use client";

import { Button, ErrorText } from "./ui.tsx";
import { request, useAction } from "./use-request.ts";

function useSignOut() {
  const { busy, error, run } = useAction();
  const signOut = () =>
    void run(async () => {
      await request("POST", "logout", {});
      window.location.assign("./login");
    });
  return { busy, error, signOut };
}

/** For the Settings page. */
export function LogoutForm() {
  const { busy, error, signOut } = useSignOut();
  return (
    <div className="space-y-4">
      <p>Ends this session in the browser and on the server.</p>
      <ErrorText>{error}</ErrorText>
      <Button disabled={busy} onClick={signOut}>Log out</Button>
    </div>
  );
}

export function SignOutButton() {
  const { busy, error, signOut } = useSignOut();
  return (
    <>
      <p role="alert" className="px-3 text-sm text-red-200 empty:hidden">{error}</p>
      <button
        type="button"
        disabled={busy}
        className="rounded px-3 py-2 text-left hover:bg-slate-700 disabled:opacity-60"
        onClick={signOut}
      >
        Sign out
      </button>
    </>
  );
}
