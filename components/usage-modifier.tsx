import type { ModifierSkipReason } from "../shared/usage-types.ts";
import { Badge, Card } from "./ui.tsx";

const SKIP_REASONS: Record<ModifierSkipReason, string> = {
  no_session: "No session ID was recognized. Send X-Ting-Session-Id or use a recognized harness session.",
  no_tools: "No tools were declared in the request. Tool-less requests bypass the modifier pipeline.",
};

export function ModifierSkipped({ reason }: { reason: ModifierSkipReason }) {
  return (
    <div className="grid justify-items-start gap-050">
      <Badge tone="warning">Modifier skipped</Badge>
      <p className="text-body-sm break-normal text-ink-subtle">{SKIP_REASONS[reason]}</p>
    </div>
  );
}

export function ModifierApplied({ profileId, revision }: { profileId?: string | null | undefined; revision?: number | null | undefined }) {
  return (
    <div className="grid justify-items-start gap-050">
      <Badge tone="neutral">Modifier applied</Badge>
      {profileId && revision !== null && revision !== undefined && (
        <p className="text-body-sm break-all text-ink-subtle">{`revision ${revision} of ${profileId}`}</p>
      )}
    </div>
  );
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function describeDegradation(reason: unknown): string {
  switch (reason) {
    case "sidecar_error": return "Headroom was unavailable or timed out, or its compression result could not be accepted.";
    case "ledger_uncommitted": return "The router could not save this turn in the Prefix Ledger.";
    case "sidecar_and_ledger": return "Headroom compression failed, and the router could not save this turn in the Prefix Ledger.";
    case undefined: return "No reason was recorded.";
    default: return "The recorded reason is not recognized.";
  }
}

export function ModifierDegradations({ detail }: { detail: unknown }) {
  const rules = object(object(detail)?.modifier)?.rules;
  if (!Array.isArray(rules)) return null;
  const reasons = new Set<string>();
  for (const entry of rules) {
    const rule = object(entry);
    if (rule?.type === "headroom-compress" && rule.degraded === true) reasons.add(describeDegradation(rule.degradedReason));
  }
  if (reasons.size === 0) return null;
  return (
    <Card title="Modifier rules" description="Compression issues recorded for this request.">
      <div className="grid justify-items-start gap-100">
        <Badge tone="warning">Compression degraded</Badge>
        {[...reasons].map((reason) => <p key={reason}>{reason}</p>)}
        <p className="text-body-sm text-ink-subtle">Live content was left uncompressed.</p>
      </div>
    </Card>
  );
}
