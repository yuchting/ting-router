// The last check before a request leaves the server. It wraps the only way out, Egress.request(), for the time of one run, and
// changes nothing in it: a live request goes on exactly as the server made it, or not at all.
import { isDeepStrictEqual } from "node:util";
import { Egress, EgressError, type EgressRequest } from "../../server/egress.ts";
import type { Protocol } from "../../shared/provider-types.ts";
import { TOOL } from "./clients.ts";
import { MAX_OUTPUT_TOKENS, UsageError, type CaseSpec, type Contract, type Json, type Plan } from "./plan.ts";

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

export type Refusal = "no_open_case" | "wrong_target" | "wrong_credential" | "unplanned_request" | "case_budget" | "run_budget";

export interface CaseGate {
  /** Requests that were let through, whatever became of them. */
  readonly posts: number;
  readonly refused: readonly Refusal[];
  /** The bodies of those let through. In memory only, for the checks of the case. */
  readonly bodies: readonly Json[];
  close(): void;
}

interface Open {
  spec: CaseSpec;
  contract: Contract;
  onRefusal: () => void;
  posts: number;
  refused: Refusal[];
  bodies: Json[];
}

/** The fields that the clients send with the settings of clients.ts. Any other one could cost more, or choose another model or tool. */
const FIELDS: Record<Protocol, readonly string[]> = {
  "openai-chat": ["model", "messages", "tools", "tool_choice", "stream", "stream_options"],
  "openai-responses": ["model", "input", "instructions", "tools", "tool_choice", "stream", "store", "include", "prompt_cache_key"],
  "anthropic-messages": ["model", "messages", "system", "tools", "tool_choice", "stream", "metadata"],
};

export class Gate {
  readonly transport: Transport;
  private readonly plan: Plan;
  private current: Open | null = null;
  private total = 0;

  constructor(plan: Plan, transport: Transport) {
    this.plan = plan;
    this.transport = transport;
  }

  /** Requests of all cases that were let through. */
  get posts(): number {
    return this.total;
  }

  open(spec: CaseSpec, onRefusal: () => void = () => undefined): CaseGate {
    const own: Open = { spec, contract: this.plan.vendor.contracts[spec.protocol], onRefusal, posts: 0, refused: [], bodies: [] };
    this.current = own;
    return {
      get posts() {
        return own.posts;
      },
      refused: own.refused,
      bodies: own.bodies,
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
    const body = this.planned(request, own);
    if (!body) throw refuse("unplanned_request");
    if (own.posts >= own.spec.maxPosts) throw refuse("case_budget");
    if (this.total >= this.plan.maxPosts) throw refuse("run_budget");
    own.posts += 1;
    this.total += 1;
    own.bodies.push(body);
    const { origin } = this.transport;
    if (origin === null) return request;
    return { ...request, url: { ...request.url, origin, hostname: "127.0.0.1", href: origin + new URL(request.url.href).pathname } };
  }

  /** For every Egress of this process, also those that are made later. Returns the function that ends it. */
  install(): () => void {
    const original = Egress.prototype.request;
    const admit = (request: EgressRequest) => this.admit(request);
    Egress.prototype.request = async function (this: Egress, request) {
      return original.call(this, admit(request));
    };
    return () => void (Egress.prototype.request = original);
  }

  private isTarget({ method, url }: EgressRequest, { spec, contract }: Open): boolean {
    const { origin, hostname } = new URL(contract.url);
    const search = url.search ?? "";
    // Claude Code asks for the beta variant of the Messages protocol, and ting-router passes that on.
    const isSearch = search === "" || (spec.protocol === "anthropic-messages" && search === "?beta=true");
    return method === "POST" && url.href === contract.url && url.origin === origin && url.hostname === hostname && isSearch;
  }

  /** The key is in its one header, and nowhere else. */
  private isCredential({ headers, body = "" }: EgressRequest, { spec }: Open): boolean {
    const { credential } = this.transport;
    const [name, value] = spec.protocol === "anthropic-messages" ? ["x-api-key", credential] : ["authorization", `Bearer ${credential}`];
    const others = Object.entries(headers).filter(([other]) => other.toLowerCase() !== name);
    const isAlone = others.every(([other, text]) => !["x-api-key", "authorization", "api-key", "cookie", "proxy-authorization"].includes(other.toLowerCase()) && !text.includes(credential));
    return headers[name!] === value && isAlone && !body.includes(credential);
  }

  /** The body, if it is a request that this case is meant to make. */
  private planned({ body: text }: EgressRequest, { spec, contract: { cap, settings } }: Open): Json | null {
    let body: Json;
    try {
      body = JSON.parse(text ?? "") as Json;
    } catch {
      return null;
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
    const known = [...FIELDS[spec.protocol], cap, ...Object.keys(settings)];
    const limit: unknown = body[cap];
    const tools = (body.tools ?? []) as Json[];
    const isTool = (tool: Json): boolean => {
      const type: unknown = tool.type;
      const name: unknown = spec.protocol === "openai-chat" ? tool.function?.name : tool.name;
      return type === (spec.protocol === "anthropic-messages" ? undefined : "function") && name === TOOL[spec.client];
    };
    const isPlanned =
      Object.keys(body).every((name) => known.includes(name)) &&
      body.model === this.plan.model &&
      body.stream === true &&
      (body.store ?? false) === false &&
      Number.isInteger(limit) && (limit as number) > 0 && (limit as number) <= MAX_OUTPUT_TOKENS &&
      Object.entries(settings).every(([name, value]) => isDeepStrictEqual(body[name], value)) &&
      Array.isArray(tools) && tools.length <= (spec.task === "read" ? 1 : 0) && tools.every(isTool);
    return isPlanned ? body : null;
  }
}
