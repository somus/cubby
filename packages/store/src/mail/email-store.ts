// The AccountStore's Email mutations: delivery, create, update and destroy.
import { isValidKeyword } from "@cubby/model";
import type { DeliveryRecord, MailAddress } from "@cubby/model";
import {
  Forbidden,
  InvalidArguments,
  InvalidProperties,
  Modified,
  NotFound,
  Panic,
  RateLimit,
  Result,
} from "@cubby/result";
import { IN_CHUNK, chunk, placeholders } from "@cubby/sql";

import type { StoreContext, Subscriber } from "../core/context";
import { parseId } from "../core/object-ids";
import { addressSortKey, normalizeSubject, sortKey } from "../core/subject";
import { mutate, rowsPerInsert } from "../core/transaction";
import { MAX_ID, readMeta, writeMeta } from "../core/tx";
import type { Tx } from "../core/tx";
import type { CopiedObjectIds } from "../imap/mailbox-imap";
import { destroyBudget, destroySpent } from "./destroy-budget";
import type { DestroyBudget } from "./destroy-budget";
import {
  emailRow,
  membershipsOf,
  normalizeTargets,
  requireEmail,
} from "./lookups";
import type { EmailRow } from "./lookups";
import { protectedEmails, protection } from "./protection-store";
import { mailboxIdByRole } from "./read-store";
import { SEEN, currentViewer, viewerSeen } from "./seen";
import {
  addMembership,
  destroyEmailIn,
  linkSmtpSentCopy,
  participants,
  placeInThread,
  removeMembership,
  writeThreadRefs,
} from "./write-steps";

const MAX_REFERENCES = 50;

export interface EmailPatch {
  addKeywords?: readonly string[];
  removeKeywords?: readonly string[];
  /** The full Mailbox set; normalised by the label rules. Omit to leave Memberships alone. */
  mailboxIds?: readonly string[];
  /**
   * Refuses the update with `Modified` when the viewer's MODSEQ of the Email is above it: IMAP STORE
   * UNCHANGEDSINCE (RFC 7162 §3.1.3). JMAP sends none.
   */
  unchangedSince?: number;
}

export interface DeliveryPlacement {
  mailboxIds: string[];
  keywords: string[];
  /**
   * An inbound delivery, as opposed to Email/set create, import or copy: a new Email stored by it
   * moves the EmailDelivery push state (RFC 8621 §1.5). The user's own creates, imports and copies
   * do not, since counting them would wake a phone on every draft save.
   */
  inbound?: boolean;
  /**
   * Keep the Keywords that fit the cap (`clampKeywords`) rather than refuse more: set by the
   * placements no client chose, inbound delivery, the pull import and a Submission's rewrite, which
   * must not fail on Keywords.
   */
  clampKeywords?: boolean;
  /**
   * A message the client stores itself (Email/set create, Email/import): it may be the Sent copy of
   * an SMTP Submission, whose provider ids it links as `appendIn` does (`linkSmtpSentCopy`).
   */
  clientCopy?: boolean;
  /**
   * A cross-Account IMAP copy's EMAILID and THREADID, the source's as IMAP reported them, which
   * IMAP shows in place of the ids derived from the new Email's (ADR 0040).
   */
  objectIds?: CopiedObjectIds;
  /**
   * An Email/set create through Mailbox shares (ADR 0057 R11): the caller's `$seen` is their own,
   * and a message held only in Mailboxes they do not read (`readable`; null, every one) is answered
   * as one never stored, a new Email, so the dedup names nothing hidden.
   */
  sharee?: { userId: string; readable: readonly number[] | null };
  /**
   * What `duplicateOf` answered for the record's hash earlier in this same synchronous turn, so the
   * delivery does not ask again: the Email it repeats, or null for none. Left out, the store looks.
   */
  duplicate?: DuplicateEmail | null;
}

/** The Email a delivery repeats, as `duplicateOf` reads it. */
export interface DuplicateEmail {
  id: number;
  threadId: number;
  recipientsJson: string;
}

export type DeliverOutcome = {
  emailId: string;
  threadId: string;
  /** True when the hash was not in `blobs` before this delivery. */
  blobWasNew: boolean;
} & (
  | {
      created: true;
      /**
       * The new Email's Mailbox ids after the label rules: with Trash or Junk among the placement,
       * that one Mailbox alone.
       */
      mailboxIds: string[];
    }
  /** The blob hash already belonged to a live Email and only the recipient was recorded. */
  | { created: false }
);

/** Why an Email update was refused; `Modified` only for a patch with `unchangedSince`. */
export type EmailUpdateError =
  | NotFound
  | InvalidProperties
  | Modified
  | Forbidden;

/**
 * The Keywords an update changes, split for its viewer: the owner's all go to the shared rows;
 * another User's `$seen` is their own, 1 or 0, and only the rest are shared.
 */
const splitOwnSeen = (
  viewer: Subscriber,
  toAdd: string[],
  toRemove: string[]
): Pick<EmailUpdatePlan, "own" | "shared"> => {
  if (viewer === null) {
    return { own: null, shared: { add: toAdd, remove: toRemove } };
  }
  const shared = {
    add: toAdd.filter((k) => k !== SEEN),
    remove: toRemove.filter((k) => k !== SEEN),
  };
  if (toAdd.includes(SEEN)) {
    return { own: 1, shared };
  }
  return { own: toRemove.includes(SEEN) ? 0 : null, shared };
};

/** An Email update as validated, before any write. */
interface EmailUpdatePlan {
  update: EmailUpdate;
  moves: MailboxPlan;
  /** Every Keyword the update adds, as the viewer has them, for the Bayes label. */
  added: string[];
  /** The shared Keywords it adds and removes. */
  shared: { add: string[]; remove: string[] };
  /** The viewer's own `$seen` it sets, or null. */
  own: 0 | 1 | null;
}

/** The result of an Email update. */
export interface EmailUpdate {
  /**
   * The Email's Mailbox ids after the label rules, when the patch set them; else null. Adding Trash
   * or Junk leaves that one Mailbox, so this may differ from the set the patch asked for.
   */
  mailboxIds: string[] | null;
}

interface MailboxPlan {
  added: number[];
  /** Whether the update moves the Email into Junk, or out of Junk to anywhere but Trash. */
  junk: "into" | "out" | null;
  removed: { mailboxId: number; uid: number }[];
  /** The Mailboxes after the update, label rules applied. */
  targets: number[];
}

export type BayesLabel = "spam" | "ham";

/** An Email id and the label a User gave it, queued for Bayes training. */
type BayesTraining = [emailId: number, label: BayesLabel];

/**
 * The protocol an Email write came through: a User's JMAP or IMAP client, a sharee's JMAP client
 * (a caller with Mailbox shares alone, ADR 0057), or the server itself (EmailSubmission effects and
 * their revert, an import's merge).
 */
export type ChangeOrigin = "jmap" | "imap" | "sharee" | "system";

/**
 * Whether a User's labels written through each origin train the Bayes model (ADR 0019). The server
 * never labels. IMAP is undecided until the IMAP phase: clients such as Thunderbird set `$Junk` from
 * their own classifiers, the self-training ADR 0019 rules out (ADR 0020). A sharee's labels are
 * theirs, not the owner's, and train nothing (ADR 0057).
 */
const TRAINS: Record<ChangeOrigin, boolean> = {
  imap: false,
  jmap: true,
  sharee: false,
  system: false,
};

/**
 * The Bayes label a User's update gives an Email, from the Keywords it adds and its move: spam for
 * `$junk` or a move into Junk, ham for `$notjunk` or a move out of Junk to anywhere but Trash, none
 * for both or neither, or when the update's origin does not train.
 */
const userLabel = (
  origin: ChangeOrigin,
  emailId: number,
  added: readonly string[],
  junkMove: MailboxPlan["junk"]
): BayesTraining[] => {
  const spam = added.includes("$junk") || junkMove === "into";
  const ham = added.includes("$notjunk") || junkMove === "out";
  if (!TRAINS[origin] || spam === ham) {
    return [];
  }
  return [[emailId, spam ? "spam" : "ham"]];
};

/**
 * Keywords one Email may hold (docs/jmap-conformance.md item E10). `$seen` may differ by User, so
 * its slot is kept for every Email: the other Keywords are at most `MAX_KEYWORDS - 1`, and no
 * reader sees more than `MAX_KEYWORDS`. A write that adds one past that is refused; a delivery
 * keeps the first ones in `clampKeywords` order instead. An Email above it from before the cap
 * keeps its Keywords and may lose some, but gains none.
 */
export const MAX_KEYWORDS = 128;

/** Keywords of `keywords` other than `$seen`, the ones the cap counts beside `$seen`'s slot. */
const countedKeywords = (keywords: Iterable<string>): number => {
  let count = 0;
  for (const keyword of keywords) {
    if (keyword !== SEEN) {
      count += 1;
    }
  }
  return count;
};

/** `$junk` and `$seen` first, then the other system Keywords, then the rest. */
const keywordRank = (keyword: string): number => {
  if (keyword === "$junk" || keyword === SEEN) {
    return 0;
  }
  return keyword.startsWith("$") ? 1 : 2;
};

/**
 * The Keywords of a normalised set that fit the cap: `$seen` when present and the first
 * `MAX_KEYWORDS - 1` others by `keywordRank`, in code-unit order within a rank, so a delivery
 * drops the same ones every time.
 */
const clampKeywords = (keywords: readonly string[]): string[] => {
  const kept: string[] = [];
  let counted = 0;
  for (const keyword of keywords.toSorted(
    (a, b) => keywordRank(a) - keywordRank(b) || (a < b ? -1 : Number(a > b))
  )) {
    if (keyword === SEEN) {
      kept.push(keyword);
    } else if (counted < MAX_KEYWORDS - 1) {
      kept.push(keyword);
      counted += 1;
    }
  }
  return kept;
};

const tooManyKeywords = (): InvalidProperties =>
  new InvalidProperties({
    description: `an Email holds at most ${MAX_KEYWORDS} keywords`,
    properties: ["keywords"],
  });

/**
 * What a create through shares (`DeliveryPlacement.sharee`) changes: its shared Keywords, whose
 * own `$seen` it sets instead of the shared one (ADR 0024), and the Mailboxes it threads over
 * (ADR 0057 R12); for any other create, the Keywords as given, no one's and every Mailbox (null).
 */
const shareeCreate = (
  keywords: string[],
  sharee: DeliveryPlacement["sharee"]
): {
  keywords: string[];
  ownSeen: string | null;
  readable: readonly number[] | null;
} => {
  if (sharee === undefined) {
    return { keywords, ownSeen: null, readable: null };
  }
  const own = keywords.includes(SEEN);
  return {
    keywords: own ? keywords.filter((k) => k !== SEEN) : keywords,
    ownSeen: own ? sharee.userId : null,
    readable: sharee.readable,
  };
};

const addressText = (list: readonly MailAddress[]): string =>
  list.map((a) => [a.name, a.email].filter(Boolean).join(" ")).join(" ");

export const normalizeKeywords = (
  keywords: readonly string[]
): Result<string[], InvalidProperties> => {
  const out = new Set<string>();
  for (const keyword of keywords) {
    if (!isValidKeyword(keyword)) {
      return Result.err(
        new InvalidProperties({
          description: `invalid keyword ${JSON.stringify(keyword)}`,
          properties: ["keywords"],
        })
      );
    }
    out.add(keyword.toLowerCase());
  }
  return Result.ok([...out]);
};

/** A placement's Keywords, normalised, then clamped or refused past `MAX_KEYWORDS`. */
const placedKeywords = (
  placement: DeliveryPlacement
): Result<string[], InvalidProperties> => {
  const normalized = normalizeKeywords(placement.keywords);
  if (normalized.isErr()) {
    return normalized;
  }
  if (placement.clampKeywords) {
    return Result.ok(clampKeywords(normalized.value));
  }
  return countedKeywords(normalized.value) + 1 > MAX_KEYWORDS
    ? Result.err(tooManyKeywords())
    : normalized;
};

export const duplicateOf = (
  ctx: StoreContext,
  blobHash: string,
  readable?: readonly number[] | null
): DuplicateEmail | null => {
  const [duplicate] = ctx.db.exec<DuplicateEmail>(
    readable
      ? `SELECT id, threadId, recipientsJson FROM emails e WHERE blobHash = ? AND EXISTS (
             SELECT 1 FROM memberships m
             WHERE m.emailId = e.id AND m.mailboxId IN (SELECT value FROM json_each(?)))
           ORDER BY id LIMIT 1`
      : "SELECT id, threadId, recipientsJson FROM emails WHERE blobHash = ? ORDER BY id LIMIT 1",
    blobHash,
    ...(readable ? [JSON.stringify(readable)] : [])
  );
  return duplicate ?? null;
};

/**
 * Takes a reference on a new Email's blob, making its row when the Account has none, and answers
 * the bytes that adds to usage: none when another root (a Submission's or a Sieve script's) holds
 * the hash already.
 */
const referenceBlob = (
  ctx: StoreContext,
  record: DeliveryRecord
): {
  wasNew: boolean;
  added: number;
} => {
  const [blob] = ctx.db.exec<{ refcount: number }>(
    "SELECT refcount FROM blobs WHERE hash = ?",
    record.blobHash
  );
  if (blob) {
    ctx.db.run(
      "UPDATE blobs SET refcount = refcount + 1, deleteAfter = NULL WHERE hash = ?",
      record.blobHash
    );
    return { added: 0, wasNew: false };
  }
  ctx.db.run(
    "INSERT INTO blobs (hash, size, refcount, deleteAfter) VALUES (?, ?, 1, NULL)",
    record.blobHash,
    record.size
  );
  const held =
    ctx.db.exec(
      "SELECT 1 FROM submission_blobs WHERE hash = ?",
      record.blobHash
    ).length > 0 ||
    ctx.db.exec("SELECT 1 FROM sieve_blobs WHERE hash = ?", record.blobHash)
      .length > 0;
  return { added: held ? 0 : record.size, wasNew: true };
};

/**
 * A sharee's create's reference to their shadow of its blob (`share_blobs`): taken on a shadow that
 * is live, in its grace period or held, as on a blob, adding nothing; else a new shadow is made,
 * charged the size beyond what the blob itself added. Answers the bytes it charged, so the create
 * moves usage as a message only the sharee holds would, whatever hidden mail holds its bytes.
 */
const referenceShareBlob = (
  ctx: StoreContext,
  record: DeliveryRecord,
  added: number
): number => {
  const charge = record.size - added;
  if (
    ctx.db.run(
      "INSERT OR IGNORE INTO share_blobs (hash, size, refcount, charge, deleteAfter) VALUES (?, ?, 1, ?, NULL)",
      record.blobHash,
      record.size,
      charge
    ).changes > 0
  ) {
    return charge;
  }
  ctx.db.run(
    "UPDATE share_blobs SET refcount = refcount + 1, deleteAfter = NULL WHERE hash = ?",
    record.blobHash
  );
  return 0;
};

/** The viewer's current viewer id as this transaction knows it: looked up once, or just made. */
const viewerIdIn = (
  ctx: StoreContext,
  tx: Tx,
  userId: string
): number | null => {
  if (!tx.viewerIds.has(userId)) {
    tx.viewerIds.set(userId, currentViewer(ctx.db, userId));
  }
  return tx.viewerIds.get(userId) ?? null;
};

/**
 * Writes the User's own `$seen` of an Email at this change, making their viewer id at their first,
 * and notes the Email for its Mailboxes' `highestChange`. A value equal to the shared one stays as
 * theirs.
 */
const writeOwnSeen = (
  ctx: StoreContext,
  tx: Tx,
  emailId: number,
  userId: string,
  seen: 0 | 1
): void => {
  let viewerId = viewerIdIn(ctx, tx, userId);
  if (viewerId === null) {
    viewerId =
      ctx.db.exec<{ viewerId: number }>(
        "INSERT INTO seen_viewers (userId) VALUES (?) RETURNING viewerId",
        userId
      )[0]?.viewerId ?? null;
    if (viewerId === null) {
      throw new Panic({ message: "insert returned no viewer id" });
    }
    tx.viewerIds.set(userId, viewerId);
  }
  ctx.db.run(
    `INSERT INTO user_seen (emailId, viewerId, seen, changeId) VALUES (?, ?, ?, ?)
       ON CONFLICT (emailId, viewerId) DO UPDATE SET seen = excluded.seen, changeId = excluded.changeId`,
    emailId,
    viewerId,
    seen,
    tx.changeId()
  );
  const marked = tx.ownSeen.get(viewerId) ?? [];
  marked.push(emailId);
  tx.ownSeen.set(viewerId, marked);
};

/**
 * Makes a new Email of a stored record, whether or not another Email holds its blob: threading,
 * Memberships, Keywords, full-text rows, the blob's refcount and the Email's Change. Delivery
 * comes here once its duplicate check passes; IMAP APPEND always does (`appendIn`).
 */
// oxlint-disable-next-line complexity -- delivery commits every validated record component atomically.
// fallow-ignore-next-line complexity -- delivery's creation step, moved whole out of deliverIn
export const createEmailIn = (
  ctx: StoreContext,
  tx: Tx,
  record: DeliveryRecord,
  placement: DeliveryPlacement
): Result<
  Extract<DeliverOutcome, { created: true }>,
  InvalidProperties | NotFound
> => {
  const receivedAt = Date.parse(record.receivedAt);
  if (Number.isNaN(receivedAt)) {
    return Result.err(
      new InvalidProperties({
        description: "unparseable receivedAt",
        properties: ["receivedAt"],
      })
    );
  }
  const targets = normalizeTargets(ctx, placement.mailboxIds, undefined, tx);
  if (targets.isErr()) {
    return Result.err(targets.error);
  }
  const placed = placedKeywords(placement);
  if (placed.isErr()) {
    return Result.err(placed.error);
  }
  const { keywords, ownSeen, readable } = shareeCreate(
    placed.value,
    placement.sharee
  );

  const blob = referenceBlob(ctx, record);
  // Through shares that leave Mailboxes unread, the create also references the sharee's shadow of
  // the blob, so usage never tells whether hidden mail, a blob in grace or a Submission holds the
  // bytes (v36).
  const shared = readable !== null;
  tx.usedBytesDelta +=
    blob.added + (shared ? referenceShareBlob(ctx, record, blob.added) : 0);

  const emailId = readMeta(ctx.db, "next_email_id");
  if (emailId >= MAX_ID) {
    throw new Panic({ message: "email ids reached 2^53" });
  }
  writeMeta(ctx.db, "next_email_id", emailId + 1);

  const ownId = record.messageId[0] ?? null;
  // Most recent first: In-Reply-To, then References from the end; at most 50 in all.
  const cited = [
    ...new Set([...record.inReplyTo, ...record.references.toReversed()]),
  ]
    .filter((id) => id !== ownId)
    .slice(0, MAX_REFERENCES);
  const normalizedSubject = normalizeSubject(record.subject ?? "");
  const threadId = placeInThread(ctx, tx, {
    cited,
    hasReplyHeaders:
      record.inReplyTo.length > 0 || record.references.length > 0,
    normalizedSubject,
    ownId,
    participants: participants([record.from, record.to, record.cc]),
    readable,
    receivedAt,
  });

  const changeId = tx.changeId();
  // emails.authJson stays NULL: the auth summary is read from the message's headers when needed.
  ctx.db.run(
    `INSERT INTO emails (id, blobHash, size, receivedAt, sentAt, subject, normalizedSubject,
           subjectSortKey, fromSortKey, toSortKey, messageId, preview,
           hasAttachment, fromJson, toJson, ccJson, bccJson, replyToJson, inReplyToJson, referencesJson, recipientsJson,
           threadId, headerBlock, headerTruncated, bodyStructureJson, textBodyParts, htmlBodyParts, trainedAs,
           createdChange, updatedChange)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    emailId,
    record.blobHash,
    record.size,
    receivedAt,
    record.sentAt,
    record.subject,
    normalizedSubject,
    sortKey(record.subject ?? ""),
    addressSortKey(record.from),
    addressSortKey(record.to),
    ownId,
    record.preview,
    Number(record.hasAttachment),
    JSON.stringify(record.from),
    JSON.stringify(record.to),
    JSON.stringify(record.cc),
    JSON.stringify(record.bcc),
    JSON.stringify(record.replyTo),
    JSON.stringify(record.inReplyTo),
    JSON.stringify(record.references.slice(-MAX_REFERENCES)),
    JSON.stringify(record.envelopeTo === null ? [] : [record.envelopeTo]),
    threadId,
    record.headerBlock,
    Number(record.headerTruncated),
    JSON.stringify(record.bodyStructure),
    JSON.stringify(record.textBodyParts),
    JSON.stringify(record.htmlBodyParts),
    changeId,
    changeId
  );
  if (placement.objectIds) {
    // A statement of its own, so delivery's insert is the same before v34 and after.
    ctx.db.run(
      "UPDATE emails SET objectEmailId = ?, objectThreadId = ? WHERE id = ?",
      placement.objectIds.emailId,
      placement.objectIds.threadId,
      emailId
    );
  }
  if (shared) {
    ctx.db.run("UPDATE emails SET shareCreated = 1 WHERE id = ?", emailId);
  }

  tx.noteNewEmail(emailId);
  for (const mailboxId of targets.value.ids) {
    addMembership(ctx, tx, emailId, mailboxId);
  }
  if (ownSeen !== null) {
    writeOwnSeen(ctx, tx, emailId, ownSeen, 1);
  }
  for (const slice of chunk(keywords, rowsPerInsert(2))) {
    ctx.db.run(
      `INSERT INTO keywords (emailId, keyword) VALUES ${slice.map(() => "(?, ?)").join(", ")}`,
      ...slice.flatMap((k) => [emailId, k])
    );
  }

  const ftsValues = [
    emailId,
    record.subject ?? "",
    addressText(record.from),
    addressText(record.to),
    addressText(record.cc),
    addressText(record.bcc),
    record.ftsText,
    record.attachmentNames.join(" "),
  ];
  ctx.db.run(
    `INSERT INTO fts_docs (rowid, subject, "from", "to", cc, bcc, body, attachments) VALUES (${placeholders(8)})`,
    ...ftsValues
  );
  ctx.db.run(
    `INSERT INTO fts (rowid, subject, "from", "to", cc, bcc, body, attachments) VALUES (${placeholders(8)})`,
    ...ftsValues
  );

  writeThreadRefs(ctx, ownId, cited, threadId, shared);
  tx.record("Email", emailId, "created");

  return Result.ok({
    blobWasNew: blob.wasNew,
    created: true,
    emailId: String(emailId),
    mailboxIds: [...targets.value.ids].map(String),
    threadId: String(threadId),
  });
};

export const deliverIn = (
  ctx: StoreContext,
  tx: Tx,
  record: DeliveryRecord,
  placement: DeliveryPlacement
): Result<DeliverOutcome, InvalidProperties | NotFound> => {
  const readable = placement.sharee?.readable;
  const duplicate =
    placement.duplicate === undefined || readable
      ? duplicateOf(ctx, record.blobHash, readable)
      : placement.duplicate;
  if (duplicate) {
    const recipients = JSON.parse(duplicate.recipientsJson) as string[];
    // A record without an envelope (Email/set create, import, copy) adds no recipient.
    if (record.envelopeTo !== null && !recipients.includes(record.envelopeTo)) {
      recipients.push(record.envelopeTo);
      ctx.db.run(
        "UPDATE emails SET recipientsJson = ? WHERE id = ?",
        JSON.stringify(recipients),
        duplicate.id
      );
    }
    return Result.ok({
      blobWasNew: false,
      created: false,
      emailId: String(duplicate.id),
      threadId: String(duplicate.threadId),
    });
  }
  return createEmailIn(ctx, tx, record, placement);
};

export const deliver = (
  ctx: StoreContext,
  record: DeliveryRecord,
  placement: DeliveryPlacement
): Result<DeliverOutcome, InvalidProperties | NotFound> =>
  mutate(ctx, (tx) => {
    const delivered = deliverIn(ctx, tx, record, placement);
    if (placement.inbound && delivered.isOk() && delivered.value.created) {
      writeMeta(ctx.db, "state_EmailDelivery", tx.changeId());
    }
    // Only the Account's own Sent copy links an SMTP Submission's ids to its Thread (ADR 0057 R12).
    if (
      placement.clientCopy &&
      placement.sharee === undefined &&
      delivered.isOk() &&
      delivered.value.created
    ) {
      linkSmtpSentCopy(ctx, record, delivered.value.threadId);
    }
    return delivered;
  });

/**
 * Validates keyword changes against the Email's current Keywords, as viewer id `viewerId` has them:
 * their own `$seen` in place of the shared one (ADR 0024).
 */
const planKeywords = (
  ctx: StoreContext,
  emailId: number,
  add: readonly string[],
  remove: readonly string[],
  viewerId: number | null
): Result<{ toAdd: string[]; toRemove: string[] }, InvalidProperties> => {
  const adding = normalizeKeywords(add);
  if (adding.isErr()) {
    return Result.err(adding.error);
  }
  const removing = normalizeKeywords(remove);
  if (removing.isErr()) {
    return Result.err(removing.error);
  }
  if (adding.value.some((k) => removing.value.includes(k))) {
    return Result.err(
      new InvalidProperties({
        description: "a keyword cannot be both added and removed",
        properties: ["keywords"],
      })
    );
  }
  const rows =
    viewerId === null
      ? ctx.db.exec<{ keyword: string }>(
          "SELECT keyword FROM keywords WHERE emailId = ?",
          emailId
        )
      : ctx.db.exec<{ keyword: string }>(
          `SELECT keyword FROM keywords WHERE emailId = ? AND keyword <> '$seen'
             UNION ALL SELECT '$seen' WHERE ${viewerSeen("?")}`,
          emailId,
          emailId,
          viewerId,
          emailId
        );
  const current = new Set(rows.map((r) => r.keyword));
  const toAdd = adding.value.filter((k) => !current.has(k));
  const toRemove = removing.value.filter((k) => current.has(k));
  // The shared Keywords other than `$seen` after the change, with `$seen`'s slot kept, whoever
  // writes: every reader sees at most MAX_KEYWORDS. An update that adds none may leave an Email
  // from before the cap above it.
  if (
    toAdd.length > 0 &&
    countedKeywords(current) -
      countedKeywords(toRemove) +
      countedKeywords(toAdd) +
      1 >
      MAX_KEYWORDS
  ) {
    return Result.err(tooManyKeywords());
  }
  return Result.ok({ toAdd, toRemove });
};

/** Normalises a Mailbox set and diffs it against the Email's Memberships. */
const planMailboxes = (
  ctx: StoreContext,
  tx: Tx,
  emailId: number,
  mailboxIds: readonly string[]
): Result<MailboxPlan, NotFound | InvalidProperties> => {
  const current = membershipsOf(ctx, emailId);
  const currentIds = new Set(current.map((m) => m.mailboxId));
  const targets = normalizeTargets(ctx, mailboxIds, currentIds, tx);
  if (targets.isErr()) {
    return Result.err(targets.error);
  }
  const { ids, junk, trash } = targets.value;
  let junkMove: MailboxPlan["junk"] = null;
  if (!currentIds.has(junk) && ids.has(junk)) {
    junkMove = "into";
  } else if (currentIds.has(junk) && !ids.has(junk) && !ids.has(trash)) {
    junkMove = "out";
  }
  return Result.ok({
    added: [...ids].filter((m) => !currentIds.has(m)),
    junk: junkMove,
    removed: current.filter((m) => !ids.has(m.mailboxId)),
    targets: [...ids],
  });
};

/**
 * An Email's MODSEQ as the viewer has it: the largest of its `updatedChange`, their own `$seen`'s
 * change and their floor (RFC 7162 §3.1, ADR 0024).
 */
const modseqOf = (
  ctx: StoreContext,
  email: EmailRow,
  viewer: Subscriber
): number => {
  if (viewer === null) {
    return email.updatedChange;
  }
  const [row] = ctx.db.exec<{ modseq: number }>(
    `SELECT max(?,
         coalesce((SELECT s.changeId FROM user_seen s JOIN seen_viewers v ON v.viewerId = s.viewerId
           WHERE v.userId = ? AND v.retired = 0 AND s.emailId = ?), 0),
         coalesce((SELECT floorChange FROM email_states WHERE subscriber = ?), 0)) AS modseq`,
    email.updatedChange,
    viewer,
    email.id,
    viewer
  );
  return row?.modseq ?? email.updatedChange;
};

/** Refuses a patch whose `unchangedSince` the viewer's MODSEQ of the Email passed. */
const checkUnchanged = (
  ctx: StoreContext,
  email: EmailRow,
  patch: EmailPatch,
  viewer: Subscriber
): Result<void, Modified> => {
  if (patch.unchangedSince === undefined) {
    return Result.ok();
  }
  const modseq = modseqOf(ctx, email, viewer);
  return modseq > patch.unchangedSince
    ? Result.err(
        new Modified({
          description: `Email ${email.id} changed at MODSEQ ${modseq}`,
          modseq,
        })
      )
    : Result.ok();
};

/**
 * Validates an Email update before anything is written: `unchangedSince` against the viewer's
 * MODSEQ, the Keywords against the viewer's, and the Mailboxes. A viewer other than the owner
 * splits their own `$seen` from the shared Keywords.
 */
const planEmailUpdate = (
  ctx: StoreContext,
  tx: Tx,
  email: EmailRow,
  patch: EmailPatch,
  viewer: Subscriber,
  guard: () => ReadonlyMap<number, number>
): Result<EmailUpdatePlan, EmailUpdateError> => {
  const unchanged = checkUnchanged(ctx, email, patch, viewer);
  if (unchanged.isErr()) {
    return unchanged;
  }
  const keywords = planKeywords(
    ctx,
    email.id,
    patch.addKeywords ?? [],
    patch.removeKeywords ?? [],
    viewer === null ? null : viewerIdIn(ctx, tx, viewer)
  );
  if (keywords.isErr()) {
    return Result.err(keywords.error);
  }
  let moves: MailboxPlan = {
    added: [],
    junk: null,
    removed: [],
    targets: [],
  };
  let update: EmailUpdate = { mailboxIds: null };
  const { mailboxIds } = patch;
  if (mailboxIds !== undefined) {
    // A protected notice keeps its Mailboxes (`protectEmail`).
    const planned = protection(email.id, guard()).andThen(() =>
      planMailboxes(ctx, tx, email.id, mailboxIds)
    );
    if (planned.isErr()) {
      return Result.err(planned.error);
    }
    moves = planned.value;
    update = { mailboxIds: moves.targets.map(String) };
  }
  const { toAdd, toRemove } = keywords.value;
  return Result.ok({
    added: toAdd,
    moves,
    update,
    ...splitOwnSeen(viewer, toAdd, toRemove),
  });
};

/**
 * Every Email update goes through here. When `origin` trains, an Email the update marks as spam or
 * not spam (`userLabel`) is queued in the same transaction for a `BAYES_TRAIN_JOB`. A viewer other
 * than the owner sets their own `$seen`: their row, a Change only they see, and never the shared
 * Keyword, the Email's `updatedChange`, a uid or a Tombstone (ADR 0024). Every other Keyword and the
 * Mailboxes are shared. `unchangedSince` is checked against the viewer's MODSEQ before anything else.
 */
export const updateEmailIn = (
  ctx: StoreContext,
  tx: Tx,
  emailId: string,
  patch: EmailPatch,
  viewer: Subscriber,
  origin: ChangeOrigin,
  guard: () => ReadonlyMap<number, number>
): Result<EmailUpdate, EmailUpdateError> => {
  const found = requireEmail(ctx, emailId);
  if (found.isErr()) {
    return found;
  }
  const email = found.value;
  const planned = planEmailUpdate(ctx, tx, email, patch, viewer, guard);
  if (planned.isErr()) {
    return Result.err(planned.error);
  }
  const { update, moves, added, shared, own } = planned.value;
  const sharedChange =
    shared.add.length > 0 ||
    shared.remove.length > 0 ||
    moves.added.length > 0 ||
    moves.removed.length > 0;
  if (!sharedChange && own === null) {
    return Result.ok(update);
  }
  // Note how the Email counts before the first write.
  tx.noteEmails([email.id]);
  for (const slice of chunk(shared.add, rowsPerInsert(2))) {
    ctx.db.run(
      `INSERT INTO keywords (emailId, keyword) VALUES ${slice.map(() => "(?, ?)").join(", ")}`,
      ...slice.flatMap((k) => [email.id, k])
    );
  }
  for (const slice of chunk(shared.remove, IN_CHUNK)) {
    ctx.db.run(
      `DELETE FROM keywords WHERE emailId = ? AND keyword IN (${placeholders(slice.length)})`,
      email.id,
      ...slice
    );
  }
  for (const { mailboxId, uid } of moves.removed) {
    removeMembership(ctx, tx, email.id, mailboxId, uid, email.threadId);
  }
  for (const mailboxId of moves.added) {
    addMembership(ctx, tx, email.id, mailboxId);
  }
  if (viewer !== null && own !== null) {
    writeOwnSeen(ctx, tx, email.id, viewer, own);
    tx.recordOwn("Email", email.id, viewer);
  }
  tx.labelled.push(...userLabel(origin, email.id, added, moves.junk));
  if (sharedChange) {
    tx.record("Email", email.id, "updated");
  }
  return Result.ok(update);
};

export const updateEmail = (
  ctx: StoreContext,
  emailId: string,
  patch: EmailPatch,
  origin: ChangeOrigin,
  viewer: Subscriber = null
): Result<EmailUpdate, EmailUpdateError> =>
  mutate(ctx, (tx) =>
    updateEmailIn(ctx, tx, emailId, patch, viewer, origin, () =>
      protectedEmails(ctx)
    )
  );

export const updateEmails = (
  ctx: StoreContext,
  updates: Iterable<readonly [string, EmailPatch]>,
  origin: ChangeOrigin,
  viewer: Subscriber = null,
  ids: readonly string[] = []
): Result<EmailUpdate, EmailUpdateError>[] =>
  mutate(ctx, (tx) => {
    tx.noteEmails(ids.map(parseId).filter((id): id is number => id !== null));
    // Read once, and only when an update moves an Email.
    let guarded: Map<number, number> | null = null;
    const guard = () => {
      guarded ??= protectedEmails(ctx);
      return guarded;
    };
    return Result.ok(
      Array.from(updates, ([id, patch]) =>
        updateEmailIn(ctx, tx, id, patch, viewer, origin, guard)
      )
    );
  }).unwrap();

export const setKeywords = (
  ctx: StoreContext,
  emailId: string,
  add: readonly string[],
  remove: readonly string[],
  origin: ChangeOrigin,
  viewer: Subscriber = null
): Result<EmailUpdate, EmailUpdateError> =>
  updateEmail(
    ctx,
    emailId,
    { addKeywords: add, removeKeywords: remove },
    origin,
    viewer
  );

export const setMailboxes = (
  ctx: StoreContext,
  emailId: string,
  mailboxIds: readonly string[],
  origin: ChangeOrigin
): Result<EmailUpdate, EmailUpdateError> =>
  updateEmail(ctx, emailId, { mailboxIds }, origin);

/** Why an Email may not be destroyed now: a protected notice, or `budget` spent; else null. */
const destroyRefusal = (
  emailId: number,
  guarded: ReadonlyMap<number, number>,
  budget: DestroyBudget
): Forbidden | RateLimit | null => {
  const allowed = protection(emailId, guarded);
  if (allowed.isErr()) {
    return allowed.error;
  }
  return destroySpent(budget)
    ? new RateLimit({
        description: "this request destroyed all it may; destroy it again",
      })
    : null;
};

const destroyEmailByIdIn = (
  ctx: StoreContext,
  tx: Tx,
  emailId: string,
  guarded: ReadonlyMap<number, number>,
  budget: DestroyBudget
): Result<void, NotFound | Forbidden | RateLimit> => {
  const found = requireEmail(ctx, emailId);
  if (found.isErr()) {
    return found;
  }
  const refused = destroyRefusal(found.value.id, guarded, budget);
  if (refused) {
    return Result.err(refused);
  }
  destroyEmailIn(ctx, tx, found.value, budget);
  return Result.ok();
};

export const destroyEmail = (
  ctx: StoreContext,
  emailId: string,
  budget: DestroyBudget = destroyBudget(1)
): Result<void, NotFound | Forbidden | RateLimit> =>
  mutate(ctx, (tx) =>
    destroyEmailByIdIn(ctx, tx, emailId, protectedEmails(ctx), budget)
  );

/** Runs `destroy` on each id in one transaction: the Emails noted, the protected read once. */
const destroyEach = (
  ctx: StoreContext,
  ids: readonly string[],
  destroy: (
    tx: Tx,
    id: string,
    guarded: ReadonlyMap<number, number>
  ) => Result<void, NotFound | Forbidden | RateLimit>
): Result<void, NotFound | Forbidden | RateLimit>[] =>
  mutate(ctx, (tx) => {
    tx.noteEmails(ids.map(parseId).filter((id): id is number => id !== null));
    const guarded = protectedEmails(ctx);
    return Result.ok(ids.map((id) => destroy(tx, id, guarded)));
  }).unwrap();

export const destroyEmailBatch = (
  ctx: StoreContext,
  ids: readonly string[],
  budget: DestroyBudget = destroyBudget()
): Result<void, NotFound | Forbidden | RateLimit>[] =>
  destroyEach(ctx, ids, (tx, id, guarded) =>
    destroyEmailByIdIn(ctx, tx, id, guarded, budget)
  );

/** A sharee's destroy of one Email (`destroyEmailBatchAs`). */
const removeSeenIn = (
  ctx: StoreContext,
  tx: Tx,
  emailId: string,
  rights: Parameters<typeof destroyEmailBatchAs>[2],
  guarded: ReadonlyMap<number, number>,
  budget: DestroyBudget
): Result<void, NotFound | Forbidden | RateLimit> => {
  const found = requireEmail(ctx, emailId);
  if (found.isErr()) {
    return found;
  }
  const email = found.value;
  const memberships = membershipsOf(ctx, email.id);
  const seen = memberships.filter((m) => rights.sees(m.mailboxId));
  if (seen.length === 0) {
    return Result.err(
      new NotFound({ description: `Email ${emailId} not found` })
    );
  }
  if (!seen.every((m) => rights.removes(m.mailboxId))) {
    return Result.err(
      new Forbidden({
        description:
          "destroying needs mayRemoveItems on every Mailbox of the Email",
      })
    );
  }
  const refused = destroyRefusal(email.id, guarded, budget);
  if (refused) {
    return Result.err(refused);
  }
  if (seen.length === memberships.length) {
    destroyEmailIn(ctx, tx, email, budget);
    return Result.ok();
  }
  for (const { mailboxId, uid } of seen) {
    removeMembership(ctx, tx, email.id, mailboxId, uid, email.threadId);
  }
  tx.record("Email", email.id, "updated");
  budget.emails -= 1;
  return Result.ok();
};

export const destroyEmailBatchAs = (
  ctx: StoreContext,
  ids: readonly string[],
  rights: {
    sees: (mailboxId: number) => boolean;
    removes: (mailboxId: number) => boolean;
  },
  budget: DestroyBudget = destroyBudget()
): Result<void, NotFound | Forbidden | RateLimit>[] =>
  destroyEach(ctx, ids, (tx, id, guarded) =>
    removeSeenIn(ctx, tx, id, rights, guarded, budget)
  );

export const autoEmptyCandidates = (
  ctx: StoreContext,
  role: "trash" | "junk",
  before: number,
  limit: number
): string[] =>
  ctx.db
    .exec<{ id: number }>(
      `SELECT e.id FROM emails e JOIN memberships m ON m.emailId = e.id
      WHERE m.mailboxId = ? AND (
        CASE WHEN m.addedChange >= (SELECT coalesce(min(changeId), 0) FROM changes)
          THEN (SELECT c.at FROM changes c WHERE c.changeId >= m.addedChange
                ORDER BY c.changeId LIMIT 1)
          ELSE e.receivedAt END) < ?
      ORDER BY e.id LIMIT ?`,
      Number(mailboxIdByRole(ctx, role)),
      before,
      limit
    )
    .map((row) => String(row.id));

export const destroyEmails = (
  ctx: StoreContext,
  ids: readonly string[],
  budget: DestroyBudget
): Result<number, InvalidArguments> => {
  if (ids.length > 100) {
    return Result.err(
      new InvalidArguments({
        description: "destroyEmails accepts at most 100 ids",
      })
    );
  }
  const parsed = [
    ...new Set(ids.map(parseId).filter((id): id is number => id !== null)),
  ];
  return mutate(ctx, (tx): Result<number, InvalidArguments> => {
    tx.noteEmails(parsed);
    let destroyed = 0;
    for (const id of parsed) {
      const email = destroySpent(budget) ? undefined : emailRow(ctx, id);
      if (email) {
        destroyEmailIn(ctx, tx, email, budget);
        destroyed += 1;
      }
    }
    return Result.ok(destroyed);
  });
};
