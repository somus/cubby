// Object shares (ADR 0031, docs/adr/0031-objects-are-shared-per-collection-on-top-of-account-grants.md):
// one Principal's rights on one collection of this Account, as RFC 4314 letters (`rights.ts`). The
// store is their source; the Account's jobs keep the Directory's derived index, the sharee's
// ShareNotifications, the audit log and the owner's notice in step, each queued in the transaction
// of the change it reports.
import type { Role } from "@cubby/model";
import {
  Forbidden,
  InvalidProperties,
  OverQuota,
  RateLimit,
  Result,
} from "@cubby/result";
import type { Db } from "@cubby/sql";

import { writeOwnCalendar } from "../calendars/calendars";
import type { Tx } from "../core/tx";
import {
  beyondCeiling,
  MAILBOX_SHARE_LETTERS,
  minus,
  roleLetters,
  shareLetters,
  shareLettersOn,
  union,
  withImplied,
} from "./rights";
import type { Letters, ShareKind } from "./rights";

/** The most sharees one collection has (draft-ietf-jmap-mail-sharing §3 SHOULD limit them). */
export const MAX_SHAREES_PER_COLLECTION = 50;
/** The most Object shares one Account holds. */
export const MAX_OBJECT_SHARES = 500;
/** The shares a child made through a Mailbox share must leave free, for the owner and admins (ADR 0057 D13). */
export const SHARE_RESERVE = 100;
/** The most `shareWith` changes one User makes in a UTC day (RFC 9670 §6 MAY rate limit). */
export const MAX_SHARE_CHANGES_PER_DAY = 100;
/** How long the owner's notice of a new or widened share is kept from destroy and move. */
export const NOTICE_PROTECTION_MS = 7 * 86_400_000;

/** Tells the Directory a Principal's reach of this Account, as it is when the job runs. */
export const SHARE_EDGE_JOB = "share edge";
/** Writes one ShareNotification into the sharee's Personal Account. */
export const SHARE_NOTICE_JOB = "share notice";
/** Records one share change in the Directory's audit log. */
export const SHARE_AUDIT_JOB = "share audit";
/** Puts the owner's notice of a new or widened share into this Account's Inbox. */
export const SHARE_ALARM_JOB = "share alarm";
/** Puts the owner's notice of a child a User made through their Mailbox share into Inbox (D4). */
export const SHARE_CHILD_ALARM_JOB = "share child alarm";

/** A Principal a `shareWith` write names, as the edge resolved it (`InternalContext.shareTargets`). */
export interface ShareTarget {
  userId: string;
}

/** The credential behind a share change, for the audit log and the owner's notice. */
export interface ShareCredential {
  kind: string;
  label: string;
}

/** Who changes shares. */
export interface ShareActor {
  /** Their Role here; null for a sharee with no Grant, or a call with no User (the Operator). */
  role: Role | null;
  userId: string | null;
  /** Their Principal id: their own share, if any, adds to what they hold; the notice names them. */
  principalId: string | null;
  credential: ShareCredential | null;
  /** A call the Operator makes through the admin API: the ceiling does not apply. */
  operator?: boolean;
}

/** One Principal's requested rights on a collection; empty letters remove their share. */
export interface ShareRequest {
  principalId: string;
  letters: Letters;
}

/** A Principal's letters on each collection they are shared, by `<kind>:<objectId>`. */
export interface ShareAccess {
  principalId: string;
  userId: string;
  shares: ReadonlyMap<string, Letters>;
}

/** The key a collection takes in `ShareAccess.shares`. */
export const shareKey = (kind: ShareKind, objectId: number | string): string =>
  `${kind}:${objectId}`;

/**
 * What the `share notice` job carries: the share's letters before and after. The job adds this
 * Account's id as `objectAccountId`, and reports the sharee's effective rights, with any Grant's,
 * as they are when it runs (docs/jmap-conformance.md item SH11): none when the share changed
 * nothing of them.
 */
export interface ShareNoticePayload {
  id: string;
  to: string;
  created: number;
  changedBy: string | null;
  objectType: ShareKind;
  objectId: string;
  isDefault: boolean;
  before: Letters;
  after: Letters;
  name: string | null;
}

/** What the `share audit` and `share alarm` jobs carry. */
export interface ShareAuditPayload {
  at: number;
  kind: ShareKind;
  objectId: string;
  name: string | null;
  principalId: string;
  before: Letters;
  after: Letters;
  actorUserId: string | null;
  credential: ShareCredential | null;
}

/**
 * What the `share child alarm` job carries: a Mailbox a User made under one shared with them, who
 * made it, and how many of the parent's shares it took, theirs first (ADR 0057 R8, D4); with
 * `destroyed`, one a User destroyed through their share, and how many shares it lost (slice 7).
 */
export interface ShareChildAlarmPayload {
  at: number;
  objectId: string;
  name: string | null;
  /** The maker's Principal id: one notice a maker a day. */
  principalId: string;
  credential: ShareCredential | null;
  shares: number;
  destroyed?: true;
}

interface ShareRow {
  principalId: string;
  userId: string;
  rights: Letters;
}

/** The shares of one collection, by Principal id. */
const collectionShares = (
  db: Db,
  kind: ShareKind,
  objectId: number
): Map<string, ShareRow> =>
  new Map(
    db
      .exec<ShareRow>(
        "SELECT principalId, userId, rights FROM object_shares WHERE kind = ? AND objectId = ? ORDER BY principalId",
        kind,
        objectId
      )
      .map((row) => [row.principalId, row])
  );

/** A Principal's letters on one collection, "" for no share. */
export const shareOf = (
  db: Db,
  kind: ShareKind,
  objectId: number,
  principalId: string
): Letters =>
  db.exec<{ rights: Letters }>(
    "SELECT rights FROM object_shares WHERE kind = ? AND objectId = ? AND principalId = ?",
    kind,
    objectId,
    principalId
  )[0]?.rights ?? "";

/** Every share of a kind, by object id then Principal id: a collection get's `shareWith`. */
export const sharesOfKind = (
  db: Db,
  kind: ShareKind
): Map<string, Map<string, Letters>> => {
  const out = new Map<string, Map<string, Letters>>();
  for (const row of db.exec<{
    objectId: number;
    principalId: string;
    rights: Letters;
  }>(
    "SELECT objectId, principalId, rights FROM object_shares WHERE kind = ? ORDER BY objectId, principalId",
    kind
  )) {
    const id = String(row.objectId);
    const map = out.get(id) ?? new Map<string, Letters>();
    map.set(row.principalId, row.rights);
    out.set(id, map);
  }
  return out;
};

/**
 * A Principal's shares in this Account, read once per call (ADR 0031: revocation is immediate), a
 * Mailbox share's letters as they hold on that Mailbox (`shareLettersOn`).
 */
export const shareAccessOf = (
  db: Db,
  principalId: string,
  userId: string
): ShareAccess => ({
  principalId,
  shares: new Map(
    db
      .exec<{
        kind: ShareKind;
        objectId: number;
        rights: Letters;
        role: string | null;
      }>(
        `SELECT kind, objectId, rights,
           CASE kind WHEN 'Mailbox' THEN (SELECT role FROM mailboxes WHERE id = object_shares.objectId) END AS role
         FROM object_shares WHERE principalId = ?`,
        principalId
      )
      .map((row) => [
        shareKey(row.kind, row.objectId),
        shareLettersOn(row.rights, row.role),
      ])
  ),
  userId,
});

/** The letters a caller holds on a collection: their Role's and their share's. */
export const heldOn = (
  role: Role | null,
  access: ShareAccess | null,
  kind: ShareKind,
  objectId: number | string
): Letters =>
  union(roleLetters(role), access?.shares.get(shareKey(kind, objectId)) ?? "");

/** Queues a `share edge` job for the Principal unless one is pending: it reads its state when it runs. */
export const queueShareEdge = (
  db: Db,
  now: number,
  principalId: string
): void => {
  const payload = JSON.stringify({ principalId });
  db.run(
    `INSERT INTO jobs (kind, dueAt, payloadJson, attempts)
     SELECT ?, ?, ?, 0 WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE kind = ? AND payloadJson = ?)`,
    SHARE_EDGE_JOB,
    now,
    payload,
    SHARE_EDGE_JOB,
    payload
  );
};

const queue = (db: Db, kind: string, now: number, payload: unknown): void => {
  db.run(
    "INSERT INTO jobs (kind, dueAt, payloadJson, attempts) VALUES (?, ?, ?, 0)",
    kind,
    now,
    JSON.stringify(payload)
  );
};

/** The own state types, and their tables, a share of each kind decides what a sharee sees of. */
const FLOORED: Readonly<
  Record<ShareKind, readonly [Parameters<Tx["recordOwn"]>[0], string][]>
> = {
  AddressBook: [
    ["AddressBook", "address_book_states"],
    ["ContactCard", "contact_card_states"],
  ],
  Calendar: [
    ["Calendar", "calendar_states"],
    ["CalendarEvent", "calendar_event_states"],
    ["CalendarEventNotification", "calendar_event_notification_states"],
  ],
  // A sharee's Thread state is their Email state (`shareeThreadPosition`), so this floors it too.
  Mailbox: [
    ["Mailbox", "mailbox_states"],
    ["Email", "email_states"],
  ],
};

/**
 * Sets a floor on a sharee's states of the types a share of `kind` shows (AddressBook and
 * ContactCard; Calendar, CalendarEvent and CalendarEventNotification; Mailbox and Email, and with
 * Email their Thread state): what they see changed in a
 * way no Change records, so their earlier states answer `cannotCalculateChanges` (ADR 0031). The
 * own Changes move their states and their hub; at the floor, they are never listed.
 */
export const floorSharee = (
  db: Db,
  tx: Tx,
  userId: string,
  objectId: number,
  kinds: readonly ShareKind[]
): void => {
  const changeId = tx.changeId();
  for (const [type, table] of kinds.flatMap((kind) => FLOORED[kind])) {
    db.run(
      `INSERT INTO ${table} (subscriber, changeId, floorChange) VALUES (?, ?, ?)
       ON CONFLICT (subscriber) DO UPDATE SET changeId = excluded.changeId, floorChange = excluded.floorChange`,
      userId,
      changeId,
      changeId
    );
    tx.recordFloor(type, objectId, userId);
  }
};

/**
 * Sets a floor on the CalendarEvent state of every sharee of a Calendar: an event of it became
 * secret, so it no longer exists for them (JMAP Calendars 5.7), which their changes never report,
 * since a secret event's id is not theirs to learn. Their earlier states are refused instead.
 */
export const floorEventSharees = (
  db: Db,
  tx: Tx,
  calendarId: number,
  eventId: number
): void => {
  for (const { userId } of db.exec<{ userId: string }>(
    "SELECT DISTINCT userId FROM object_shares WHERE kind = 'Calendar' AND objectId = ?",
    calendarId
  )) {
    const changeId = tx.changeId();
    db.run(
      `INSERT INTO calendar_event_states (subscriber, changeId, floorChange) VALUES (?, ?, ?)
       ON CONFLICT (subscriber) DO UPDATE SET changeId = excluded.changeId, floorChange = excluded.floorChange`,
      userId,
      changeId,
      changeId
    );
    tx.recordOwn("CalendarEvent", eventId, userId);
  }
};

/**
 * Whether a share's letters let the sharee read the collection's contents: every Address book
 * share does; a Calendar shared for free/busy alone (`0`) does not (JMAP Calendars 4.1).
 */
const reads = (letters: Letters): boolean =>
  letters.includes("l") && letters.includes("r");

/**
 * Subscribes a sharee to a collection they now read (RFC 9670 §4 leaves the first value to the
 * server), so the Account joins their Session at once: an Address book's own row, a Calendar's own
 * value (JMAP Calendars 4.3).
 */
const subscribe = (
  db: Db,
  kind: ShareKind,
  objectId: number,
  userId: string,
  now: number
): void => {
  if (kind === "AddressBook") {
    db.run(
      `INSERT INTO address_book_subscriptions (bookId, userId, isSubscribed, updatedAt) VALUES (?, ?, 1, ?)
       ON CONFLICT (bookId, userId) DO UPDATE SET isSubscribed = 1, updatedAt = excluded.updatedAt`,
      objectId,
      userId,
      now
    );
  } else if (kind === "Calendar") {
    writeOwnCalendar(db, userId, objectId, { isSubscribed: true }, now);
  } else {
    db.run(
      `INSERT INTO mailbox_subscriptions (userId, mailboxId, isSubscribed, updatedAt) VALUES (?, ?, 1, ?)
       ON CONFLICT (userId, mailboxId) DO UPDATE SET isSubscribed = 1, updatedAt = excluded.updatedAt`,
      userId,
      objectId,
      now
    );
  }
};

/**
 * Deletes a sharee's own subscription of an Address book whose share is gone. A Mailbox
 * subscription stays: it may be a Grant holder's own value (ADR 0015), it names a Mailbox the sharee
 * no longer sees, and `forgetUser` retires it once they reach the Account no more.
 */
const unsubscribe = (
  db: Db,
  kind: ShareKind,
  objectId: number,
  userId: string
): void => {
  if (kind === "AddressBook") {
    db.run(
      "DELETE FROM address_book_subscriptions WHERE bookId = ? AND userId = ?",
      objectId,
      userId
    );
  }
};

/** A collection as share changes describe it. */
export interface SharedCollection {
  kind: ShareKind;
  objectId: number;
  name: string | null;
  isDefault: boolean;
}

/** One Principal's share before and after a change, and who they are. */
interface ShareMove {
  principalId: string;
  userId: string;
  before: Letters;
  after: Letters;
}

/**
 * Records one share move: the row, the sharee's subscription and floors, and the jobs that tell
 * the Directory, the sharee, the audit log and the owner. A move that changes nothing writes nothing.
 */
const applyMove = (
  db: Db,
  tx: Tx,
  collection: SharedCollection,
  move: ShareMove,
  actor: ShareActor,
  ownerAlarm = true
): void => {
  const { kind, objectId, name, isDefault } = collection;
  const { principalId, userId, before, after } = move;
  if (before === after) {
    return;
  }
  const { now } = tx;
  if (after === "") {
    db.run(
      "DELETE FROM object_shares WHERE kind = ? AND objectId = ? AND principalId = ?",
      kind,
      objectId,
      principalId
    );
    unsubscribe(db, kind, objectId, userId);
  } else {
    db.run(
      `INSERT INTO object_shares (kind, objectId, principalId, userId, rights, createdAt, changeId)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (kind, objectId, principalId) DO UPDATE SET rights = excluded.rights, changeId = excluded.changeId`,
      kind,
      objectId,
      principalId,
      userId,
      after,
      now,
      tx.changeId()
    );
  }
  if (!reads(before) && reads(after)) {
    subscribe(db, kind, objectId, userId, now);
  }
  if (reads(before) !== reads(after)) {
    floorSharee(db, tx, userId, objectId, [kind]);
  }
  queueShareEdge(db, now, principalId);
  queue(db, SHARE_NOTICE_JOB, now, {
    after,
    before,
    changedBy: actor.principalId,
    created: now,
    id: crypto.randomUUID(),
    isDefault,
    name,
    objectId: String(objectId),
    objectType: kind,
    to: principalId,
  } satisfies ShareNoticePayload);
  const audit: ShareAuditPayload = {
    actorUserId: actor.userId,
    after,
    at: now,
    before,
    credential: actor.credential,
    kind,
    name,
    objectId: String(objectId),
    principalId,
  };
  queue(db, SHARE_AUDIT_JOB, now, audit);
  if (ownerAlarm && minus(after, before) !== "") {
    queue(db, SHARE_ALARM_JOB, now, audit);
  }
};

const utcDay = (time: number): string =>
  new Date(time).toISOString().slice(0, 10);

/** Counts `n` changes against the actor's day; RateLimit past it. */
const countChanges = (
  db: Db,
  now: number,
  userId: string | null,
  n: number
): Result<void, RateLimit> => {
  if (userId === null || n === 0) {
    return Result.ok();
  }
  const day = utcDay(now);
  db.run("DELETE FROM share_change_counts WHERE day <> ?", day);
  const [row] = db.exec<{ count: number }>(
    "SELECT count FROM share_change_counts WHERE day = ? AND userId = ?",
    day,
    userId
  );
  if ((row?.count ?? 0) + n > MAX_SHARE_CHANGES_PER_DAY) {
    return Result.err(
      new RateLimit({
        description: `a User changes at most ${MAX_SHARE_CHANGES_PER_DAY} shares a day`,
      })
    );
  }
  db.run(
    `INSERT INTO share_change_counts (day, userId, count) VALUES (?, ?, ?)
     ON CONFLICT (day, userId) DO UPDATE SET count = count + excluded.count`,
    day,
    userId,
    n
  );
  return Result.ok();
};

export type ShareWriteError =
  | Forbidden
  | InvalidProperties
  | OverQuota
  | RateLimit;

const invalidKey = (principalId: string, description: string) =>
  Result.err(
    new InvalidProperties({
      description,
      properties: [`shareWith/${principalId}`],
    })
  );

/** What `planMoves` checks each request against. */
interface PlanContext {
  kind: ShareKind;
  held: Letters | null;
  targets: ReadonlyMap<string, ShareTarget>;
  accountId: string | null;
}

/** A Principal's share now, and their User: the edge's word, or the share's own for one gone. */
const shareeIn = (
  current: ReadonlyMap<string, ShareRow>,
  targets: ReadonlyMap<string, ShareTarget>,
  principalId: string
): { before: Letters; userId: string | undefined } => {
  const existing = current.get(principalId);
  return {
    before: existing?.rights ?? "",
    userId: targets.get(principalId)?.userId ?? existing?.userId,
  };
};

/** The ceiling: letters given beyond what the Principal has, implied ones too, must be the sharer's own. */
const withinCeiling = (
  held: Letters | null,
  before: Letters,
  after: Letters
): Result<void, Forbidden> =>
  held === null || beyondCeiling(held, withImplied(before), after) === null
    ? Result.ok()
    : Result.err(
        new Forbidden({
          description: "a share cannot give rights the sharer does not hold",
        })
      );

/** One request's move, null when it changes nothing, or why it is refused. */
const planMove = (
  current: ReadonlyMap<string, ShareRow>,
  { principalId, letters }: ShareRequest,
  context: PlanContext
): Result<ShareMove | null, Forbidden | InvalidProperties> => {
  if (principalId === context.accountId) {
    return invalidKey(
      principalId,
      "the owner of a collection is not one of its sharees"
    );
  }
  const after = shareLetters(context.kind, letters);
  const { before, userId } = shareeIn(current, context.targets, principalId);
  if (userId === undefined) {
    // An unknown or invisible Principal; removing what is not there changes nothing.
    return after === ""
      ? Result.ok(null)
      : invalidKey(principalId, `no Principal ${principalId}`);
  }
  return withinCeiling(context.held, before, after).map(() =>
    before === after ? null : { after, before, principalId, userId }
  );
};

/**
 * The share moves `requests` ask for, checked one by one (`planMove`): each Principal must be one
 * the edge resolved (`targets`) or one already shared; this Account's own Principal is refused
 * (RFC 9670 §4 MUST NOT); and a sharer may give a Principal only letters they hold, beyond what that
 * Principal already has (the ceiling). Moves that change nothing are left out.
 */
const planMoves = (
  current: ReadonlyMap<string, ShareRow>,
  requests: readonly ShareRequest[],
  context: PlanContext
): Result<ShareMove[], Forbidden | InvalidProperties> => {
  const moves: ShareMove[] = [];
  for (const request of requests) {
    const move = planMove(current, request, context);
    if (move.isErr()) {
      return move;
    }
    if (move.value !== null) {
      moves.push(move.value);
    }
  }
  return Result.ok(moves);
};

/** The caps a set of moves must stay within: sharees per collection and shares per Account. */
const checkCaps = (
  db: Db,
  sharees: number,
  moves: readonly ShareMove[]
): Result<void, OverQuota> => {
  const added = moves.filter((move) => move.before === "").length;
  const removed = moves.filter((move) => move.after === "").length;
  if (sharees + added - removed > MAX_SHAREES_PER_COLLECTION) {
    return Result.err(
      new OverQuota({
        description: `a collection is shared with at most ${MAX_SHAREES_PER_COLLECTION} Principals`,
      })
    );
  }
  if (added === 0) {
    return Result.ok();
  }
  const [total] = db.exec<{ n: number }>(
    "SELECT count(*) AS n FROM object_shares"
  );
  return (total?.n ?? 0) + added > MAX_OBJECT_SHARES
    ? Result.err(
        new OverQuota({
          description: `an Account holds at most ${MAX_OBJECT_SHARES} shares`,
        })
      )
    : Result.ok();
};

/**
 * Applies `requests` to a collection's shares (`planMoves`). The actor needs `a` on the collection,
 * from their Role or their own share; the Operator through the admin API needs neither, and is not
 * counted. A Mailbox share gives at most `MAILBOX_SHARE_LETTERS` for now, `t` only with `e`
 * (ADR 0057). The caps: sharees per collection, shares per Account and changes per User a day.
 * `ownerAlarm` false leaves out the owner's notice a share, for a child's inheritance that tells
 * them once (`inheritSharesIn`).
 */
export const setSharesIn = (
  db: Db,
  tx: Tx,
  collection: SharedCollection,
  requests: readonly ShareRequest[],
  context: {
    actor: ShareActor;
    targets: ReadonlyMap<string, ShareTarget>;
    accountId: string | null;
    ownerAlarm?: boolean;
  }
): Result<void, ShareWriteError> => {
  const { kind, objectId } = collection;
  const { actor } = context;
  const current = collectionShares(db, kind, objectId);
  const operator = actor.operator === true;
  const held = withImplied(
    union(
      roleLetters(actor.role),
      actor.principalId === null
        ? ""
        : (current.get(actor.principalId)?.rights ?? "")
    )
  );
  if (!(operator || held.includes("a"))) {
    return Result.err(
      new Forbidden({ description: "changing shareWith needs mayShare" })
    );
  }
  if (
    kind === "Mailbox" &&
    requests.some(
      ({ letters }) =>
        minus(shareLetters(kind, letters), MAILBOX_SHARE_LETTERS) !== "" ||
        letters.includes("t") !== letters.includes("e")
    )
  ) {
    return Result.err(
      new Forbidden({
        description:
          "a Mailbox is shared without maySubmit and mayShare, and with mayRemoveItems whole: mayReadItems, maySetSeen, maySetKeywords, mayAddItems, mayRemoveItems, mayCreateChild, mayRename and mayDelete",
      })
    );
  }
  const moves = planMoves(current, requests, {
    accountId: context.accountId,
    held: operator ? null : held,
    kind,
    targets: context.targets,
  });
  if (moves.isErr()) {
    return moves;
  }
  const capped = checkCaps(db, current.size, moves.value);
  if (capped.isErr()) {
    return capped;
  }
  const counted = countChanges(
    db,
    tx.now,
    operator ? null : actor.userId,
    moves.value.length
  );
  if (counted.isErr()) {
    return counted;
  }
  for (const move of moves.value) {
    applyMove(db, tx, collection, move, actor, context.ownerAlarm ?? true);
  }
  if (moves.value.length > 0) {
    tx.record(kind, objectId, "updated");
  }
  return Result.ok();
};

/**
 * Gives a new child Mailbox a copy of its parent's shares (RFC 4314 §4 SHOULD, ADR 0033, conformance
 * item M13): each a new share, told to the sharee, the audit log and the owner as any other, made
 * whatever the creator may share, and not counted against their day. None while the Operator stops
 * sharing (`enabled`); past the Account's share cap only those that fit, so the create never fails
 * for them. Later changes to the parent do not flow down.
 *
 * A child made through a Mailbox share (`creator`, the maker's Principal id; ADR 0057 R8) takes
 * the maker's share first, ahead of `enabled`, so they always see what they made, and copies all it
 * takes or is refused: one that would leave fewer than SHARE_RESERVE shares free is (D13). The child counts once against the maker's share
 * changes of the day, whatever it copies, so past them the create is refused as a share change is
 * (owner decision 2026-11-06). The owner is told by one `share child alarm` in place of a notice a
 * share, which the job sends once a maker a day (D4).
 */
export const inheritSharesIn = (
  db: Db,
  tx: Tx,
  collection: SharedCollection,
  parentId: number,
  context: {
    actor: ShareActor;
    accountId: string | null;
    enabled: () => boolean;
    creator: string | null;
  }
): Result<void, OverQuota | RateLimit> => {
  if (context.creator !== null) {
    const counted = countChanges(db, tx.now, context.actor.userId, 1);
    if (counted.isErr()) {
      return counted;
    }
  }
  const parent = [...collectionShares(db, collection.kind, parentId).values()];
  const own = parent.filter((row) => row.principalId === context.creator);
  const others =
    parent.length > own.length && context.enabled()
      ? parent.filter((row) => row.principalId !== context.creator)
      : [];
  if (own.length + others.length === 0) {
    return Result.ok();
  }
  const [total] = db.exec<{ n: number }>(
    "SELECT count(*) AS n FROM object_shares"
  );
  const free = MAX_OBJECT_SHARES - (total?.n ?? 0);
  if (
    context.creator !== null &&
    own.length + others.length > free - SHARE_RESERVE
  ) {
    return Result.err(
      new OverQuota({
        description: `an Account holds at most ${MAX_OBJECT_SHARES} shares, the last ${SHARE_RESERVE} for its owner`,
      })
    );
  }
  const room = Math.max(0, free);
  const fitting = [...own, ...others].slice(0, room);
  setSharesIn(
    db,
    tx,
    collection,
    fitting.map((row) => ({
      letters: row.rights,
      principalId: row.principalId,
    })),
    {
      accountId: context.accountId,
      actor: { ...context.actor, operator: true },
      ownerAlarm: context.creator === null,
      targets: new Map(
        fitting.map((row) => [row.principalId, { userId: row.userId }])
      ),
    }
  ).unwrap();
  if (context.creator !== null) {
    queue(db, SHARE_CHILD_ALARM_JOB, tx.now, {
      at: tx.now,
      credential: context.actor.credential,
      name: collection.name,
      objectId: String(collection.objectId),
      principalId: context.creator,
      shares: fitting.length,
    } satisfies ShareChildAlarmPayload);
  }
  return Result.ok();
};

/**
 * Removes every share of a collection being destroyed: each sharee is told (RFC 9670 §5; JMAP
 * Calendars §4.3 for `onDestroyRemoveEvents`) and loses it from the Directory's index. A Mailbox a
 * User destroys through their Mailbox share (`destroyer`, their Principal id; ADR 0057 slice 7)
 * tells the owner by one `share child alarm`, as a child made through one does (D4).
 */
export const dropSharesIn = (
  db: Db,
  tx: Tx,
  collection: SharedCollection,
  actor: ShareActor,
  destroyer: string | null = null
): void => {
  const rows = collectionShares(db, collection.kind, collection.objectId);
  if (destroyer !== null) {
    queue(db, SHARE_CHILD_ALARM_JOB, tx.now, {
      at: tx.now,
      credential: actor.credential,
      destroyed: true,
      name: collection.name,
      objectId: String(collection.objectId),
      principalId: destroyer,
      shares: rows.size,
    } satisfies ShareChildAlarmPayload);
  }
  for (const row of rows.values()) {
    applyMove(
      db,
      tx,
      collection,
      {
        after: "",
        before: row.rights,
        principalId: row.principalId,
        userId: row.userId,
      },
      actor
    );
  }
};

/**
 * Removes every share of a Principal whose User is gone (`forgetSharee`): their rows, own state
 * here and the Directory's edge. A deleted User is told nothing.
 */
export const forgetShareeIn = (db: Db, tx: Tx, principalId: string): number => {
  const rows = db.exec<{ kind: ShareKind; objectId: number; userId: string }>(
    "DELETE FROM object_shares WHERE principalId = ? RETURNING kind, objectId, userId",
    principalId
  );
  for (const row of rows) {
    unsubscribe(db, row.kind, row.objectId, row.userId);
    tx.record(row.kind, row.objectId, "updated");
  }
  // Their own Calendar and event values here go with them (JMAP Calendars 4.3, 5.4).
  for (const userId of new Set(
    rows.filter((row) => row.kind === "Calendar").map((row) => row.userId)
  )) {
    db.run("DELETE FROM calendar_user_state WHERE userId = ?", userId);
    db.run("DELETE FROM calendar_event_user WHERE userId = ?", userId);
  }
  if (rows.length > 0) {
    queueShareEdge(db, tx.now, principalId);
  }
  return rows.length;
};

/**
 * The edge kind that marks a Principal's Calendar shares in an Account as free/busy alone (`0`):
 * the Directory keeps the edge, for Principal/getAvailability, but the Session and the push hub do
 * not count it, as free/busy is no data access (JMAP Calendars 2.1, 4.1).
 */
export const FREE_BUSY_ONLY = "Calendar:0";

/**
 * The edge kind that marks a Principal's Mailbox shares in an Account as writing (ADR 0057): one of
 * them carries a letter beyond reading and their own `$seen`, so the Session does not list the
 * Account as read only.
 */
export const MAILBOX_WRITES = "Mailbox:write";

/** The letters that make a Mailbox share write the owner's mail (`MAILBOX_WRITES`). */
const MAILBOX_WRITE_LETTERS = /[witekx]/u;

/** The kinds of an edge (`shareEdgeOf`) that give access to data: none shared for free/busy alone. */
export const dataKinds = (kinds: readonly string[]): string[] =>
  kinds.filter((kind) => !(kind.includes(":") || kinds.includes(`${kind}:0`)));

/**
 * A Principal's reach of this Account for the Directory (`share edge`), or null with no share:
 * the kinds they hold shares of, with `FREE_BUSY_ONLY` beside "Calendar" when none of their
 * Calendar shares reads and `MAILBOX_WRITES` beside "Mailbox" when one of their Mailbox shares
 * writes, and whether they are subscribed to a shared record they read.
 */
export const shareEdgeOf = (
  db: Db,
  principalId: string
): { userId: string; kinds: string[]; subscribed: boolean } | null => {
  const rows = db.exec<{
    kind: ShareKind;
    userId: string;
    subscribed: number;
    reads: number;
    letters: string;
  }>(
    `SELECT s.kind, s.userId, max(instr(s.rights, 'l') > 0) AS reads, group_concat(s.rights, '') AS letters,
       max(CASE WHEN b.isSubscribed = 1 OR m.isSubscribed = 1
         OR (instr(s.rights, 'l') > 0 AND c.json ->> '$.isSubscribed' = 1) THEN 1 ELSE 0 END) AS subscribed
     FROM object_shares s
     LEFT JOIN address_book_subscriptions b
       ON s.kind = 'AddressBook' AND b.bookId = s.objectId AND b.userId = s.userId
     LEFT JOIN mailbox_subscriptions m
       ON s.kind = 'Mailbox' AND m.mailboxId = s.objectId AND m.userId = s.userId
     LEFT JOIN calendar_user_state c
       ON s.kind = 'Calendar' AND c.calendarId = s.objectId AND c.userId = s.userId
     WHERE s.principalId = ? GROUP BY s.kind, s.userId ORDER BY s.kind`,
    principalId
  );
  const [first] = rows;
  if (!first) {
    return null;
  }
  return {
    kinds: rows.flatMap((row) => {
      if (row.reads !== 1) {
        return [row.kind, `${row.kind}:0`];
      }
      return row.kind === "Mailbox" && MAILBOX_WRITE_LETTERS.test(row.letters)
        ? [row.kind, MAILBOX_WRITES]
        : [row.kind];
    }),
    subscribed: rows.some((row) => row.subscribed === 1),
    userId: first.userId,
  };
};

/** Every Principal with a share here: a restore or move rebuilds the Directory's index from them. */
export const sharedPrincipals = (db: Db): string[] =>
  db
    .exec<{ principalId: string }>(
      "SELECT DISTINCT principalId FROM object_shares ORDER BY principalId"
    )
    .map((row) => row.principalId);
