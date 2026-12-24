import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { HistoryEntry } from "../../server/history/store.ts";
import type { UsageRequestDetail, UsageRequestRow } from "../../shared/usage-types.ts";
import type { TestInstance } from "./ting.ts";

type Attempt = HistoryEntry["attempts"][number];

/** A finished attempt with known counts and a known cost. */
export const attemptOf = (extra: Partial<Attempt> = {}): Attempt => ({
  position: 0, at: 1, durationMs: 5, readyMs: 2, modelId: "m1", providerId: "p1", provider: "one", upstreamModel: "real", reportedModel: null, contacted: true, outcome: "completed", status: null, code: null, usage: "final",
  input: 10, uncachedInput: 6, cacheRead: 4, cacheWrite: null, cacheWrite5m: null, cacheWrite1h: null, output: 3, reasoning: null, price: null, costState: "complete", cost: 7n, ...extra,
});

export const entryOf = (request: Partial<HistoryEntry["request"]> = {}, attempts: Attempt[] = [attemptOf()], detail: HistoryEntry["detail"] = null): HistoryEntry => ({
  request: { traceId: randomUUID(), at: 1, durationMs: 9, protocol: "openai-chat", stream: false, keyId: "k1", keyName: "laptop", route: { kind: "model", id: "m1", alias: "fast" }, session: null, modifier: null, outcome: "completed", status: null, code: null, ...request },
  attempts,
  detail,
});

/** The recorded requests, newest first, once there are that many. */
export async function recorded(ting: TestInstance, count: number): Promise<UsageRequestRow[]> {
  for (let i = 0; ; i++) {
    const { rows } = await ting.history.requests({ from: 0, to: Date.now() + 60_000 }, null, 200);
    if (rows.length >= count) return rows;
    if (i === 400) throw new Error(`${rows.length} of ${count} requests were recorded`);
    await delay(10);
  }
}

export async function newest(ting: TestInstance, count: number): Promise<UsageRequestDetail> {
  const [row] = await recorded(ting, count);
  return (await ting.history.find(row!.traceId))!;
}
