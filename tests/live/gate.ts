// The last check before a request leaves the server. It wraps the only way out, Egress.request(), for the time of one run, and
// changes nothing in it: a live request goes on exactly as the server made it, or not at all.
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { Egress, EgressError, type EgressRequest } from "../../server/egress.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { TOOL } from "./clients.ts";
import { OpaqueTurnWitness, witnessFailover, type FailoverWitnessResult } from "./combo-witness.ts";
import { HEADROOM_ALLOWED_TOOLS } from "./headroom.ts";
import { CACHE_PAUSE_MS, isHeadroomToolTask, needsReplay, outboundContract, upstreamOf, UsageError, type CaseSpec, type Contract, type Json, type Plan } from "./plan.ts";
import { missingReasoning, ReasoningWitness, type ReasoningInspection, type ReasoningShape } from "./reasoning.ts";
import { OpenRouterCostObserver } from "./reported-cost.ts";
import { StreamWitness } from "./stream-witness.ts";

/** Where admitted requests go. Only the two functions below make one, so that a real key and a local address never meet. */
export type Transport = { readonly mode: "live"; readonly credential: string; readonly origin: null } | { readonly mode: "fixture"; readonly credential: string; readonly origin: string };

export function liveTransport({ vendor }: Plan, key: string): Transport {
  if (!vendor.isKey(key)) throw new UsageError(`This is no key of ${vendor.label}.`);
  return Object.freeze({ mode: "live", credential: key, origin: null });
}

/** With a key that is made here. There is no way to pass another one. */
export function fixtureTransport({ vendor }: Plan, origin: string, random: string): Transport {
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(origin)) throw new UsageError("A fixture has to be on 127.0.0.1.");
  return Object.freeze({ mode: "fixture", credential: vendor.syntheticKey(random), origin });
}

export type Refusal = "no_open_case" | "wrong_target" | "wrong_credential" | "unplanned_request" | "unexpected_attempt" | "case_budget" | "run_budget";
export interface Candidate { traceId: string; position: number }

export interface CaseGate {
  /** Requests that were let through, whatever became of them. */
  readonly posts: number;
  readonly refused: readonly Refusal[];
  /** The bodies of those let through. In memory only, for the checks of the case. */
  readonly bodies: readonly Json[];
  /** Only OpenRouter: USD charge reported for each admitted request, in admission order. */
  readonly reportedCosts: readonly (number | null)[];
  readonly injected: Candidate | null;
  reasoningReplay(callId: string | null): ReasoningInspection;
  thinkingShape(index: number): ReasoningShape | null;
  failoverReplay(thirdInbound: Json | undefined): FailoverWitnessResult | null;
  close(): void;
}

interface Open {
  spec: CaseSpec;
  contract: Contract;
  onRefusal: () => void;
  onSent: (sentAt: number) => void;
  candidate: () => Candidate | undefined;
  traces: string[];
  injected: Candidate | null;
  reasoning: ({ witness: ReasoningWitness; stream: StreamWitness } | undefined)[];
  opaque: ({ turn: OpaqueTurnWitness; stream: StreamWitness } | undefined)[];
  protocol: Protocol;
  posts: number;
  refused: Refusal[];
  bodies: Json[];
  reportedCosts: (number | null)[];
}

/** The fields that the clients send with the settings of clients.ts. Any other one could cost more, or choose another model or tool. */
const FIELDS: Record<Protocol, readonly string[]> = {
  "openai-chat": ["model", "messages", "tools", "tool_choice", "stream", "stream_options"],
  "openai-responses": ["model", "input", "instructions", "tools", "tool_choice", "stream", "store", "include", "prompt_cache_key"],
  "anthropic-messages": ["model", "messages", "system", "tools", "tool_choice", "stream", "metadata", "cache_control"],
};

export class Gate {
  readonly transport: Transport;
  private readonly plan: Plan;
  private current: Open | null = null;
  private total = 0;
  private localFailures = 0;

  constructor(plan: Plan, transport: Transport) {
    this.plan = plan;
    this.transport = transport;
  }

  /** Requests of all cases that were let through. */
  get posts(): number {
    return this.total;
  }

  get injections(): number {
    return this.localFailures;
  }

  open(spec: CaseSpec, onRefusal: () => void = () => undefined, onSent: (sentAt: number) => void = () => undefined, candidate: () => Candidate | undefined = () => undefined): CaseGate {
    const protocol = upstreamOf(spec);
    const own: Open = { spec, protocol, contract: outboundContract(this.plan.vendor, spec), onRefusal, onSent, candidate, traces: [], injected: null, reasoning: [], opaque: [], posts: 0, refused: [], bodies: [], reportedCosts: [] };
    this.current = own;
    return {
      get posts() {
        return own.posts;
      },
      refused: own.refused,
      bodies: own.bodies,
      reportedCosts: own.reportedCosts,
      get injected() { return own.injected; },
      failoverReplay: (thirdInbound) => spec.task === "failover" && protocol !== "openai-chat"
        ? witnessFailover(protocol, [0, 1].map((index) => {
          const observed = own.opaque[index];
          return observed?.stream.failed === false ? observed.turn : undefined;
        }), own.bodies, thirdInbound) : null,
      reasoningReplay: (id) => {
        const observed = own.reasoning[0];
        return needsReplay(spec) && observed ? observed.witness.inspect(own.bodies[1], id, observed.stream.failed) : missingReasoning(needsReplay(spec), id);
      },
      thinkingShape: (index) => own.reasoning[index]?.witness.shape() ?? null,
      close: () => {
        if (this.current === own) this.current = null;
      },
    };
  }

  /**
   * Returns the request to send, or throws. It has no pause in which another
   * request could be judged by the same count, and it counts before anything
   * is sent, so that no failure and no cancellation gives a request back.
   */
  admit(request: EgressRequest): EgressRequest {
    const own = this.current;
    const refuse = (reason: Refusal): EgressError => {
      own?.refused.push(reason);
      own?.onRefusal();
      return new EgressError("live_gate_refused", "The live test does not allow this request.");
    };
    if (!own) throw refuse("no_open_case");
    if (!this.isTarget(request, own)) throw refuse("wrong_target");
    if (!this.isCredential(request, own)) throw refuse("wrong_credential");
    if (own.posts >= own.spec.maxPosts) throw refuse("case_budget");
    if (this.total >= Math.min(this.plan.maxPosts, this.plan.vendor.maxRunPosts)) throw refuse("run_budget");
    const candidate = own.candidate();
    const failover = own.spec.task === "failover";
    const inject = failover && own.posts === 1 && own.injected === null;
    const position = failover && own.posts === 1 && !inject ? 1 : 0;
    if (failover && (!candidate || candidate.position !== position || (position === 1 ? candidate.traceId !== own.injected?.traceId : own.traces.includes(candidate.traceId) || candidate.traceId === own.injected?.traceId))) {
      throw refuse("unexpected_attempt");
    }
    const model = position === 1 ? own.spec.backupModel : own.spec.model;
    const body = model === undefined ? null : this.planned(request, own, model);
    if (!body) throw refuse("unplanned_request");
    if (inject) {
      if (this.localFailures >= Math.min(this.plan.maxInjections, this.plan.vendor.maxRunInjections)) throw refuse("run_budget");
      own.injected = candidate!;
      this.localFailures += 1;
      // The server sees a temporary connection failure, but no socket opens and no cost or usage slot is created.
      throw new EgressError("connect_failed", "Injected smoke failure.");
    }
    if (candidate) own.traces.push(candidate.traceId);
    own.posts += 1;
    this.total += 1;
    own.bodies.push(body);
    if (this.plan.vendor.id === "openrouter") own.reportedCosts.push(null);
    own.onSent(Date.now());
    const { origin } = this.transport;
    if (origin === null) return request;
    return { ...request, url: { ...request.url, origin, hostname: "127.0.0.1", href: origin + new URL(request.url.href).pathname } };
  }

  /** For every Egress of this process, also those that are made later. Returns the function that ends it. */
  install(): () => void {
    const original = Egress.prototype.request;
    const admit = (request: EgressRequest) => this.admit(request);
    const active = () => this.current!;
    const live = this.transport.mode === "live";
    const observe = (own: Open, index: number) => {
      const reasoning = (index === 0 && needsReplay(own.spec)) || (index < 2 && own.spec.task === "failover") ? new ReasoningWitness(own.protocol, this.plan.vendor.id) : null;
      const cost = this.plan.vendor.id === "openrouter" ? new OpenRouterCostObserver(own.protocol) : null;
      const opaque = own.spec.task === "failover" && index < 2 && own.protocol !== "openai-chat" ? new OpaqueTurnWitness(own.protocol) : undefined;
      if (!reasoning && !cost && !opaque) return null;
      const stream = new StreamWitness((frame) => {
        reasoning?.observe(frame);
        cost?.observe(frame);
        opaque?.observe(frame);
      });
      const recordCost = () => { if (cost) own.reportedCosts[index] = stream.failed ? null : cost.amount; };
      // A valid terminal event is sufficient: the production relay may close
      // the iterator after that event rather than read to the underlying EOF.
      if (opaque) own.opaque[index] = { turn: opaque, stream };
      return { stream, recordCost, reasoning };
    };
    Egress.prototype.request = async function (this: Egress, request) {
      const admitted = admit(request);
      const own = active();
      const index = own.posts - 1;
      const observation = observe(own, index);
      // Admission and accounting remain synchronous. Cancellation during this
      // pause doesn't give a request back; its original bytes are untouched.
      if (live && own.spec.task === "cache" && index > 0) await delay(CACHE_PAUSE_MS, undefined, { signal: admitted.signal });
      const response = await original.call(this, admitted);
      if (observation && response.statusCode === 200) {
        // Observe chunks as the server pulls them. Keep its original bytes, backpressure and body lifecycle.
        const { stream, recordCost, reasoning } = observation;
        if (reasoning) own.reasoning[index] = { witness: reasoning, stream };
        const iterator = response.body.iterator.bind(response.body);
        response.body.iterator = async function* (options) {
          for await (const chunk of iterator(options)) {
            stream.feed(chunk as Buffer);
            recordCost();
            yield chunk;
          }
          stream.end();
          recordCost();
        } as typeof response.body.iterator;
      }
      return response;
    };
    return () => void (Egress.prototype.request = original);
  }

  private isTarget({ method, url }: EgressRequest, { protocol, contract }: Open): boolean {
    const { origin, hostname } = new URL(contract.url);
    const search = url.search ?? "";
    // Claude Code asks for the beta variant of the Messages protocol, and ting-router passes that on.
    const isSearch = search === "" || (protocol === "anthropic-messages" && search === "?beta=true");
    return method === "POST" && url.href === contract.url && url.origin === origin && url.hostname === hostname && isSearch;
  }

  /** The key is in its one header, and nowhere else. */
  private isCredential({ headers, body = "" }: EgressRequest, { protocol }: Open): boolean {
    const { credential } = this.transport;
    const [name, value] = protocol === "anthropic-messages" ? ["x-api-key", credential] : ["authorization", `Bearer ${credential}`];
    const others = Object.entries(headers).filter(([other]) => other.toLowerCase() !== name);
    const isAlone = others.every(([other, text]) => !["x-api-key", "authorization", "api-key", "cookie", "proxy-authorization"].includes(other.toLowerCase()) && !text.includes(credential));
    return headers[name!] === value && isAlone && !body.includes(credential);
  }

  /** The body, if it is a request that this case is meant to make. */
  private planned({ body: text }: EgressRequest, { spec, protocol, contract: { cap, settings } }: Open, model: string): Json | null {
    let body: Json;
    try {
      body = JSON.parse(text ?? "") as Json;
    } catch {
      return null;
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
    const known = [...FIELDS[protocol], cap, ...Object.keys(settings)];
    const limit: unknown = body[cap];
    const tools = (body.tools ?? []) as Json[];
    const toolName = (tool: Json): unknown => protocol === "openai-chat" ? tool.function?.name : tool.name;
    const isTool = (tool: Json): boolean => {
      const type: unknown = tool.type;
      const name: unknown = toolName(tool);
      const validType = type === (protocol === "anthropic-messages" ? undefined : "function");
      if (isHeadroomToolTask(spec)) {
        return validType && typeof name === "string" && HEADROOM_ALLOWED_TOOLS[spec.client].includes(name);
      }
      return validType && name === TOOL[spec.client];
    };
    const maxTools = spec.task === "short" || spec.task === "headroom-passthrough" ? 0 : isHeadroomToolTask(spec) ? HEADROOM_ALLOWED_TOOLS[spec.client].length : 1;
    const toolsUnique = !Array.isArray(tools) || new Set(tools.map(toolName)).size === tools.length;
    const isPlanned =
      Object.keys(body).every((name) => known.includes(name)) &&
      body.model === model &&
      body.stream === true &&
      (body.store ?? false) === false &&
      limit === spec.outputCap &&
      Object.entries(settings).every(([name, value]) => isDeepStrictEqual(body[name], value)) &&
      Array.isArray(tools) && tools.length <= maxTools && toolsUnique && tools.every(isTool);
    return isPlanned ? body : null;
  }
}
