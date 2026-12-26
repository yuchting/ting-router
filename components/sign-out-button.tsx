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
    <div className="space-y-200">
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
      <p role="alert" className="px-150 text-body-sm text-danger-inverse empty:hidden">{error}</p>
      <button
        type="button"
        disabled={busy}
        className="flex min-h-control-md w-full items-center rounded-md px-150 py-100 text-left text-body-md text-ink-inverse transition-colors hover:bg-nav-hover disabled:opacity-60"
        onClick={signOut}
      >
        Sign out
      </button>
    </>
  );
}
