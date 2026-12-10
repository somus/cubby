// What an IMAP session reads of one Mailbox (ADR 0035): its UIDs for the MSN map, the delta since a
// MODSEQ for unsolicited updates and QRESYNC, each message's FETCH metadata, and the state STATUS
// and LIST-STATUS answer, all as one User (the viewer) has them: their own `$seen` and their MODSEQ
// (ADR 0024). The session never sees a Restore's UIDs mixed with older ones: every answer carries
// the Epoch and UIDVALIDITY.
import { IMAP_STRUCTURE_CAP } from "@cubby/model";
import { Panic } from "@cubby/result";
import type { Db } from "@cubby/sql";

import { keywordsOf, VIEWER_OF_USER, viewerSeen } from "../mail/seen";
import { readableMailboxes } from "../sharing/mailbox-sharing";
import type { ShareAccess } from "../sharing/object-shares";

/** The most messages one `fetchMeta` call answers; a session pages a larger FETCH. */
export const FETCH_META_PAGE = 2000;

/**
 * The most bytes of structures and header blocks one `fetchMeta` page carries, past the first
 * message: 2,000 of up to 256 KiB of header block and 1 MiB of structure would pass an RPC
 * message's 32 MiB, and an IMAP session holds a page in an isolate its other connections share, so
 * the page stops at 4 MiB. A page cut short says `more`.
 */
export const FETCH_EXTRAS_BYTES = 4 * 1024 * 1024;

/**
 * Who reads: the Personal Account's owner, whose own state is the shared rows (and whose own marks
 * are stored under ''), a Grant holder by User id, or a sharee, whose User id and readable Mailboxes
 * both come from their share access, so the two can never disagree. A reader by Grant who also holds
 * Mailbox shares carries them (`access`): their letters are the union (ADR 0031).
 */
export type ImapViewer =
  | { kind: "owner" }
  | { kind: "user"; userId: string; access?: ShareAccess }
  | { kind: "sharee"; access: ShareAccess };

/** The store's Subscriber of a viewer: null for the owner. */
export const imapSubscriber = (viewer: ImapViewer): string | null => {
  if (viewer.kind === "owner") {
    return null;
  }
  return viewer.kind === "user" ? viewer.userId : viewer.access.userId;
};

/** Whether the viewer may read the Mailbox: a sharee only one shared with them, seen whole (ADR 0033). */
export const imapReads = (viewer: ImapViewer, mailboxId: number): boolean =>
  viewer.kind !== "sharee" ||
  readableMailboxes(viewer.access).includes(mailboxId);

/** A Mailbox's IMAP state as a viewer has it. */
export interface MailboxImapState {
  epoch: number;
  uidValidity: number;
  uidNext: number;
  /**
   * HIGHESTMODSEQ (RFC 7162 §3.1.2.1): the largest of the Mailbox's stored value, the viewer's own
   * `highestChange` there, their floor and `tombstone_floor - 1`, and at least 1.
   */
  highestModseq: number;
  /** The octets of its Emails, STATUS SIZE (RFC 8438). */
  totalSize: number;
  /** Its Emails, STATUS MESSAGES. */
  messages: number;
  /** Its Emails without the viewer's `$seen`, drafts included: STATUS UNSEEN. */
  unseen: number;
  /** With `deleted` asked of `mailboxStatesIn`: its `\Deleted` Memberships, STATUS DELETED. */
  deleted?: number;
  /**
   * With `deletedStorage` asked: the octets of its `\Deleted` messages, which RFC 9208 §4.1.4 lets
   * stand for what an EXPUNGE frees: STATUS DELETED-STORAGE.
   */
  deletedSize?: number;
}

export interface MailboxUids extends MailboxImapState {
  /** Every UID in ascending order. */
  uids: Uint32Array;
}

/** One message's FETCH metadata as the viewer has it. */
export interface MessageMeta {
  uid: number;
  emailId: string;
  /** THREADID's Thread: the one the Email was first placed in (ADR 0020). */
  threadId: string;
  /** Keywords with the viewer's own `$seen`; `\Deleted` is `deleted`, never a Keyword. */
  keywords: string[];
  deleted: boolean;
  modseq: number;
  size: number;
  /** INTERNALDATE, in ms since the epoch. */
  receivedAt: number;
  blobHash: string;
  /**
   * With `structure` asked: the root body part's JSON with its IMAP fields, a backfill's when one is
   * stored, else `bodyStructureJson`, whose root has no `imap` when it was stored before the scanner
   * recorded them: the Worker then backfills it (`putStructure`).
   */
  structure?: string;
  /**
   * In a cross-Account COPY's read: the parts its message's parse opens, from its stored structure,
   * for the target's parse allowance (ADR 0047).
   */
  parts?: number;
  /** With `header` asked: the stored header block, for ENVELOPE and HEADER sections. */
  header?: { block: string; truncated: boolean };
  /** With `preview` asked: the Email's stored preview, as JMAP's `preview` reads it. */
  preview?: string;
  /** A cross-Account copy's EMAILID and THREADID, shown in place of the derived ones (ADR 0040). */
  objectIds?: CopiedObjectIds;
}

/** The IMAP object ids a cross-Account copy keeps from its source (RFC 8474 §5.1, §5.2). */
export interface CopiedObjectIds {
  emailId: string;
  threadId: string;
}

/** What a FETCH reads beyond the metadata. */
export interface FetchExtras {
  structure?: boolean;
  header?: boolean;
  preview?: boolean;
}

export interface MailboxDelta extends MailboxImapState {
  /**
   * UIDs removed after `since`, from Tombstones; null when `since` is below `tombstone_floor - 1`,
   * whose removals are no longer all known: then `present` holds every UID now, for the caller to
   * diff with its own (RFC 7162 §3.2.5).
   */
  vanished: number[] | null;
  present: Uint32Array | null;
  /** UIDs at or above the caller's `uidNext`, ascending. */
  added: number[];
  /**
   * The messages below the caller's `uidNext` whose MODSEQ for the viewer passed `since`, by UID
   * ascending with each MODSEQ at the same index; the caller reads their FLAGS through `fetchMeta`
   * a page at a time. From the Changes; from a scan of the Mailbox when `since` is below the
   * retained history or the viewer's floor.
   */
  changed: { uids: Uint32Array; modseqs: Float64Array };
}

/**
 * A STORE's flags as the store has them: `+FLAGS`, `-FLAGS` or `FLAGS`, the Keywords (`\Seen` is
 * `$seen`, `\Flagged` is `$flagged`, and so on), and whether `\Deleted`, never a Keyword, is listed.
 */
export interface FlagPatch {
  mode: "add" | "remove" | "replace";
  keywords: readonly string[];
  deleted: boolean;
}

/**
 * The viewer's HIGHESTMODSEQ in the Mailbox before a write, beside the state after it: when it is
 * the one a session last knew, every change in between is the write's own (ADR 0034).
 */
export interface WriteFrom {
  from: number;
}

/** What a STORE did. */
export interface FlagsStored extends MailboxImapState, WriteFrom {
  /** The messages it applied to, with their flags and MODSEQ after it, by UID ascending. */
  stored: MessageMeta[];
  /** UIDs left alone, their MODSEQ past `unchangedSince`: `[MODIFIED]` (RFC 7162 §3.1.3). */
  modified: number[];
  /** UIDs left alone, the change passing the Keyword cap: `NO [LIMIT]`. */
  limited: number[];
}

/** What an EXPUNGE removed. */
export interface Expunged extends MailboxImapState, WriteFrom {
  /** The UIDs removed, ascending. */
  expunged: number[];
  /** A cross-Account MOVE's source side: the listed UIDs no longer in the Mailbox, ascending. */
  gone?: number[];
  /** The lowest UID the call did not reach, its DestroyBudget spent: it and those above are left. */
  next?: number;
}

/** What a COPY or MOVE did, for COPYUID (RFC 4315) and the source's EXPUNGE or VANISHED. */
export interface Copied {
  epoch: number;
  /** The target's UIDVALIDITY. */
  uidValidity: number;
  /** The source UIDs present, ascending, and at the same index each one's UID in the target. */
  source: number[];
  target: number[];
  /** Source UIDs whose Membership left: all a MOVE took, and those a COPY into or out of Trash or Junk moved. */
  expunged: number[];
  /** The source Mailbox's state once written, for the session that reports `expunged`. */
  sourceState: MailboxImapState;
}

/** One message a cross-Account COPY or MOVE makes in the target: its record and the source's view. */
export interface CopyIn<R> {
  record: R;
  /** The source message's bytes, which a held copy must have too. */
  blobHash: string;
  /** The source message's Keywords as the caller has them; those the target letters write are kept. */
  keywords: readonly string[];
  objectIds: CopiedObjectIds;
}

/** What a cross-Account COPY or MOVE made in the target: each copy's UID, in order. */
export interface CopiedIn extends MailboxImapState {
  uids: number[];
}

/** What an APPEND made, for APPENDUID (RFC 4315). */
export interface Appended extends MailboxImapState {
  uid: number;
  emailId: string;
  threadId: string;
}

/** The state with what the reads below need of the viewer and the history. */
export interface StateRow extends MailboxImapState {
  viewerId: number | null;
  floor: number;
  tombstoneFloor: number;
  /** The lowest `since` whose Changes, shared and the viewer's own, are all retained. */
  historyFloor: number;
}

interface RawState {
  id: number;
  uidValidity: number;
  uidNext: number;
  highestModseq: number | null;
  totalSize: number | null;
  messages: number;
  unseen: number;
  highestChange: number | null;
  epoch: number;
  tombstoneFloor: number;
  oldest: number;
  viewerId: number | null;
  floor: number | null;
  ownFloor: number | null;
}

/**
 * Fills the null `highestModseq` and `totalSize` of the listed Mailboxes from their Memberships and
 * Tombstones, O(Mailbox) once each; commits keep both after.
 */
const fill = (
  db: Db,
  ids: readonly number[]
): Map<number, { highestModseq: number; totalSize: number }> =>
  new Map(
    db
      .exec<{ id: number; highestModseq: number; totalSize: number }>(
        `UPDATE mailboxes SET (highestModseq, totalSize) = (
           SELECT coalesce(mailboxes.highestModseq, max(coalesce(max(e.updatedChange), 0),
               coalesce((SELECT max(t.changeId) FROM tombstones t WHERE t.mailboxId = mailboxes.id), 0))),
             coalesce(mailboxes.totalSize, coalesce(sum(e.size), 0))
           FROM memberships m JOIN emails e ON e.id = m.emailId WHERE m.mailboxId = mailboxes.id)
         WHERE id IN (SELECT value FROM json_each(?)) RETURNING id, highestModseq, totalSize`,
        JSON.stringify(ids)
      )
      .map((row) => [row.id, row] as const)
  );

/**
 * The listed Mailboxes' states for the viewer whose Subscriber is `subscriber` (null: the owner),
 * by id, missing ones left out: one statement, plus one that fills any null stored value, atomic on
 * its own. Run in the caller's transaction, when it has one.
 */
const statesOf = (
  db: Db,
  ids: readonly number[],
  subscriber: string | null
): Map<number, StateRow> => {
  const scope = subscriber === null ? "" : subscriber;
  // One Mailbox, the common case, is a key lookup; a list reads one more row per id from json_each.
  const [one] = ids;
  const from =
    ids.length === 1
      ? "(SELECT ? AS value) j CROSS JOIN mailboxes mb ON mb.id = j.value"
      : "json_each(?) j CROSS JOIN mailboxes mb ON mb.id = j.value";
  // The drafts without the viewer's `$seen`, counted per Mailbox once for the statement: O(drafts in
  // the Account) for any number of Mailboxes, where a count per listed Mailbox read every draft again.
  const rows = db.exec<RawState>(
    `WITH drafts AS (
       SELECT m.mailboxId, count(*) AS n FROM keywords d JOIN memberships m ON m.emailId = d.emailId
       WHERE d.keyword = '$draft' AND NOT ${viewerSeen("d.emailId", VIEWER_OF_USER)}
       GROUP BY m.mailboxId)
     SELECT mb.id, mb.uidValidity, mb.uidNext, mb.highestModseq, mb.totalSize,
       mb.totalEmails AS messages,
       mb.unreadEmails + coalesce(c.unreadEmails, 0) + coalesce(dr.n, 0) AS unseen,
       c.highestChange,
       (SELECT value FROM meta WHERE key = 'epoch') AS epoch,
       (SELECT value FROM meta WHERE key = 'tombstone_floor') AS tombstoneFloor,
       (SELECT value FROM meta WHERE key = 'oldest_change') AS oldest,
       v.viewerId,
       (SELECT floorChange FROM email_states WHERE subscriber = ?) AS floor,
       (SELECT floor FROM own_change_floors WHERE subscriber = ? AND type = 'Email') AS ownFloor
     FROM ${from}
       LEFT JOIN seen_viewers v ON v.userId = ? AND v.retired = 0
       LEFT JOIN seen_counts c ON c.viewerId = v.viewerId AND c.mailboxId = mb.id
       LEFT JOIN drafts dr ON dr.mailboxId = mb.id`,
    scope,
    scope,
    scope,
    ids.length === 1 ? (one ?? 0) : JSON.stringify(ids),
    scope
  );
  const empty = rows
    .filter((row) => row.highestModseq === null || row.totalSize === null)
    .map((row) => row.id);
  const filled = empty.length > 0 ? fill(db, empty) : new Map();
  return new Map(
    rows.map((row) => {
      const stored = filled.get(row.id) ?? row;
      const floor = row.floor ?? 0;
      const state: StateRow = {
        epoch: row.epoch,
        floor,
        highestModseq: Math.max(
          stored.highestModseq ?? 0,
          row.highestChange ?? 0,
          floor,
          row.tombstoneFloor - 1,
          1
        ),
        historyFloor: Math.max(row.oldest - 1, floor, row.ownFloor ?? 0),
        messages: row.messages,
        tombstoneFloor: row.tombstoneFloor,
        totalSize: stored.totalSize ?? 0,
        uidNext: row.uidNext,
        uidValidity: row.uidValidity,
        unseen: row.unseen,
        viewerId: row.viewerId,
      };
      return [row.id, state] as const;
    })
  );
};

export const publicState = (state: StateRow): MailboxImapState => ({
  epoch: state.epoch,
  highestModseq: state.highestModseq,
  messages: state.messages,
  totalSize: state.totalSize,
  uidNext: state.uidNext,
  uidValidity: state.uidValidity,
  unseen: state.unseen,
});

/** The octets of each Mailbox's `\Deleted` messages: the `memberships_deleted` index, then each Email. */
const deletedSizes = (db: Db, ids: readonly number[]): Map<number, number> =>
  new Map(
    ids.length === 0
      ? []
      : db
          .exec<{ mailboxId: number; bytes: number }>(
            `SELECT m.mailboxId, sum(e.size) AS bytes FROM memberships m JOIN emails e ON e.id = m.emailId
             WHERE m.deleted = 1 AND m.mailboxId IN (SELECT value FROM json_each(?)) GROUP BY m.mailboxId`,
            JSON.stringify(ids)
          )
          .map((row) => [row.mailboxId, row.bytes] as const)
  );

/**
 * STATUS and LIST-STATUS: the state of each listed Mailbox the viewer reads, by id, no UIDs; with
 * `deleted`, its `\Deleted` count too, from the `memberships_deleted` index alone, and with
 * `deletedStorage` their octets.
 */
export const mailboxStatesIn = (
  db: Db,
  ids: readonly number[],
  viewer: ImapViewer,
  deleted = false,
  deletedStorage = false
): Map<number, MailboxImapState> => {
  const readable = ids.filter((id) => imapReads(viewer, id));
  const counts = new Map(
    deleted && readable.length > 0
      ? db
          .exec<{ mailboxId: number; n: number }>(
            `SELECT mailboxId, count(*) AS n FROM memberships
             WHERE deleted = 1 AND mailboxId IN (SELECT value FROM json_each(?)) GROUP BY mailboxId`,
            JSON.stringify(readable)
          )
          .map((row) => [row.mailboxId, row.n] as const)
      : []
  );
  const sizes = deletedStorage ? deletedSizes(db, readable) : null;
  return new Map(
    [...statesOf(db, readable, imapSubscriber(viewer))].map(([id, state]) => [
      id,
      {
        ...publicState(state),
        ...(deleted ? { deleted: counts.get(id) ?? 0 } : {}),
        ...(sizes ? { deletedSize: sizes.get(id) ?? 0 } : {}),
      },
    ])
  );
};

/** One Mailbox's state, when the viewer reads it and it exists. */
export const stateOf = (
  db: Db,
  mailboxId: number,
  viewer: ImapViewer
): StateRow | null =>
  imapReads(viewer, mailboxId)
    ? (statesOf(db, [mailboxId], imapSubscriber(viewer)).get(mailboxId) ?? null)
    : null;

/** Every UID of the Mailbox, ascending, from the `(mailboxId, uid)` index alone. */
const uidsOf = (db: Db, mailboxId: number): Uint32Array =>
  Uint32Array.from(
    db
      .exec<{ uid: number }>(
        "SELECT uid FROM memberships WHERE mailboxId = ? ORDER BY uid",
        mailboxId
      )
      .map((row) => row.uid)
  );

interface MetaRow {
  uid: number;
  emailId: number;
  deleted: number;
  size: number;
  receivedAt: number;
  blobHash: string;
  threadId: number;
  modseq: number;
  structure?: string;
  headerBlock?: string;
  headerTruncated?: number;
  preview?: string;
  objectEmailId: string | null;
  objectThreadId: string | null;
  /** With extras: the rows the UIDs matched, of which the page may hold the first only. */
  total?: number;
}

const STRUCTURE = "coalesce(e.imapStructure, e.bodyStructureJson)";

/**
 * The metadata query for `columns`; with extras, a page of the rows whose bytes before each stay
 * under the last parameter, counted in SQLite so the bytes past it are never returned.
 */
const pagedByBytes = (columns: string, extras: FetchExtras): string => {
  const from = `FROM json_each(?) j CROSS JOIN memberships m ON m.mailboxId = ? AND m.uid = j.value
       JOIN emails e ON e.id = m.emailId
       LEFT JOIN user_seen s ON s.emailId = m.emailId AND s.viewerId = ?`;
  const sizes = [
    ...(extras.structure ? [`length(CAST(${STRUCTURE} AS BLOB))`] : []),
    ...(extras.header ? ["length(CAST(e.headerBlock AS BLOB))"] : []),
    ...(extras.preview ? ["length(CAST(e.preview AS BLOB))"] : []),
  ];
  if (sizes.length === 0) {
    return `${columns} ${from} ORDER BY m.uid`;
  }
  const bytes = sizes.join(" + ");
  return `SELECT * FROM (${columns}, ${bytes} AS bytes,
       sum(${bytes}) OVER (ORDER BY m.uid ROWS UNBOUNDED PRECEDING) AS running,
       count(*) OVER () AS total
     ${from}) WHERE running - bytes < ? ORDER BY uid`;
};

const toMeta = (row: MetaRow, keywords: string[]): MessageMeta => ({
  blobHash: row.blobHash,
  deleted: row.deleted === 1,
  emailId: String(row.emailId),
  keywords,
  modseq: row.modseq,
  receivedAt: row.receivedAt,
  size: row.size,
  threadId: String(row.threadId),
  uid: row.uid,
  ...(row.structure === undefined ? {} : { structure: row.structure }),
  ...(row.headerBlock === undefined
    ? {}
    : {
        header: {
          block: row.headerBlock,
          truncated: row.headerTruncated === 1,
        },
      }),
  ...(row.preview === undefined ? {} : { preview: row.preview }),
  ...(row.objectEmailId === null || row.objectThreadId === null
    ? {}
    : {
        objectIds: { emailId: row.objectEmailId, threadId: row.objectThreadId },
      }),
});

/** The metadata columns, with the structure, header block and preview when `extras` asks. */
const metaColumns = (extras: FetchExtras): string =>
  [
    `SELECT m.uid, m.emailId, m.deleted, e.size, e.receivedAt, e.blobHash,
       coalesce(e.firstThreadId, e.threadId) AS threadId, e.objectEmailId, e.objectThreadId,
       max(e.updatedChange, coalesce(s.changeId, 0), ?) AS modseq`,
    ...(extras.structure ? [`${STRUCTURE} AS structure`] : []),
    ...(extras.header ? ["e.headerBlock, e.headerTruncated"] : []),
    ...(extras.preview ? ["e.preview"] : []),
  ].join(", ");

/** Each Email's Keywords as `subscriber` has them, sorted. */
const keywordsByEmail = (
  db: Db,
  emailIds: readonly number[],
  subscriber: string | null
): Map<number, string[]> => {
  const keywords = new Map<number, string[]>();
  for (const { emailId, keyword } of keywordsOf(db, emailIds, subscriber)) {
    const list = keywords.get(emailId);
    if (list) {
      list.push(keyword);
    } else {
      keywords.set(emailId, [keyword]);
    }
  }
  for (const list of keywords.values()) {
    list.sort();
  }
  return keywords;
};

/**
 * The metadata of the listed UIDs present in the Mailbox, in UID order. CROSS JOIN keeps the UID
 * list outermost: left to choose, SQLite scanned the Mailbox's index once per UID (2,000 UIDs of a
 * 10k Mailbox read 20M rows, workerd, 2026-10-25).
 */
const metaOf = (
  db: Db,
  mailboxId: number,
  uids: readonly number[],
  [subscriber, state]: [string | null, StateRow],
  extras: FetchExtras
): { page: MessageMeta[]; more: boolean } => {
  if (uids.length === 0) {
    return { more: false, page: [] };
  }
  const paged =
    extras.structure === true ||
    extras.header === true ||
    extras.preview === true;
  const rows = db.exec<MetaRow>(
    pagedByBytes(metaColumns(extras), extras),
    state.floor,
    JSON.stringify(uids),
    mailboxId,
    state.viewerId,
    ...(paged ? [FETCH_EXTRAS_BYTES] : [])
  );
  const keywords = keywordsByEmail(
    db,
    rows.map((row) => row.emailId),
    subscriber
  );
  const page = rows.map((row) => toMeta(row, keywords.get(row.emailId) ?? []));
  return { more: rows.length < (rows[0]?.total ?? 0), page };
};

/** One Mailbox's state as the viewer has it, when they read it and it exists. */
export const mailboxStateIn = (
  db: Db,
  mailboxId: number,
  viewer: ImapViewer
): MailboxImapState | null => {
  const state = stateOf(db, mailboxId, viewer);
  return state && publicState(state);
};

/**
 * The Memberships of the listed UIDs present in the Mailbox, by UID ascending, the UID list
 * outermost as in `metaOf`: what an IMAP write resolves its UIDs to.
 */
export const membersAt = (
  db: Db,
  mailboxId: number,
  uids: readonly number[]
): { uid: number; emailId: number; deleted: number }[] =>
  uids.length === 0
    ? []
    : db.exec(
        `SELECT m.uid, m.emailId, m.deleted
         FROM json_each(?) j CROSS JOIN memberships m ON m.mailboxId = ? AND m.uid = j.value
         ORDER BY m.uid`,
        JSON.stringify(uids),
        mailboxId
      );

/** SELECT and EXAMINE: the Mailbox's UIDs with its state; null when not readable or missing. */
export const mailboxUidsIn = (
  db: Db,
  mailboxId: number,
  viewer: ImapViewer
): MailboxUids | null => {
  const state = stateOf(db, mailboxId, viewer);
  return state && { ...publicState(state), uids: uidsOf(db, mailboxId) };
};

/**
 * The state and the metadata of the listed UIDs present in the Mailbox, any number of them and no
 * extras: what a STORE answers with once written.
 */
export const messagesIn = (
  db: Db,
  mailboxId: number,
  uids: readonly number[],
  viewer: ImapViewer
): (MailboxImapState & { page: MessageMeta[] }) | null => {
  const state = stateOf(db, mailboxId, viewer);
  return (
    state && {
      ...publicState(state),
      page: metaOf(db, mailboxId, uids, [imapSubscriber(viewer), state], {})
        .page,
    }
  );
};

/**
 * FETCH: the metadata of the listed UIDs present in the Mailbox, at most `FETCH_META_PAGE`, with the
 * structure and header block when `extras` asks. With extras the page holds a prefix of them within
 * FETCH_EXTRAS_BYTES, and `more` says the caller asks again for the UIDs after its last.
 */
export const fetchMetaIn = (
  db: Db,
  mailboxId: number,
  uids: readonly number[],
  viewer: ImapViewer,
  extras: FetchExtras = {}
): (MailboxImapState & { page: MessageMeta[]; more: boolean }) | null => {
  if (uids.length > FETCH_META_PAGE) {
    throw new Panic({
      message: `fetchMeta takes at most ${FETCH_META_PAGE} UIDs, not ${uids.length}`,
    });
  }
  const state = stateOf(db, mailboxId, viewer);
  return (
    state && {
      ...publicState(state),
      ...metaOf(db, mailboxId, uids, [imapSubscriber(viewer), state], extras),
    }
  );
};

/** An IMAP structure the Worker backfilled: a root body part with its IMAP fields, as JSON. */
export interface StructureFill {
  emailId: number;
  json: string;
}

/**
 * Stores the IMAP structures the Worker backfilled for Emails stored before the scanner recorded
 * them, replacing any before; an Email that is gone takes nothing, and a structure past
 * IMAP_STRUCTURE_CAP is refused, as delivery never stores one. No Change: no IMAP or JMAP value
 * an Email shows moves.
 */
export const putStructureIn = (
  db: Db,
  fills: readonly StructureFill[]
): void => {
  if (fills.length === 0) {
    return;
  }
  db.run(
    `UPDATE emails SET imapStructure = j.value ->> 'json' FROM json_each(?) j
     WHERE emails.id = j.value ->> 'emailId'
       AND length(CAST(j.value ->> 'json' AS BLOB)) <= ?`,
    JSON.stringify(fills),
    IMAP_STRUCTURE_CAP
  );
};

/**
 * The UIDs below `uidNext` whose MODSEQ for the viewer passed `since`, with each MODSEQ; both paths
 * test the MODSEQ itself, so a Change after `since` never names a message whose MODSEQ for this
 * viewer stayed at or below it (CHANGEDSINCE, RFC 7162 §3.1.4). CROSS JOIN
 * probes each changed Email's Membership by primary key; left to choose, SQLite scanned the
 * Mailbox's UIDs per Change (500 Changes in a 10k Mailbox read 15M rows, workerd, 2026-10-25).
 */
const changedIn = (
  db: Db,
  mailboxId: number,
  since: number,
  uidNext: number,
  subscriber: string | null,
  state: StateRow
): MailboxDelta["changed"] => {
  const modseq = "max(e.updatedChange, coalesce(s.changeId, 0), ?)";
  const rows =
    since < state.historyFloor
      ? db.exec<{ uid: number; modseq: number }>(
          `SELECT m.uid, ${modseq} AS modseq FROM memberships m JOIN emails e ON e.id = m.emailId
             LEFT JOIN user_seen s ON s.emailId = m.emailId AND s.viewerId = ?
           WHERE m.mailboxId = ? AND m.uid < ? AND ${modseq} > ?
           ORDER BY m.uid`,
          state.floor,
          state.viewerId,
          mailboxId,
          uidNext,
          state.floor,
          since
        )
      : db.exec<{ uid: number; modseq: number }>(
          `SELECT m.uid, ${modseq} AS modseq FROM (
             SELECT objectId FROM changes WHERE type = 'Email' AND changeId > ?
             UNION SELECT objectId FROM own_changes WHERE subscriber = ? AND type = 'Email' AND changeId > ?
           ) c CROSS JOIN memberships m ON m.emailId = CAST(c.objectId AS INTEGER) AND m.mailboxId = ?
             JOIN emails e ON e.id = m.emailId
             LEFT JOIN user_seen s ON s.emailId = m.emailId AND s.viewerId = ?
           WHERE m.uid < ? AND ${modseq} > ? ORDER BY m.uid`,
          state.floor,
          since,
          subscriber ?? "",
          since,
          mailboxId,
          state.viewerId,
          uidNext,
          state.floor,
          since
        );
  return {
    modseqs: Float64Array.from(rows, (row) => row.modseq),
    uids: Uint32Array.from(rows, (row) => row.uid),
  };
};

/**
 * What changed in the Mailbox for the viewer after MODSEQ `since`, for a session whose map ends
 * below `uidNext`: O(Account Changes since), never O(Mailbox), but below the retained history.
 * Nothing at all when its HIGHESTMODSEQ is still `since` and its `uidNext` unmoved.
 */
export const mailboxDeltaIn = (
  db: Db,
  mailboxId: number,
  viewer: ImapViewer,
  since: number,
  uidNext: number
): MailboxDelta | null => {
  const state = stateOf(db, mailboxId, viewer);
  if (!state) {
    return null;
  }
  const quiet = state.highestModseq === since && state.uidNext === uidNext;
  if (quiet) {
    return {
      ...publicState(state),
      added: [],
      changed: { modseqs: new Float64Array(), uids: new Uint32Array() },
      present: null,
      vanished: [],
    };
  }
  const below = since < state.tombstoneFloor - 1;
  return {
    ...publicState(state),
    added: db
      .exec<{ uid: number }>(
        "SELECT uid FROM memberships WHERE mailboxId = ? AND uid >= ? ORDER BY uid",
        mailboxId,
        uidNext
      )
      .map((row) => row.uid),
    changed: changedIn(
      db,
      mailboxId,
      since,
      uidNext,
      imapSubscriber(viewer),
      state
    ),
    present: below ? uidsOf(db, mailboxId) : null,
    // `+mailboxId` keeps SQLite on the change id index: by the Mailbox's, a 100k-Tombstone Inbox
    // read every Tombstone to return the few after `since`.
    vanished: below
      ? null
      : db
          .exec<{ uid: number }>(
            "SELECT DISTINCT uid FROM tombstones WHERE changeId > ? AND +mailboxId = ? ORDER BY uid",
            since,
            mailboxId
          )
          .map((row) => row.uid),
  };
};
