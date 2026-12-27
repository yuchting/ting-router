"use client";

import { LogOut } from "lucide-react";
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
      <p className="text-ink-subtle">Ends this session in the browser and on the server.</p>
      <ErrorText>{error}</ErrorText>
      <Button disabled={busy} onClick={signOut}>
        <LogOut aria-hidden="true" className="size-200 shrink-0" />
        Log out
      </Button>
    </div>
  );
}

export function SignOutButton() {
  const { busy, error, signOut } = useSignOut();
  return (
    <>
      <p role="alert" className="px-150 text-body-sm text-danger empty:hidden">{error}</p>
      <button
        type="button"
        disabled={busy}
        className="flex min-h-control-md w-full items-center gap-100 rounded-md px-150 py-100 text-left text-body-md text-nav-ink transition-colors hover:bg-nav-hover hover:text-nav-ink-active disabled:opacity-60"
        onClick={signOut}
      >
        <LogOut aria-hidden="true" className="size-200 shrink-0" />
        <span>Sign out</span>
      </button>
    </>
  );
}
