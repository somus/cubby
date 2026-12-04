// One transaction's bookkeeping for the Account store: Change rows, Mailbox counter pairs, usage deltas
// and Bayes labels.
import { Panic } from "@cubby/result";
import type { OverQuota, Result } from "@cubby/result";
import type { Db, SqlValue } from "@cubby/sql";

import { contribution, sameShare, sharesOf } from "../mail/thread-counts";
import type {
  Contribution,
  Share,
  ViewerContribution,
} from "../mail/thread-counts";
import type { ChangeType } from "./migrations";

export type Op = "created" | "updated" | "destroyed";

export const MAX_ID = 2 ** 53;

/**
 * Whether `bytes` more octets stay within the Account's storage soft limit; OverQuota when not. A
 * card or event write asks it only for the octets it adds (ADR 0028).
 */
export type QuotaCheck = (bytes: number) => Result<void, OverQuota>;

/** How far a transaction moved one viewer id's difference from a Mailbox's unread counters. */
export interface ViewerDelta {
  viewerId: number;
  userId: string;
  emails: number;
  threads: number;
}

/** A viewer id with no own rows on a pair: no adjustment. */
const NO_ROWS: ViewerContribution = { adjustment: 0, userId: "" };

/** 1 when a pair is unread for a viewer id and not for every User, -1 the other way round, else 0. */
const unreadThread = (shared: number, adjustment: number): number =>
  Number(shared + adjustment > 0) - Number(shared > 0);

/**
 * Each viewer id's change of its difference from a pair's unread counters between two counts of the
 * pair: its unread Emails move by its adjustment's change; its unread Threads by whether the pair is
 * unread for it, less whether it is unread for every User. A viewer id missing from a count had no
 * rows there, so no adjustment.
 */
export const viewerDeltas = (
  before: Contribution,
  after: Contribution
): ViewerDelta[] => {
  const out: ViewerDelta[] = [];
  for (const viewerId of new Set([
    ...before.viewers.keys(),
    ...after.viewers.keys(),
  ])) {
    const was = before.viewers.get(viewerId) ?? NO_ROWS;
    const is = after.viewers.get(viewerId) ?? NO_ROWS;
    const emails = is.adjustment - was.adjustment;
    const threads =
      unreadThread(after.unread, is.adjustment) -
      unreadThread(before.unread, was.adjustment);
    if (emails !== 0 || threads !== 0) {
      out.push({ emails, threads, userId: is.userId || was.userId, viewerId });
    }
  }
  return out;
};

/** A (Mailbox, Thread) pair the transaction touched: its stored counts, and what they become. */
interface DirtyPair {
  mailboxId: number;
  threadId: number;
  before: Contribution;
  after: Contribution;
}

const copy = (c: Contribution): Contribution => ({
  total: c.total,
  unread: c.unread,
  viewers: new Map([...c.viewers].map(([id, v]) => [id, { ...v }])),
});

/** Adds `sign` times a viewer id's adjustment to a pair's; a zero sum leaves the viewer id out. */
const addViewer = (
  c: Contribution,
  viewerId: number,
  viewer: ViewerContribution,
  sign: number
): void => {
  const adjustment =
    (c.viewers.get(viewerId)?.adjustment ?? 0) + sign * viewer.adjustment;
  if (adjustment === 0) {
    c.viewers.delete(viewerId);
  } else {
    c.viewers.set(viewerId, { adjustment, userId: viewer.userId });
  }
};

export const readMeta = (db: Db, key: string): number => {
  const [row] = db.exec<{ value: SqlValue }>(
    "SELECT value FROM meta WHERE key = ?",
    key
  );
  if (!row) {
    throw new Panic({
      message: `meta key ${key} missing; was the store migrated?`,
    });
  }
  return Number(row.value);
};

/** Adds `delta` to a meta counter in place, one statement with no read first. */
export const addMeta = (db: Db, key: string, delta: number): void => {
  if (
    db.run("UPDATE meta SET value = value + ? WHERE key = ?", delta, key)
      .changes === 0
  ) {
    throw new Panic({
      message: `meta key ${key} missing; was the store migrated?`,
    });
  }
};

export const writeMeta = (db: Db, key: string, value: SqlValue): void => {
  db.run(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    key,
    value
  );
};

/** One Change a transaction records. */
export interface ChangeEntry {
  type: ChangeType;
  objectId: string;
  op: Op;
  /** Null for a Change every User sees; else the one Subscriber who sees it ('' for the owner). */
  subscriber: string | null;
  /** A sharee's floor Change (`recordFloor`): the share change already wrote their state. */
  floor?: true;
}

/** One transaction's bookkeeping: change rows, dirty counter pairs and usage deltas. */
export class Tx {
  private allocated: number | null = null;
  readonly rows = new Map<string, ChangeEntry>();
  readonly dirty = new Map<string, DirtyPair>();
  /** Each Email the transaction writes, with its Share before its first write; null when new. */
  readonly shares = new Map<number, Share | null>();
  /** Each noted Email's Share once the writes are done (`settleShares`); a gone Email has none. */
  sharesAfter = new Map<number, Share>();
  /** How far the transaction moved each Mailbox's `totalSize`, by the Shares that moved (ADR 0035). */
  readonly sizes = new Map<number, number>();
  /**
   * Mailboxes whose HIGHESTMODSEQ moves to this change id beyond those of the Emails it records
   * Changes of (ADR 0035): a Tombstone written there, or an Email of a merged Thread there.
   */
  readonly modseqMailboxes = new Set<number>();
  /** Mailboxes a new uid already set to this change id, in the same statement. */
  readonly modseqWritten = new Set<number>();
  /** Whether a Thread merge wrote `updated` Changes of the Emails it moved (`mergeThreads`). */
  mergedEmails = false;
  /** The Emails a User labelled spam or ham, queued at commit for Bayes training (ADR 0019). */
  readonly labelled: [emailId: number, label: "spam" | "ham"][] = [];
  /** Each viewer id the transaction looked up or made, by User (ADR 0024). */
  readonly viewerIds = new Map<string, number | null>();
  /** The Emails each viewer id set its own `$seen` of, for their Mailboxes' `highestChange`. */
  readonly ownSeen = new Map<number, number[]>();
  /** The Emails destroyed, whose own `$seen` rows go at commit. */
  readonly destroyed: number[] = [];
  usedBytesDelta = 0;

  private readonly db: Db;
  readonly now: number;

  constructor(db: Db, now: number) {
    this.db = db;
    this.now = now;
  }

  /** The change id this transaction will commit with. */
  changeId(): number {
    if (this.allocated === null) {
      const next = readMeta(this.db, "change_counter") + 1;
      if (next >= MAX_ID) {
        throw new Panic({ message: "change counter reached 2^53" });
      }
      this.allocated = next;
    }
    return this.allocated;
  }

  get hasChangeId(): boolean {
    return this.allocated !== null;
  }

  /** Records a Change, collapsing repeated touches of one object within the transaction. */
  record(type: ChangeType, objectId: number | string, op: Op): void {
    this.put(type, String(objectId), op, null);
  }

  /**
   * Records an `updated` Change that only `subscriber` sees: their Own state of the object changed
   * and nothing else of it, a Mailbox's `isSubscribed` or counts, an Email's `$seen` (ADR 0015,
   * ADR 0024), or a Calendar's or event's per-user values. Any other Change of the object in the
   * transaction makes it one every User sees.
   */
  recordOwn(
    type:
      | "Mailbox"
      | "Email"
      | "Calendar"
      | "CalendarEvent"
      | "AddressBook"
      | "ContactCard"
      | "CalendarEventNotification",
    id: number,
    subscriber: string
  ): void {
    this.put(type, String(id), "updated", subscriber);
  }

  /**
   * Records the own Change that moves `subscriber`'s state of `type` to the floor a share change
   * set (`floorSharee`, ADR 0031). It names the collection, not an object of `type`, and sits at
   * their floor, so no /changes lists it; it stays apart from every other Change, so two sharees'
   * floors never merge into one every User sees, naming an unrelated object with that id.
   */
  recordFloor(
    type: Parameters<Tx["recordOwn"]>[0],
    collectionId: number,
    subscriber: string
  ): void {
    this.rows.set(`${type}\u0000${collectionId}\u0000${subscriber}`, {
      floor: true,
      objectId: String(collectionId),
      op: "updated",
      subscriber,
      type,
    });
  }

  /**
   * Records that one User dismissed a CalendarEventNotification (JMAP Calendars 7): a `destroyed`
   * Change only they see (`''` for the owner), as the notification stays for everyone else.
   */
  recordDismissal(id: number, subscriber: string): void {
    this.put("CalendarEventNotification", String(id), "destroyed", subscriber);
  }

  private put(
    type: ChangeType,
    id: string,
    op: Op,
    subscriber: string | null
  ): void {
    const key = `${type}\u0000${id}`;
    const previous = this.rows.get(key);
    if (!previous) {
      this.rows.set(key, { objectId: id, op, subscriber, type });
      return;
    }
    if (previous.subscriber !== subscriber) {
      previous.subscriber = null;
    }
    if (previous.op === "created" && op === "destroyed") {
      this.rows.delete(key);
    } else if (op === "destroyed") {
      previous.op = "destroyed";
    }
    // created + updated stays created; updated + updated stays updated.
  }

  /** A pair's entry, its stored counts read at its first touch; nothing writes them before commit. */
  private pair(mailboxId: number, threadId: number): DirtyPair {
    const key = `${mailboxId}:${threadId}`;
    let pair = this.dirty.get(key);
    if (!pair) {
      const before = contribution(this.db, mailboxId, threadId);
      pair = { after: copy(before), before, mailboxId, threadId };
      this.dirty.set(key, pair);
    }
    return pair;
  }

  /**
   * Must be called before the first write that can change how the listed Emails count: their
   * Mailboxes, their Thread, their `$seen` or `$draft`, or an own `$seen` row (ADR 0029).
   */
  noteEmails(emailIds: readonly number[]): void {
    const fresh = [...new Set(emailIds)].filter((id) => !this.shares.has(id));
    const found = sharesOf(this.db, fresh);
    for (const id of fresh) {
      this.shares.set(id, found.get(id) ?? null);
    }
  }

  /** An Email the transaction creates: it counted nowhere before. */
  noteNewEmail(emailId: number): void {
    if (!this.shares.has(emailId)) {
      this.shares.set(emailId, null);
    }
  }

  /**
   * Moves every count of Thread `absorbed` to `survivor`, before the merge rewrites the Emails'
   * Thread: one pair per Mailbox of the Thread, whatever its size. The Shares the transaction
   * noted there now count in `survivor`.
   */
  mergeThread(absorbed: number, survivor: number): void {
    const mailboxIds = new Set(
      this.db
        .exec<{ mailboxId: number }>(
          "SELECT mailboxId FROM thread_counts WHERE threadId = ?",
          absorbed
        )
        .map((row) => row.mailboxId)
    );
    for (const pair of this.dirty.values()) {
      if (pair.threadId === absorbed) {
        mailboxIds.add(pair.mailboxId);
      }
    }
    for (const mailboxId of mailboxIds) {
      // The merge moves the absorbed Emails' `updatedChange`, so their Mailboxes' HIGHESTMODSEQ.
      this.modseqMailboxes.add(mailboxId);
      const from = this.pair(mailboxId, absorbed);
      const to = this.pair(mailboxId, survivor);
      to.after.total += from.after.total;
      to.after.unread += from.after.unread;
      for (const [viewerId, viewer] of from.after.viewers) {
        addViewer(to.after, viewerId, viewer, 1);
      }
      from.after = { total: 0, unread: 0, viewers: new Map() };
    }
    for (const share of this.shares.values()) {
      if (share?.threadId === absorbed) {
        share.threadId = survivor;
      }
    }
  }

  /**
   * Moves the pairs by each noted Email's Share now less its Share before, once the writes are
   * done. The counts are not written here: the caller writes each dirty pair's `after`.
   */
  settleShares(): void {
    const now = sharesOf(this.db, [...this.shares.keys()]);
    this.sharesAfter = now;
    for (const [emailId, before] of this.shares) {
      const after = now.get(emailId) ?? null;
      if (sameShare(before, after)) {
        continue;
      }
      if (before) {
        this.addShare(before, -1);
      }
      if (after) {
        this.addShare(after, 1);
      }
    }
  }

  /**
   * The Mailboxes whose HIGHESTMODSEQ this transaction moves to its change id and that a new uid has
   * not already set (ADR 0035), once `settleShares` has run: those of each Email whose Change every
   * User sees, from its Share after the writes, of each Tombstone written and of each merged Thread.
   * One User's own `$seen` moves only their `highestChange`, never this. Every Email write notes the
   * Email before it records its Change, so its Share holds its Mailboxes and no Membership is read;
   * the guard's recount catches a write that does not.
   */
  unstampedMailboxes(): Set<number> {
    const out = new Set(this.modseqMailboxes);
    for (const row of this.rows.values()) {
      if (row.type === "Email" && row.subscriber === null) {
        for (const id of this.sharesAfter.get(Number(row.objectId))
          ?.mailboxIds ?? []) {
          out.add(id);
        }
      }
    }
    for (const mailboxId of this.modseqWritten) {
      out.delete(mailboxId);
    }
    return out;
  }

  private addShare(share: Share, sign: number): void {
    for (const mailboxId of share.mailboxIds) {
      this.sizes.set(
        mailboxId,
        (this.sizes.get(mailboxId) ?? 0) + sign * share.size
      );
      const { after } = this.pair(mailboxId, share.threadId);
      after.total += sign;
      after.unread += sign * share.unread;
      for (const [viewerId, viewer] of share.viewers) {
        addViewer(after, viewerId, viewer, sign);
      }
    }
  }
}
