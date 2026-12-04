// What a sharee (a caller reaching this Account by Object shares alone, ADR 0031) may see of mail
// (ADR 0033): the Mailboxes they read, and an Email only while it has a Membership in one of them,
// the visibility predicate. IMAP SELECT, FETCH and SETACL reuse it. Data they cannot read is
// treated as nonexistent (RFC 8621 §9.5, draft-ietf-jmap-mail-sharing §3): no id, count or
// content of it leaves these functions.
import type { Db } from "@cubby/sql";

import type { ChangePage, ChangePosition } from "../core/changes";
import type { MailboxView, ThreadView } from "../mail/read-store";
import { shareKey } from "./object-shares";
import type { ShareAccess } from "./object-shares";
import { intersect, MAILBOX_SHARE_LETTERS, readsMailbox } from "./rights";

/** The Mailboxes a sharee reads (`mayReadItems`), by id, in id order. */
export const readableMailboxes = (access: ShareAccess): number[] =>
  [...access.shares]
    .flatMap(([key, letters]) => {
      const [kind, id] = key.split(":");
      return kind === "Mailbox" && readsMailbox(letters) ? [Number(id)] : [];
    })
    .toSorted((a, b) => a - b);

/**
 * The Mailboxes of `mailboxes` a sharee reads; one whose parent they do not read is shown at the
 * top (`parentId` null), so no invisible Mailbox is named.
 */
export const shareeMailboxes = (
  mailboxes: readonly MailboxView[],
  readable: readonly number[]
): MailboxView[] => {
  const ids = new Set(readable.map(String));
  return mailboxes
    .filter((mailbox) => ids.has(mailbox.id))
    .map((mailbox) =>
      mailbox.parentId === null || ids.has(mailbox.parentId)
        ? mailbox
        : { ...mailbox, parentId: null }
    );
};

/** A page of Mailbox changes, kept to the Mailboxes a sharee reads. */
export const shareeMailboxChanges = (
  page: ChangePage,
  readable: readonly number[]
): ChangePage => {
  const ids = new Set(readable.map(String));
  const keep = (list: readonly string[]) => list.filter((id) => ids.has(id));
  return {
    ...page,
    created: keep(page.created),
    destroyed: keep(page.destroyed),
    updated: keep(page.updated),
  };
};

const json = (values: readonly (number | string)[]): string =>
  JSON.stringify(values.map(Number));

/**
 * The Mailboxes each of `emailIds` has that a sharee reads (`readable`), or all of them with
 * `readable` null, by Email id: an Email missing from the map is not visible. One statement over the
 * Memberships' primary key.
 */
export const visibleMailboxesOf = (
  db: Db,
  emailIds: readonly number[],
  readable: readonly number[] | null
): Map<number, string[]> => {
  const out = new Map<number, string[]>();
  if (emailIds.length === 0 || readable?.length === 0) {
    return out;
  }
  const rows =
    readable === null
      ? db.exec<{ emailId: number; mailboxId: number }>(
          "SELECT m.emailId, m.mailboxId FROM json_each(?) j JOIN memberships m ON m.emailId = j.value",
          json(emailIds)
        )
      : db.exec<{ emailId: number; mailboxId: number }>(
          `SELECT m.emailId, m.mailboxId FROM json_each(?) j JOIN memberships m ON m.emailId = j.value
           WHERE m.mailboxId IN (SELECT value FROM json_each(?))`,
          json(emailIds),
          json(readable)
        );
  for (const row of rows) {
    const list = out.get(row.emailId);
    if (list) {
      list.push(String(row.mailboxId));
    } else {
      out.set(row.emailId, [String(row.mailboxId)]);
    }
  }
  return out;
};

/**
 * Whether the shares give `w` on every Mailbox seen of each of `emailIds` (ADR 0057 D1), as a write
 * of shared Keywords needs: a sharee sees their readable ones, a reader by Grant every one
 * (`readable` null). Read in one statement (`visibleMailboxesOf`).
 */
export const setsKeywordsOn = (
  db: Db,
  access: ShareAccess,
  emailIds: readonly number[],
  readable: readonly number[] | null
): boolean =>
  [...visibleMailboxesOf(db, emailIds, readable).values()]
    .flat()
    .every((id) =>
      intersect(
        access.shares.get(shareKey("Mailbox", id)) ?? "",
        MAILBOX_SHARE_LETTERS
      ).includes("w")
    );

/**
 * The visible Emails' ids in id order, at most `limit` of them: an Email/get with `ids` null. Read
 * from the readable Mailboxes' Memberships.
 */
export const visibleEmailIds = (
  db: Db,
  readable: readonly number[],
  limit: number
): string[] =>
  db
    .exec<{ id: number }>(
      `SELECT DISTINCT emailId AS id FROM memberships
       WHERE mailboxId IN (SELECT value FROM json_each(?)) ORDER BY emailId LIMIT ?`,
      json(readable),
      limit
    )
    .map((row) => String(row.id));

/**
 * The Threads of `threadIds` with a visible Email, each with only its visible Emails, in
 * receivedAt order: a Thread with none does not exist for the sharee.
 */
export const visibleThreads = (
  db: Db,
  threadIds: readonly number[],
  readable: readonly number[]
): Map<string, ThreadView> => {
  const threads = new Map<string, ThreadView>();
  if (threadIds.length === 0 || readable.length === 0) {
    return threads;
  }
  for (const row of db.exec<{ id: number; emailId: number }>(
    `SELECT e.threadId AS id, e.id AS emailId FROM json_each(?) j JOIN emails e ON e.threadId = j.value
     WHERE EXISTS (SELECT 1 FROM memberships m WHERE m.emailId = e.id
       AND m.mailboxId IN (SELECT value FROM json_each(?)))
     ORDER BY e.threadId, e.receivedAt, e.id`,
    json(threadIds),
    json(readable)
  )) {
    const id = String(row.id);
    const thread = threads.get(id) ?? { emailIds: [], id };
    thread.emailIds.push(String(row.emailId));
    threads.set(id, thread);
  }
  return threads;
};

/** The ids of the Threads with a visible Email, in id order, at most `limit`: Thread/get of all. */
export const visibleThreadIds = (
  db: Db,
  readable: readonly number[],
  limit: number
): string[] =>
  db
    .exec<{ id: number }>(
      `SELECT DISTINCT threadId AS id FROM thread_counts
       WHERE mailboxId IN (SELECT value FROM json_each(?)) ORDER BY threadId LIMIT ?`,
      json(readable),
      limit
    )
    .map((row) => String(row.id));

/** Whether a visible Email is stored as the message `hash`: the sharee may download it or its parts. */
export const blobVisible = (
  db: Db,
  hash: string,
  readable: readonly number[]
): boolean =>
  readable.length > 0 &&
  db.exec(
    `SELECT 1 FROM emails e JOIN memberships m ON m.emailId = e.id
     WHERE e.blobHash = ? AND m.mailboxId IN (SELECT value FROM json_each(?)) LIMIT 1`,
    hash,
    json(readable)
  ).length > 0;

/**
 * Of `emailIds`, those that left a readable Mailbox in a page's window, after `since` and up to
 * its `end`, by a Tombstone (ADR 0020), with the Thread each was in then. Read from the
 * Tombstones of the window alone, never by Email.
 */
const leftReadable = (
  db: Db,
  emailIds: readonly number[],
  window: { since: ChangePosition; end: number },
  readable: readonly number[]
): { emailId: number; threadId: number | null }[] =>
  emailIds.length === 0 || readable.length === 0
    ? []
    : db.exec<{ emailId: number; threadId: number | null }>(
        `SELECT DISTINCT emailId, threadId FROM tombstones
         WHERE changeId > ? AND changeId <= ? AND +emailId IN (SELECT value FROM json_each(?))
           AND +mailboxId IN (SELECT value FROM json_each(?))`,
        window.since.changeId,
        window.end,
        json(emailIds),
        json(readable)
      );

/** The ids of a page, and those of them a sharee sees now with their readable Mailboxes. */
const pageVisibility = (
  db: Db,
  page: ChangePage,
  readable: readonly number[]
) => {
  const ids = [...page.created, ...page.updated, ...page.destroyed];
  const visible = visibleMailboxesOf(db, ids.map(Number), readable);
  return {
    hidden: ids.map(Number).filter((id) => !visible.has(id)),
    ids,
    visible,
  };
};

/**
 * A page of Email changes as a sharee sees it: an Email visible now is created or updated (one moved
 * in is `updated`, docs/jmap-conformance.md item SH8); one visible no more is destroyed only when a Tombstone
 * says it left a readable Mailbox in the page's window (still in another readable one,
 * it is `updated`), and otherwise it never existed for them.
 */
export const shareeEmailChanges = (
  db: Db,
  page: ChangePage,
  since: ChangePosition,
  readable: readonly number[]
): ChangePage => {
  const { ids, visible, hidden } = pageVisibility(db, page, readable);
  if (ids.length === 0) {
    return page;
  }
  const shown = (id: string) => visible.has(Number(id));
  const left = new Set(
    leftReadable(db, hidden, { end: page.next.changeId, since }, readable).map(
      (row) => String(row.emailId)
    )
  );
  const created = new Set(page.created);
  return {
    ...page,
    created: ids.filter((id) => created.has(id) && shown(id)),
    destroyed: ids.filter((id) => !shown(id) && left.has(id)),
    updated: ids.filter((id) => !created.has(id) && shown(id)),
  };
};

/** Of `threadIds`, those with an Email in a readable Mailbox now. */
const visibleThreadsOf = (
  db: Db,
  threadIds: readonly number[],
  readable: readonly number[]
): Set<number> =>
  new Set(
    threadIds.length === 0
      ? []
      : db
          .exec<{ threadId: number }>(
            `SELECT DISTINCT threadId FROM thread_counts
             WHERE threadId IN (SELECT value FROM json_each(?))
               AND mailboxId IN (SELECT value FROM json_each(?))`,
            json(threadIds),
            json(readable)
          )
          .map((row) => row.threadId)
  );

/**
 * The Threads merged away in the window that a sharee saw: the first Thread of a visible Email
 * (ADR 0020's `firstThreadId`), gone now, destroyed by a Change of the window, while the Email was
 * in a readable Mailbox before `since`.
 */
const mergedAway = (
  db: Db,
  rows: readonly {
    id: number;
    firstThreadId: number | null;
    threadId: number;
  }[],
  window: { since: ChangePosition; end: number },
  readable: readonly number[]
): number[] => {
  const moved = rows.filter(
    (row) => row.firstThreadId !== null && row.firstThreadId !== row.threadId
  );
  if (moved.length === 0) {
    return [];
  }
  return db
    .exec<{ threadId: number }>(
      `SELECT DISTINCT e.firstThreadId AS threadId FROM json_each(?) j JOIN emails e ON e.id = j.value
       WHERE NOT EXISTS (SELECT 1 FROM threads t WHERE t.id = e.firstThreadId)
         AND EXISTS (SELECT 1 FROM changes c WHERE c.type = 'Thread' AND c.op = 'destroyed'
           AND c.changeId > ? AND c.changeId <= ? AND c.objectId = CAST(e.firstThreadId AS TEXT))
         AND EXISTS (SELECT 1 FROM memberships m WHERE m.emailId = e.id AND m.addedChange <= ?
           AND m.mailboxId IN (SELECT value FROM json_each(?)))`,
      json(moved.map((row) => row.id)),
      window.since.changeId,
      window.end,
      window.since.changeId,
      json(readable)
    )
    .map((row) => row.threadId);
};

/** Thread ids once each, in id order, as a page names them. */
const sorted = (list: readonly number[]): string[] =>
  [...new Set(list)].toSorted((a, b) => a - b).map(String);

/**
 * A sharee's Thread changes, from the same page of Email changes (`shareeThreadPosition`: every
 * Thread change comes with an Email change of its change id, and what a sharee sees of a Thread
 * moves only with its Emails). Only a visible Email's Thread, or the Thread a Tombstone of a
 * departed one names, is a candidate, so a hidden sibling's change never moves a Thread: one with a
 * visible Email is created (made after `since`) or updated; one with none is destroyed when an
 * Email departed from it, as is a Thread a visible Email was merged out of (`mergedAway`).
 */
export const shareeThreadChanges = (
  db: Db,
  page: ChangePage,
  since: ChangePosition,
  readable: readonly number[]
): ChangePage => {
  const empty = { ...page, created: [], destroyed: [], updated: [] };
  const { visible, hidden } = pageVisibility(db, page, readable);
  if (visible.size === 0 && hidden.length === 0) {
    return empty;
  }
  const window = { end: page.next.changeId, since };
  const rows =
    visible.size === 0
      ? []
      : db.exec<{ id: number; firstThreadId: number | null; threadId: number }>(
          "SELECT e.id, e.firstThreadId, e.threadId FROM json_each(?) j JOIN emails e ON e.id = j.value",
          json([...visible.keys()])
        );
  const departed = new Set(
    leftReadable(db, hidden, window, readable).flatMap((row) =>
      row.threadId === null ? [] : [row.threadId]
    )
  );
  const candidates = [
    ...new Set([...rows.map((row) => row.threadId), ...departed]),
  ];
  const shown = visibleThreadsOf(db, candidates, readable);
  const created = new Set(
    shown.size === 0
      ? []
      : db
          .exec<{ id: number }>(
            "SELECT id FROM threads WHERE id IN (SELECT value FROM json_each(?)) AND createdChange > ?",
            json([...shown]),
            since.changeId
          )
          .map((row) => row.id)
  );
  const gone = [
    ...candidates.filter((id) => !shown.has(id) && departed.has(id)),
    ...mergedAway(db, rows, window, readable),
  ];
  return {
    ...page,
    created: sorted([...shown].filter((id) => created.has(id))),
    destroyed: sorted(gone),
    updated: sorted([...shown].filter((id) => !created.has(id))),
  };
};

/**
 * Whether a caller holding `access` writes Mailboxes and Emails through their Mailbox shares (ADR
 * 0057): a sharee (`sharesOnly`) always, a reader by Grant only beside a Mailbox share (ADR 0031's
 * union). A reader whose shares are of other types alone writes by their Role.
 */
export const writesThroughShares = (
  access: ShareAccess | undefined,
  sharesOnly: boolean
): boolean =>
  access !== undefined &&
  (sharesOnly ||
    [...access.shares.keys()].some((key) => key.startsWith("Mailbox:")));

/**
 * A creator's share access after they made `childId` under `parentId` through their shares (ADR
 * 0057 R8): the child holds their copy of the parent's share, so the rest of the call sees it.
 */
export const withChild = (
  access: ShareAccess,
  parentId: string,
  childId: string
): ShareAccess => {
  const letters = access.shares.get(shareKey("Mailbox", parentId));
  return letters === undefined
    ? access
    : {
        ...access,
        shares: new Map([
          ...access.shares,
          [shareKey("Mailbox", childId), letters],
        ]),
      };
};
