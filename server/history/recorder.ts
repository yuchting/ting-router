import type { DatabaseSync } from "node:sqlite";
import { costOf } from "../cost.ts";
import type { AttemptRecord, InferenceHooks, RequestRecord } from "../inference/telemetry.ts";
import type { Pricing } from "../pricing.ts";
import { DetailRecord } from "./detail.ts";
import type { History } from "./history.ts";
import type { HistoryEntry } from "./store.ts";
import { TOKEN_CLASSES, type TokenCounts } from "../../shared/usage-types.ts";

/**
 * Requests that were refused before a key was accepted cost their sender
 * nothing. Beyond this number per minute they are only counted, so that they
 * can neither fill the history nor push other entries out.
 */
const REFUSED_PER_MINUTE = 60;

/** What cannot be looked up is recorded as unknown. */
function lookUp<T>(find: () => T | null): T | null {
  try {
    return find();
  } catch {
    return null;
  }
}

interface Running {
  attempts: HistoryEntry["attempts"];
  detail: DetailRecord | null;
}

/**
 * Turns the reports of the gateway into history entries. A request is stored
 * once, together with all its attempts, when it has ended.
 *
 * Names and prices are copied into the entry. Later changes of a provider, key
 * or price therefore never change what was recorded. The price that counts is
 * the one in force when the attempt ended.
 */
export function createRecorder(db: DatabaseSync, pricing: Pricing, history: History): InferenceHooks {
  const running = new Map<string, Running>();
  const of = (traceId: string): Running => {
    let entry = running.get(traceId);
    if (!entry) running.set(traceId, (entry = { attempts: [], detail: null }));
    return entry;
  };
  const nameOf = (table: "providers" | "api_keys", id: string | null) => (id === null ? null : lookUp(() => (db.prepare(`SELECT name FROM ${table} WHERE id = ?`).get(id)?.name as string | undefined) ?? null));
  let minute = 0;
  let refused = 0;
  const isTooMany = () => {
    const now = Math.floor(Date.now() / 60_000);
    if (now !== minute) [minute, refused] = [now, 0];
    refused += 1;
    return refused > REFUSED_PER_MINUTE;
  };

  return {
    capture(traceId, headers, body) {
      // Turning details off revokes this record, whatever the request is doing then.
      const detail = history.capture((memory) => new DetailRecord(memory, headers, body));
      if (detail) of(traceId).detail = detail;
      return detail;
    },

    attempt(record) {
      const { usage, contacted, format, providerId, upstreamModel, reportedModel, failure } = record;
      const price = contacted && providerId !== null && upstreamModel !== null ? lookUp(() => pricing.match(providerId, reportedModel, upstreamModel)) : null;
      const cost = contacted && format ? costOf(format, usage, price && { rates: price.rates, assumeUncached: price.version.assumeUncached }) : null;
      const counts = Object.fromEntries(TOKEN_CLASSES.map((name) => [name, usage?.[name] ?? null])) as unknown as TokenCounts;
      of(record.traceId).attempts.push({
        position: record.position, at: record.startedAt, durationMs: Math.round(record.durationMs), readyMs: record.readyMs === null ? null : Math.round(record.readyMs),
        modelId: record.modelId, providerId, provider: nameOf("providers", providerId), upstreamModel, reportedModel, contacted,
        outcome: record.outcome, status: failure?.status ?? null, code: failure?.code ?? null, usage: usage?.state ?? null, ...counts,
        price: price && { versionId: price.version.id, version: price.version.version, model: price.model, rates: price.version.rates, assumeUncached: price.version.assumeUncached },
        costState: cost?.state ?? null, cost: cost?.amount ?? null,
        mcpCheck: record.mcpCheck ?? null,
      });
      if (failure) logAttempt(history, record);
    },

    request(record) {
      const { attempts, detail } = of(record.traceId);
      running.delete(record.traceId);
      if (record.keyId === null && isTooMany()) {
        history.suppressed += 1;
        detail?.giveUp();
        return;
      }
      const { route, alias, modifier } = record;
      let json: string | null = null;
      try {
        json = detail?.finish(record) ?? null;
      } catch {
        // The record of the request matters more.
        detail?.giveUp();
      }
      if (json !== null && detail!.shortened) history.shortened += 1;
      history.record(
        {
          request: {
            traceId: record.traceId, at: record.startedAt, durationMs: Math.round(record.durationMs), protocol: record.protocol, stream: record.stream, keyId: record.keyId, keyName: nameOf("api_keys", record.keyId),
            route: route && alias !== null ? { ...route, alias } : null, session: record.session, modifier: modifier && { profileId: modifier.profileId, revision: modifier.revision, binding: modifier.binding },
            modifierSkipReason: record.modifierSkipReason ?? null,
            modifierPipeline: record.modifierPipeline ?? record.modifierSkipReason ?? (modifier?.profileId !== null && modifier?.profileId !== undefined ? "applied" : null),
            mcpCheck: record.mcpCheck ?? null,
            outcome: record.outcome, status: record.status, code: record.code,
          },
          attempts,
          // Revoked: then the admin did not want it any more, and nothing is missing.
          detail: json !== null ? { json } : detail?.state === "lost" ? "dropped" : null,
        },
        detail,
      );
      logRequest(history, record);
    },
  };
}

function logAttempt(history: History, { traceId, position, outcome, failure }: AttemptRecord): void {
  history.log("attempt.failed", { position, outcome, code: failure!.code, status: failure!.status }, traceId);
}

function logRequest(history: History, { traceId, protocol, outcome, status, code, attempts, durationMs: ms, mcpCheck, mcpMissing, modifierSkipReason, skippedUserAgent, modifier }: RequestRecord): void {
  if (modifierSkipReason) {
    history.log("request.modifier_skipped", { reason: modifierSkipReason, protocol, ua: skippedUserAgent ?? null }, traceId);
  } else if (modifier?.profileId !== null && modifier?.profileId !== undefined) {
    history.log("request.modifier_applied", { protocol, revision: modifier.revision, binding: modifier.binding }, traceId);
  }
  const degradedRule = modifier?.rules.find((rule) => rule.degraded === true);
  if (degradedRule) {
    history.log("request.headroom_degraded", { protocol, reason: degradedRule.degradedReason ?? "sidecar_error" }, traceId);
  }
  if (mcpCheck === "warned") history.log("request.mcp_warned", { outcome: "warned", missing: mcpMissing ?? 1 }, traceId);
  if (outcome === "denied") history.log("request.denied", { code, status }, traceId);
  else history.log(outcome === "completed" ? "request.finished" : "request.problem", { outcome, ms, attempts, code, status }, traceId);
}
