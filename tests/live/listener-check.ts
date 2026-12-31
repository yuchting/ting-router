// A closed listener can briefly remain in /proc/net/tcp after its owner has gone.
// A live owner is never excused; an unowned leftover gets only a bounded grace period.
import { readFileSync, readdirSync, readlinkSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

export const LISTENER_SETTLE_MS = 8_000;
const POLL_MS = 100;

/** Sockets in state LISTEN, by inode, in both IPv4 and IPv6 tables. */
export function listeners(): string[] {
  return ["/proc/net/tcp", "/proc/net/tcp6"].flatMap((file) => readFileSync(file, "utf8").split("\n").slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter(([, , , state]) => state === "0A")
    .map((fields) => fields[9]!)).sort();
}

/** PIDs that still have one of these listener inodes open. An unreadable process is not evidence that it owns one. */
export function listenerOwners(inodes: readonly string[]): number[] {
  if (inodes.length === 0) return [];
  const wanted = new Set(inodes.map((inode) => `socket:[${inode}]`));
  const owners: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    let fds: string[];
    try {
      fds = readdirSync(`/proc/${entry}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        if (wanted.has(readlinkSync(`/proc/${entry}/fd/${fd}`))) {
          owners.push(Number(entry));
          break;
        }
      } catch {
        // The process or descriptor ended while scanning.
      }
    }
  }
  return owners;
}

export interface ListenerWaitOptions {
  read?: () => string[];
  ownersOf?: (inodes: readonly string[]) => number[];
  pause?: (ms: number) => Promise<unknown>;
  timeoutMs?: number;
}

/** Return new listeners still present after cleanup. Owned ones fail at once; unowned ones may settle by the deadline. */
export async function unsettledListeners(before: readonly string[], { read = listeners, ownersOf = listenerOwners, pause = delay, timeoutMs = LISTENER_SETTLE_MS }: ListenerWaitOptions = {}): Promise<string[]> {
  const known = new Set(before);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const extra = read().filter((inode) => !known.has(inode));
    if (extra.length === 0 || ownersOf(extra).length > 0) return extra;
    const left = deadline - Date.now();
    if (left <= 0) return extra;
    await pause(Math.min(POLL_MS, left));
  }
}
