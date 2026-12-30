import { stat } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import type { Config } from "./config.ts";
import type { ContextMessage, ContextReply } from "./context-access-worker.ts";
import type { PayloadTable } from "./context-format.ts";
import { isStorable, MAX_ENTRY_BYTES, type ContextEntry, type ContextFields, type ContextKeys, type IssuedEntry, type IssuedPart, type IssuerScope } from "./context-store.ts";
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

/** Memory of one entry of a list: three digests, numbers and the object. */
const LISTED_BYTES = 512;
const DEFAULTS = { maxWaiting: 64, maxWaitingBytes: 64 * 1024 * 1024, readMs: 2_000, writeMs: 10_000, idleMs: 60_000 } satisfies ContextAccessOptions;
const CLOSE_MS = 5_000;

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

/** A request in the line. Whoever removes it from there releases its memory. */
interface Job {
  message: ContextMessage;
  transfer: ArrayBuffer[];
  memory: Pick<Reservation, "release">;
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
 * learn that there is no store. No provider key is ever created for this.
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
   * Like peek(), for a payload that counts in the reader's own allowance. That
   * much is reserved there before anything is asked, for the whole ceiling, and
   * kept until the answer is here or can no longer come. Afterwards it is
   * reduced to the size of the payload and handed over with it. Without an
   * entry, nothing stays reserved.
   */
  async peekWithin<Table extends PayloadTable>(table: Table, key: ContextKeys[Table], { maxBytes, work }: ContextBounds, { store, signal }: ContextRequest): Promise<HeldEntry<Table> | null> {
    if (store === false) return null;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_ENTRY_BYTES) throw new RangeError("The ceiling of a read is a whole number of bytes, up to the size of the largest entry.");
    const found = await this.within<Answer<Table>>({ call: "peek", table, key: { ...key }, maxBytes }, maxBytes, ({ payload }) => payload.byteLength, work, signal);
    return found && { ...entryOf(found.value), memory: found.memory };
  }

  /** What one issuer has given to one session, the newest first. It is bounded and reserved like peekWithin(), and counts as no use either. A list proves nothing yet. */
  async issuedWithin(scope: IssuerScope, { maxEntries, work }: { maxEntries: number; work: WorkBudget }, { store, signal }: ContextRequest): Promise<HeldList | null> {
    if (store === false) return null;
    const found = await this.within<IssuedEntry[]>({ call: "issued", scope: { ...scope }, limit: maxEntries }, maxEntries * LISTED_BYTES, (entries) => entries.length * LISTED_BYTES, work, signal);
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
    const found = await this.within<IssuedEntry[]>({ call: "verified", scope: { ...scope }, entries }, largest + entries.length * LISTED_BYTES, ({ length }) => length * LISTED_BYTES, work, signal);
    return found && { entries: found.value, memory: found.memory };
  }

  /** Marks parts of answers that their issuer does not accept any more. Says for each one whether the store has that now. */
  async reject(parts: readonly IssuedPart[], { store, signal }: ContextRequest): Promise<boolean[]> {
    const nothing = parts.map(() => false);
    if (store === false) return nothing;
    const memory = this.admit(parts.length * LISTED_BYTES, signal);
    return ((await this.enqueue({ call: "reject", parts: parts.map(({ key, digest }) => ({ key: { ...key }, digest })) }, [], memory, this.options.writeMs, signal)) as boolean[] | null) ?? nothing;
  }

  /** Copies the payload at once. False if it was not to be stored, or cannot be because of its size. */
  async put<Table extends PayloadTable>(table: Table, key: ContextKeys[Table], fields: ContextFields[Table], payload: Uint8Array, { store, signal }: ContextRequest): Promise<boolean> {
    if (store === false || !isStorable(this.config, payload.byteLength)) return false;
    const memory = this.admit(payload.byteLength, signal);
    const copy = new Uint8Array(payload);
    return (await this.enqueue({ call: "put", table, key: { ...key }, fields: { ...fields }, payload: copy }, [copy.buffer], memory, this.options.writeMs, signal)) as boolean;
  }

  /** Carries out what was accepted, as far as that is possible within a few seconds. Call it after the last request has ended. */
  close(): Promise<void> {
    return (this.closing ??= this.shutDown());
  }

  /** A question whose answer counts in the reader's own allowance: the ceiling while it is open, and then the size of the answer. */
  private async within<Value>(message: ContextMessage, ceiling: number, sizeOf: (value: Value) => number, work: WorkBudget, signal: AbortSignal | undefined): Promise<{ value: Value; memory: Reservation } | null> {
    const waiting = this.admit(ceiling, signal);
    const memory = work.reservation();
    if (!memory.hold(ceiling)) {
      waiting.release();
      throw failure("context_busy");
    }
    let isHandedOver = false;
    const release = () => {
      waiting.release();
      if (!isHandedOver) memory.release();
    };
    // Called only if the reader gets the answer, and in the same moment.
    const handOver = (value: unknown) => {
      if (value === null) return;
      memory.hold(sizeOf(value as Value));
      isHandedOver = true;
    };
    const value = (await this.enqueue(message, [], { release }, this.options.readMs, signal, handOver)) as Value | null;
    return value === null ? null : { value, memory };
  }

  private async read<Table extends PayloadTable>(call: "get" | "peek", table: Table, key: ContextKeys[Table], { store, signal }: ContextRequest): Promise<ContextEntry<Table> | null> {
    if (store === false) return null;
    // Nobody knows the size yet, so it counts as the largest one. A smaller allowance lets one read through at a time.
    const memory = this.admit(Math.min(MAX_ENTRY_BYTES, this.options.maxWaitingBytes), signal);
    const found = (await this.enqueue({ call, table, key: { ...key } }, [], memory, this.options.readMs, signal)) as Answer<Table> | null;
    return found && entryOf(found);
  }

  private admit(bytes: number, signal: AbortSignal | undefined): Reservation {
    if (this.closing) throw failure("context_unavailable");
    signal?.throwIfAborted();
    const memory = this.memory.reservation();
    if (this.line.length + (this.isBusy ? 1 : 0) >= this.options.maxWaiting || !memory.hold(bytes)) throw failure("context_busy");
    return memory;
  }

  /** "onAnswer" is called with the answer, unless the request was given up before it came. */
  private enqueue(message: ContextMessage, transfer: ArrayBuffer[], memory: Job["memory"], ms: number, signal: AbortSignal | undefined, onAnswer: (value: unknown) => void = () => undefined): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      const job: Job = { message, transfer, memory, resolve, reject };
      const leave = (error: unknown) => {
        // The thread may have begun with it. Its memory is then needed until the answer.
        if (this.take(job)) memory.release();
        job.reject(error);
      };
      const cancel = () => leave(signal!.reason);
      const timer = setTimeout(() => leave(failure("context_timeout")), ms);
      signal?.addEventListener("abort", cancel, { once: true });
      let isOpen = true;
      const settle = () => {
        isOpen = false;
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      };
      job.resolve = (value) => {
        if (!isOpen) return;
        settle();
        onAnswer(value);
        resolve(value);
      };
      job.reject = (error) => (settle(), reject(error));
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

  private async workOff(): Promise<void> {
    clearTimeout(this.idle);
    for (let job = this.line[0]; job; job = this.line[0]) {
      try {
        if (!this.thread && job.message.call !== "put" && (await isMissing(this.config.context.path))) {
          this.take(job);
          job.resolve(null);
          continue;
        }
        // Whoever has left the line meanwhile needs no thread.
        if (this.line[0] !== job) continue;
        const thread = (this.thread ??= this.start());
        await thread.ready;
        if (!this.take(job)) continue;
        this.isBusy = true;
        job.resolve(await thread.call(job.message, job.transfer));
      } catch (error) {
        this.take(job);
        job.reject(error);
      } finally {
        this.isBusy = false;
        if (!this.line.includes(job)) job.memory.release();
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
    let timer: NodeJS.Timeout | undefined;
    const patience = new Promise((resolve) => (timer = setTimeout(resolve, CLOSE_MS)));
    const orderly = async () => {
      await this.work;
      await Promise.all([...this.threads].map((thread) => thread.stop()));
    };
    await Promise.race([orderly(), patience]);
    clearTimeout(timer);
    for (const job of this.line.splice(0)) {
      job.memory.release();
      job.reject(failure("context_unavailable"));
    }
    await Promise.all([...this.threads].map((thread) => thread.terminate()));
  }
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
