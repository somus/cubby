// The names the staging harness gives what it makes: every User's Address, Shared Account and
// Operator app password of one run starts with `ct-<time>-<random>-`, where <time> is the run's start
// in base-36 milliseconds and <random> four base-36 digits. A run's own cleanup matches its prefix;
// the sweep of earlier runs' leftovers matches this exact shape with a start older than
// `STALE_AFTER_MS`, and nothing else.

const RUN_PREFIX = /^ct-(?<time>[0-9a-z]{8,9})-[0-9a-z]{4}-/u;

/** A run that started longer ago than this has ended, however it ended; no live run is this old. */
export const STALE_AFTER_MS = 6 * 3_600_000;

/** No run of this format started before this; an earlier time is not one of the harness's names. */
const FORMAT_SINCE = Date.parse("2026-10-01T00:00:00Z");

/** A new run's prefix, `ct-<time>-<random>-`. */
export const newRunPrefix = (
  now: number = Date.now(),
  random: () => number = Math.random
): string =>
  `ct-${now.toString(36)}-${Math.floor(random() * 36 ** 4)
    .toString(36)
    .padStart(4, "0")}-`;

/**
 * The start time a harness name carries, or null for any other name: one without the exact
 * `ct-<time>-<random>-` shape (lowercase only), or whose time is before the format existed.
 */
export const runStartOf = (name: string): number | null => {
  const time = RUN_PREFIX.exec(name)?.groups?.time;
  if (time === undefined) {
    return null;
  }
  const started = Number.parseInt(time, 36);
  return started >= FORMAT_SINCE ? started : null;
};

/** Whether `name` belongs to a harness run that started more than `STALE_AFTER_MS` before `now`. */
export const isStaleRunName = (name: string, now: number): boolean => {
  const started = runStartOf(name);
  return started !== null && started <= now - STALE_AFTER_MS;
};
