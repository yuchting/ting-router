import { AppError } from "./errors.ts";

export interface DraftLimits {
  /** Drafts that are read or tested at the same time. */
  concurrent: number;
  /** Longest wait for the complete body of one draft. The test itself has a limit of its own. */
  bodyMs: number;
}

const LIMITS: DraftLimits = { concurrent: 4, bodyMs: 10_000 };
/** Seconds after which a refused client may try again. */
export const DRAFT_RETRY_AFTER = 5;

/** The places for tests of unsaved providers in this process. */
export class DraftTests {
  readonly bodyMs: number;
  private readonly concurrent: number;
  private running = 0;

  constructor(limits: Partial<DraftLimits> = {}) {
    ({ concurrent: this.concurrent, bodyMs: this.bodyMs } = { ...LIMITS, ...limits });
  }

  /** Runs the work in a free place, which it keeps until it has ended in whatever way. Without one, nothing of it begins. */
  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.running >= this.concurrent) throw new AppError(503, "draft_tests_busy", "Too many provider tests are running. Wait until one has finished, then try again.");
    this.running += 1;
    try {
      return await work();
    } finally {
      this.running -= 1;
    }
  }
}
