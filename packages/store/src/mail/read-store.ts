// The AccountStore's mail reads: Mailboxes, Email ids, Emails and Threads.
import type { MailboxRole } from "@cubby/model";

import type { StoreContext, Subscriber } from "../core/context";
import { parseId } from "../core/object-ids";
import { emailRow, membershipsOf, roleId } from "./lookups";
import type { EmailRow, MailboxRow } from "./lookups";
import { SEEN } from "./seen";

/** Sorted Keywords with `$seen` set or cleared. */
const withSeen = (keywords: readonly string[], seen: boolean): string[] => {
  const others = keywords.filter((k) => k !== SEEN);
  return seen ? [...others, SEEN].toSorted() : others;
};

export interface EmailView {
  id: string;
  threadId: string;
  /** The Thread the Email was first placed in, which a merge never changes: IMAP's THREADID (ADR 0020). */
  firstThreadId: string;
  blobHash: string;
  size: number;
  receivedAt: string;
  subject: string | null;
  messageId: string | null;
  mailboxIds: string[];
  keywords: string[];
  recipients: string[];
  createdChange: number;
  updatedChange: number;
  /** The viewer's MODSEQ of the Email (RFC 7162 §3.1, ADR 0024): `updatedChange` for the owner. */
  modseq: number;
}

export interface MailboxView {
  id: string;
  parentId: string | null;
  name: string;
  role: MailboxRole | null;
  sortOrder: number;
  isSubscribed: boolean;
  uidValidity: number;
  uidNext: number;
  totalEmails: number;
  unreadEmails: number;
  totalThreads: number;
  unreadThreads: number;
}

export interface ThreadView {
  id: string;
  emailIds: string[];
}

export const mailboxIdByRole = (ctx: StoreContext, role: MailboxRole): string =>
  String(roleId(ctx, role));

/**
 * Every Mailbox as `subscriber` has it. Without a subscription row of their own a User is
 * unsubscribed, but a Grant holder on a Shared Account (`subscribedByDefault`) is subscribed.
 */
export const listMailboxes = (
  ctx: StoreContext,
  subscriber: Subscriber = null,
  subscribedByDefault = false
): MailboxView[] => {
  const rows =
    subscriber === null
      ? ctx.db.exec<MailboxRow>("SELECT * FROM mailboxes ORDER BY id")
      : ctx.db.exec<MailboxRow>(
          `SELECT m.id, m.parentId, m.name, m.role, m.sortOrder, coalesce(s.isSubscribed, ?) AS isSubscribed,
               m.uidValidity, m.uidNext, m.totalEmails, m.unreadEmails + coalesce(c.unreadEmails, 0) AS unreadEmails,
               m.totalThreads, m.unreadThreads + coalesce(c.unreadThreads, 0) AS unreadThreads
             FROM mailboxes m
             LEFT JOIN mailbox_subscriptions s ON s.mailboxId = m.id AND s.userId = ?
             LEFT JOIN seen_viewers v ON v.userId = ? AND v.retired = 0
             LEFT JOIN seen_counts c ON c.viewerId = v.viewerId AND c.mailboxId = m.id
             ORDER BY m.id`,
          Number(subscribedByDefault),
          subscriber,
          subscriber
        );
  return rows.map((row) => ({
    id: String(row.id),
    isSubscribed: row.isSubscribed === 1,
    name: row.name,
    parentId: row.parentId === null ? null : String(row.parentId),
    role: row.role,
    sortOrder: row.sortOrder,
    totalEmails: row.totalEmails,
    totalThreads: row.totalThreads,
    uidNext: row.uidNext,
    uidValidity: row.uidValidity,
    unreadEmails: row.unreadEmails,
    unreadThreads: row.unreadThreads,
  }));
};

export const listEmailIds = (ctx: StoreContext): string[] =>
  ctx.db
    .exec<{ id: number }>("SELECT id FROM emails ORDER BY id")
    .map((r) => String(r.id));

/** An Email's row with the viewer's own `$seen` (null without one) and MODSEQ, in one statement. */
const viewedEmailRow = (
  ctx: StoreContext,
  id: number,
  viewer: Subscriber
): (EmailRow & { ownSeen: number | null; modseq: number }) | undefined => {
  if (viewer === null) {
    const row = emailRow(ctx, id);
    return row && { ...row, modseq: row.updatedChange, ownSeen: null };
  }
  return ctx.db.exec<EmailRow & { ownSeen: number | null; modseq: number }>(
    `SELECT e.id, e.threadId, e.firstThreadId, e.blobHash, e.size, e.receivedAt, e.subject, e.messageId,
         e.recipientsJson, e.createdChange, e.updatedChange, coalesce(e.shareCreated, 0) AS shareCreated,
         s.seen AS ownSeen,
         max(e.updatedChange, coalesce(s.changeId, 0), coalesce(st.floorChange, 0)) AS modseq
       FROM emails e
         LEFT JOIN seen_viewers v ON v.userId = ? AND v.retired = 0
         LEFT JOIN user_seen s ON s.emailId = e.id AND s.viewerId = v.viewerId
         LEFT JOIN email_states st ON st.subscriber = ?
       WHERE e.id = ?`,
    viewer,
    viewer,
    id
  )[0];
};

export const getEmail = (
  ctx: StoreContext,
  emailId: string,
  viewer: Subscriber = null
): EmailView | null => {
  const id = parseId(emailId);
  const row = id === null ? undefined : viewedEmailRow(ctx, id, viewer);
  if (!row) {
    return null;
  }
  const shared = ctx.db
    .exec<{ keyword: string }>(
      "SELECT keyword FROM keywords WHERE emailId = ? ORDER BY keyword",
      row.id
    )
    .map((k) => k.keyword);
  return {
    blobHash: row.blobHash,
    createdChange: row.createdChange,
    firstThreadId: String(row.firstThreadId ?? row.threadId),
    id: String(row.id),
    keywords:
      row.ownSeen === null ? shared : withSeen(shared, row.ownSeen === 1),
    mailboxIds: membershipsOf(ctx, row.id).map((m) => String(m.mailboxId)),
    messageId: row.messageId,
    modseq: row.modseq,
    receivedAt: new Date(row.receivedAt).toISOString(),
    recipients: JSON.parse(row.recipientsJson) as string[],
    size: row.size,
    subject: row.subject,
    threadId: String(row.threadId),
    updatedChange: row.updatedChange,
  };
};

export const getThreads = (
  ctx: StoreContext,
  threadIds: Iterable<string>
): Map<string, ThreadView> => {
  const ids = new Set<number>();
  for (const threadId of threadIds) {
    const id = parseId(threadId);
    if (id !== null) {
      ids.add(id);
    }
  }
  const threads = new Map<string, ThreadView>();
  if (ids.size === 0) {
    return threads;
  }
  for (const row of ctx.db.exec<{ id: number; emailId: number | null }>(
    `SELECT t.id AS id, e.id AS emailId FROM json_each(?) j
         JOIN threads t ON t.id = j.value
         LEFT JOIN emails e ON e.threadId = t.id
       ORDER BY t.id, e.receivedAt, e.id`,
    JSON.stringify([...ids])
  )) {
    const id = String(row.id);
    let thread = threads.get(id);
    if (thread === undefined) {
      thread = { emailIds: [], id };
      threads.set(id, thread);
    }
    if (row.emailId !== null) {
      thread.emailIds.push(String(row.emailId));
    }
  }
  return threads;
};
