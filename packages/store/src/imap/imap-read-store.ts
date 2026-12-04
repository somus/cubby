// The AccountStore's IMAP reads: Mailbox state, UIDs, deltas, FETCH metadata and SEARCH (ADR 0035).
import { NotFound, Result } from "@cubby/result";
import type { Limit } from "@cubby/result";

import type { StoreContext } from "../core/context";
import { parseId } from "../core/object-ids";
import { listMailboxes } from "../mail/read-store";
import type { MailboxView } from "../mail/read-store";
import { listShareeMailboxes } from "../sharing/mailbox-share-store";
import { shareKey } from "../sharing/object-shares";
import {
  MAILBOX_SHARE_LETTERS,
  intersect,
  minus,
  union,
} from "../sharing/rights";
import type { Letters } from "../sharing/rights";
import {
  fetchMetaIn,
  imapReads,
  imapSubscriber,
  mailboxDeltaIn,
  mailboxStatesIn,
  mailboxUidsIn,
  putStructureIn,
} from "./mailbox-imap";
import type {
  FetchExtras,
  ImapViewer,
  MailboxDelta,
  MailboxImapState,
  MailboxUids,
  MessageMeta,
} from "./mailbox-imap";
import { mailboxSearchIn } from "./mailbox-search";
import type {
  MailboxSearchKey,
  MailboxSearchOptions,
  MailboxSearchResult,
} from "./mailbox-search";

export const mailboxNotFound = (mailboxId: string): NotFound =>
  new NotFound({ description: `Mailbox ${mailboxId} not found` });

/**
 * A Mailbox the viewer reads, with the letters they hold on it, or null: one they do not read does
 * not exist for them. A sharee holds no more than their share gives, and of that only what a
 * Mailbox share may give for now (`MAILBOX_SHARE_LETTERS`, ADR 0057), whatever the caller
 * passed; a reader by Grant holding shares, the union of `letters` and their share (ADR 0031). A
 * share's letters come without `i` on the role Trash and Junk already (`shareAccessOf`, D2).
 */
export const heldMailbox = (
  mailboxId: string,
  viewer: ImapViewer,
  letters: Letters
): { id: number; letters: Letters } | null => {
  const id = parseId(mailboxId);
  if (id === null || !imapReads(viewer, id)) {
    return null;
  }
  if (viewer.kind === "owner" || viewer.access === undefined) {
    return { id, letters };
  }
  const shared = intersect(
    viewer.access.shares.get(shareKey("Mailbox", id)) ?? "",
    MAILBOX_SHARE_LETTERS
  );
  return {
    id,
    letters:
      viewer.kind === "sharee"
        ? intersect(letters, shared)
        : union(letters, shared),
  };
};

export const imapMailboxes = (
  ctx: StoreContext,
  viewer: ImapViewer,
  letters: Letters,
  sharedAccount: boolean
): (MailboxView & { rights: Letters })[] => {
  const mailboxes =
    viewer.kind === "sharee"
      ? listShareeMailboxes(ctx, viewer.access)
      : listMailboxes(ctx, imapSubscriber(viewer), sharedAccount);
  return mailboxes.map((m) => {
    const held = heldMailbox(m.id, viewer, letters)?.letters ?? "";
    return { ...m, rights: m.role === null ? held : minus(held, "x") };
  });
};

export const mailboxUids = (
  ctx: StoreContext,
  mailboxId: string,
  viewer: ImapViewer
): MailboxUids | null => {
  const id = parseId(mailboxId);
  return id === null
    ? null
    : ctx.db.transaction(() => mailboxUidsIn(ctx.db, id, viewer));
};

export const mailboxDelta = (
  ctx: StoreContext,
  mailboxId: string,
  viewer: ImapViewer,
  since: number,
  uidNext: number
): MailboxDelta | null => {
  const id = parseId(mailboxId);
  return id === null
    ? null
    : ctx.db.transaction(() =>
        mailboxDeltaIn(ctx.db, id, viewer, since, uidNext)
      );
};

export const fetchMeta = (
  ctx: StoreContext,
  mailboxId: string,
  uids: readonly number[],
  viewer: ImapViewer,
  extras: FetchExtras = {}
): (MailboxImapState & { page: MessageMeta[]; more: boolean }) | null => {
  const id = parseId(mailboxId);
  return id === null
    ? null
    : ctx.db.transaction(() => fetchMetaIn(ctx.db, id, uids, viewer, extras));
};

export const putStructure = (
  ctx: StoreContext,
  fills: readonly { emailId: string; json: string }[]
): void => {
  const parsed = fills.flatMap(({ emailId, json }) => {
    const id = parseId(emailId);
    return id === null ? [] : [{ emailId: id, json }];
  });
  ctx.db.transaction(() => putStructureIn(ctx.db, parsed));
};

export const mailboxStates = (
  ctx: StoreContext,
  mailboxIds: readonly string[],
  viewer: ImapViewer,
  deleted = false,
  deletedStorage = false
): Map<string, MailboxImapState> => {
  const ids = mailboxIds.map(parseId).filter((id): id is number => id !== null);
  const states = ctx.db.transaction(() =>
    mailboxStatesIn(ctx.db, ids, viewer, deleted, deletedStorage)
  );
  return new Map([...states].map(([id, state]) => [String(id), state]));
};

export const mailboxSearch = (
  ctx: StoreContext,
  mailboxId: string,
  viewer: ImapViewer,
  key: MailboxSearchKey,
  options: MailboxSearchOptions
): Result<MailboxSearchResult, NotFound | Limit> => {
  const id = parseId(mailboxId);
  // No transaction. The search writes only through statesOf's fill of a Mailbox state never
  // read before, one UPDATE that is atomic alone, and it runs synchronously, so nothing writes
  // between its statements. SQLITE_NOMEM inside a transaction, even caught, broke the Durable
  // Object's output gate and reset it, failing every request it held; outside one, with nothing
  // written earlier in the same turn, it failed the statement alone (workerd, 2026-10-27).
  // SQLite may roll a whole transaction back on that error ("Response To Errors Within A
  // Transaction"). The prefix guard (`PREFIX_PAGES`) kept every search measured from reaching it.
  const found =
    id === null
      ? Result.ok(null)
      : mailboxSearchIn(ctx.db, id, viewer, key, options);
  if (found.isErr()) {
    return Result.err(found.error);
  }
  return found.value === null
    ? Result.err(mailboxNotFound(mailboxId))
    : Result.ok(found.value);
};
