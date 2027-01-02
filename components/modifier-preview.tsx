"use client";

import { CheckCircle2, Info, ShieldCheck, Sparkles, Terminal } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { RuleDescriptor } from "../shared/combo-types.ts";
import { buildMcpSnippets, type McpClientKind } from "../shared/mcp-snippets.ts";
import type {
  ExactVerificationEntry,
  ModifierPreviewResponse,
  TokenCount,
  VerifierProviderOption,
  VerifierSelection,
  VerifyTokensResponse,
} from "../shared/modifier-preview-types.ts";
import { CopyButton } from "./copy-button.tsx";
import { Badge, Button, Card, DataTable, EmptyState, ErrorText, Notice, Select, TABLE_CELL, TABLE_ROW } from "./ui.tsx";
import { request } from "./use-request.ts";

const DEBOUNCE_MS = 250;

function parseDraftRules(text: string): { ok: true; rules: RuleDescriptor[] } | { ok: false; message: string } {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "object" && item !== null && !Array.isArray(item))) {
      return { ok: false, message: "Fix the rules JSON to update the preview." };
    }
    return { ok: true, rules: parsed as RuleDescriptor[] };
  } catch {
    return { ok: false, message: "Fix the rules JSON to update the preview." };
  }
}

function resolveActiveSelection(
  options: readonly VerifierProviderOption[],
  preferred: VerifierSelection | null,
): VerifierSelection | null {
  if (options.length === 0) return null;
  if (preferred) {
    const match = options.find((opt) => opt.providerId === preferred.providerId);
    if (match && match.models.includes(preferred.model)) {
      return preferred;
    }
  }
  const first = options[0]!;
  return first.models.length > 0 ? { providerId: first.providerId, model: first.models[0]! } : null;
}

export function ModifierPreview({
  profileId,
  revision,
  archived,
  draftText,
  effectiveUrl,
  configured,
}: {
  profileId: string;
  revision: number;
  archived: boolean;
  draftText: string;
  effectiveUrl: string;
  configured: boolean;
}) {
  const [preview, setPreview] = useState<ModifierPreviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [verified, setVerified] = useState<VerifyTokensResponse | null>(null);
  const [clientTab, setClientTab] = useState<McpClientKind>("claude");
  const [anthropicChoice, setAnthropicChoice] = useState<VerifierSelection | null>(null);
  const [googleChoice, setGoogleChoice] = useState<VerifierSelection | null>(null);

  const draftPayload = useMemo(
    () => (archived ? null : parseDraftRules(draftText)),
    [archived, draftText],
  );

  useEffect(() => {
    if (!archived && draftPayload && !draftPayload.ok) {
      setError(draftPayload.message);
      setPreview(null);
      setVerified(null);
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      setLoading(true);
      setError(null);
      const body = archived
        ? { profileId, revision }
        : { rules: draftPayload!.ok ? draftPayload!.rules : [] };
      request<ModifierPreviewResponse>("POST", "modifiers/preview", body, controller.signal).then(
        (result) => {
          setPreview(result);
          setError(null);
          setVerified((current) => (current && current.textSha256 === result.textSha256 ? current : null));
          setVerifyError(null);
          setLoading(false);
        },
        (cause: Error) => {
          if (controller.signal.aborted) return;
          setPreview(null);
          setVerified(null);
          setError(cause.message);
          setLoading(false);
        },
      );
    }, DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [archived, profileId, revision, draftPayload]);

  const anthropicOptions = useMemo(() => preview?.verifiers.anthropic.options ?? [], [preview]);
  const googleOptions = useMemo(() => preview?.verifiers.google.options ?? [], [preview]);
  const activeAnthropic = useMemo(
    () => resolveActiveSelection(anthropicOptions, anthropicChoice),
    [anthropicOptions, anthropicChoice],
  );
  const activeGoogle = useMemo(
    () => resolveActiveSelection(googleOptions, googleChoice),
    [googleOptions, googleChoice],
  );

  const verifyExact = async () => {
    if (!preview || preview.combinedText.length === 0) return;
    if (!archived && (!draftPayload || !draftPayload.ok)) return;
    setVerifyBusy(true);
    setVerifyError(null);
    try {
      const body = {
        ...(archived ? { profileId, revision } : { rules: draftPayload && draftPayload.ok ? draftPayload.rules : [] }),
        ...(activeAnthropic ? { anthropic: activeAnthropic } : {}),
        ...(activeGoogle ? { google: activeGoogle } : {}),
      };
      const result = await request<VerifyTokensResponse>("POST", "modifiers/preview/verify-tokens", body);
      setVerified(result);
    } catch (cause) {
      setVerifyError(cause instanceof Error ? cause.message : "Exact verification failed.");
    } finally {
      setVerifyBusy(false);
    }
  };

  const mcpUrl = `${effectiveUrl}/mcp`;
  const snippets = useMemo(() => buildMcpSnippets(mcpUrl), [mcpUrl]);
  const canVerify = preview !== null && preview.combinedText.length > 0 && !loading && !verifyBusy && (archived || Boolean(draftPayload?.ok));

  return (
    <>
      <Card
        title="Live injection preview"
        description="Exact rendered output injected by the gateway. Updates live without saving."
        action={
          <Button quiet size="sm" disabled={!canVerify} onClick={() => void verifyExact()}>
            <Sparkles aria-hidden="true" className="size-150 shrink-0" />
            {verifyBusy ? "Verifying…" : "Verify Exact"}
          </Button>
        }
      >
        <ErrorText>{error}</ErrorText>
        {loading && preview === null && <p className="text-body-sm text-ink-subtle">Rendering preview…</p>}
        {preview !== null && preview.systemContainer === null && preview.mcpContainer === null && (
          <EmptyState
            icon={<Info aria-hidden="true" className="size-250" />}
            title="No system instructions injected."
            description="Add a prompt pack or select Headroom’s CCR mode to preview the injected instructions."
          />
        )}
        {preview !== null && (preview.systemContainer !== null || preview.mcpContainer !== null) && (
          <div className="space-y-200">
            {preview.systemContainer !== null && (
              <RenderedContainerBlock
                title="<ting-router-system>"
                subtitle="Inline skills (frontmatter stripped)"
                text={preview.systemContainer}
                testId="preview-system"
              />
            )}
            {preview.mcpContainer !== null && (
              <RenderedContainerBlock
                title="<ting-router-mcp>"
                subtitle={mcpContainerDescription(preview.rows)}
                text={preview.mcpContainer}
                testId="preview-mcp"
              />
            )}
          </div>
        )}

        {preview !== null && (
          <div className="mt-300 space-y-250">
            <div>
              <h3 className="mb-100 text-heading-xs font-semibold text-ink">Token impact</h3>
              <p className="mb-150 text-body-sm text-ink-subtle">
                OpenAI counts use exact offline <code>o200k_base</code>. Google counts use the local Gemma 4 vocabulary (<code>Estimated</code>). Anthropic local counts use an uncalibrated heuristic (<code>Estimated</code>). Use Verify Exact for upstream counts from a selected API provider.
              </p>
              <DataTable
                headings={["Item", "Bytes", "OpenAI (o200k_base)", "Google (Gemma 4)", "Anthropic (local)"]}
                testId="preview-tokens"
                dense
              >
                {preview.rows.map((row) => (
                  <tr key={row.id} className={TABLE_ROW}>
                    <td className={`${TABLE_CELL} font-medium`}>{row.label}</td>
                    <td className={`${TABLE_CELL} whitespace-nowrap tabular-nums text-ink-subtle`}>{row.bytes.toLocaleString()}</td>
                    <td className={`${TABLE_CELL} whitespace-nowrap tabular-nums`}><TokenCell count={row.counts.openai} /></td>
                    <td className={`${TABLE_CELL} whitespace-nowrap tabular-nums`}><TokenCell count={row.counts.google} /></td>
                    <td className={`${TABLE_CELL} whitespace-nowrap tabular-nums`}><TokenCell count={row.counts.anthropic} /></td>
                  </tr>
                ))}
                {preview.containerOverheadBytes > 0 && (
                  <tr className={TABLE_ROW}>
                    <td className={`${TABLE_CELL} text-ink-subtle`}>
                      <span className="font-medium text-ink">Container tags, headers &amp; separators</span>
                      <span className="mt-050 block text-body-sm text-ink-subtle">Included in subtotal; token counts are not additive across boundaries.</span>
                    </td>
                    <td className={`${TABLE_CELL} whitespace-nowrap tabular-nums text-ink-subtle`}>{preview.containerOverheadBytes.toLocaleString()}</td>
                    <td className={`${TABLE_CELL} whitespace-nowrap text-ink-subtle`}>—</td>
                    <td className={`${TABLE_CELL} whitespace-nowrap text-ink-subtle`}>—</td>
                    <td className={`${TABLE_CELL} whitespace-nowrap text-ink-subtle`}>—</td>
                  </tr>
                )}
                <tr className="border-t border-line bg-surface-sunken align-top">
                  <td className={`${TABLE_CELL} font-semibold`}>Subtotal (system injection)</td>
                  <td className={`${TABLE_CELL} whitespace-nowrap font-semibold tabular-nums`}>{preview.subtotal.bytes.toLocaleString()}</td>
                  <td className={`${TABLE_CELL} whitespace-nowrap font-semibold tabular-nums`}><TokenCell count={preview.subtotal.counts.openai} /></td>
                  <td className={`${TABLE_CELL} whitespace-nowrap font-semibold tabular-nums`}><TokenCell count={preview.subtotal.counts.google} /></td>
                  <td className={`${TABLE_CELL} whitespace-nowrap font-semibold tabular-nums`}><TokenCell count={preview.subtotal.counts.anthropic} /></td>
                </tr>
              </DataTable>
              <p className="mt-100 text-body-sm text-ink-subtle">
                Bytes add up to the subtotal. Token counts are measured per row and for the full rendered injection separately because BPE tokens are not additive across boundaries.
              </p>
            </div>

            <div className="rounded-md border border-dashed border-line bg-surface-sunken p-150">
              <h3 className="mb-050 text-heading-xs font-semibold text-ink">Tools list overhead (separate from system subtotal)</h3>
              <p className="mb-150 text-body-sm text-ink-subtle">
                Reference size of the fixed 2-tool schema sent in the client&apos;s <code>tools[]</code> list when MCP is connected. Not included in the system injection subtotal above.
              </p>
              <DataTable
                headings={["Reference", "Bytes", "OpenAI (o200k_base)", "Google (Gemma 4)", "Anthropic (local)"]}
                testId="preview-mcp-schema"
                dense
              >
                <tr className={TABLE_ROW}>
                  <td className={`${TABLE_CELL} font-medium`}>{preview.mcpSchemaRow.label}</td>
                  <td className={`${TABLE_CELL} whitespace-nowrap tabular-nums text-ink-subtle`}>{preview.mcpSchemaRow.bytes.toLocaleString()}</td>
                  <td className={`${TABLE_CELL} whitespace-nowrap tabular-nums`}><TokenCell count={preview.mcpSchemaRow.counts.openai} /></td>
                  <td className={`${TABLE_CELL} whitespace-nowrap tabular-nums`}><TokenCell count={preview.mcpSchemaRow.counts.google} /></td>
                  <td className={`${TABLE_CELL} whitespace-nowrap tabular-nums`}><TokenCell count={preview.mcpSchemaRow.counts.anthropic} /></td>
                </tr>
              </DataTable>
            </div>

            {preview.combinedText.length > 0 && (anthropicOptions.length > 0 || googleOptions.length > 0) && (
              <div className="space-y-150 rounded-md border border-line bg-surface-sunken p-150">
                <h3 className="text-heading-xs font-semibold text-ink">Upstream verifier selection</h3>
                <p className="text-body-sm text-ink-subtle">
                  Choose which configured API provider and model Verify Exact queries. Only the static rendered preview text is sent through your egress proxy; OAuth accounts are never used. Non-official Anthropic-compatible hosts are labeled <code>Provider-reported</code>, never <code>Exact</code>.
                </p>
                <div className="grid grid-cols-1 gap-150 sm:grid-cols-2">
                  {anthropicOptions.length > 0 && activeAnthropic && (
                    <VendorSelector
                      vendor="Anthropic"
                      options={anthropicOptions}
                      selection={activeAnthropic}
                      onChange={(next) => {
                        setAnthropicChoice(next);
                        setVerified(null);
                        setVerifyError(null);
                      }}
                    />
                  )}
                  {googleOptions.length > 0 && activeGoogle && (
                    <VendorSelector
                      vendor="Google"
                      options={googleOptions}
                      selection={activeGoogle}
                      onChange={(next) => {
                        setGoogleChoice(next);
                        setVerified(null);
                        setVerifyError(null);
                      }}
                    />
                  )}
                </div>
              </div>
            )}

            <ErrorText>{verifyError}</ErrorText>
            {verified !== null && (
              <div data-testid="verify-results" className="grid grid-cols-1 gap-150 sm:grid-cols-2">
                <VerifierCard vendor="Anthropic (count_tokens)" testId="verify-anthropic" entry={verified.anthropic} />
                <VerifierCard vendor="Google Gemini (countTokens)" testId="verify-google" entry={verified.google} />
              </div>
            )}
            {verified === null && preview.combinedText.length > 0 && anthropicOptions.length === 0 && googleOptions.length === 0 && (
              <p className="text-body-sm text-ink-subtle">
                No eligible API providers are configured for upstream verification. OAuth accounts are not used.
              </p>
            )}
          </div>
        )}
      </Card>

      {preview?.requiresMcp && (
        <Card
          title="Connect ting-router MCP"
          description="Clients using this profile need the built-in Streamable HTTP MCP server for recallable skills or Headroom compression."
        >
          <div className="mb-200 flex flex-wrap items-center justify-between gap-100 rounded-md border border-line bg-surface-sunken px-150 py-150">
            <div className="min-w-0">
              <p className="mb-050 text-body-sm font-medium text-ink-subtle">MCP endpoint URL</p>
              <code data-testid="mcp-endpoint" className="break-all text-ink">{mcpUrl}</code>
            </div>
            <CopyButton value={mcpUrl} ariaLabel="Copy MCP endpoint URL" />
          </div>

          <div className="overflow-hidden rounded-md border border-console-line bg-console text-ink-inverse">
            <div className="flex flex-wrap items-center justify-between gap-100 border-b border-console-line bg-console px-150 py-100">
              <div role="tablist" aria-label="MCP client setup" className="flex flex-wrap gap-050">
                {(["claude", "codex", "opencode"] as const).map((kind) => (
                  <button
                    key={kind}
                    type="button"
                    role="tab"
                    aria-selected={clientTab === kind}
                    onClick={() => setClientTab(kind)}
                    className={`min-h-control-sm rounded-sm px-150 text-body-sm font-medium transition-colors ${
                      clientTab === kind ? "bg-console-hover text-ink-inverse" : "text-console-ink-subtle hover:text-ink-inverse"
                    }`}
                  >
                    {snippets[kind].label}
                  </button>
                ))}
              </div>
              <CopyButton
                variant="console"
                value={snippets[clientTab].code}
                label="Copy snippet"
                ariaLabel={`Copy ${snippets[clientTab].label} MCP snippet`}
              />
            </div>
            <pre data-testid="mcp-snippet" className="overflow-x-auto p-200 font-mono text-code text-ink-inverse">
              <code>{snippets[clientTab].code}</code>
            </pre>
          </div>

          <Notice tone="info">
            <div className="flex items-start gap-100">
              <Terminal aria-hidden="true" className="mt-050 size-200 shrink-0 text-ink-subtle" />
              <p className="min-w-0 text-body-sm text-ink-subtle">
                {snippets[clientTab].hint} Never paste a real API key into a shared config file—create a key on the Endpoint page and set <code>TING_API_KEY</code> in your environment.
                {!configured && " No public URL is configured, so the loopback default is shown."}
              </p>
            </div>
          </Notice>
        </Card>
      )}
    </>
  );
}

function VendorSelector({
  vendor,
  options,
  selection,
  onChange,
}: {
  vendor: string;
  options: readonly VerifierProviderOption[];
  selection: VerifierSelection;
  onChange(next: VerifierSelection): void;
}) {
  const provider = options.find((opt) => opt.providerId === selection.providerId) ?? options[0]!;
  return (
    <div className="space-y-100">
      <Select
        label={`${vendor} provider`}
        value={provider.providerId}
        onChange={(event) => {
          const chosen = options.find((opt) => opt.providerId === event.target.value);
          if (chosen && chosen.models.length > 0) {
            onChange({ providerId: chosen.providerId, model: chosen.models[0]! });
          }
        }}
      >
        {options.map((opt) => (
          <option key={opt.providerId} value={opt.providerId}>
            {`${opt.providerName} (${opt.host}${opt.official ? ", official" : ""})`}
          </option>
        ))}
      </Select>
      <Select
        label={`${vendor} model`}
        value={selection.model}
        onChange={(event) => onChange({ providerId: provider.providerId, model: event.target.value })}
      >
        {provider.models.map((model) => (
          <option key={model} value={model}>{model}</option>
        ))}
      </Select>
    </div>
  );
}

function mcpContainerDescription(rows: ModifierPreviewResponse["rows"]): string {
  const skills = rows.some((row) => row.kind === "recallable-skill");
  const headroom = rows.some((row) => row.kind === "headroom-ccr");
  return skills ? `Recallable skills index${headroom ? " and Headroom CCR retrieval guide" : ""}` : "Headroom CCR retrieval guide";
}

function RenderedContainerBlock({
  title,
  subtitle,
  text,
  testId,
}: {
  title: string;
  subtitle: string;
  text: string;
  testId: string;
}) {
  const bytes = new TextEncoder().encode(text).length;
  return (
    <div className="overflow-hidden rounded-md border border-console-line bg-console text-ink-inverse">
      <div className="flex flex-wrap items-center justify-between gap-100 border-b border-console-line bg-console px-150 py-100">
        <div className="min-w-0">
          <h3 className="font-mono text-body-sm font-semibold text-ink-inverse">{title}</h3>
          <p className="text-body-sm text-console-ink-subtle">{subtitle} · <span className="tabular-nums">{bytes.toLocaleString()} bytes</span></p>
        </div>
        <CopyButton variant="console" value={text} ariaLabel={`Copy ${title} text`} />
      </div>
      <pre
        data-testid={testId}
        className="max-h-scroll-table overflow-auto p-200 font-mono text-code whitespace-pre-wrap break-words text-ink-inverse"
      >
        <code>{text}</code>
      </pre>
    </div>
  );
}

function TokenCell({ count }: { count: TokenCount }) {
  return (
    <span className="inline-flex items-center gap-075 whitespace-nowrap">
      <span>{count.tokens.toLocaleString()}</span>
      <Badge tone={count.accuracy === "exact" ? "success" : "neutral"} dot={false}>
        {count.accuracy === "exact" ? "Exact" : "Estimated"}
      </Badge>
    </span>
  );
}

function VerifierCard({ vendor, testId, entry }: { vendor: string; testId: string; entry: ExactVerificationEntry }) {
  const isSuccess = entry.status === "exact" || entry.status === "provider_reported";
  return (
    <div data-testid={testId} className="rounded-md border border-line bg-surface-sunken p-150">
      <div className="mb-100 flex flex-wrap items-center justify-between gap-100">
        <span className="text-body-md font-semibold text-ink">{vendor}</span>
        {entry.status === "exact" ? (
          <span className="inline-flex items-center gap-075">
            <Badge tone="success">Exact</Badge>
            {entry.cached && <Badge tone="neutral" dot={false}>Cached</Badge>}
          </span>
        ) : entry.status === "provider_reported" ? (
          <span className="inline-flex items-center gap-075">
            <Badge tone="warning" dot={false}>Provider-reported</Badge>
            {entry.cached && <Badge tone="neutral" dot={false}>Cached</Badge>}
          </span>
        ) : entry.status === "unavailable" ? (
          <Badge tone="neutral" dot={false}>Unavailable</Badge>
        ) : (
          <Badge tone="danger">Error</Badge>
        )}
      </div>
      {isSuccess && (
        <div className="space-y-050">
          <p className="flex items-center gap-075 text-metric-sm font-bold text-ink tabular-nums">
            <CheckCircle2 aria-hidden="true" className={`size-200 shrink-0 ${entry.status === "exact" ? "text-success-ink" : "text-warning-ink"}`} />
            {entry.tokens.toLocaleString()} tokens
          </p>
          <p className="text-body-sm text-ink-subtle">
            {entry.status === "exact" ? "Via " : "Reported by "}
            <span className="font-medium text-ink">{entry.providerName}</span> (<code>{entry.host}</code> · <code>{entry.model}</code>)
          </p>
          <p className="flex items-start gap-075 text-body-sm text-ink-subtle">
            <ShieldCheck aria-hidden="true" className="mt-025 size-150 shrink-0 text-ink-subtle" />
            <span>{entry.includes}</span>
          </p>
        </div>
      )}
      {entry.status === "unavailable" && (
        <p className="text-body-sm text-ink-subtle">{entry.reason}</p>
      )}
      {entry.status === "error" && (
        <p className="text-body-sm text-danger">
          <span className="font-medium">{entry.providerName}</span> (<code>{entry.host}</code> · <code>{entry.model}</code>): {entry.message}
        </p>
      )}
    </div>
  );
}
