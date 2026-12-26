"use client";

import { useState } from "react";

interface ErrorBody {
  error?: { code?: string; message?: string };
}

/** An answer of the server that is not a success. The code tells apart what a page can react to. */
export class RequestError extends Error {
  readonly code: string | null;

  constructor(code: string | null, message: string) {
    super(message);
    this.code = code;
  }
}

/** Paths are relative to the current page, so requests stay inside the mount. */
export async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`./api/${path}`, {
    method,
    ...(signal ? { signal } : {}),
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const result = (await response.json().catch(() => ({}))) as T & ErrorBody;
  if (response.ok) return result;
  if (result.error?.code === "unauthenticated") window.location.assign("./login");
  throw new RequestError(result.error?.code ?? null, result.error?.message ?? `The server answered with status ${response.status}.`);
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
