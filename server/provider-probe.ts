import { CredentialGuard } from "./credential-guard.ts";
import { EgressError, type Egress } from "./egress.ts";
import { GatewayError } from "./inference/errors.ts";
import { StreamState, WorkBudget } from "./inference/budget.ts";
import { collectResponse, planBody, planModels } from "./inference/chatgpt-plan.ts";
import { CLAUDE_OAUTH_MODELS, claudeOAuthBody } from "./inference/claude-oauth.ts";
import { DEFAULT_LIMITS, DIALECTS } from "./inference/gateway.ts";
import { CLOUDCODE_GENERATE_ENDPOINT, CLOUDCODE_MODELS_ENDPOINT, cloudCodeTestBody, decodeCloudCodeResult, extractCloudCodeModels, GEMINI_CLI_MODELS } from "./inference/google-cloudcode.ts";
import { collectInteractionsResult, GOOGLE_ULTRA_MODELS, INTERACTIONS_ENDPOINT, interactionsTestBody } from "./inference/google-interactions.ts";
import { assertJsonLimits, isObject, parseJson, parseJsonObject } from "./inference/json.ts";
import { closeBody } from "./inference/sse.ts";
import { copilotCatalog, grokCatalog, type Catalog } from "./inference/vendor-catalogs.ts";
import { CODEX_CLIENT_VERSION, codexBody, xaiGrokBody } from "./inference/vendor-routes.ts";
import { assertPlainEncoding, callProvider, failureOf, providerFailure, readBounded, visibleError, type ProviderResponse } from "./provider-client.ts";
import type { ProviderTarget } from "./providers.ts";
import { isUpstreamModel, PROVIDER_LIMITS, type DiscoveryResult, type DraftTestResult, type ModelTestResult, type Protocol } from "../shared/provider-types.ts";

const DISCOVERY_TIMEOUT_MS = 30_000;
const DRAFT_TIMEOUT_MS = 20_000;
const TEST_TIMEOUT_MS = 120_000;
const MAX_PAGES = 20;
const MAX_LIST_BYTES = 4 * 1024 * 1024;
const MAX_TEST_BYTES = 1024 * 1024;
const MAX_REFUSAL_BYTES = 64 * 1024;
const MAX_CURSOR = 512;

/** Statuses of a server that does not have the endpoint. */
const NO_ENDPOINT: readonly number[] = [404, 405, 501];

const MANUAL = "Add model names manually.";

interface Page {
  entries: readonly unknown[];
  /** Entries that the vendor does not offer to this account, or not for the route of this release. */
  leftOut?: number;
  /** Cursor of the next page, or null after the last one. */
  next: string | null;
  /** Why the rest of the list cannot be read, although there is or may be one. */
  problem?: string;
}

/** "missing": the server has no such endpoint. "malformed": it answered with something else than a list. */
type Fetched = Page | "missing" | "malformed";

/** Lists the provider's models. Nothing is stored; the admin chooses from the result. */
export async function discoverModels(egress: Egress, target: ProviderTarget, canceled: AbortSignal): Promise<DiscoveryResult> {
  const signal = AbortSignal.any([canceled, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)]);
  const models = new Set<string>();
  const cursors = new Set<string>();
  const guard = new CredentialGuard(target);
  let invalid = 0;
  let withheld = 0;
  let leftOut = 0;
  const result = (outcome: DiscoveryResult["outcome"], message: string | null): DiscoveryResult => {
    const note = leftOut > 0 ? `${leftOut} listed ${leftOut === 1 ? "model is" : "models are"} left out, because the vendor hides them, does not enable them for this account, or does not offer them for the API that is used here.` : null;
    return { outcome, models: [...models].sort(), message: [message, note].filter((text) => text !== null).join(" ") || null };
  };
  const incomplete = (reason: string) => result(models.size > 0 ? "partial" : "failed", models.size > 0 ? `The list is incomplete. ${reason}` : reason);

  if (target.route === "google-ai-ultra") return { outcome: "complete", models: [...GOOGLE_ULTRA_MODELS].sort(), message: null, builtIn: true };
  if (target.route === "google-gemini-cli") return { outcome: "complete", models: [...GEMINI_CLI_MODELS].sort(), message: null, builtIn: true };

  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    let current: Fetched;
    try {
      current = await fetchPage(egress, target, cursor, signal);
    } catch (error) {
      return incomplete(describe(error, guard));
    }
    if (current === "malformed") return page === 0 ? result("unsupported", `The provider answered, but not with a list of models that is understood here. ${MANUAL}`) : incomplete(`A later page was no list of models. ${MANUAL}`);
    if (current === "missing") {
      // Only here: an answer that is broken, refused or lost says nothing about the models of the account.
      if (page === 0 && target.route === "claude-oauth") return { outcome: "complete", models: [...CLAUDE_OAUTH_MODELS].sort(), message: null, builtIn: true };
      return page === 0 ? result("unsupported", `This provider does not offer a model list. ${MANUAL}`) : incomplete(`A later page does not exist. ${MANUAL}`);
    }
    leftOut += current.leftOut ?? 0;
    for (const entry of current.entries) {
      const id = isObject(entry) ? entry.id : entry;
      // Also at the limit, where a repeated name is no further model.
      if (typeof id === "string" && models.has(id)) continue;
      if (typeof id === "string" && guard.reveals(id)) withheld += 1;
      else if (isListedModel(id) && models.size < PROVIDER_LIMITS.models) models.add(id);
      else invalid += 1;
    }
    cursor = current.next;
    if (cursor === null) {
      const problems = [
        ...(current.problem === undefined ? [] : [current.problem]),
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

async function fetchPage(egress: Egress, target: ProviderTarget, cursor: string | null, signal: AbortSignal): Promise<Fetched> {
  if (target.route === "google-antigravity") {
    const response = await callProvider(egress, target, {
      endpoint: CLOUDCODE_MODELS_ENDPOINT,
      body: JSON.stringify({ project: target.account?.meta?.googleProjectId ?? "" }),
      signal,
    });
    if (NO_ENDPOINT.includes(response.statusCode)) {
      await closeBody(response.body);
      return "missing";
    }
    if (response.statusCode !== 200) throw await failureOf(response);
    const entries = extractCloudCodeModels(await readList(response));
    return entries ? { entries, next: null } : "malformed";
  }
  const paged = target.format === "anthropic-messages";
  const search = target.route === "codex"
    ? `?client_version=${CODEX_CLIENT_VERSION}`
    : paged
      ? `?${new URLSearchParams({ limit: "1000", ...(cursor === null ? {} : { after_id: cursor }) }).toString()}`
      : undefined;
  const response = await callProvider(egress, target, { endpoint: DIALECTS[target.format].modelsEndpoint, ...(search ? { search } : {}), signal });
  if (NO_ENDPOINT.includes(response.statusCode)) {
    await closeBody(response.body);
    return "missing";
  }
  if (response.statusCode !== 200) throw await failureOf(response);
  const body = await readList(response);
  switch (target.route) {
    case "xai-grok":
      return pageOf(grokCatalog(body));
    case "github-copilot":
      return pageOf(copilotCatalog(body));
    case "chatgpt-plan":
    case "codex": {
      const entries = planModels(body, { marked: target.route === "chatgpt-plan" });
      return entries ? { entries, next: null } : "malformed";
    }
  }
  const entries = listEntries(body);
  if (!entries) return "malformed";
  return { entries, ...(paged ? continuation(body, target.route === "claude-oauth") : { next: null }) };
}

function pageOf(catalog: Catalog | null): Fetched {
  return catalog ? { entries: catalog.ids, leftOut: catalog.leftOut, next: null } : "malformed";
}

/** How an Anthropic list goes on. Compatible servers may say nothing about it; Anthropic itself always does. */
function continuation(body: unknown, isStrict: boolean): Pick<Page, "next" | "problem"> {
  const { has_more: more = null, last_id: cursor } = isObject(body) ? body : {};
  if (more === false || (more === null && !isStrict)) return { next: null };
  if (more !== true) return { next: null, problem: "The provider does not say whether this is the whole list." };
  if (typeof cursor === "string" && cursor !== "" && cursor.length <= MAX_CURSOR) return { next: cursor };
  return { next: null, problem: "The provider has more models, but does not say where the list goes on." };
}

/** The body of a list, or null if it is not JSON. */
async function readList(response: ProviderResponse): Promise<unknown> {
  try {
    assertPlainEncoding(response);
    const text = await readBounded(response.body, MAX_LIST_BYTES);
    assertJsonLimits(text);
    return tryParse(text);
  } finally {
    response.body.destroy();
  }
}

/** Most servers wrap the list, some return it bare. */
function listEntries(body: unknown): unknown[] | null {
  return Array.isArray(body) ? (body as unknown[]) : isObject(body) && Array.isArray(body.data) ? (body.data as unknown[]) : null;
}

/**
 * Tests a provider that is not saved. It reads the list of models, which costs
 * nothing, and changes nothing here or there.
 *
 * A list alone proves no key, because some servers show it to everybody. So
 * the same request is sent once more without the key. The key made the
 * difference only if the provider then explicitly asks for one: a refusal alone
 * can come from a firewall, and a failure says nothing. A status of 200 without
 * a list of models can be any web page or health check and proves nothing at all.
 *
 * No text of the provider is part of the result. When it is there, also after a
 * cancellation, every connection that the test has opened is closed.
 */
export async function testDraft(egress: Egress, target: ProviderTarget, canceled: AbortSignal): Promise<DraftTestResult> {
  const started = performance.now();
  const own = egress.separate();
  const signal = AbortSignal.any([canceled, AbortSignal.timeout(DRAFT_TIMEOUT_MS)]);
  const hasKey = target.apiKey !== null;
  let status: number | null = null;
  const result = (outcome: DraftTestResult["outcome"], message: string): DraftTestResult => ({ outcome, status, durationMs: Math.round(performance.now() - started), message });
  const ask = (subject: ProviderTarget) =>
    callProvider(own, subject, { endpoint: DIALECTS[target.format].modelsEndpoint, ...(target.format === "anthropic-messages" ? { search: "?limit=1000" } : {}), signal, headersTimeoutMs: DRAFT_TIMEOUT_MS });
  try {
    const response = await ask(target);
    status = response.statusCode;
    if (status === 401 || status === 403) {
      const isExplicit = await demandsKey(target.format, response);
      if (hasKey) return result("refused", isExplicit ? "The provider refused the API key." : `The provider denied the request (status ${status}). Whether the API key is the reason is not confirmed.`);
      return result("refused", isExplicit ? "The provider demands an API key." : `The provider denied the request (status ${status}). Whether an API key would change that is not confirmed.`);
    }
    if (NO_ENDPOINT.includes(status)) {
      await closeBody(response.body);
      return result("unsupported", "The address answers, but offers no model list to test with. Neither the API format nor the key is confirmed. You can save the provider and test one of its models.");
    }
    if (status !== 200) throw await failureOf(response);
    const count = countListed(await readList(response));
    if (count === 0) return result("unsupported", "The address answers, but not with a list of models. Neither the API format nor the key is confirmed. Check the API URL, or save the provider and test one of its models.");
    if (!hasKey) return result("reachable", `Models are listed without a key (${count}). ${NOT_ASKED}`);
    const doubt = await compareWithoutKey();
    if (doubt === null) return result("authenticated", `Models are listed with this key (${count}), and the provider demands one without it. ${NOT_ASKED}`);
    return result("reachable", `Models are listed (${count}), but the key is not confirmed: ${doubt} ${NOT_ASKED}`);
  } catch (error) {
    if (error instanceof GatewayError && error.untrusted) return result("failed", `The provider answered with an error (status ${status}).`);
    return result("failed", describe(error, new CredentialGuard(target)));
  } finally {
    await own.close();
  }

  /** Null if the provider then demands a key. Otherwise what happened instead. */
  async function compareWithoutKey(): Promise<string | null> {
    try {
      const response = await ask({ ...target, apiKey: null });
      const { statusCode } = response;
      if (statusCode === 200) return countListed(await readList(response)) > 0 ? "they are also shown without it." : "the same request without it was answered, but not with a list of models.";
      if (await demandsKey(target.format, response)) return null;
      if (statusCode === 401 || statusCode === 403) return `the same request without it was denied (status ${statusCode}), but not with a demand for a key, so there can be another reason.`;
      return `the same request without it failed (status ${statusCode}).`;
    } catch (error) {
      if (error instanceof EgressError || error instanceof GatewayError) return "the same request without it got no answer that can be used.";
      throw error;
    }
  }
}

const NOT_ASKED = "No model was asked, so inference is not confirmed.";

function countListed(body: unknown): number {
  return (listEntries(body) ?? []).filter((entry) => isListedModel(isObject(entry) ? entry.id : entry)).length;
}

/** Schemes, in lower case, with which a server of the format asks for the key that is sent to it. Others can belong to a proxy in front of it. */
const KEY_SCHEMES: Record<Protocol, readonly string[]> = {
  "openai-chat": ["bearer"],
  "openai-responses": ["bearer"],
  "anthropic-messages": ["bearer", "x-api-key", "api-key", "apikey"],
};
const KEY_LABELS: ReadonlySet<unknown> = new Set(["authentication_error", "invalid_api_key", "missing_api_key", "no_api_key"]);

const TOKEN = "[!#$%&'*+.^_`|~\\w-]+";
/**
 * One element of the list in WWW-Authenticate (RFC 9110, section 11.6.1): a
 * parameter, which has the scheme before it if it is the first one, or a
 * scheme alone or with a token68, or nothing.
 */
const CHALLENGE_ELEMENT = new RegExp(`[ \\t]*(?:(?:(?<first>${TOKEN})[ \\t]+)?${TOKEN}[ \\t]*=[ \\t]*(?:${TOKEN}|"(?:[^"\\\\]|\\\\.)*")|(?<alone>${TOKEN})(?:[ \\t]+[\\w.~+/-]+=*)?)?[ \\t]*(?:,|$)`, "y");

/** The schemes of a challenge in lower case. None if any part of it cannot be read: then nothing in it is certain. */
function challengeSchemes(value: string): string[] {
  const schemes: string[] = [];
  CHALLENGE_ELEMENT.lastIndex = 0;
  while (CHALLENGE_ELEMENT.lastIndex < value.length) {
    const groups = CHALLENGE_ELEMENT.exec(value)?.groups;
    if (!groups) return [];
    const scheme = groups.first ?? groups.alone;
    if (scheme !== undefined) schemes.push(scheme.toLowerCase());
  }
  return schemes;
}

/** Whether a refusal says, in the way of the API format and in a form made for programs, that a valid key is missing. Texts are never judged. Consumes the body. */
async function demandsKey(format: Protocol, response: ProviderResponse): Promise<boolean> {
  const { statusCode: status, headers, body } = response;
  const isUnauthorized = status === 401;
  // Each header line is a list of its own.
  const challenges = isUnauthorized ? [headers["www-authenticate"] ?? []].flat().flatMap(challengeSchemes) : [];
  if ((!isUnauthorized && status !== 403) || challenges.some((scheme) => KEY_SCHEMES[format].includes(scheme))) {
    await closeBody(body);
    return isUnauthorized;
  }
  try {
    assertPlainEncoding(response);
    const text = await readBounded(body, MAX_REFUSAL_BYTES);
    assertJsonLimits(text);
    const error = parseJsonObject(text)?.error;
    if (!isObject(error)) return false;
    if (format === "anthropic-messages") return error.type === "authentication_error";
    return KEY_LABELS.has(error.code) || KEY_LABELS.has(error.type);
  } catch (error) {
    if (error instanceof GatewayError || error instanceof EgressError) return false;
    throw error;
  } finally {
    await closeBody(body);
  }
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
  const route = target.route ?? null;
  const isPlan = route === "chatgpt-plan";
  const isStreamed = isPlan || route === "codex" || route === "xai-grok" || route === "google-ai-ultra";
  const state = new StreamState({ ...DEFAULT_LIMITS, maxStreamBytes: MAX_TEST_BYTES }, new WorkBudget(DEFAULT_LIMITS.maxWorkBytes));
  try {
    const signal = AbortSignal.any([canceled, AbortSignal.timeout(TEST_TIMEOUT_MS)]);
    if (route === "google-ai-ultra") {
      response = await callProvider(egress, target, {
        endpoint: INTERACTIONS_ENDPOINT,
        body: JSON.stringify(interactionsTestBody(model)),
        stream: true,
        signal,
        headersTimeoutMs: TEST_TIMEOUT_MS,
      });
      status = response.statusCode;
      if (status !== 200) throw await failureOf(response);
      assertPlainEncoding(response);
      const collected = await collectInteractionsResult(response, state);
      return collected.finish === "length"
        ? result("incomplete", status, "The provider accepted the request, but the answer was cut off.")
        : result("passed", status, "The model answered.");
    }
    if (route === "google-antigravity" || route === "google-gemini-cli") {
      response = await callProvider(egress, target, {
        endpoint: CLOUDCODE_GENERATE_ENDPOINT,
        body: JSON.stringify(cloudCodeTestBody(model, { projectId: target.account?.meta?.googleProjectId, antigravity: route === "google-antigravity" })),
        stream: false,
        signal,
        headersTimeoutMs: TEST_TIMEOUT_MS,
      });
      status = response.statusCode;
      if (status !== 200) throw await failureOf(response);
      assertPlainEncoding(response);
      const text = await readBounded(response.body, MAX_TEST_BYTES);
      assertJsonLimits(text);
      const body = parseJsonObject(text);
      if (!body) return result("failed", status, "The provider answered, but not in the expected Cloud Code format.");
      const decoded = decodeCloudCodeResult(body);
      return decoded.finish === "length"
        ? result("incomplete", status, "The provider accepted the request, but the answer was cut off.")
        : result("passed", status, "The model answered.");
    }

    let effectiveTarget = target;
    let bodyString: string;
    if (isPlan) bodyString = JSON.stringify(planBody({ ...dialect.testBody(model), max_output_tokens: null }));
    else if (route === "codex") bodyString = JSON.stringify(codexBody(dialect.testBody(model)));
    else if (route === "xai-grok") bodyString = JSON.stringify(xaiGrokBody(dialect.testBody(model)));
    else if (route === "claude-oauth") {
      const claude = claudeOAuthBody(dialect.testBody(model), target.account?.meta);
      bodyString = claude.serialized;
      effectiveTarget = { ...target, vendorHeaders: { ...target.vendorHeaders, "x-claude-code-session-id": claude.sessionId } };
    } else {
      bodyString = JSON.stringify(dialect.testBody(model));
    }
    response = await callProvider(egress, effectiveTarget, {
      endpoint: dialect.endpoint,
      ...(route === "claude-oauth" ? { search: "?beta=true" } : {}),
      body: bodyString,
      stream: isStreamed,
      signal,
      headersTimeoutMs: TEST_TIMEOUT_MS,
    });
    status = response.statusCode;
    if (status !== 200) throw await failureOf(response);
    assertPlainEncoding(response);
    const text = isStreamed ? await collectResponse(response, dialect, state) : await readBounded(response.body, MAX_TEST_BYTES);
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
