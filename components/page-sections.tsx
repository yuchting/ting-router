"use client";

import { createContext, useContext, useEffect, useId, useState, type ReactNode } from "react";

const READER_EVENTS = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
/** A list that has not answered by then does not keep the page watched any longer. */
const GIVE_UP_MS = 30_000;

/** The panels of a page that still wait for their data. It is no state, because nothing is rendered from it. */
class LoadingPanels {
  /** Called whenever the last one is done. */
  onDone: () => void = () => undefined;
  private readonly waiting = new Set<string>();

  get isDone(): boolean {
    return this.waiting.size === 0;
  }

  add(id: string): void {
    this.waiting.add(id);
  }

  remove(id: string): void {
    this.waiting.delete(id);
    if (this.isDone) this.onDone();
  }
}

const LoadingContext = createContext<LoadingPanels | null>(null);

/** Tells the page when the content of a panel is there, or will not come because of an error. */
export function usePanelLoading(isDone: boolean): void {
  const panels = useContext(LoadingContext);
  const id = useId();
  useEffect(() => {
    if (!panels || isDone) return;
    panels.add(id);
    return () => panels.remove(id);
  }, [panels, id, isDone]);
}

/**
 * Surrounds the panels of a page whose sections links can name. It alone keeps
 * the section of the address in view while panels load and the page grows. That
 * begins once, when the page is opened, and ends for good as soon as the reader
 * does anything, or when every panel is done.
 */
export function PageSections({ children }: { children: ReactNode }) {
  const [panels] = useState(() => new LoadingPanels());
  // Runs after the effects of the panels inside, so all of them are known.
  useEffect(() => {
    const target = window.location.hash.length > 1 ? document.getElementById(window.location.hash.slice(1)) : null;
    if (!target || panels.isDone) return;
    const show = () => target.scrollIntoView();
    const observer = new ResizeObserver(show);
    const stop = () => {
      observer.disconnect();
      clearTimeout(timer);
      panels.onDone = () => undefined;
      for (const name of READER_EVENTS) window.removeEventListener(name, stop);
    };
    const timer = setTimeout(stop, GIVE_UP_MS);
    for (const name of READER_EVENTS) window.addEventListener(name, stop, { passive: true });
    panels.onDone = () => {
      show();
      stop();
    };
    // Also calls show() once at the beginning.
    observer.observe(document.body);
    return stop;
  }, [panels]);
  return <LoadingContext value={panels}>{children}</LoadingContext>;
}
