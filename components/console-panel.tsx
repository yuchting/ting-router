"use client";

import { History, Terminal } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { EVENT_LEVELS, type ConsoleEvent, type EventLevel } from "../shared/usage-types.ts";
import { Button, ErrorText, LINK, SegmentedNav } from "./ui.tsx";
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
    <section className="rounded-lg border border-line bg-surface p-200 shadow-raised md:p-300">
      <div className="mb-200 flex flex-wrap items-center justify-between gap-150">
        <SegmentedNav
          label="Filter entries"
          items={[null, ...EVENT_LEVELS].map((choice) => ({
            label: choice ?? "all",
            href: choice === null ? "./logs" : `./logs?level=${choice}`,
            active: choice === level,
          }))}
        />
        <p className="text-body-sm text-ink-subtle">
          Retention and storage are on the <a className={LINK} href="./settings">Settings</a> page.
        </p>
      </div>
      <ErrorText>{error}</ErrorText>
      <div className="overflow-hidden rounded-lg border border-console-line bg-console">
        <div className="flex flex-wrap items-center justify-between gap-150 border-b border-console-line bg-console px-200 py-150">
          <div className="flex items-center gap-100 text-body-sm text-ink-inverse">
            <Terminal aria-hidden="true" className="size-200 text-info-inverse" />
            <span role="status">
              {events === null ? "Loading" : isFull ? `${MAX_LOADED} entries are loaded. Use the filter to go further back.` : before === null ? `All ${events.length} entries are loaded.` : `${events.length} entries are loaded.`}
            </span>
          </div>
          <Button variant="console" size="sm" disabled={before === null || loading || isFull} onClick={() => void loadOlder()}>
            <History aria-hidden="true" className="size-150 shrink-0" />
            Load older entries
          </Button>
        </div>
        <div
          ref={box}
          data-testid="console"
          role="log"
          aria-live="off"
          aria-label="Console log"
          tabIndex={0}
          className="h-console overflow-auto bg-console p-200 font-mono text-code text-ink-inverse overflow-anchor-none"
          onScroll={({ currentTarget: list }) => {
            position.current.atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < NEAR;
            if (list.scrollTop < NEAR) void loadOlder();
          }}
        >
          <ol className="divide-y divide-console-line sm:divide-y-0 sm:space-y-025">
            {events?.map((event) => (
              <li key={event.id} data-id={event.id} className="flex flex-col gap-y-025 py-100 sm:flex-row sm:items-baseline sm:gap-x-150 sm:py-025">
                <div className="flex flex-wrap items-baseline gap-x-150 sm:contents">
                  <time dateTime={new Date(event.at).toISOString()} className="shrink-0 tabular-nums">{time(event.at)}</time>
                  <span className={`shrink-0 sm:w-log-level ${event.level === "error" ? "text-danger-inverse" : event.level === "warn" ? "text-warning-inverse" : "text-info-inverse"}`}>{event.level}</span>
                  <span className="shrink-0 sm:w-log-source">{event.source}</span>
                </div>
                <span className="min-w-0 break-words">{event.summary}{event.traceId && <> <a className="text-link-inverse underline underline-offset-2" href={`./usage?request=${event.traceId}`}>request</a></>}</span>
              </li>
            ))}
          </ol>
        </div>
      </div>
    </section>
  );
}
