import { setImmediate as turnOfOthers } from "node:timers/promises";
import type { ContextAccess } from "../context-access.ts";
import type { IssuedEntry, IssuedPart, IssuerScope } from "../context-store.ts";
import { issuerIdentity } from "../issuer-identity.ts";
import type { PreparedCall } from "../provider-client.ts";
import type { SecretStore } from "../secret-store.ts";
import { AnswerReader } from "./answer-reader.ts";
import { bodyCost, type Reservation, type WorkBudget } from "./budget.ts";
import type { Ending } from "./core.ts";
import { GatewayError } from "./errors.ts";
import { canonicalJson, countValues, isEmpty, isObject, JSON_LIMITS, parseJsonObject, type JsonObject } from "./json.ts";
import { answerHeader, digestOf, groupsOf, isWithoutReasoning, kindOf, lineOf, Prefix, startsTurn, TurnMark, withoutOpaque, withParts, type Group, type OpaqueProtocol } from "./opaque-parts.ts";

/** Of the latest entries that one issuer gave one session. Older ones count as unknown. */
const MAX_ENTRIES = 4_096;
/** Of one part as it is stored. */
const MAX_PART_BYTES = 4 * 1024 * 1024;
/** In one answer. With more, none is recorded. */
const MAX_ANSWER_PARTS = 32;
/** Put back into one request. */
const MAX_RESTORED = 256;
/** Of the stored parts that are decrypted to prove those in one request. The parts of a request are smaller, unless one was issued several times. */
const MAX_VERIFIED_BYTES = 32 * 1024 * 1024;
/** Memory per character of a body while its lines are made and hashed. */
const LINE_COST = 2;
/** After this many characters, other requests get their turn. */
const SLICE_CHARS = 1024 * 1024;

/** The codes with which the two protocols say that such a part is not valid, or not at this place. */
const REJECTIONS: ReadonlySet<unknown> = new Set(["invalid_signature", "invalid_encrypted_content", "prefix_binding_mismatch"]);
/**
 * For thinking after another prompt, the Claude API has no code. Its
 * documentation names this one sentence as the only stable part of the error:
 * https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/fix-bound-to-a-different-conversation#handle-the-error-in-code
 */
const BOUND_ELSEWHERE = "The block is bound to a different conversation";

export interface ContinuityLimits {
  /** Parts of turns with store: false, whose digests are remembered. */
  maxVolatile: number;
  /** How long after their last use. */
  volatileMs: number;
  /** Rejected parts that are remembered here, besides their mark in the store. */
  maxRejected: number;
}

const DEFAULTS: ContinuityLimits = { maxVolatile: 8_192, volatileMs: 24 * 60 * 60 * 1000, maxRejected: 4_096 };
/** Two digests as text, and the entry in the map. */
const VOLATILE_BYTES = 512;

export interface ContinuityServices {
  context: ContextAccess;
  secrets: SecretStore;
  work: WorkBudget;
}

/** Whose request it is. Without a key or a session, nothing can be proven, and nothing is recorded. */
export interface Conversation {
  keyId: string | undefined;
  comboId: string;
  session: Buffer | undefined;
  /** As the client has sent it. An explicit false keeps everything out of the store. */
  store: unknown;
  upstreamModel: string;
  protocol: OpaqueProtocol;
  signal: AbortSignal;
}

export interface Prepared {
  call: PreparedCall;
  /** The body of the call before it became text. Null if the text was changed after that, so that nobody knows the prompt exactly. */
  final: JsonObject | null;
}

/** How a body becomes a call. Both functions leave it unchanged, and the last body that comes out of them is the one that is sent. */
export interface Steps {
  /** The checks and changes after the opaque parts are settled. Throws if this provider cannot get the body. */
  finish(body: JsonObject): JsonObject;
  prepare(body: JsonObject): Prepared;
}

type Key = IssuedPart["key"];
const markOf = (key: Key, digest = "") => digestOf(canonicalJson([key, digest]));
/** The place of a part within its scope. */
const placeOf = ({ block_position: position, block_prefix_hash: prefix, turn_hash: turn }: Pick<Key, "block_position" | "block_prefix_hash" | "turn_hash">) => `${position} ${prefix} ${turn}`;

/** What is known about the parts of one issuer in one session. */
interface Records {
  /** Whether anything of such a turn is known, so that most turns need no digest of their prefix. */
  has(turn: string): boolean;
  /** The digest of the part that is listed for this place. Null if there is none that may be used. */
  find(key: Key): string | null;
  /** Whether that is authentic. Without it, a part is not sent, whatever is listed. */
  isProven(key: Key): boolean;
  /** Null if nothing is ever put back. */
  restore: ((key: Key, digest: string, content: string) => Promise<JsonObject | null>) | null;
}

interface Walked {
  /** New parts for the groups in which something has to change. */
  changes: Map<number, unknown[]>;
  /** The opaque parts in the result. */
  sent: IssuedPart[];
  /** After the whole prompt, and the number of its items. */
  prefix: Prefix;
  count: number;
}

/**
 * Decides which opaque parts of earlier answers a Combo may send to a provider:
 * those that the same issuer gave to the same session, in the same place after
 * the same prompt. Everything else is left out, also if it cannot be found out.
 * That the provider accepts a part never counts as a proof, and neither does
 * the list of the store: only an entry that could be authenticated does.
 *
 * It sees the final body, after all changes for the provider, and only ever
 * leaves parts out or puts stored ones back. After that the call is prepared
 * and proven once more, so that nothing is sent that was not looked at.
 */
export class Continuity {
  private readonly services: ContinuityServices;
  private readonly volatile: VolatileDigests;
  private readonly rejected: RejectedParts;

  constructor(services: ContinuityServices, limits: Partial<ContinuityLimits> = {}, now: () => number = Date.now) {
    const all = { ...DEFAULTS, ...limits };
    this.services = services;
    this.volatile = new VolatileDigests(all, services.work.reservation(), now);
    this.rejected = new RejectedParts(all.maxRejected);
  }

  /** The call to send, and what has to see its answer, if that can prove anything later. */
  async admit(conversation: Conversation, body: JsonObject, steps: Steps): Promise<{ call: PreparedCall; passage: Passage | null }> {
    const memory = this.services.work.reservation();
    const held: Reservation[] = [memory];
    const giveBack = () => held.forEach((reservation) => reservation.release());
    try {
      const proven = await this.prove(conversation, body, steps, held);
      if (proven) return { call: proven.call, passage: new Passage(this, this.services, conversation, proven, giveBack) };
    } catch (error) {
      giveBack();
      throw error;
    }
    giveBack();
    return { call: steps.prepare(steps.finish(withoutOpaque(conversation.protocol, body))).call, passage: null };
  }

  /** Null if anything is missing for a proof. Throws only what ends the attempt. */
  private async prove(conversation: Conversation, body: JsonObject, { finish, prepare }: Steps, held: Reservation[]): Promise<Proven | null> {
    const { keyId, comboId, session, upstreamModel, protocol } = conversation;
    if (keyId === undefined || session === undefined) return null;
    let { call, final } = prepare(body);
    if (!final) return null;
    const issuer = issuerIdentity(this.services.secrets, call);
    if (!issuer && (conversation.store === false || !this.services.secrets.canCreateKey())) return null;
    if (!held[0]!.hold((call.request.body?.length ?? 0) * LINE_COST)) return null;
    const scope: IssuerScope | null = issuer
      ? { key_id: keyId, combo_id: comboId, session_digest: session.toString("hex"), provider_id: call.target.id, credential_fingerprint: issuer.credentialFingerprint, issued_endpoint_url: issuer.endpointUrl, upstream_model: upstreamModel, protocol }
      : null;
    const groups = groupsOf(protocol, final);
    const records = scope && groups.some(({ isAnswer }) => isAnswer) ? await this.records(conversation, scope, groups, held) : NOTHING;
    if (!records) return null;
    const { changes: rejections } = this.rejected;
    const walkScope: IssuerScope = scope ?? { key_id: keyId, combo_id: comboId, session_digest: session.toString("hex"), provider_id: call.target.id, credential_fingerprint: "", issued_endpoint_url: "", upstream_model: upstreamModel, protocol };
    let walked = await this.walk(protocol, walkScope, final, groups, { ...records, restore: isWithoutReasoning(protocol, final) ? null : records.restore });
    const changed = transfer(protocol, groups, body, walked.changes);
    const settled = changed && finish(changed);
    if (!settled) return null;
    if (settled !== body) {
      // From here on it is another call, so what was found out about the first one is not enough.
      ({ call, final } = prepare(settled));
      if (!final) return null;
      if (issuer) {
        const again = issuerIdentity(this.services.secrets, call);
        if (again?.credentialFingerprint !== issuer.credentialFingerprint || again.endpointUrl !== issuer.endpointUrl) return null;
      } else if (!this.services.secrets.canCreateKey()) {
        return null;
      }
      walked = await this.walk(protocol, walkScope, final, groupsOf(protocol, final), { ...records, restore: null });
      if (walked.changes.size > 0) return null;
    }
    conversation.signal.throwIfAborted();
    // Another request can have learned of a rejection while this one was put together.
    if (scope && this.rejected.changes !== rejections && walked.sent.some(({ key, digest }) => this.rejected.has(markOf(key, digest)))) return null;
    return { ...walked, call, scope, startsTurn: startsTurn(protocol, final) };
  }

  /** Null if it cannot be found out what is known. */
  private async records({ store, signal, protocol }: Conversation, scope: IssuerScope, groups: readonly Group[], held: Reservation[]): Promise<Records | null> {
    // These digests never leave this process, so nobody else can have changed them.
    if (store === false) return { has: () => true, find: (key) => this.volatile.find(markOf(key), (digest) => !this.rejected.has(markOf(key, digest))), isProven: () => true, restore: null };
    const { context, work } = this.services;
    const list = await unlessAborted(signal, context.issuedWithin(scope, { maxEntries: MAX_ENTRIES, work }, { store, signal }));
    if (list === undefined) return null;
    if (list === null) return NOTHING;
    held.push(list.memory);
    const entries = new Map(list.entries.map((entry) => [placeOf(entry), entry]));
    const turns = new Set(list.entries.map((entry) => entry.turn_hash));
    // Rejections that could not be stored when they came.
    const pending = list.entries.flatMap(({ block_position, block_prefix_hash, turn_hash, blob_digest: digest, rejected }): IssuedPart[] => {
      const key = { ...scope, block_position, block_prefix_hash, turn_hash };
      return rejected === 0 && this.rejected.has(markOf(key, digest)) ? [{ key, digest }] : [];
    });
    if (pending.length > 0) this.storeRejection(pending);
    const proven = new Set<string>();
    const claimed = within(list.entries.filter(({ rejected }) => rejected === 0), await digestsIn(protocol, groups));
    if (claimed.length > 0) {
      const verified = await unlessAborted(signal, context.verifiedWithin(scope, claimed, work, { store, signal }));
      if (!verified) return null;
      held.push(verified.memory);
      for (const entry of verified.entries) proven.add(placeOf(entry));
    }
    let left = MAX_RESTORED;
    return {
      has: (turn) => turns.has(turn),
      find: (key) => {
        const entry = entries.get(placeOf(key));
        return !entry || entry.rejected !== 0 || this.rejected.has(markOf(key, entry.blob_digest)) ? null : entry.blob_digest;
      },
      isProven: (key) => proven.has(placeOf(key)),
      restore: async (key, digest, content) => {
        const part = left-- > 0 ? await this.restore(key, digest, content, { store, signal }, held) : null;
        // It was authenticated to be read, and is looked at once more in the final body.
        if (part) proven.add(placeOf(key));
        return part;
      },
    };
  }

  /** The stored part, if it is the listed one and belongs to a turn with exactly this content. */
  private async restore(key: Key, digest: string, content: string, request: { store: unknown; signal: AbortSignal }, held: Reservation[]): Promise<JsonObject | null> {
    const { context, work } = this.services;
    const entry = await unlessAborted(request.signal, context.peekWithin("signature_sidecar", key, { maxBytes: MAX_PART_BYTES, work }, request));
    if (!entry) return null;
    held.push(entry.memory);
    if (entry.fields.blob_digest !== digest || entry.fields.rejected !== 0) return null;
    const text = entry.payload.toString("utf8");
    const values = countValues(text, JSON_LIMITS);
    if (values === null || !entry.memory.hold(bodyCost(entry.payload.length, values))) return null;
    const { content: original, part } = parseJsonObject(text) ?? {};
    const protocol = key.protocol as OpaqueProtocol;
    return original === content && isObject(part) && kindOf(protocol, part) === "opaque" && digestOf(lineOf(protocol, part)) === digest ? part : null;
  }

  /** One pass over the prompt from its beginning. What is decided about a part counts for all after it. */
  private async walk(protocol: OpaqueProtocol, scope: IssuerScope, body: JsonObject, groups: readonly Group[], records: Records): Promise<Walked> {
    const changes: Walked["changes"] = new Map();
    const sent: IssuedPart[] = [];
    let prefix = Prefix.of(protocol, body);
    let count = 0;
    let chars = 0;
    for (const [index, group] of groups.entries()) {
      const lines = group.parts.map((part) => lineOf(protocol, part));
      chars += lines.reduce((sum, line) => sum + line.length, 0);
      if (chars > SLICE_CHARS) {
        chars = 0;
        await turnOfOthers();
      }
      if (!group.isAnswer) {
        prefix.add(group.header);
        for (const line of lines) prefix.add(line);
        count += lines.length;
        continue;
      }
      // Where the client's own version of a turn is wrong, nothing is put back into it.
      const settled = (await this.settle(protocol, scope, group, lines, prefix, count, records)) ?? (await this.settle(protocol, scope, group, lines, prefix, count, { ...records, restore: null }))!;
      if (settled.parts.length !== group.parts.length || settled.parts.some((part, at) => part !== group.parts[at])) changes.set(index, settled.parts);
      // A turn of which nothing is left will not be sent.
      if (settled.parts.length === 0) continue;
      sent.push(...settled.sent);
      prefix = settled.prefix;
      count += settled.parts.length;
    }
    return { changes, sent, prefix, count };
  }

  /** One turn of the assistant. Null if the client's part was refused although others could be put back. */
  private async settle(protocol: OpaqueProtocol, scope: IssuerScope, group: Group, lines: readonly string[], before: Prefix, count: number, { has, find, isProven, restore }: Records): Promise<{ parts: unknown[]; sent: IssuedPart[]; prefix: Prefix } | null> {
    const mark = new TurnMark(protocol);
    const kinds = group.parts.map((part) => kindOf(protocol, part));
    for (const [at, kind] of kinds.entries()) if (kind === "visible") mark.add(group.parts[at], lines[at]!);
    const { turn, content } = mark.end();
    const isKnown = has(turn);
    const prefix = before.copy();
    prefix.add(group.header);
    const parts: unknown[] = [];
    const sent: IssuedPart[] = [];
    const take = (part: unknown, line: string) => {
      parts.push(part);
      prefix.add(line);
    };
    /** The Responses protocol counts all items of the input, the Messages protocol those of one message. */
    const place = (): Key => ({ ...scope, block_position: (protocol === "openai-responses" ? count : 0) + parts.length, block_prefix_hash: prefix.digest(), turn_hash: turn });
    for (let at = 0; at <= lines.length; ) {
      const kind = kinds[at];
      const key = isKnown && (kind === "opaque" || restore) ? place() : null;
      const digest = key && find(key);
      if (kind === "opaque") {
        if (key && digest !== null && isProven(key) && digestOf(lines[at]!) === digest) {
          sent.push({ key, digest });
          take(group.parts[at], lines[at]!);
        } else if (restore) {
          return null;
        }
        at += 1;
        continue;
      }
      if (kind === "unsigned") {
        at += 1;
        continue;
      }
      const stored = key && digest !== null && restore ? await restore(key, digest, content) : null;
      if (stored) {
        sent.push({ key: key!, digest: digest! });
        take(stored, lineOf(protocol, stored));
        continue;
      }
      if (at < lines.length) take(group.parts[at], lines[at]!);
      at += 1;
    }
    return { parts, sent, prefix };
  }

  /** Records the parts of one complete answer. Whether that succeeds changes nothing for the client. */
  record(parts: readonly IssuedPart[], payloads: readonly string[], store: unknown): void {
    for (const [index, { key, digest }] of parts.entries()) {
      if (this.rejected.has(markOf(key, digest))) continue;
      // The order counts: the next turn asks the same thread after this.
      if (store !== false) this.services.context.put("signature_sidecar", key, { blob_digest: digest, rejected: 0 }, Buffer.from(payloads[index]!), { store }).catch(() => undefined);
      else this.volatile.add(markOf(key), digest);
    }
  }

  /** The provider has said that these parts, which were all sent in one request, are not valid. It rarely says which one. */
  reject(parts: readonly IssuedPart[], store: unknown): void {
    if (parts.length === 0) return;
    // First here, so that it holds whatever happens to the store.
    for (const { key, digest } of parts) this.rejected.add(markOf(key, digest), store === false);
    if (store !== false) this.storeRejection(parts);
    else for (const { key } of parts) this.volatile.remove(markOf(key));
  }

  private storeRejection(parts: readonly IssuedPart[]): void {
    this.services.context.reject(parts, { store: undefined }).then(
      (isStored) => parts.forEach(({ key, digest }, index) => isStored[index] && this.rejected.stored(markOf(key, digest))),
      () => undefined,
    );
  }
}

const NOTHING: Records = { has: () => false, find: () => null, isProven: () => false, restore: null };

/** The digests of all opaque parts that the client has sent. */
async function digestsIn(protocol: OpaqueProtocol, groups: readonly Group[]): Promise<ReadonlySet<string>> {
  const digests = new Set<string>();
  let chars = 0;
  for (const { isAnswer, parts } of groups) {
    if (!isAnswer) continue;
    for (const part of parts) {
      if (kindOf(protocol, part) !== "opaque") continue;
      const line = lineOf(protocol, part);
      digests.add(digestOf(line));
      chars += line.length;
      if (chars <= SLICE_CHARS) continue;
      chars = 0;
      await turnOfOthers();
    }
  }
  return digests;
}

/** The entries with one of these digests, the newest first, as far as their payloads are within the limit. */
function within(entries: readonly IssuedEntry[], digests: ReadonlySet<string>): IssuedEntry[] {
  let bytes = 0;
  return entries.filter(({ blob_digest: digest, size_bytes: size }) => digests.has(digest) && (bytes += size) <= MAX_VERIFIED_BYTES);
}

interface Proven extends Walked {
  call: PreparedCall;
  scope: IssuerScope | null;
  startsTurn: boolean;
}

/** Undefined if the store cannot answer. If the client has left, that ends the attempt instead. */
async function unlessAborted<T>(signal: AbortSignal, answer: Promise<T>): Promise<T | undefined> {
  try {
    return await answer;
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}

/**
 * Makes the changes of the final body in the one that it was made from. What a
 * provider needs can add items before the turns of the assistant, but leaves
 * these as they are. Null if that is not so.
 */
function transfer(protocol: OpaqueProtocol, final: readonly Group[], body: JsonObject, changes: Walked["changes"]): JsonObject | null {
  const groups = groupsOf(protocol, body);
  const added = final.length - groups.length;
  const isSame = [...changes.keys()].every((index) => {
    const [from, to] = [final[index]!, groups[index - added]];
    return to?.isAnswer === true && to.parts.length === from.parts.length && to.parts.every((part, at) => part === from.parts[at]);
  });
  return isSame ? withParts(protocol, body, new Map([...changes].map(([index, parts]) => [index - added, parts]))) : null;
}

/** One request that was sent, from the answer to which later turns get their proofs. It cannot fail the answer. */
export class Passage {
  private readonly continuity: Continuity;
  private readonly services: ContinuityServices;
  private readonly conversation: Conversation;
  private readonly proven: Proven;
  private readonly memory: Reservation;
  private readonly giveBack: () => void;
  private readonly reader: AnswerReader;
  private readonly mark: TurnMark;
  private readonly found: { position: number; prefix: string; digest: string; text: string }[] = [];
  private position: number;
  private bytes = 0;
  private isOver = false;

  constructor(continuity: Continuity, services: ContinuityServices, conversation: Conversation, proven: Proven, giveBack: () => void) {
    const { work } = services;
    const { protocol } = conversation;
    this.continuity = continuity;
    this.services = services;
    this.conversation = conversation;
    this.proven = proven;
    this.giveBack = giveBack;
    this.memory = work.reservation();
    this.mark = new TurnMark(protocol);
    this.position = protocol === "openai-responses" ? proven.count : 0;
    proven.prefix.add(answerHeader(protocol));
    const block = work.reservation();
    this.reader = new AnswerReader(protocol, block, (part) => this.take(part));
    this.release = () => {
      block.release();
      this.memory.release();
      this.giveBack();
    };
  }

  /** Call it once the request is on its way: the memory for putting it together is not needed any more. */
  sent(): void {
    this.giveBack();
  }

  see(kind: "body" | "event", value: JsonObject | null): void {
    if (this.isOver) return;
    if (value && isTransformed(value)) return this.refused();
    if (!this.proven.startsTurn) return;
    if (kind === "event") this.reader.event(value);
    else if (value) this.reader.body(value);
  }

  /** The provider has finished its answer, and nothing in it was objected to. Call it before the client learns of the end. */
  complete(ending: Ending): void {
    if (this.isOver) return;
    this.isOver = true;
    if (ending !== "completed" || !this.reader.isComplete || this.found.length === 0) return;
    let scope = this.proven.scope;
    if (scope === null) {
      if (this.conversation.store === false) return;
      const { keyId, comboId, session, upstreamModel, protocol } = this.conversation;
      if (keyId === undefined || session === undefined) return;
      const issuer = issuerIdentity(this.services.secrets, this.proven.call, { createIfUnused: true });
      if (!issuer) return;
      scope = { key_id: keyId, combo_id: comboId, session_digest: session.toString("hex"), provider_id: this.proven.call.target.id, credential_fingerprint: issuer.credentialFingerprint, issued_endpoint_url: issuer.endpointUrl, upstream_model: upstreamModel, protocol };
    }
    const { turn, content } = this.mark.end();
    const parts = this.found.map(({ position, prefix, digest }): IssuedPart => ({ key: { ...scope, block_position: position, block_prefix_hash: prefix, turn_hash: turn }, digest }));
    this.continuity.record(parts, this.found.map(({ text }) => `{"content":"${content}","part":${text}}`), this.conversation.store);
  }

  /** The error of this request, as it came from the provider or from here, and the status of the provider's response if that was the error. */
  failed(error: unknown, status?: number): void {
    if (error instanceof GatewayError && error.untrusted && (REJECTIONS.has(error.code) || REJECTIONS.has(error.details?.error_code) || this.isBoundElsewhere(error, status))) this.refused();
    this.isOver = true;
  }

  /** Can be called more than once. */
  readonly release: () => void;

  /** Only that one error, in the only form in which it is documented. No other text of a provider is ever judged. */
  private isBoundElsewhere({ code, details, message }: GatewayError, status: number | undefined): boolean {
    return this.conversation.protocol === "anthropic-messages" && status === 400 && code === "invalid_request_error" && details === null && message.includes(BOUND_ELSEWHERE);
  }

  private refused(): void {
    this.isOver = true;
    this.continuity.reject(this.proven.sent, this.conversation.store);
  }

  /** False makes the whole answer unusable. */
  private take(part: JsonObject): boolean {
    const { protocol, store } = this.conversation;
    const kind = kindOf(protocol, part);
    // It will not be sent back, so whatever follows it will be somewhere else.
    if (kind === "unsigned") return false;
    const line = lineOf(protocol, part);
    if (kind === "visible") {
      this.mark.add(part, line);
    } else {
      const text = store === false ? "" : JSON.stringify(part);
      this.bytes += VOLATILE_BYTES + Buffer.byteLength(text);
      if (this.found.length >= MAX_ANSWER_PARTS || Buffer.byteLength(text) > MAX_PART_BYTES - VOLATILE_BYTES || !this.memory.hold(this.bytes * 2)) return false;
      this.found.push({ position: this.position, prefix: this.proven.prefix.digest(), digest: digestOf(line), text });
    }
    this.proven.prefix.add(line);
    this.position += 1;
    return true;
  }
}

/** The provider says that it did not use the prompt as it was sent. A part that it has dropped is not one to send again. */
function isTransformed(value: JsonObject): boolean {
  return [value, value.message, value.delta].some((holder) => isObject(holder) && !isEmpty(holder.input_transformations ?? []));
}

/** Digests of parts from turns with store: false. In memory only, and gone with the process. */
class VolatileDigests {
  private readonly limits: ContinuityLimits;
  private readonly memory: Reservation;
  private readonly now: () => number;
  /** In the order of their last use. */
  private readonly entries = new Map<string, { digest: string; until: number }>();

  constructor(limits: ContinuityLimits, memory: Reservation, now: () => number) {
    this.limits = limits;
    this.memory = memory;
    this.now = now;
  }

  add(mark: string, digest: string): void {
    this.entries.delete(mark);
    for (const [oldest, { until }] of this.entries) {
      if (until > this.now() && this.entries.size < this.limits.maxVolatile) break;
      this.entries.delete(oldest);
    }
    if (this.memory.hold((this.entries.size + 1) * VOLATILE_BYTES)) this.entries.set(mark, { digest, until: this.now() + this.limits.volatileMs });
  }

  /** Counts as a use if the digest is accepted. */
  find(mark: string, isAccepted: (digest: string) => boolean): string | null {
    const entry = this.entries.get(mark);
    if (!entry || entry.until <= this.now() || !isAccepted(entry.digest)) return null;
    this.entries.delete(mark);
    this.entries.set(mark, { ...entry, until: this.now() + this.limits.volatileMs });
    return entry.digest;
  }

  remove(mark: string): void {
    this.entries.delete(mark);
    this.memory.hold(this.entries.size * VOLATILE_BYTES);
  }
}

/**
 * Rejected parts, so that none is sent again even if the store cannot be
 * written. One that is known to be marked there can be forgotten here. If there
 * is no room for one that is not, no part counts as proven any more until a
 * restart.
 */
class RejectedParts {
  private readonly max: number;
  /** With whether it can be forgotten. */
  private readonly marks = new Map<string, boolean>();
  private isFull = false;
  /** Grows with each part that was not rejected before. */
  changes = 0;

  constructor(max: number) {
    this.max = max;
  }

  has(mark: string): boolean {
    return this.isFull || this.marks.has(mark);
  }

  add(mark: string, isStored: boolean): void {
    if (this.marks.has(mark) || this.isFull) return;
    this.changes += 1;
    if (this.marks.size >= this.max) {
      const known = [...this.marks].find(([, stored]) => stored);
      if (known) {
        this.marks.delete(known[0]);
      } else {
        this.isFull = true;
        console.error("continuity: too many rejected parts could not be stored. Signed and encrypted parts are left out until a restart.");
        return;
      }
    }
    this.marks.set(mark, isStored);
  }

  stored(mark: string): void {
    if (this.marks.has(mark)) this.marks.set(mark, true);
  }
}
