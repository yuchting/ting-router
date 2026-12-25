import { CredentialGuard } from "./credential-guard.ts";
import { EgressError, type Egress } from "./egress.ts";
import { GatewayError } from "./inference/errors.ts";
import { StreamState, WorkBudget } from "./inference/budget.ts";
import { collectResponse, planBody, planModels } from "./inference/chatgpt-plan.ts";
import { DEFAULT_LIMITS, DIALECTS } from "./inference/gateway.ts";
import { assertJsonLimits, isObject, parseJson, parseJsonObject } from "./inference/json.ts";
import { closeBody } from "./inference/sse.ts";
import { assertPlainEncoding, callProvider, failureOf, providerFailure, readBounded, visibleError, type ProviderResponse } from "./provider-client.ts";
import type { ProviderTarget } from "./providers.ts";
import { isUpstreamModel, PROVIDER_LIMITS, type DiscoveryResult, type ModelTestResult } from "../shared/provider-types.ts";

const DISCOVERY_TIMEOUT_MS = 30_000;
const TEST_TIMEOUT_MS = 120_000;
const MAX_PAGES = 20;
const MAX_LIST_BYTES = 4 * 1024 * 1024;
const MAX_TEST_BYTES = 1024 * 1024;
const MAX_CURSOR = 512;

const MANUAL = "Add model names manually.";

interface Page {
  entries: unknown[];
  /** Cursor of the next page, or null after the last one. */
  next: string | null;
}

/** Lists the provider's models. Nothing is stored; the admin chooses from the result. */
export async function discoverModels(egress: Egress, target: ProviderTarget, canceled: AbortSignal): Promise<DiscoveryResult> {
  const signal = AbortSignal.any([canceled, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)]);
  const models = new Set<string>();
  const cursors = new Set<string>();
  const guard = new CredentialGuard(target);
  let invalid = 0;
  let withheld = 0;
  const result = (outcome: DiscoveryResult["outcome"], message: string | null): DiscoveryResult => ({ outcome, models: [...models].sort(), message });
  const incomplete = (reason: string) => result(models.size > 0 ? "partial" : "failed", models.size > 0 ? `The list is incomplete. ${reason}` : reason);

  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    let current: Page | "unsupported";
    try {
      current = await fetchPage(egress, target, cursor, signal);
    } catch (error) {
      return incomplete(describe(error, guard));
    }
    if (current === "unsupported") return page === 0 ? result("unsupported", `This provider does not offer a model list. ${MANUAL}`) : incomplete(MANUAL);
    for (const entry of current.entries) {
      const id = isObject(entry) ? entry.id : entry;
      if (typeof id === "string" && guard.reveals(id)) withheld += 1;
      else if (isListedModel(id) && models.size < PROVIDER_LIMITS.models) models.add(id);
      else invalid += 1;
    }
    cursor = current.next;
    if (cursor === null) {
      const problems = [
        ...(invalid > 0 ? [`${invalid} entries had no usable model name or exceeded the limit of ${PROVIDER_LIMITS.models}.`] : []),
        ...(withheld > 0 ? [`${withheld} entries are not shown because they contain the API key or a header value of this provider.`] : []),
      ];
      return problems.length === 0 ? result("complete", null) : incomplete(`${problems.join(" ")} ${MANUAL}`);
    }
    if (cursors.has(cursor)) return incomplete("The provider repeated a page.");
    cursors.add(cursor);
  }
  return incomplete(`The provider has more than ${MAX_PAGES} pages. ${MANUAL}`);
}

async function fetchPage(egress: Egress, target: ProviderTarget, cursor: string | null, signal: AbortSignal): Promise<Page | "unsupported"> {
  const paged = target.format === "anthropic-messages";
  const search = `?${new URLSearchParams({ limit: "1000", ...(cursor === null ? {} : { after_id: cursor }) }).toString()}`;
  const response = await callProvider(egress, target, { endpoint: DIALECTS[target.format].modelsEndpoint, ...(paged ? { search } : {}), signal });
  if ([404, 405, 501].includes(response.statusCode)) {
    await closeBody(response.body);
    return "unsupported";
  }
  if (response.statusCode !== 200) throw await failureOf(response);
  let body: unknown;
  try {
    assertPlainEncoding(response);
    const text = await readBounded(response.body, MAX_LIST_BYTES);
    assertJsonLimits(text);
    body = tryParse(text);
  } finally {
    response.body.destroy();
  }
  // Most servers wrap the list, some return it bare.
  const entries = target.route === "chatgpt-plan" ? planModels(body) : Array.isArray(body) ? (body as unknown[]) : isObject(body) && Array.isArray(body.data) ? (body.data as unknown[]) : null;
  if (!entries) return "unsupported";
  const more = paged && isObject(body) && body.has_more === true && typeof body.last_id === "string" && body.last_id.length <= MAX_CURSOR;
  return { entries, next: more ? String((body as { last_id: string }).last_id) : null };
}

/** Listed names are shown before anyone chose them, so invisible and direction-changing characters are refused too. */
function isListedModel(id: unknown): id is string {
  return typeof id === "string" && isUpstreamModel(id) && !/[\p{C}\p{Zl}\p{Zp}]/u.test(id);
}

function tryParse(text: string): unknown {
  try {
    return parseJson(text);
  } catch {
    return null;
  }
}

/** Sends one small real request with the same headers and transport as inference. The provider bills it. */
export async function testModel(egress: Egress, target: ProviderTarget, model: string, canceled: AbortSignal): Promise<ModelTestResult> {
  const dialect = DIALECTS[target.format];
  const started = performance.now();
  const result = (outcome: ModelTestResult["outcome"], status: number | null, message: string): ModelTestResult => ({ outcome, status, durationMs: Math.round(performance.now() - started), message });
  let response: ProviderResponse | null = null;
  let status: number | null = null;
  const isPlan = target.route === "chatgpt-plan";
  const state = new StreamState({ ...DEFAULT_LIMITS, maxStreamBytes: MAX_TEST_BYTES }, new WorkBudget(DEFAULT_LIMITS.maxWorkBytes));
  try {
    response = await callProvider(egress, target, {
      endpoint: dialect.endpoint,
      // A plan accepts no output limit, so this test has none either.
      body: JSON.stringify(isPlan ? planBody({ ...dialect.testBody(model), max_output_tokens: null }) : dialect.testBody(model)),
      stream: isPlan,
      signal: AbortSignal.any([canceled, AbortSignal.timeout(TEST_TIMEOUT_MS)]),
      headersTimeoutMs: TEST_TIMEOUT_MS,
    });
    status = response.statusCode;
    if (status !== 200) throw await failureOf(response);
    assertPlainEncoding(response);
    const text = isPlan ? await collectResponse(response, dialect, state) : await readBounded(response.body, MAX_TEST_BYTES);
    assertJsonLimits(text);
    const body = parseJsonObject(text);
    if (!body || !dialect.isResult(body)) {
      if (body && body.error !== undefined && body.error !== null) throw providerFailure(null, body.error);
      return result("failed", status, "The provider answered, but not in the selected API format.");
    }
    // Status 200 can carry a failure, and an unfinished answer proves only that the model was reached.
    if (dialect.assess(body) === "complete") return result("passed", status, "The model answered.");
    return result("incomplete", status, "The provider accepted the request, but the answer was cut off, for example by the small output limit of this test. Whether the model can finish an answer is not confirmed.");
  } catch (error) {
    return result("failed", status, describe(error, new CredentialGuard(target)));
  } finally {
    response?.body.destroy();
  }
}

function describe(error: unknown, guard: CredentialGuard): string {
  if (error instanceof GatewayError) return visibleError(error, guard).message;
  if (error instanceof EgressError) return error.message;
  throw error;
}
