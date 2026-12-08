// The state every AccountStore operation shares: the Db, the clock, the retention options and the
// in-memory marks of what moved.
import type { Db } from "@cubby/sql";

import type { Tx } from "./tx";

export const DAY_MS = 86_400_000;

/**
 * The most Emails and Thread references a merge moves (`mergeThreads`); past it the arriving Email
 * joins the largest Thread and nothing merges, so no sender can make a delivery rewrite an
 * Account's Threads in one transaction.
 */
const MERGE_MAX_ROWS = 10_000;

/** One slice of a Mailbox destroy: at most this many Memberships, within a DestroyBudget. */
export const DESTROY_SLICE = 250;

export interface StoreOptions {
  /** Clock in epoch milliseconds; injected so tests are deterministic. */
  now?: () => number;
  /** History older than this is pruned (default 30 days). */
  historyMaxAgeMs?: number;
  /** At most this many `changes` rows are kept (default 100,000). */
  historyMaxRows?: number;
  /** At most this many `tombstones` rows are kept, apart from the Changes (default 100,000). */
  tombstoneMaxRows?: number;
  /**
   * At most this many `own_changes` rows, the Changes one Subscriber alone sees, are kept, apart
   * from the shared ones (default 100,000; ADR 0033).
   */
  ownChangeMaxRows?: number;
  /** Current SQLite bytes; supplied by the Durable Object adapter and zero in node tests. */
  databaseSize?: () => number;
  /** Memberships one slice of a Mailbox destroy removes (default DESTROY_SLICE); small in guard tests. */
  destroySlice?: number;
  /** Emails and Thread references a merge may move (default MERGE_MAX_ROWS); small in guard tests. */
  mergeMaxRows?: number;
  /** Replaces the Thread merge (`mergeThreads`); only the differential merge test sets it. */
  mergeThreads?: (
    ctx: StoreContext,
    tx: Tx,
    threadIds: readonly number[]
  ) => number;
}

/**
 * The viewer: whose Own state a read or write takes, their `isSubscribed` (RFC 8621 §2: stored
 * separately per User) and their `$seen` (ADR 0024). Null is the Personal Account owner's, kept in
 * the shared rows, which is also what a call with no User behind it reads and writes. A User id is
 * that User's rows: a missing `mailbox_subscriptions` row reads as false, the RFC's default for a
 * Mailbox the User did not create in an Account that is not theirs, but as true for a Grant holder on
 * a Shared Account (ADR 0015), and a missing `user_seen` row as the shared `$seen`.
 */
export type Subscriber = string | null;

/**
 * The types a Subscriber has an own state of: Mailbox and Email (ADR 0015, ADR 0024), Calendar
 * and CalendarEvent (JMAP Calendars 4.3, 5.4), and AddressBook and ContactCard: each User's own
 * `isSubscribed` of a book, and the floor a share change sets for a sharee, who sees only part of
 * them (ADR 0031).
 */
export type OwnStateType =
  | "Mailbox"
  | "Email"
  | "Calendar"
  | "CalendarEvent"
  | "AddressBook"
  | "ContactCard"
  | "CalendarEventNotification";

/** What AccountStore holds, handed to each domain module's functions as `ctx`. */
export class StoreContext {
  readonly db: Db;
  readonly now: () => number;
  readonly historyMaxAgeMs: number;
  readonly historyMaxRows: number;
  readonly tombstoneMaxRows: number;
  readonly ownChangeMaxRows: number;
  readonly databaseSize: () => number;
  readonly destroySlice: number;
  readonly mergeMaxRows: number;
  readonly mergeThreads: StoreOptions["mergeThreads"];
  /**
   * Each Subscriber's own state of a type that moved while this store was open, by type and
   * Subscriber, with the step it moved at (`ownStatesMovedSince`), so the Account DO knows whose
   * state an operation moved without reading `mailbox_states` or `email_states`. In memory only,
   * one entry per Subscriber and type.
   */
  readonly moved = new Map<
    string,
    { subscriber: Subscriber; type: OwnStateType; at: number }
  >();
  moves = 0;
  /**
   * Each Mailbox whose HIGHESTMODSEQ a commit set while this store was open, with the commit's step
   * (`mailboxesStampedSince`), so the Account DO can name the Mailboxes an operation touched in its
   * StateChange without reading them back. In memory only, one entry per Mailbox.
   */
  readonly stamped = new Map<number, number>();
  stamps = 0;
  /**
   * What a transaction read once and uses again: the role Mailboxes' ids and the hold. No mutation
   * that reads either writes it.
   */
  readonly readOnce = new WeakMap<
    Tx,
    { aside?: { trash: number; junk: number }; hold?: boolean }
  >();

  constructor(db: Db, options: StoreOptions = {}) {
    this.db = db;
    this.now = options.now ?? Date.now;
    this.historyMaxAgeMs = options.historyMaxAgeMs ?? 30 * DAY_MS;
    this.historyMaxRows = options.historyMaxRows ?? 100_000;
    this.tombstoneMaxRows = options.tombstoneMaxRows ?? 100_000;
    this.ownChangeMaxRows = options.ownChangeMaxRows ?? 100_000;
    this.databaseSize = options.databaseSize ?? (() => 0);
    this.destroySlice = options.destroySlice ?? DESTROY_SLICE;
    this.mergeMaxRows = options.mergeMaxRows ?? MERGE_MAX_ROWS;
    this.mergeThreads = options.mergeThreads;
  }
}
