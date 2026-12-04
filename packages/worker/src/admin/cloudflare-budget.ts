/* oxlint-disable no-promise-executor-return, promise/avoid-new, typescript/parameter-properties -- the bucket chains each take behind the previous one */
// The isolate's shared Cloudflare API budget. Every caller of the API takes from it: the admin client,
// placement and the Directory's analytics reads. Cloudflare allows 1,200 requests per 5 minutes per
// user, shared with the dashboard and every token; a 429 blocks every call, the dashboard's included,
// for 5 minutes (API docs, read 2026-10-13).

const WINDOW_MS = 5 * 60_000;
const MAX_REQUESTS = 1190;

const noop = (): void => undefined;

/**
 * Shared Cloudflare API budget. Every `take` is chained behind the previous one, so refill and debit
 * run one at a time and concurrent callers can never overrun the window's cap.
 */
export class TokenBucket {
  private remaining: number;
  private resetAt = 0;
  private turn: Promise<void> = Promise.resolve();

  constructor(
    private readonly max = MAX_REQUESTS,
    private readonly windowMs = WINDOW_MS
  ) {
    this.remaining = max;
  }

  async take(): Promise<void> {
    const previous = this.turn;
    let release = noop;
    this.turn = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await previous;
      const now = Date.now();
      if (now >= this.resetAt) {
        this.remaining = this.max;
        this.resetAt = now + this.windowMs;
      }
      if (this.remaining <= 0) {
        await new Promise((resolve) => setTimeout(resolve, this.resetAt - now));
        this.remaining = this.max;
        this.resetAt = Date.now() + this.windowMs;
      }
      this.remaining -= 1;
    } finally {
      release();
    }
  }
}

const bucket = new TokenBucket();

/** Takes one request from the isolate's shared Cloudflare API budget. */
export const cloudflareBudget = (): Promise<void> => bucket.take();
