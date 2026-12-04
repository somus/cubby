/* oxlint-disable max-classes-per-file -- the two terminal failures of a streamed Upload (BlobAccess.streamUpload) */

/**
 * A streamed message has `STREAM_FIXED_MS` plus its size at `STREAM_FLOOR_RATE` to finish
 * (ADR 0016, docs/adr/0016-import-bounds.md). The fixed part covers the first byte of a fresh
 * object (up to 1.5 s measured), the put's completion (about 1 s) and slow stretches (up to 4 s).
 * The floor rate, 1 MB/s, is 3 to 4 times below the slowest single runs measured across regions
 * (4.4 MB/s for this primitive): a 200 MB message gets 220 s, inside the 11-minute hard deadline.
 */
const STREAM_FIXED_MS = 20_000;
/** Bytes per millisecond: 1 MB/s. */
export const STREAM_FLOOR_RATE = 1000;

/** The milliseconds a streamed message of `size` bytes has to finish. */
export const streamDeadline = (size: number): number =>
  STREAM_FIXED_MS + size / STREAM_FLOOR_RATE;

/**
 * The Upload does not match its record: its bytes do not hash to the recorded SHA-256 (R2's
 * `BadDigest`, or the parse-only read's own hash), its size differs, or the record is malformed.
 * Nothing new was stored under the hash. Terminal: a retry meets the same bytes.
 */
export class UploadDigestError extends Error {
  override readonly name = "UploadDigestError";
}

/** The message did not stream within its scaled deadline; its get and put were abandoned. Terminal. */
export class StreamDeadlineError extends Error {
  override readonly name = "StreamDeadlineError";
  /** The deadline missed, in milliseconds. */
  readonly deadline: number;

  constructor(deadline: number) {
    super(`the message did not stream within ${Math.ceil(deadline / 1000)} s`);
    this.deadline = deadline;
  }
}

/** A streamed blob's scaled deadline, kept over each I/O step of its work (`withinDeadline`). */
export interface Deadline {
  /** `step`, or `StreamDeadlineError` once the deadline passes first or by the time it settles. */
  within: <T>(step: Promise<T>) => Promise<T>;
  /** `step`, or `StreamDeadlineError` once the timer fires first: a step that settles is kept. */
  race: <T>(step: Promise<T>) => Promise<T>;
  /** Aborts with `StreamDeadlineError` once the deadline passes. */
  signal: AbortSignal;
}

/**
 * Runs `work` within `streamDeadline(size)`, kept as the import primitive keeps it: by a timer, and
 * after each step by the clock, since a timer can wait while I/O is ready all along.
 */
export const withinDeadline = async <T>(
  size: number,
  now: () => number,
  work: (deadline: Deadline) => Promise<T>
): Promise<T> => {
  const ms = streamDeadline(size);
  const endAt = now() + ms;
  const controller = new AbortController();
  const expire = (): void => controller.abort(new StreamDeadlineError(ms));
  // oxlint-disable-next-line promise/avoid-new -- settled by the timer or the clock
  const expired = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener(
      "abort",
      () => reject(controller.signal.reason),
      { once: true }
    );
  });
  // Raced against each step; a deadline passing between steps is no unhandled rejection.
  // oxlint-disable-next-line promise/prefer-await-to-then -- only marks it handled
  expired.catch(() => null);
  const timer = setTimeout(expire, ms);
  try {
    return await work({
      race: (step) => Promise.race([step, expired]),
      signal: controller.signal,
      within: async (step) => {
        const value = await Promise.race([step, expired]);
        if (now() > endAt) {
          expire();
        }
        controller.signal.throwIfAborted();
        return value;
      },
    });
  } finally {
    clearTimeout(timer);
  }
};
