// A deadline for outbound fetches that ends with the fetch. `AbortSignal.timeout` keeps its timer
// pending after the work settles, and a pending timer holds a Durable Object's invocation open, and
// billed, for the rest of the timeout.

/**
 * Runs `work` with a signal that aborts with a `TimeoutError` after `ms`, as `AbortSignal.timeout`
 * would, and clears the timer as soon as `work` settles.
 */
export const withTimeout = async <T>(
  ms: number,
  work: (signal: AbortSignal) => Promise<T>
): Promise<T> => {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(
      new DOMException("The operation timed out.", "TimeoutError")
    );
  }, ms);
  try {
    return await work(controller.signal);
  } finally {
    clearTimeout(timer);
  }
};

/** `promise`'s value, or `late` once `ms` have passed first; the timer is cleared either way. */
export const raceTimer = async <T, L>(
  promise: Promise<T>,
  ms: number,
  late: L
): Promise<T | L> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // oxlint-disable-next-line promise/avoid-new -- settled by the timer
  const expired = new Promise<L>((resolve) => {
    timer = setTimeout(() => resolve(late), Math.max(0, ms));
  });
  try {
    return await Promise.race([promise, expired]);
  } finally {
    clearTimeout(timer);
  }
};
