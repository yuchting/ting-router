import { stat } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import type { Config } from "./config.ts";
import type { ContextMessage, ContextReply } from "./context-access-worker.ts";
import type { PayloadTable } from "./context-format.ts";
import { isStorable, MAX_ENTRY_BYTES, type CommitPrefixInput, type CommitPrefixOutcome, type ContextEntry, type ContextFields, type ContextKeys, type IssuedEntry, type IssuedPart, type IssuerScope, type PrefixScope, type ResolvedPrefixRow } from "./context-store.ts";
import { AppError } from "./errors.ts";
import { WorkBudget, type Reservation } from "./inference/budget.ts";

export interface ContextAccessOptions {
  /** Requests that are not answered yet, with the one that the thread works on. */
  maxWaiting?: number;
  /** Payloads that wait to be stored, and the most that the reads that are not answered yet can bring. */
  maxWaitingBytes?: number;
  /** Longest wait for an entry. */
  readMs?: number;
  /** Longest wait until an entry is stored. */
  writeMs?: number;
  /** Time without a request after which the thread ends and the files are closed. */
  idleMs?: number;
}

export interface ContextRequest {
  /** "store" as the client has sent it. An explicit false means that nothing is looked up, used or stored. */
  store: unknown;
  signal?: AbortSignal | undefined;
}

/** What a reader is ready to take. */
export interface ContextBounds {
  /** Of the payload. A larger one stays where it is, and the read fails with "context_too_large". */
  maxBytes: number;
  /** The allowance of the reader, usually the one for all requests. */
  work: WorkBudget;
}

export interface HeldEntry<Table extends PayloadTable> extends ContextEntry<Table> {
  /** What the payload takes from the reader's allowance. It belongs to the reader now, who releases it as soon as nothing refers to the payload any more. */
  memory: Reservation;
}

/** A list of entries without payloads. The reservation belongs to the reader, as in HeldEntry. */
export interface HeldList {
  entries: IssuedEntry[];
  memory: Reservation;
}

/** A resolved prefix snapshot with its payload reservation handed to the caller. */
export interface HeldResolvedPrefix extends ResolvedPrefixRow {
  memory: Reservation;
}

/** Result of `commitPrefixWithin`: when `committed` is true and `work` was provided, `memory` is handed to the caller. */
export interface HeldCommitPrefix extends CommitPrefixOutcome {
  memory: Reservation | null;
}

/** Memory of one entry of a list: three digests, numbers and the object. */
const LISTED_BYTES = 512;
/** Memory of a single-key read request waiting in the queue. */
const READ_INPUT_BYTES = 64;
const DEFAULTS = { maxWaiting: 64, maxWaitingBytes: 64 * 1024 * 1024, readMs: 2_000, writeMs: 10_000, idleMs: 60_000 } satisfies ContextAccessOptions;
const CLOSE_MS = 5_000;
const MAX_SIZE_RETRIES = 2;

const MESSAGES: Record<string, string> = {
  context_busy: "Too many requests wait for the context store.",
  context_too_large: "The entry of the context store is larger than its reader allows.",
  context_timeout: "The context store did not answer in time.",
  context_key_missing: "The provider key file is missing, so nothing was stored in the context store.",
  context_key_mismatch: "The provider key file is another one, so nothing was stored in the context store.",
  context_key_unusable: "The provider key file cannot be used, so nothing was stored in the context store.",
};

function failure(code: string): AppError {
  return new AppError(503, code, MESSAGES[code] ?? "The context store cannot be used at the moment.");
}

class NeedBytesReply {
  readonly bytes: number;
  constructor(bytes: number) {
    this.bytes = bytes;
  }
}

interface ReplySpec {
  /** Upper bound for the reply payload (or exact reserved size when `fixed` is true). */
  ceiling: number;
  /** Caller-owned WorkBudget to also reserve reply memory from (handed over on answer). */
  work?: WorkBudget | undefined;
  /** When true (issuedWithin / verifiedWithin), reserve `ceiling` directly before dispatching. */
  fixed?: boolean | undefined;
  sizeOf?: ((value: unknown) => number) | undefined;
}

/** A request in the line. Whoever removes it from there releases its memory. */
interface Job {
  message: ContextMessage;
  transfer: ArrayBuffer[];
  inputBytes: number;
  inputMemory: Reservation;
  replySpec?: ReplySpec | undefined;
  deadline: number;
  signal?: AbortSignal | undefined;
  settled: boolean;
  /** Called synchronously when the answer is handed to the caller, before resolving. */
  onAnswer: (value: unknown, callerMemory: Reservation | null) => void;
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

/** One thread, which gets one message at a time. */
class Thread {
  /** Until then nothing is sent, so that a request can still be canceled. */
  readonly ready: Promise<unknown>;
  hasEnded = false;
  private readonly worker: Worker;
  private readonly ended: Promise<void>;

  constructor(config: Config, onExit: (thread: Thread) => void) {
    this.worker = new Worker(new URL("./context-access-worker.ts", import.meta.url), { workerData: config });
    // Only somebody who waits keeps the process alive.
    this.worker.unref();
    this.worker.on("error", (error) => console.error("context store thread failed:", error.name));
    this.ended = new Promise((resolve) => {
      this.worker.once("exit", () => {
        this.hasEnded = true;
        onExit(this);
        resolve();
      });
    });
    this.ready = this.receive();
    this.ready.catch(() => undefined);
  }

  call(message: ContextMessage, transfer: ArrayBuffer[]): Promise<unknown> {
    if (this.hasEnded) return Promise.reject(failure("context_unavailable"));
    this.worker.postMessage(message, transfer);
    return this.receive();
  }

  /** Lets a call that has begun end, and closes the files. */
  stop(): Promise<void> {
    this.worker.postMessage({ call: "close" } satisfies ContextMessage);
    return this.ended;
  }

  async terminate(): Promise<void> {
    await this.worker.terminate();
  }

  private receive(): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const onExit = () => reject(failure("context_unavailable"));
      this.worker.once("exit", onExit).once("message", (reply: ContextReply) => {
        this.worker.off("exit", onExit);
        if ("code" in reply) reject(failure(reply.code));
        else if ("needBytes" in reply) reject(new NeedBytesReply(reply.needBytes));
        else resolve(reply.value);
      });
    });
  }
}

/**
 * The context store for the thread of the requests, which must not wait for
 * SQLite, a lock or the encryption of a large payload. The methods are those of
 * ContextStore, but limited in number, memory and time, and carried out in their
 * order by another thread. That one is started when it is needed, and not to
 * learn that there is no store. A provider key is created only for the first
 * prefix, original content, or signed thinking block on a server that has none
 * and needs none.
 *
 * Queue admission reserves real input bytes only (not read ceilings), waiting
 * up to the request deadline when memory is temporarily full. Reply memory is
 * reserved only while the single active worker call executes: first tentatively
 * up to available memory, then retrying with the exact stored size if the worker
 * reports NeedBytesReply before decrypting.
 *
 * Every failure is an AppError without details, and means that the entry must be
 * taken for missing. A request that is canceled or takes too long is not carried
 * out, unless the thread has already begun with it: then an entry may still be stored,
 * and what was reserved for it stays reserved until the thread has answered or ended.
 */
export class ContextAccess {
  private readonly config: Config;
  private readonly options: Required<ContextAccessOptions>;
  private readonly memory: WorkBudget;
  private readonly line: Job[] = [];
  private readonly closeWaiters = new Set<() => void>();
  private admitting = 0;
  private isBusy = false;
  /** Set while the line is worked off. */
  private work: Promise<void> | null = null;
  private thread: Thread | null = null;
  /** With those that are about to end. */
  private readonly threads = new Set<Thread>();
  private idle: NodeJS.Timeout | undefined;
  private closing: Promise<void> | null = null;

  constructor(config: Config, options: ContextAccessOptions = {}) {
    this.config = config;
    this.options = { ...DEFAULTS, ...options };
    this.memory = new WorkBudget(this.options.maxWaitingBytes);
  }

  /** Counts as a use of the entry, which is then kept longer. */
  async get<Table extends PayloadTable>(table: Table, key: ContextKeys[Table], request: ContextRequest): Promise<ContextEntry<Table> | null> {
    return this.read("get", table, key, request);
  }

  /** Changes nothing, neither the time of the last use nor the expiry. */
  async peek<Table extends PayloadTable>(table: Table, key: ContextKeys[Table], request: ContextRequest): Promise<ContextEntry<Table> | null> {
    return this.read("peek", table, key, request);
  }

  /**
   * Like get(), for a payload that counts in the reader's own allowance. Only
   * small request metadata is reserved while waiting; the payload size is
   * reserved when the worker serves the read and handed over with the entry.
   */
  async getWithin<Table extends PayloadTable>(table: Table, key: ContextKeys[Table], { maxBytes, work }: ContextBounds, { store, signal }: ContextRequest): Promise<HeldEntry<Table> | null> {
    if (store === false) return null;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_ENTRY_BYTES) throw new RangeError("The ceiling of a read is a whole number of bytes, up to the size of the largest entry.");
    const found = await this.within<Answer<Table>>({ call: "get", table, key: { ...key }, maxBytes }, READ_INPUT_BYTES, maxBytes, ({ payload }) => payload.byteLength, work, this.options.readMs, signal);
    return found && { ...entryOf(found.value), memory: found.memory };
  }

  /**
   * Like peek(), for a payload that counts in the reader's own allowance. Only
   * small request metadata is reserved while waiting; the payload size is
   * reserved when the worker serves the read and handed over with the entry.
   */
  async peekWithin<Table extends PayloadTable>(table: Table, key: ContextKeys[Table], { maxBytes, work }: ContextBounds, { store, signal }: ContextRequest): Promise<HeldEntry<Table> | null> {
    if (store === false) return null;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_ENTRY_BYTES) throw new RangeError("The ceiling of a read is a whole number of bytes, up to the size of the largest entry.");
    const found = await this.within<Answer<Table>>({ call: "peek", table, key: { ...key }, maxBytes }, READ_INPUT_BYTES, maxBytes, ({ payload }) => payload.byteLength, work, this.options.readMs, signal);
    return found && { ...entryOf(found.value), memory: found.memory };
  }

  /** What one issuer has given to one session, the newest first. It is bounded and reserved like peekWithin(), and counts as no use either. A list proves nothing yet. */
  async issuedWithin(scope: IssuerScope, { maxEntries, work }: { maxEntries: number; work: WorkBudget }, { store, signal }: ContextRequest): Promise<HeldList | null> {
    if (store === false) return null;
    const found = await this.within<IssuedEntry[]>({ call: "issued", scope: { ...scope }, limit: maxEntries }, LISTED_BYTES, maxEntries * LISTED_BYTES, (entries) => entries.length * LISTED_BYTES, work, this.options.readMs, signal, true);
    return found && { entries: found.value, memory: found.memory };
  }

  /**
   * Those of the listed entries whose payloads prove what the list says, see
   * ContextStore.verified(). No payload comes to this thread. The other one has
   * one at a time, so the largest is reserved together with the list.
   */
  async verifiedWithin(scope: IssuerScope, entries: readonly IssuedEntry[], work: WorkBudget, { store, signal }: ContextRequest): Promise<HeldList | null> {
    if (store === false) return null;
    const largest = entries.reduce((most, { size_bytes: size }) => Math.max(most, size), 0);
    const inputBytes = Math.max(LISTED_BYTES, entries.length * LISTED_BYTES);
    const found = await this.within<IssuedEntry[]>({ call: "verified", scope: { ...scope }, entries }, inputBytes, largest + entries.length * LISTED_BYTES, ({ length }) => length * LISTED_BYTES, work, this.options.readMs, signal, true);
    return found && { entries: found.value, memory: found.memory };
  }

  /** Marks parts of answers that their issuer does not accept any more. Says for each one whether the store has that now. */
  async reject(parts: readonly IssuedPart[], { store, signal }: ContextRequest): Promise<boolean[]> {
    const nothing = parts.map(() => false);
    if (store === false) return nothing;
    const deadline = Date.now() + this.options.writeMs;
    const bytes = parts.length * LISTED_BYTES;
    const memory = this.tryAdmit(bytes, signal) ?? (await this.waitAdmit(bytes, deadline, signal));
    return ((await this.enqueue({ call: "reject", parts: parts.map(({ key, digest }) => ({ key: { ...key }, digest })) }, [], bytes, memory, deadline, signal)) as boolean[] | null) ?? nothing;
  }

  /** Copies the payload once admitted. False if it was not to be stored, or cannot be because of its size. */
  async put<Table extends PayloadTable>(table: Table, key: ContextKeys[Table], fields: ContextFields[Table], payload: Uint8Array, { store, signal }: ContextRequest): Promise<boolean> {
    if (store === false || !isStorable(this.config, payload.byteLength)) return false;
    const deadline = Date.now() + this.options.writeMs;
    const memory = this.tryAdmit(payload.byteLength, signal) ?? (await this.waitAdmit(payload.byteLength, deadline, signal));
    const copy = new Uint8Array(payload);
    return (await this.enqueue({ call: "put", table, key: { ...key }, fields: { ...fields }, payload: copy }, [copy.buffer], payload.byteLength, memory, deadline, signal)) as boolean;
  }

  /** Refreshes live CCR entries referenced by a committed or replayed prefix snapshot. */
  async refreshCcr(keyId: string, hashes: readonly string[], minExpiresAt: number, { store, signal }: ContextRequest): Promise<number> {
    if (store === false || hashes.length === 0) return 0;
    const deadline = Date.now() + this.options.writeMs;
    const bytes = hashes.length * LISTED_BYTES;
    const memory = this.tryAdmit(bytes, signal) ?? (await this.waitAdmit(bytes, deadline, signal));
    return ((await this.enqueue({ call: "refreshCcr", keyId, hashes: [...hashes], minExpiresAt }, [], bytes, memory, deadline, signal)) as number | null) ?? 0;
  }

  /** Resolves the best matching live prefix snapshot within `work`, returning its payload reservation to the caller. */
  async resolvePrefixWithin(scope: PrefixScope, itemHashes: readonly string[], { maxBytes, work }: ContextBounds, { store, signal }: ContextRequest): Promise<HeldResolvedPrefix | null> {
    if (store === false || itemHashes.length === 0) return null;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_ENTRY_BYTES) throw new RangeError("The ceiling of a read is a whole number of bytes, up to the size of the largest entry.");
    const inputBytes = Math.max(LISTED_BYTES, itemHashes.length * 64 + LISTED_BYTES);
    const found = await this.within<Omit<ResolvedPrefixRow, "payload"> & { payload: Uint8Array<ArrayBuffer> }>(
      { call: "resolvePrefix", scope: { ...scope }, itemHashes: [...itemHashes], maxBytes },
      inputBytes,
      maxBytes,
      ({ payload }) => payload.byteLength,
      work,
      this.options.readMs,
      signal,
    );
    return found && { ...found.value, payload: Buffer.from(found.value.payload.buffer), memory: found.memory };
  }

  /** Commits a forwarded prefix snapshot atomically using compare-and-swap on the base lineage. */
  async commitPrefix(input: CommitPrefixInput, { store, signal }: ContextRequest): Promise<CommitPrefixOutcome> {
    const skipped: CommitPrefixOutcome = { committed: false, lineageId: null, turnSeq: null, forked: false, deduplicated: false };
    if (store === false || input.prefixHash === "" || !isStorable(this.config, input.payload.byteLength)) return skipped;
    const deadline = Date.now() + this.options.writeMs;
    const memory = this.tryAdmit(input.payload.byteLength, signal) ?? (await this.waitAdmit(input.payload.byteLength, deadline, signal));
    const copy = new Uint8Array(input.payload);
    const outcome = (await this.enqueue(
      { call: "commitPrefix", input: { ...input, scope: { ...input.scope }, ccrHashes: [...input.ccrHashes], payload: copy } },
      [copy.buffer],
      input.payload.byteLength,
      memory,
      deadline,
      signal,
    )) as Omit<CommitPrefixOutcome, "payload"> & { payload?: Uint8Array<ArrayBuffer> };
    const { payload, ...rest } = outcome;
    return payload ? { ...rest, payload: Buffer.from(payload.buffer) } : rest;
  }

  /**
   * Like `commitPrefix()`, bounding any deduplicated winning payload returned
   * from the worker thread inside `work` and handing the reservation to the caller.
   */
  async commitPrefixWithin(input: CommitPrefixInput, { maxBytes, work }: ContextBounds, { store, signal }: ContextRequest): Promise<HeldCommitPrefix> {
    const skipped: HeldCommitPrefix = { committed: false, lineageId: null, turnSeq: null, forked: false, deduplicated: false, memory: null };
    if (store === false || input.prefixHash === "" || !isStorable(this.config, input.payload.byteLength)) return skipped;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_ENTRY_BYTES) throw new RangeError("The ceiling of a read is a whole number of bytes, up to the size of the largest entry.");
    if (input.payload.byteLength > this.options.maxWaitingBytes || maxBytes > work.capacity && input.payload.byteLength > work.capacity) {
      throw failure("context_busy");
    }
    const deadline = Date.now() + this.options.writeMs;
    const inputMemory = this.tryAdmit(input.payload.byteLength, signal) ?? (await this.waitAdmit(input.payload.byteLength, deadline, signal));
    let handedOver: Reservation | null = null;
    const replySpec: ReplySpec = {
      ceiling: maxBytes,
      work,
      sizeOf: (value) => {
        const outcome = value as Omit<CommitPrefixOutcome, "payload"> & { payload?: Uint8Array<ArrayBuffer> };
        return outcome.committed && outcome.payload ? outcome.payload.byteLength : 0;
      },
    };
    const copy = new Uint8Array(input.payload);
    const outcome = (await this.enqueue(
      { call: "commitPrefix", input: { ...input, scope: { ...input.scope }, ccrHashes: [...input.ccrHashes], payload: copy, maxBytes } },
      [],
      input.payload.byteLength,
      inputMemory,
      deadline,
      signal,
      replySpec,
      (_value, callerMemory) => {
        handedOver = callerMemory;
      },
    )) as Omit<CommitPrefixOutcome, "payload"> & { payload?: Uint8Array<ArrayBuffer> };
    const { payload, ...rest } = outcome;
    const handed = handedOver as Reservation | null;
    if (!rest.committed) {
      handed?.release();
      return { ...rest, ...(payload ? { payload: Buffer.from(payload.buffer) } : {}), memory: null };
    }
    return {
      ...rest,
      ...(payload ? { payload: Buffer.from(payload.buffer) } : {}),
      memory: handed,
    };
  }

  /** Carries out what was accepted, as far as that is possible within a few seconds. Call it after the last request has ended. */
  close(): Promise<void> {
    return (this.closing ??= this.shutDown());
  }

  /** A question whose answer counts in the reader's own allowance. */
  private async within<Value>(
    message: ContextMessage,
    inputBytes: number,
    ceiling: number,
    sizeOf: (value: Value) => number,
    work: WorkBudget,
    ms: number,
    signal: AbortSignal | undefined,
    fixed = false,
  ): Promise<{ value: Value; memory: Reservation } | null> {
    if (fixed && (ceiling > this.options.maxWaitingBytes - inputBytes || ceiling > work.capacity)) {
      throw failure("context_busy");
    }
    const deadline = Date.now() + ms;
    const inputMemory = this.tryAdmit(inputBytes, signal) ?? (await this.waitAdmit(inputBytes, deadline, signal));
    let handedOver: Reservation | null = null;
    const replySpec: ReplySpec = {
      ceiling,
      work,
      fixed,
      sizeOf: (value) => (value === null ? 0 : sizeOf(value as Value)),
    };
    const value = (await this.enqueue(
      message,
      [],
      inputBytes,
      inputMemory,
      deadline,
      signal,
      replySpec,
      (answer, callerMemory) => {
        if (answer !== null) handedOver = callerMemory;
      },
    )) as Value | null;
    return value === null ? null : { value, memory: handedOver! };
  }

  private async read<Table extends PayloadTable>(call: "get" | "peek", table: Table, key: ContextKeys[Table], { store, signal }: ContextRequest): Promise<ContextEntry<Table> | null> {
    if (store === false) return null;
    const deadline = Date.now() + this.options.readMs;
    const inputMemory = this.tryAdmit(READ_INPUT_BYTES, signal) ?? (await this.waitAdmit(READ_INPUT_BYTES, deadline, signal));
    const maxBytes = Math.min(MAX_ENTRY_BYTES, this.options.maxWaitingBytes);
    const replySpec: ReplySpec = {
      ceiling: maxBytes,
      sizeOf: (value) => (value === null ? 0 : (value as Answer<Table>).payload.byteLength),
    };
    const found = (await this.enqueue({ call, table, key: { ...key }, maxBytes }, [], READ_INPUT_BYTES, inputMemory, deadline, signal, replySpec)) as Answer<Table> | null;
    return found && entryOf(found);
  }

  private tryAdmit(bytes: number, signal: AbortSignal | undefined): Reservation | null {
    if (this.closing) throw failure("context_unavailable");
    signal?.throwIfAborted();
    if (bytes > this.options.maxWaitingBytes) throw failure("context_busy");
    if (this.line.length + (this.isBusy ? 1 : 0) + this.admitting >= this.options.maxWaiting) throw failure("context_busy");
    const memory = this.memory.reservation();
    if (memory.hold(bytes)) return memory;
    memory.release();
    return null;
  }

  private async waitAdmit(bytes: number, deadline: number, signal: AbortSignal | undefined): Promise<Reservation> {
    const memory = this.memory.reservation();
    this.admitting += 1;
    try {
      while (!memory.hold(bytes)) {
        if (this.closing) throw failure("context_unavailable");
        signal?.throwIfAborted();
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw failure("context_busy");
        await waitForBudget(this.memory, undefined, remaining, signal, this.closeWaiters);
      }
      if (this.closing) {
        memory.release();
        throw failure("context_unavailable");
      }
      signal?.throwIfAborted();
      return memory;
    } catch (error) {
      memory.release();
      throw error;
    } finally {
      this.admitting -= 1;
    }
  }

  /** "onAnswer" is called with the answer, unless the request was given up before it came. */
  private enqueue(
    message: ContextMessage,
    transfer: ArrayBuffer[],
    inputBytes: number,
    inputMemory: Reservation,
    deadline: number,
    signal: AbortSignal | undefined,
    replySpec?: ReplySpec,
    onAnswer: (value: unknown, callerMemory: Reservation | null) => void = () => undefined,
  ): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      const job: Job = {
        message,
        transfer,
        inputBytes,
        inputMemory,
        replySpec,
        deadline,
        signal,
        settled: false,
        onAnswer,
        resolve,
        reject,
      };
      const leave = (error: unknown) => {
        if (job.settled) return;
        // The thread may have begun with it. Its memory is then needed until the answer.
        if (this.take(job)) inputMemory.release();
        job.reject(error);
      };
      const cancel = () => leave(signal!.reason);
      const timer = setTimeout(() => leave(failure("context_timeout")), Math.max(0, deadline - Date.now()));
      signal?.addEventListener("abort", cancel, { once: true });
      const settle = () => {
        job.settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      };
      job.resolve = (value) => {
        if (job.settled) return;
        settle();
        resolve(value);
      };
      job.reject = (error) => {
        if (job.settled) return;
        settle();
        reject(error);
      };
      this.line.push(job);
      this.work ??= this.workOff();
    });
  }

  /** Removes a request from the line. False if it is not there any more. */
  private take(job: Job): boolean {
    const at = this.line.indexOf(job);
    if (at !== -1) this.line.splice(at, 1);
    return at !== -1;
  }

  private async runJob(thread: Thread, job: Job): Promise<{ value: unknown; callerMemory: Reservation | null }> {
    const { replySpec } = job;
    if (!replySpec) {
      return { value: await thread.call(job.message, job.transfer), callerMemory: null };
    }
    const callerWork = replySpec.work;
    const maxReplyBytes = this.options.maxWaitingBytes - job.inputBytes;
    const reservePair = (bytes: number): { replyMem: Reservation; callerMem: Reservation | null } | null => {
      const replyMem = this.memory.reservation();
      const callerMem = callerWork ? callerWork.reservation() : null;
      if (replyMem.hold(bytes) && (!callerMem || callerMem.hold(bytes))) {
        return { replyMem, callerMem };
      }
      replyMem.release();
      callerMem?.release();
      return null;
    };
    const awaitPair = async (bytes: number): Promise<{ replyMem: Reservation; callerMem: Reservation | null }> => {
      if (bytes > maxReplyBytes || (callerWork && bytes > callerWork.capacity)) {
        throw failure("context_busy");
      }
      for (;;) {
        const pair = reservePair(bytes);
        if (pair) return pair;
        if (job.settled) throw job.signal?.aborted ? job.signal.reason : failure("context_timeout");
        const remaining = job.deadline - Date.now();
        if (remaining <= 0) throw failure("context_busy");
        await waitForBudget(this.memory, callerWork, remaining, job.signal);
      }
    };

    let targetBytes = replySpec.fixed
      ? replySpec.ceiling
      : Math.min(replySpec.ceiling, this.memory.available, callerWork ? callerWork.available : Infinity);
    let heldPair: { replyMem: Reservation; callerMem: Reservation | null };
    if (replySpec.fixed) {
      heldPair = await awaitPair(targetBytes);
    } else {
      const initial = targetBytes > 0 ? reservePair(targetBytes) : null;
      if (initial) {
        heldPair = initial;
      } else {
        targetBytes = 0;
        heldPair = { replyMem: this.memory.reservation(), callerMem: callerWork ? callerWork.reservation() : null };
      }
    }

    for (let attempt = 0; attempt <= MAX_SIZE_RETRIES; attempt += 1) {
      const { replyMem, callerMem } = heldPair;
      const msg = withBudgetBytes(job.message, replySpec.fixed ? undefined : targetBytes);
      try {
        const value = await thread.call(msg, attempt === 0 ? job.transfer : []);
        const actual = replySpec.sizeOf ? replySpec.sizeOf(value) : 0;
        replyMem.release();
        if (callerMem) {
          if (value !== null && !job.settled) {
            if (!callerMem.hold(actual)) {
              callerMem.release();
              throw failure("context_busy");
            }
            return { value, callerMemory: callerMem };
          }
          callerMem.release();
        }
        return { value, callerMemory: null };
      } catch (error) {
        replyMem.release();
        callerMem?.release();
        if (error instanceof NeedBytesReply && !replySpec.fixed && attempt < MAX_SIZE_RETRIES) {
          if (job.settled) throw error;
          // Ensure we hold at least the reported size before re-issuing.
          const needed = Math.min(replySpec.ceiling, error.bytes);
          if (needed > maxReplyBytes || (callerWork && needed > callerWork.capacity)) {
            throw failure("context_busy");
          }
          heldPair = await awaitPair(needed);
          targetBytes = needed;
          continue;
        }
        throw error;
      }
    }
    throw failure("context_busy");
  }

  private async workOff(): Promise<void> {
    clearTimeout(this.idle);
    for (let job = this.line[0]; job; job = this.line[0]) {
      let handedOver = false;
      let callerMemory: Reservation | null = null;
      try {
        if (!this.thread && job.message.call !== "put" && job.message.call !== "commitPrefix" && (await isMissing(this.config.context.path))) {
          this.take(job);
          job.onAnswer(null, null);
          job.resolve(null);
          continue;
        }
        // Whoever has left the line meanwhile needs no thread.
        if (this.line[0] !== job) continue;
        const thread = (this.thread ??= this.start());
        await thread.ready;
        if (!this.take(job)) continue;
        this.isBusy = true;
        const result = await this.runJob(thread, job);
        callerMemory = result.callerMemory;
        if (!job.settled) {
          job.onAnswer(result.value, callerMemory);
          handedOver = callerMemory !== null;
          job.resolve(result.value);
        }
      } catch (error) {
        this.take(job);
        job.reject(error instanceof NeedBytesReply ? failure("context_busy") : error);
      } finally {
        this.isBusy = false;
        if (!handedOver) callerMemory?.release();
        if (!this.line.includes(job)) job.inputMemory.release();
      }
    }
    this.work = null;
    if (!this.closing) this.idle = setTimeout(() => this.rest(), this.options.idleMs).unref();
  }

  private start(): Thread {
    const thread = new Thread(this.config, (ended) => {
      this.threads.delete(ended);
      if (this.thread === ended) this.thread = null;
    });
    this.threads.add(thread);
    return thread;
  }

  private rest(): void {
    void this.thread?.stop();
    this.thread = null;
  }

  private async shutDown(): Promise<void> {
    clearTimeout(this.idle);
    for (const wake of [...this.closeWaiters]) wake();
    this.closeWaiters.clear();
    let timer: NodeJS.Timeout | undefined;
    const patience = new Promise((resolve) => (timer = setTimeout(resolve, CLOSE_MS)));
    const orderly = async () => {
      await this.work;
      await Promise.all([...this.threads].map((thread) => thread.stop()));
    };
    await Promise.race([orderly(), patience]);
    clearTimeout(timer);
    for (const job of this.line.splice(0)) {
      job.inputMemory.release();
      job.reject(failure("context_unavailable"));
    }
    await Promise.all([...this.threads].map((thread) => thread.terminate()));
  }
}

function withBudgetBytes(message: ContextMessage, budgetBytes: number | undefined): ContextMessage {
  if (budgetBytes === undefined) return message;
  if (message.call === "get" || message.call === "peek" || message.call === "resolvePrefix") {
    return { ...message, budgetBytes };
  }
  if (message.call === "commitPrefix") {
    return { ...message, input: { ...message.input, budgetBytes } };
  }
  return message;
}

function waitForBudget(primary: WorkBudget, secondary: WorkBudget | undefined, timeoutMs: number, signal: AbortSignal | undefined, closeWaiters?: Set<() => void>): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      offPrimary();
      offSecondary();
      closeWaiters?.delete(onWake);
      signal?.removeEventListener("abort", onAbort);
    };
    const onWake = () => {
      done();
      resolve();
    };
    const onAbort = () => {
      done();
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      done();
      reject(failure("context_busy"));
    }, Math.max(1, timeoutMs));
    const offPrimary = primary.onRelease(onWake);
    const offSecondary = secondary ? secondary.onRelease(onWake) : () => undefined;
    closeWaiters?.add(onWake);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** An entry as it comes from the thread, with a buffer of its own. */
interface Answer<Table extends PayloadTable> {
  fields: ContextFields[Table];
  payload: Uint8Array<ArrayBuffer>;
}

function entryOf<Table extends PayloadTable>({ fields, payload }: Answer<Table>): ContextEntry<Table> {
  return { fields, payload: Buffer.from(payload.buffer) };
}

async function isMissing(path: string): Promise<boolean> {
  try {
    await stat(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}
