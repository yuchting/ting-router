"use client";

import { useState } from "react";

interface ErrorBody {
  error?: { code?: string; message?: string };
}

/** Paths are relative to the current page, so requests stay inside the mount. */
export async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  // A misconfigured proxy can hide plain HTTP from the server, not from the browser.
  if (!window.isSecureContext) throw new Error("This connection is not encrypted. Use HTTPS or an SSH tunnel.");
  const response = await fetch(`./api/${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const result = (await response.json().catch(() => ({}))) as T & ErrorBody;
  if (response.ok) return result;
  if (result.error?.code === "unauthenticated") window.location.assign("./login");
  throw new Error(result.error?.message ?? `The server answered with status ${response.status}.`);
}

/** Tracks one pending action and its error message. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The request failed.");
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

export function formValue(form: HTMLFormElement, name: string): string {
  return String(new FormData(form).get(name) ?? "");
}
