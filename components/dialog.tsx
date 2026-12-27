"use client";

import { X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, type ReactNode } from "react";

interface DialogProps {
  title: string;
  onCancel(): void;
  /** While true, the dialog cannot be left. For actions whose result has to be seen. */
  isLocked?: boolean;
  children: ReactNode;
}

/** A modal dialog for as long as it is rendered. Escape cancels it, and the focus returns to where it was. */
export function Dialog({ title, onCancel, isLocked = false, children }: DialogProps) {
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    // Before the element is removed, because only close() gives the focus back.
    return () => element?.close();
  }, []);
  useEffect(() => {
    if (!isLocked) return;
    // Browsers close a dialog on a repeated Escape without asking, so the key itself is stopped. It can arrive
    // anywhere, because the button that had the focus is disabled now.
    const stop = (event: KeyboardEvent) => {
      if (event.key === "Escape") event.preventDefault();
    };
    window.addEventListener("keydown", stop, true);
    return () => window.removeEventListener("keydown", stop, true);
  }, [isLocked]);
  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      aria-busy={isLocked}
      className="m-auto w-dialog rounded-xl border border-line bg-surface p-200 text-ink shadow-overlay backdrop:bg-backdrop md:p-300"
      onCancel={(event) => {
        event.preventDefault();
        if (!isLocked) onCancel();
      }}
      onClose={({ currentTarget }) => {
        // Closed by the system, for example with the back gesture of a phone.
        if (isLocked && currentTarget.isConnected) currentTarget.showModal();
      }}
    >
      <div className="relative">
        <div className="mb-200 flex min-h-control-sm items-center border-b border-line pb-150 pr-500">
          <h2 id={titleId} className="min-w-0 break-words text-heading-sm font-semibold text-ink">{title}</h2>
        </div>
        {children}
        <button
          type="button"
          aria-label="Close dialog"
          disabled={isLocked}
          onClick={onCancel}
          className="absolute top-0 right-0 inline-flex size-400 items-center justify-center rounded-md text-ink-subtle transition-colors hover:bg-surface-subtle hover:text-ink disabled:opacity-50"
        >
          <X aria-hidden="true" className="size-200" />
        </button>
      </div>
    </dialog>
  );
}
