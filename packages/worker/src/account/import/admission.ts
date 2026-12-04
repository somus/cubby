// The Account's admission for Email/import preparation. A preparation reads, writes and parses
// Uploads outside the operation queue, and its records stay in memory until its commits run in the
// queue. One lease per Account bounds both: a request holds it from the start of its preparation
// until its commits and the cleanup of its writes are done.

/**
 * How long a request waits for the lease before it runs unprepared in the queue. One preparation of
 * 50 messages takes a few seconds and never more than `PREPARE_DEADLINE`; a lease held longer is
 * held by commits waiting behind a slow operation, which the request would wait behind anyway.
 */
export const LEASE_WAIT = 30_000;

interface Waiter {
  grant: (release: () => void) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** One import preparation-and-commit at a time, granted in arrival order. */
export class ImportAdmission {
  #held = false;
  readonly #waiting: Waiter[] = [];

  /**
   * The lease, as the function that releases it (calling it again does nothing), once no earlier
   * request holds it; or null when `LEASE_WAIT` milliseconds pass first.
   */
  acquire(): Promise<(() => void) | null> {
    if (!this.#held) {
      this.#held = true;
      return Promise.resolve(this.#release());
    }
    // oxlint-disable-next-line promise/avoid-new -- settled by a release or the timer
    return new Promise((resolve) => {
      const waiter: Waiter = {
        grant: resolve,
        timer: setTimeout(() => {
          const index = this.#waiting.indexOf(waiter);
          if (index !== -1) {
            this.#waiting.splice(index, 1);
          }
          resolve(null);
        }, LEASE_WAIT),
      };
      this.#waiting.push(waiter);
    });
  }

  #release(): () => void {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const next = this.#waiting.shift();
      if (next) {
        clearTimeout(next.timer);
        next.grant(this.#release());
      } else {
        this.#held = false;
      }
    };
  }
}
