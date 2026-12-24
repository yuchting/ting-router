"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { EVENT_LEVELS, type ConsoleEvent, type EventLevel } from "../shared/usage-types.ts";
import { Button, ErrorText } from "./ui.tsx";
import { time } from "./usage-format.ts";
import { request } from "./use-request.ts";

interface EventPage {
  events: ConsoleEvent[];
  /** Position before which older entries follow, or null at the beginning. */
  before: string | null;
  more: boolean;
}

const POLL_MS = 3_000;
/** Distance in pixels at which the reader counts as being at an end of the list. */
const NEAR = 48;
/** Entries that the page keeps. More of them would make it slow. */
const MAX_LOADED = 5_000;

/** In order of time, each entry once, whichever request brought it. */
function merge(known: ConsoleEvent[], added: ConsoleEvent[]): ConsoleEvent[] {
  const all = new Map([...known, ...added].map((event) => [event.id, event]));
  return [...all.values()].sort((a, b) => a.at - b.at || a.id - b.id);
}

export function ConsolePanel({ level }: { level: EventLevel | null }) {
  const [events, setEvents] = useState<ConsoleEvent[] | null>(null);
  const [before, setBefore] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const newest = useRef(0);
  const isLoading = useRef(false);
  const loaded = useRef(0);
  /** Where the reader was right before the list changed. */
  const position = useRef<{ atEnd: boolean; anchor: { id: string; top: number } | null }>({ atEnd: true, anchor: null });
  const filter = level === null ? "" : `&level=${level}`;

  const add = (page: ConsoleEvent[]) => {
    const element = box.current;
    if (element) {
      const { top } = element.getBoundingClientRect();
      const first = [...element.querySelectorAll<HTMLElement>("[data-id]")].find((row) => row.getBoundingClientRect().bottom > top);
      position.current = {
        atEnd: element.scrollHeight - element.scrollTop - element.clientHeight < NEAR,
        anchor: first ? { id: first.dataset.id!, top: first.getBoundingClientRect().top } : null,
      };
    }
    newest.current = Math.max(newest.current, ...page.map(({ id }) => id));
    setEvents((known) => merge(known ?? [], page));
  };

  // A page that stays open drops its oldest entries while nobody reads them. They can be loaded again.
  useEffect(() => {
    if (events === null || events.length <= MAX_LOADED + 500 || !position.current.atEnd) return;
    const kept = events.slice(-MAX_LOADED);
    setBefore(`${kept[0]!.at}.${kept[0]!.id}`);
    setEvents(kept);
  }, [events]);

  // The reader stays at the same entry. Only who is at the end follows new ones.
  useLayoutEffect(() => {
    const element = box.current;
    loaded.current = events?.length ?? 0;
    if (!element) return;
    const { atEnd, anchor } = position.current;
    const row = anchor && element.querySelector(`[data-id="${anchor.id}"]`);
    if (atEnd) element.scrollTop = element.scrollHeight;
    else if (row) element.scrollTop += row.getBoundingClientRect().top - anchor.top;
  }, [events]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const poll = async (first: boolean) => {
      let more = false;
      try {
        // Nobody looks at the end, and the list is long: new entries can wait.
        const canWait = document.hidden || (!position.current.atEnd && loaded.current > 2 * MAX_LOADED);
        if (first || !canWait) {
          const page = await request<EventPage>("GET", first ? `console?${filter.slice(1)}` : `console?after=${newest.current}${filter}`);
          if (stopped) return;
          if (first) setBefore(page.before);
          if (first || page.events.length > 0) add(page.events);
          more = !first && page.more;
          first = false;
          setError(null);
        }
      } catch (cause) {
        if (stopped) return;
        setError(cause instanceof Error ? cause.message : "The request failed.");
      }
      timer = setTimeout(() => void poll(first), more ? 0 : POLL_MS);
    };
    void poll(true);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, []);

  const isFull = (events?.length ?? 0) >= MAX_LOADED;
  const loadOlder = async () => {
    if (before === null || isFull || isLoading.current) return;
    isLoading.current = true;
    setLoading(true);
    try {
      const page = await request<EventPage>("GET", `console?before=${before}${filter}`);
      setBefore(page.before);
      add(page.events);
      // While older entries are read, the end is of no interest.
      position.current.atEnd = false;
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The request failed.");
    } finally {
      isLoading.current = false;
      setLoading(false);
    }
  };

  return (
    <section className="max-w-6xl rounded-lg border border-slate-300 bg-white p-6">
      <p className="mb-4">What this server did, without contents of requests. New entries appear at the end. Retention and storage are on the <a className="text-teal-800 underline" href="./settings">Settings</a> page.</p>
      <nav aria-label="Filter entries">
        <ul className="mb-4 flex gap-4">
          {[null, ...EVENT_LEVELS].map((choice) => (
            <li key={choice ?? "all"}>
              <a href={choice === null ? "./logs" : `./logs?level=${choice}`} aria-current={choice === level ? "true" : undefined} className="text-teal-800 underline aria-[current=true]:font-semibold">{choice ?? "all"}</a>
            </li>
          ))}
        </ul>
      </nav>
      <ErrorText>{error}</ErrorText>
      <div className="mb-2 flex items-center gap-4">
        <Button quiet disabled={before === null || loading || isFull} onClick={() => void loadOlder()}>Load older entries</Button>
        <span role="status">
          {events === null ? "Loading" : isFull ? `${MAX_LOADED} entries are loaded. Use the filter to go further back.` : before === null ? `All ${events.length} entries are loaded.` : `${events.length} entries are loaded.`}
        </span>
      </div>
      <div
        ref={box}
        data-testid="console"
        role="log"
        aria-live="off"
        aria-label="Console log"
        tabIndex={0}
        className="h-[60vh] overflow-y-auto rounded bg-slate-900 p-4 font-mono text-sm text-slate-100 [overflow-anchor:none]"
        onScroll={({ currentTarget: list }) => {
          position.current.atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < NEAR;
          if (list.scrollTop < NEAR) void loadOlder();
        }}
      >
        <ol>
          {events?.map((event) => (
            <li key={event.id} data-id={event.id} className="flex gap-3 py-0.5">
              <time dateTime={new Date(event.at).toISOString()} className="shrink-0">{time(event.at)}</time>
              <span className={`w-12 shrink-0 ${event.level === "error" ? "text-red-300" : event.level === "warn" ? "text-amber-300" : "text-teal-300"}`}>{event.level}</span>
              <span className="w-20 shrink-0">{event.source}</span>
              <span>{event.summary}{event.traceId && <> <a className="text-sky-300 underline" href={`./usage?request=${event.traceId}`}>request</a></>}</span>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
