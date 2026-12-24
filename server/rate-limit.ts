export interface LimitOptions {
  perClient: number;
  overall: number;
  /** Time to regain one attempt. */
  refillMs: number;
  maxClients: number;
}

interface Bucket {
  used: number;
  at: number;
}

/** Token buckets with an overall cap, so many addresses cannot bypass it or grow memory. */
export class AttemptLimiter {
  private readonly options: LimitOptions;
  private readonly now: () => number;
  private readonly clients = new Map<string, Bucket>();
  private readonly total: Bucket = { used: 0, at: 0 };

  constructor(options: LimitOptions, now: () => number = Date.now) {
    this.options = options;
    this.now = now;
  }

  get size(): number {
    return this.clients.size;
  }

  /** Consumes one attempt. Returns 0 when allowed, otherwise milliseconds to wait. */
  take(client: string): number {
    const { perClient, overall, maxClients } = this.options;
    const bucket = this.clients.get(client) ?? { used: 0, at: this.now() };
    this.clients.delete(client);
    this.clients.set(client, bucket);
    if (this.clients.size > maxClients) {
      const oldest = this.clients.keys().next().value;
      if (oldest !== undefined) this.clients.delete(oldest);
    }
    const wait = Math.max(this.wait(bucket, perClient), this.wait(this.total, overall));
    if (wait > 0) return wait;
    bucket.used += 1;
    this.total.used += 1;
    return 0;
  }

  reset(client: string): void {
    this.clients.delete(client);
  }

  private wait(bucket: Bucket, capacity: number): number {
    const now = this.now();
    bucket.used = Math.max(0, bucket.used - (now - bucket.at) / this.options.refillMs);
    bucket.at = now;
    return bucket.used + 1 <= capacity ? 0 : Math.ceil((bucket.used + 1 - capacity) * this.options.refillMs);
  }
}
