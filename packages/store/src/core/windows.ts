// Account-sized work a window of keys at a time (ADR 0050): a restore's finish repairs and checks
// the store in pages, each one window of one key space, so no alarm reads the whole Account.
import type { Db } from "@cubby/sql";

export type Key = number | string;

/** The keys after the first, up to and including the second. */
export type Window = readonly [after: Key, upTo: Key];

/**
 * Keys a step pages over: `next` selects them as `key` in order after one parameter. A window ends
 * `size` rows on, the last at `last`, so the windows cover every key, those of rows `next` does not
 * list included.
 */
export interface KeySpace {
  first: Key;
  last: Key;
  next: string;
  size: number;
}

/** Ids stay below 2^53 (invariant 8). */
const MAX_ID = 2 ** 53;

/**
 * Before every key: an id at or below zero, which only a corrupt row holds, is still in the first
 * window, and so is any text, a blob hash `''` included, as SQLite sorts every number before text.
 */
const MIN_KEY = -MAX_ID;

/**
 * Rows of an Account-sized table one window holds. The dearest set-based step over 250k Emails
 * took 460 ms whole (local workerd, 2026-10-29): about 18 ms a window.
 */
const WINDOW_ROWS = 10_000;

/** Email ids, by the Emails. */
export const EMAIL_KEYS: KeySpace = {
  first: MIN_KEY,
  last: MAX_ID,
  next: "SELECT id AS key FROM emails WHERE id > ? ORDER BY id",
  size: WINDOW_ROWS,
};

/** Thread ids, by the Emails: a window holds whole Threads, about as many Emails as its size. */
export const THREAD_KEYS: KeySpace = {
  first: MIN_KEY,
  last: MAX_ID,
  next: "SELECT threadId AS key FROM emails WHERE threadId > ? ORDER BY threadId",
  size: WINDOW_ROWS,
};

/**
 * Thread ids for the work over own `$seen` rows (ADR 0024): a quarter the Emails of `THREAD_KEYS`,
 * as each Email may have a row for each of several viewer ids.
 */
export const OWN_THREAD_KEYS: KeySpace = { ...THREAD_KEYS, size: 2500 };

/** Message blob hashes: none sorts after the last code point. */
export const BLOB_KEYS: KeySpace = {
  first: MIN_KEY,
  last: "\u{10FFFF}",
  next: "SELECT hash AS key FROM blobs WHERE hash > ? ORDER BY hash",
  size: WINDOW_ROWS,
};

/** Contact card ids: each card is put together in JavaScript, so fewer to a window. */
export const CARD_KEYS: KeySpace = {
  first: MIN_KEY,
  last: MAX_ID,
  next: "SELECT id AS key FROM cards WHERE id > ? ORDER BY id",
  size: 250,
};

/** Viewer ids of own `$seen` (ADR 0024): one a window, as each may hold a row of every Email. */
export const VIEWER_KEYS: KeySpace = {
  first: MIN_KEY,
  last: MAX_ID,
  next: "SELECT viewerId AS key FROM seen_viewers WHERE viewerId > ? ORDER BY viewerId",
  size: 1,
};

/** Every key of a space, one window. */
export const whole = (keys: KeySpace): Window => [keys.first, keys.last];

/** Every id: also the window of a step that pages over no key space. */
export const EVERY_ID: Window = whole(EMAIL_KEYS);

/** SQL: `column` within a window, its two parameters after it. */
export const within = (column: string): string =>
  `${column} > ? AND ${column} <= ?`;

/** The end of the window after `after`: `size` rows on, or the space's last key when fewer remain. */
export const windowEnd = (
  db: Db,
  keys: KeySpace,
  after: Key,
  size = keys.size
): Key =>
  db.exec<{ key: Key }>(`${keys.next} LIMIT 1 OFFSET ?`, after, size - 1)[0]
    ?.key ?? keys.last;

/**
 * A step of paged work that writes, over each window of `keys` in turn or once without them. Its
 * `name` tells a saved position in a list of steps from one in another list (`stepsPrint`).
 */
export interface RepairStep<C = unknown> {
  keys?: KeySpace;
  name: string;
  run: (db: Db, window: Window, context: C) => void;
}

/** A step of paged work that checks, returning its violations. */
export interface CheckStep<C = unknown> {
  keys?: KeySpace;
  name: string;
  check: (db: Db, window: Window, context: C) => string[];
}

export type PagedStep<C = unknown> = RepairStep<C> | CheckStep<C>;

/**
 * A print of a list of steps, their names in order: a position saved with it is a position in the
 * same list, after a deploy as before. A step whose keys or work change takes a new name.
 */
export const stepsPrint = (steps: readonly PagedStep<never>[]): string =>
  steps.map((step) => step.name).join(",");

/** Runs a step over one window: a check's violations, none for a repair. */
export const runStep = <C>(
  db: Db,
  step: PagedStep<C>,
  window: Window,
  context: C
): string[] => {
  if ("check" in step) {
    return step.check(db, window, context);
  }
  step.run(db, window, context);
  return [];
};

/** Runs each step over its whole key space at once, in order; the violations they return. */
export const runWhole = <C>(
  db: Db,
  steps: readonly PagedStep<C>[],
  context: C
): string[] =>
  steps.flatMap((step) =>
    runStep(db, step, step.keys ? whole(step.keys) : EVERY_ID, context)
  );

/**
 * SQL: the own `$seen` row `s` is one of an Email in a window of Threads, the window's two
 * parameters after it. The rows are found by their Emails: a join from the viewer ids reads every
 * row of each.
 */
export const OWN_ROWS_IN_THREADS = `s.emailId IN (SELECT id FROM emails WHERE ${within("threadId")})`;
