import type { Db } from "@cubby/sql";
// Operation sequences for the guard test, shared by the node:sqlite and Durable Object tiers.
// No Node APIs here: this module also runs inside workerd.
import * as fc from "fast-check";

import type { EventViewer } from "../src/calendars/calendar-events";
import { ACCOUNT_SETTING_DEFAULTS } from "../src/core/account-store";
import { migrate } from "../src/core/migrations";
import { normalizeSubject } from "../src/core/subject";
import { FETCH_META_PAGE } from "../src/imap/mailbox-imap";
import type {
  FlagPatch,
  ImapViewer,
  MailboxDelta,
  MessageMeta,
} from "../src/imap/mailbox-imap";
import { InvariantTracker } from "../src/invariants/invariants";
import { destroyBudget } from "../src/mail/destroy-budget";
import type { ChangeOrigin } from "../src/mail/email-store";
import type { MailboxPatch } from "../src/mail/mailbox-store";
import type { EmailView } from "../src/mail/read-store";
import { AccountStore } from "../src/store";
import { address, record } from "./fixtures";

const DAY = 86_400_000;
const BASE = Date.parse("2026-10-01T00:00:00.000Z");
const SUBJECTS = [
  "hello",
  "Re: hello",
  "other",
  "Fwd: Other",
  "[list] hello",
  "",
];
const PEOPLE = [
  "ann@example.com",
  "bob@example.net",
  "cy@example.org",
  "dee@example.com",
];
/** A JPEG `data:` URI sent with no mediaType, which the store types (FF D8 FF and three octets). */
const CARD_PHOTO = "data:image/jpeg;base64,/9j/AAEC";
/** Another, PNG, so a replace changes a photo's octets and type. */
const CARD_LOGO = "data:image/png;base64,iVBORw0KGgoA";
/**
 * The Media a card's `name` gives it: none, one photo, the photo changed and a logo beside it, or a
 * photo under a key too long for a blobId, which stays in the card's JSON.
 */
const CARD_MEDIA = [
  {},
  { p: { kind: "photo", uri: CARD_PHOTO } },
  {
    l: { kind: "logo", uri: CARD_PHOTO },
    p: { kind: "photo", uri: CARD_LOGO },
  },
  {
    [`k${"x".repeat(200)}`]: { kind: "photo", uri: CARD_PHOTO },
    l: { kind: "logo", uri: CARD_LOGO },
  },
];
const KEYWORDS = ["$seen", "$flagged", "$draft", "$junk", "custom"];
/**
 * Each IMAP writer's letters as the caller passes them: the owner and A, a member, write everything;
 * B is a reader (ADR 0031); S, a sharee of the Inbox and the Archive with "lrs", and M, one with
 * "lrswite", who adds and removes existing Emails there (ADR 0057), are passed every letter, which
 * the store must cut to their share's (ADR 0033).
 */
const IMAP_LETTERS = {
  a: "lrswipkxte",
  b: "lrs",
  mover: "lrswipkxte",
  owner: "lrswipkxte",
  sharee: "lrswipkxte",
} as const;
type ImapWriter = keyof typeof IMAP_LETTERS;
const WRITERS = ["owner", "a", "b", "sharee", "mover"] as const;
/** The Mailboxes the sharees S and M read. */
const SHARED_ROLES = ["inbox", "archive"] as const;
const ORIGINS = ["jmap", "imap", "system"] as const;
/** Who writes: the owner (the shared Keywords), or Users A and B, each with their own `$seen`. */
const VIEWERS = [null, "a", "b"] as const;
const PLACES = ["inbox", "junk", "trash", "archive", "sent", "custom"] as const;
const TARGETS = [
  "inbox",
  "junk",
  "trash",
  "archive",
  "drafts",
  "custom0",
  "custom1",
] as const;
const SUBMISSION_ACTIONS = [
  "cancel",
  "release",
  "accepted",
  "failed",
  "forceCancel",
  "destroy",
  "event",
  "bounce",
  "reported",
  "prune",
] as const;
const BOOK_ACTIONS = ["create", "rename", "destroy", "setDefault"] as const;
const CARD_ACTIONS = ["create", "update", "destroy"] as const;
const CALENDAR_ACTIONS = ["create", "rename", "destroy", "setDefault"] as const;
const EVENT_ACTIONS = ["create", "update", "move", "destroy"] as const;

export type Op =
  | {
      kind: "deliver";
      hash: number;
      messageId: number;
      inReplyTo: number;
      references: number[];
      subject: number;
      from: number;
      to: number;
      place: (typeof PLACES)[number];
      seen: boolean;
      day: number;
    }
  | {
      kind: "keywords";
      email: number;
      add: string[];
      remove: string[];
      origin: ChangeOrigin;
      viewer: (typeof VIEWERS)[number];
    }
  | {
      kind: "move";
      email: number;
      targets: (typeof TARGETS)[number][];
      origin: ChangeOrigin;
    }
  | {
      kind: "updateEmail";
      email: number;
      add: string[];
      remove: string[];
      targets: (typeof TARGETS)[number][];
      origin: ChangeOrigin;
      viewer: (typeof VIEWERS)[number];
    }
  | { kind: "destroy"; email: number }
  | { kind: "createMailbox"; name: number }
  | { kind: "destroyMailbox"; which: number; removeEmails: boolean }
  | {
      kind: "updateMailbox";
      which: number;
      name: number;
      parent: number;
      sortOrder: number;
    }
  | { kind: "prune"; advanceDays: number }
  | { kind: "identity"; action: number; which: number; name: number }
  | {
      kind: "submit";
      email: number;
      held: boolean;
      undo: boolean;
      effect: "none" | "update" | "destroy";
    }
  | { kind: "smtpSubmit"; key: number }
  | {
      kind: "submission";
      which: number;
      action: (typeof SUBMISSION_ACTIONS)[number];
    }
  | { kind: "mdn"; email: number; move: boolean }
  | { kind: "sieveCache"; version: number }
  | {
      kind: "sieveState";
      id: number;
      seconds: number;
      prune: boolean;
      notify: boolean;
    }
  | { kind: "ownSeen"; email: number; viewer: "a" | "b"; seen: boolean }
  | {
      kind: "importBatch";
      folder: number;
      dup: number;
      cites: number[];
      messages: {
        hash: number;
        topic: number;
        parent: number;
        seen: boolean;
      }[];
    }
  | { kind: "forgetUser"; viewer: "a" | "b"; recent: number }
  | { kind: "collectSeen"; limit: number }
  | { kind: "runMailboxDestroyJob" }
  | {
      kind: "addressBook";
      action: (typeof BOOK_ACTIONS)[number];
      which: number;
      name: number;
      removeContents: boolean;
    }
  | {
      kind: "card";
      action: (typeof CARD_ACTIONS)[number];
      which: number;
      name: number;
      books: number[];
    }
  | {
      kind: "calendar";
      action: (typeof CALENDAR_ACTIONS)[number];
      which: number;
      name: number;
      removeEvents: boolean;
    }
  | {
      kind: "event";
      action: (typeof EVENT_ACTIONS)[number];
      which: number;
      calendar: number;
      name: number;
      owner: boolean;
      viewer: "a" | "b";
    }
  | { kind: "ownCalendar"; which: number; name: number; viewer: "a" | "b" }
  | { kind: "ownEvent"; which: number; name: number; viewer: "a" | "b" }
  | {
      kind: "copyBatch";
      type: "card" | "event";
      names: number[];
      target: number;
      owner: boolean;
      viewer: "a" | "b";
    }
  | { kind: "quota"; tight: boolean }
  | { kind: "imapRead"; which: number; viewer: "owner" | "a" | "b" }
  | {
      kind: "imapStore";
      which: number;
      uids: number[];
      mode: FlagPatch["mode"];
      keywords: string[];
      deleted: boolean;
      viewer: ImapWriter;
      stale: boolean;
    }
  | {
      kind: "imapExpunge";
      which: number;
      uids: number[] | null;
      viewer: ImapWriter;
      moved: boolean;
    }
  | {
      kind: "imapCopyIn";
      which: number;
      hash: number;
      keywords: string[];
      viewer: ImapWriter;
    }
  | {
      kind: "imapCopy";
      move: boolean;
      which: number;
      target: number;
      uids: number[];
      viewer: ImapWriter;
    }
  | {
      kind: "imapAppend";
      which: number;
      hash: number;
      keywords: string[];
      deleted: boolean;
      viewer: ImapWriter;
    }
  | { kind: "draftSave"; same: boolean; hash: number }
  | { kind: "protect"; email: number }
  | { kind: "putStructure"; email: number }
  | { kind: "reload" };

const messageIdArb = fc.integer({ max: 11, min: -1 });

/** The guard's one Import, its folders the Inbox, the Archive and the first custom Mailbox. */
const GUARD_IMPORT = "guard-import";

const opArb: fc.Arbitrary<Op> = fc.oneof(
  {
    arbitrary: fc.record({
      day: fc.integer({ max: 20, min: 0 }),
      from: fc.integer({ max: PEOPLE.length - 1, min: 0 }),
      hash: fc.integer({ max: 24, min: 0 }),
      inReplyTo: messageIdArb,
      kind: fc.constant("deliver" as const),
      messageId: messageIdArb,
      place: fc.constantFrom(...PLACES),
      references: fc.array(fc.integer({ max: 11, min: 0 }), { maxLength: 4 }),
      seen: fc.boolean(),
      subject: fc.integer({ max: SUBJECTS.length - 1, min: 0 }),
      to: fc.integer({ max: PEOPLE.length - 1, min: 0 }),
    }),
    weight: 6,
  },
  {
    arbitrary: fc.record({
      add: fc.subarray(KEYWORDS),
      email: fc.nat(),
      kind: fc.constant("keywords" as const),
      origin: fc.constantFrom(...ORIGINS),
      remove: fc.subarray(KEYWORDS),
      viewer: fc.constantFrom(...VIEWERS),
    }),
    weight: 4,
  },
  {
    arbitrary: fc.record({
      email: fc.nat(),
      kind: fc.constant("move" as const),
      origin: fc.constantFrom(...ORIGINS),
      targets: fc.subarray([...TARGETS], { maxLength: 3 }),
    }),
    weight: 3,
  },
  {
    arbitrary: fc.record({
      add: fc.subarray(KEYWORDS),
      email: fc.nat(),
      kind: fc.constant("updateEmail" as const),
      origin: fc.constantFrom(...ORIGINS),
      remove: fc.subarray(KEYWORDS),
      targets: fc.subarray([...TARGETS], { maxLength: 3 }),
      viewer: fc.constantFrom(...VIEWERS),
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      email: fc.nat(),
      kind: fc.constant("destroy" as const),
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant("createMailbox" as const),
      name: fc.integer({ max: 4, min: 0 }),
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant("destroyMailbox" as const),
      removeEmails: fc.boolean(),
      which: fc.nat(),
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant("updateMailbox" as const),
      // -1 keeps the name.
      name: fc.integer({ max: 4, min: -1 }),
      // -2 keeps the parent, -1 moves to the top level, otherwise an index into the Mailboxes.
      parent: fc.integer({ max: 9, min: -2 }),
      sortOrder: fc.integer({ max: 3, min: 0 }),
      which: fc.nat(),
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      advanceDays: fc.integer({ max: 40, min: 0 }),
      kind: fc.constant("prune" as const),
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      action: fc.integer({ max: 2, min: 0 }),
      kind: fc.constant("identity" as const),
      name: fc.integer({ max: 2, min: 0 }),
      which: fc.nat(),
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      effect: fc.constantFrom("none", "update", "destroy"),
      email: fc.nat(),
      held: fc.boolean(),
      kind: fc.constant("submit" as const),
      undo: fc.boolean(),
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      key: fc.nat(2),
      kind: fc.constant("smtpSubmit" as const),
    }),
    weight: 3,
  },
  {
    arbitrary: fc.record({
      action: fc.constantFrom(...SUBMISSION_ACTIONS),
      kind: fc.constant("submission" as const),
      which: fc.nat(),
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      email: fc.nat(),
      kind: fc.constant("mdn" as const),
      move: fc.boolean(),
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant("sieveCache" as const),
      version: fc.integer({ max: 3, min: 0 }),
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      id: fc.integer({ max: 3, min: 0 }),
      kind: fc.constant("sieveState" as const),
      notify: fc.boolean(),
      prune: fc.boolean(),
      seconds: fc.integer({ max: 3 * 86_400, min: 1 }),
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      cites: fc.array(fc.nat(), { maxLength: 5 }),
      dup: fc.nat(),
      folder: fc.integer({ max: 2, min: 0 }),
      kind: fc.constant("importBatch" as const),
      messages: fc.array(
        fc.record({
          hash: fc.integer({ max: 24, min: 0 }),
          parent: fc.integer({ max: 11, min: -1 }),
          seen: fc.boolean(),
          topic: fc.integer({ max: 11, min: 0 }),
        }),
        { maxLength: 8, minLength: 1 }
      ),
    }),
    weight: 3,
  },
  {
    arbitrary: fc.record({
      email: fc.nat(),
      kind: fc.constant("ownSeen" as const),
      seen: fc.boolean(),
      viewer: fc.constantFrom("a" as const, "b" as const),
    }),
    weight: 6,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant("forgetUser" as const),
      recent: fc.integer({ max: 40, min: 0 }),
      viewer: fc.constantFrom("a" as const, "b" as const),
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant("collectSeen" as const),
      limit: fc.integer({ max: 3, min: 1 }),
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant("runMailboxDestroyJob" as const),
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      action: fc.constantFrom(...BOOK_ACTIONS),
      kind: fc.constant("addressBook" as const),
      name: fc.integer({ max: 3, min: 0 }),
      removeContents: fc.boolean(),
      which: fc.nat(),
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      action: fc.constantFrom(...CARD_ACTIONS),
      books: fc.array(fc.nat({ max: 5 }), { maxLength: 3 }),
      kind: fc.constant("card" as const),
      name: fc.integer({ max: 3, min: 0 }),
      which: fc.nat(),
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      action: fc.constantFrom(...CALENDAR_ACTIONS),
      kind: fc.constant("calendar" as const),
      name: fc.integer({ max: 3, min: 0 }),
      removeEvents: fc.boolean(),
      which: fc.nat(),
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      action: fc.constantFrom(...EVENT_ACTIONS),
      calendar: fc.nat({ max: 5 }),
      kind: fc.constant("event" as const),
      name: fc.integer({ max: 3, min: 0 }),
      owner: fc.boolean(),
      viewer: fc.constantFrom("a" as const, "b" as const),
      which: fc.nat(),
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant("ownCalendar" as const),
      name: fc.integer({ max: 3, min: 0 }),
      viewer: fc.constantFrom("a" as const, "b" as const),
      which: fc.nat(),
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant("ownEvent" as const),
      name: fc.integer({ max: 3, min: 0 }),
      viewer: fc.constantFrom("a" as const, "b" as const),
      which: fc.nat(),
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant("copyBatch" as const),
      names: fc.array(fc.integer({ max: 3, min: 0 }), {
        maxLength: 3,
        minLength: 2,
      }),
      owner: fc.boolean(),
      target: fc.nat({ max: 5 }),
      type: fc.constantFrom("card" as const, "event" as const),
      viewer: fc.constantFrom("a" as const, "b" as const),
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant("quota" as const),
      tight: fc.boolean(),
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant("imapRead" as const),
      viewer: fc.constantFrom("owner" as const, "a" as const, "b" as const),
      which: fc.nat(),
    }),
    weight: 3,
  },
  {
    arbitrary: fc.record({
      deleted: fc.boolean(),
      keywords: fc.subarray(KEYWORDS),
      kind: fc.constant("imapStore" as const),
      mode: fc.constantFrom(
        "add" as const,
        "remove" as const,
        "replace" as const
      ),
      stale: fc.boolean(),
      uids: fc.array(fc.nat(), { maxLength: 4, minLength: 1 }),
      viewer: fc.constantFrom(...WRITERS),
      which: fc.nat(),
    }),
    weight: 3,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant("imapExpunge" as const),
      moved: fc.boolean(),
      uids: fc.option(fc.array(fc.nat(), { maxLength: 4 }), { nil: null }),
      viewer: fc.constantFrom(...WRITERS),
      which: fc.nat(),
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant("imapCopy" as const),
      move: fc.boolean(),
      target: fc.nat(),
      uids: fc.array(fc.nat(), { maxLength: 4, minLength: 1 }),
      viewer: fc.constantFrom(...WRITERS),
      which: fc.nat(),
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      hash: fc.integer({ max: 30, min: 0 }),
      keywords: fc.subarray(KEYWORDS),
      kind: fc.constant("imapCopyIn" as const),
      viewer: fc.constantFrom(...WRITERS),
      which: fc.nat(),
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      deleted: fc.boolean(),
      hash: fc.integer({ max: 30, min: 0 }),
      keywords: fc.subarray(KEYWORDS),
      kind: fc.constant("imapAppend" as const),
      viewer: fc.constantFrom(...WRITERS),
      which: fc.nat(),
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      email: fc.nat(),
      kind: fc.constant("protect" as const),
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      hash: fc.integer({ max: 30, min: 0 }),
      kind: fc.constant("draftSave" as const),
      same: fc.boolean(),
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      email: fc.nat(),
      kind: fc.constant("putStructure" as const),
    }),
    weight: 1,
  },
  { arbitrary: fc.constant({ kind: "reload" as const }), weight: 1 }
);

export const sequenceArb = (maxLength: number): fc.Arbitrary<Op[]> =>
  fc.array(opArb, {
    maxLength,
    minLength: Math.min(10, maxLength),
    size: "max",
  });

/** The operations that fill a Mailbox, destroy it, touch its Emails and run its job. */
const DESTROY_KINDS: ReadonlySet<Op["kind"]> = new Set([
  "createMailbox",
  "deliver",
  "destroy",
  "destroyMailbox",
  "keywords",
  "move",
  "runMailboxDestroyJob",
  "updateEmail",
]);

/**
 * Sequences of DESTROY_KINDS alone, so a Mailbox destroy and its job meet the other writes often.
 * Each starts by creating a custom Mailbox; every delivery goes to the first custom Mailbox, each
 * destroy removes that Mailbox's Emails (index 6, after the six roles), and another User's
 * Keywords write sets their own `$seen`.
 */
export const destroySequenceArb = (maxLength: number): fc.Arbitrary<Op[]> =>
  fc
    .array(
      opArb
        .filter((op) => DESTROY_KINDS.has(op.kind))
        .map((op): Op => {
          if (op.kind === "deliver") {
            return { ...op, place: "custom" };
          }
          // Another User's Keywords write is their own `$seen` alone, which writes per Mailbox.
          if (op.kind === "keywords" && op.viewer !== null) {
            return { ...op, add: ["$seen"], remove: [] };
          }
          return op.kind === "destroyMailbox"
            ? { ...op, removeEmails: true, which: 6 }
            : op;
        }),
      { maxLength, minLength: Math.min(10, maxLength), size: "max" }
    )
    .map((ops): Op[] => [{ kind: "createMailbox", name: 0 }, ...ops]);

export interface Harness {
  db: Db;
  /** Returns the Db to use after a simulated restart; may be the same object. */
  reload: () => Db;
}

/** A sequence's new event: a uid per name; an even name recurs and is private. */
// Per-user values (JMAP Calendars 5.4) on some, one of them in an override, which a sharee's write
// keeps apart from the row.
const sequenceEvent = (name: number) => ({
  start: `2026-10-0${1 + name}T09:00:00`,
  title: `Event ${name}`,
  uid: `event-${name}`,
  ...(name % 2 === 0
    ? { privacy: "private", recurrenceRule: { count: 3, frequency: "weekly" } }
    : {}),
  ...(name === 0
    ? { recurrenceOverrides: { "2026-10-08T09:00:00": { color: "blue" } } }
    : {}),
  ...(name < 2 ? { color: "red", keywords: { [`k${name}`]: true } } : {}),
});

/** The store's viewer of an event op: the owner, or sharee `a` (a delegate on a Personal Account) or `b` (on a Shared Account), each with their own values. */
const eventViewerOf = (owner: boolean, viewer: "a" | "b"): EventViewer =>
  owner
    ? { owner: true }
    : { owner: false, personalAccount: viewer === "a", userId: viewer };

const mid = (n: number): string => `m${n}@example.com`;
const topicId = (n: number): string => `t${n}@example.com`;

const pick = <T>(items: readonly T[], n: number): T | undefined =>
  items.length === 0 ? undefined : items[n % items.length];

/** One Email with a Message-ID of each Thread but `dup`'s whose subject normalizes as its does. */
const otherThreads = (
  views: readonly EmailView[],
  dup: EmailView
): Map<string, EmailView> => {
  const subject = normalizeSubject(dup.subject ?? "");
  const others = new Map<string, EmailView>();
  for (const view of views) {
    if (
      view.messageId &&
      view.threadId !== dup.threadId &&
      normalizeSubject(view.subject ?? "") === subject
    ) {
      others.set(view.threadId, view);
    }
  }
  return others;
};

/**
 * An import batch's merge chain: an Email the batch holds again, then one Email of each other Thread
 * with its subject, as the op picks them, smallest Thread first. The duplicate gains the folder's
 * Mailbox before a merge absorbs its Thread, and a later, larger Thread absorbs the pairs an earlier
 * merge moved. A "Topic" duplicate alone in its Thread is taken when there is one; none without a
 * Message-ID to cite.
 */
const mergeChain = (
  views: readonly EmailView[],
  op: { dup: number; cites: readonly number[] }
): EmailView[] => {
  const sizes = new Map<string, number>();
  for (const view of views) {
    sizes.set(view.threadId, (sizes.get(view.threadId) ?? 0) + 1);
  }
  const topics = views.filter((view) => view.subject === "Topic");
  const alone = topics.filter((view) => sizes.get(view.threadId) === 1);
  const dup =
    pick(alone, op.dup) ?? pick(topics, op.dup) ?? pick(views, op.dup);
  if (!dup?.messageId) {
    return [];
  }
  const others = [...otherThreads(views, dup).values()];
  const cited = [...new Set(op.cites.map((n) => pick(others, n)))]
    .filter((view): view is EmailView => view !== undefined)
    .toSorted(
      (a, b) => (sizes.get(a.threadId) ?? 0) - (sizes.get(b.threadId) ?? 0)
    );
  return [dup, ...cited];
};

/**
 * "Topic" messages: a reply joins its parent's Thread, any other starts one of its own (its parent,
 * named by `tag`, never arrives), so Threads of one subject stay apart until a chain merges them.
 */
const topicBatch = (
  messages: readonly {
    hash: number;
    topic: number;
    parent: number;
    seen: boolean;
  }[],
  tag: string
) =>
  messages.map((m, i) => ({
    keywords: m.seen ? ["$seen"] : [],
    record: record({
      blobHash: `hash-${m.hash}`,
      envelopeFrom: null,
      envelopeTo: null,
      inReplyTo: [m.parent < 0 ? `orphan-${tag}-${i}` : topicId(m.parent)],
      messageId: [topicId(m.topic)],
      size: 1000 + m.hash,
      subject: "Topic",
    }),
  }));

/**
 * The delta's changed messages by UID, with their MODSEQs: distinct, ascending, in the Mailbox now
 * and below the session's uidNext, or the guard fails.
 */
const changedOf = (
  delta: MailboxDelta,
  uidNext: number,
  present: ReadonlySet<number>
): Map<number, number> => {
  const changed = new Map<number, number>();
  let previous = 0;
  for (const [i, uid] of delta.changed.uids.entries()) {
    if (uid <= previous || uid >= uidNext || !present.has(uid)) {
      throw new Error(`delta names uid ${uid} twice, out of order or outside`);
    }
    previous = uid;
    changed.set(uid, delta.changed.modseqs[i] ?? 0);
  }
  return changed;
};

/**
 * No message's MODSEQ passes the delta's HIGHESTMODSEQ, and the delta names every one past `since`
 * with that MODSEQ, and none at or below it (CHANGEDSINCE is exact).
 */
const checkDeltaFlags = (
  messages: readonly MessageMeta[],
  delta: MailboxDelta,
  known: { uids: readonly number[]; modseq: number; uidNext: number },
  present: ReadonlySet<number>
): void => {
  const changed = changedOf(delta, known.uidNext, present);
  for (const [uid, modseq] of changed) {
    if (modseq <= known.modseq) {
      throw new Error(
        `delta names uid ${uid} at MODSEQ ${modseq}, not past ${known.modseq}`
      );
    }
  }
  for (const { uid, modseq } of messages) {
    if (modseq > delta.highestModseq) {
      throw new Error(
        `uid ${uid} MODSEQ ${modseq} above HIGHESTMODSEQ ${delta.highestModseq}`
      );
    }
    if (modseq > known.modseq && changed.get(uid) !== modseq) {
      throw new Error(`delta misses uid ${uid} at MODSEQ ${modseq}`);
    }
  }
};

/** A reader or a sharee is refused every write but their own \Seen. */
const mustRefuse = (writer: ImapWriter, what: string, ok: boolean): void => {
  if (ok && (writer === "b" || writer === "sharee")) {
    throw new Error(`${what} as ${writer} was not refused`);
  }
};

type Handlers = { [K in Op["kind"]]: (op: Extract<Op, { kind: K }>) => void };

/**
 * Applies `ops` to a fresh store, checking every invariant after each step. Throws on the first violation.
 * Tombstones keep fewer rows than Changes, so a prune cuts each on its own cap.
 */
export const runSequence = (
  harness: Harness,
  ops: readonly Op[],
  historyMaxRows = 200,
  tombstoneMaxRows = 20
): void => {
  let { db } = harness;
  let now = BASE;
  const open = () => {
    migrate(db);
    // Slices of 2 and a merge cap of 3 rows, so a Mailbox destroy leaves work to its job and a
    // merge past the cap is refused within a short sequence.
    return new AccountStore(db, {
      destroySlice: 2,
      historyMaxRows,
      mergeMaxRows: 3,
      now: () => now,
      tombstoneMaxRows,
    });
  };
  let store: AccountStore = open();
  const tracker = new InvariantTracker(db);
  store.initialize("account-1");

  const customs = () => store.listMailboxes().filter((m) => m.role === null);
  const target = (
    name: (typeof TARGETS)[number] | (typeof PLACES)[number]
  ): string => {
    if (name === "custom" || name === "custom0" || name === "custom1") {
      return (
        pick(customs(), name === "custom1" ? 1 : 0)?.id ??
        store.mailboxIdByRole("inbox")
      );
    }
    return store.mailboxIdByRole(name);
  };
  const email = (n: number) => pick(store.listEmailIds(), n);
  let importUid = 0;
  // A step that runs more than one transaction checks after each, as the loop does after a step.
  const checked = (what: string) => {
    const violations = tracker.check();
    if (violations.length > 0) {
      throw new Error(`${what}:\n${violations.join("\n")}`);
    }
  };
  const mailbox = (n: number) => pick(store.listMailboxes(), n);
  const OWNER: ImapViewer = { kind: "owner" };
  const imapViewer = (name: ImapWriter): ImapViewer => {
    if (name === "owner") {
      return OWNER;
    }
    if (name !== "sharee" && name !== "mover") {
      return { kind: "user", userId: name };
    }
    return {
      access: {
        principalId: `p-${name}`,
        shares: new Map(
          SHARED_ROLES.map((role) => [
            `Mailbox:${store.mailboxIdByRole(role)}`,
            name === "sharee" ? "lrs" : "lrswite",
          ])
        ),
        userId: name,
      },
      kind: "sharee",
    };
  };
  /** The Memberships in a Mailbox the sharees cannot see, which none of their writes may change. */
  const hiddenMemberships = (): string =>
    JSON.stringify(
      db.exec(
        `SELECT emailId, mailboxId, uid FROM memberships
         WHERE mailboxId NOT IN (SELECT value FROM json_each(?)) ORDER BY emailId, mailboxId`,
        JSON.stringify(
          SHARED_ROLES.map((role) => Number(store.mailboxIdByRole(role)))
        )
      )
    );
  /** Runs a write as `writer`; a sharee's leaves every Membership they cannot see as it was. */
  const keepsHidden = <T>(
    writer: ImapWriter,
    what: string,
    write: () => T
  ): T => {
    if (writer !== "mover" && writer !== "sharee") {
      return write();
    }
    const before = hiddenMemberships();
    const result = write();
    if (hiddenMemberships() !== before) {
      throw new Error(`${what} as ${writer} changed a hidden Membership`);
    }
    return result;
  };
  /** The Mailbox's UIDs the picks name, ascending, each once. */
  const picked = (mailboxId: string, picks: readonly number[]): number[] => {
    const uids = [...(store.mailboxUids(mailboxId, OWNER)?.uids ?? [])];
    return [
      ...new Set(
        picks.flatMap((n) => (uids.length > 0 ? [pick(uids, n) ?? 0] : []))
      ),
    ].toSorted((x, y) => x - y);
  };
  /**
   * APPEND as the owner, checked as ADR 0035's guard clause asks: always a new Email with the
   * Mailbox's next UID and exactly the flags asked, whatever Email holds the bytes.
   */
  const appendChecked = (
    mailboxId: string,
    blob: { hash: string; size: number },
    keywords: readonly string[],
    deleted: boolean
  ) => {
    const before = store.mailboxUids(mailboxId, OWNER);
    const known = new Set(store.listEmailIds());
    const appended = store
      .appendIn(
        record({
          blobHash: blob.hash,
          envelopeFrom: null,
          envelopeTo: null,
          receivedAt: new Date(now).toISOString(),
          size: blob.size,
        }),
        mailboxId,
        { deleted, keywords },
        OWNER,
        IMAP_LETTERS.owner
      )
      .unwrap();
    const meta = store.fetchMeta(mailboxId, [appended.uid], OWNER)?.page[0];
    if (
      appended.uid !== before?.uidNext ||
      known.has(appended.emailId) ||
      meta?.emailId !== appended.emailId ||
      meta.deleted !== deleted ||
      meta.keywords.join(" ") !== [...new Set(keywords)].toSorted().join(" ")
    ) {
      throw new Error(
        `APPEND to ${mailboxId} gave ${JSON.stringify(appended)} with ${JSON.stringify(meta)}`
      );
    }
    return appended;
  };
  /** The Mailbox's message with the highest UID, as the owner FETCHes it; none when empty. */
  const lastDraft = (mailboxId: string): MessageMeta | undefined => {
    const last = store.mailboxUids(mailboxId, OWNER)?.uids.at(-1);
    return last === undefined
      ? undefined
      : store.fetchMeta(mailboxId, [last], OWNER)?.page[0];
  };
  /** The Email state every User sees, which only a shared Email Change moves. */
  const sharedEmailState = (): number =>
    Number(
      db.exec<{ value: number }>(
        "SELECT value FROM meta WHERE key = 'state_Email'"
      )[0]?.value
    );
  /** The notices the guard protected, by Email id, with when each protection ends. */
  const protections = new Map<string, number>();
  /** A protected notice keeps its Mailboxes through `what` (`protectEmail`). */
  const keptMailboxes = (before: EmailView, what: string): void => {
    const after = store.getEmail(before.id)?.mailboxIds.join(" ");
    const kept = after === before.mailboxIds.join(" ");
    if ((protections.get(before.id) ?? 0) > now && !kept) {
      throw new Error(`${what} moved the protected notice ${before.id}`);
    }
  };
  /**
   * An Email's first Mailbox that still exists and its UID there, as the owner reads them; none when
   * it is gone. A destroyed Mailbox stays in `mailboxIds` until its destroy job reaches the Email
   * (jmap-conformance M15), and it has no UIDs.
   */
  const firstMembership = (
    emailId: string
  ): { mailboxId: string; uid: number } | undefined => {
    const live = new Set(store.listMailboxes().map((m) => m.id));
    const mailboxId = store
      .getEmail(emailId)
      ?.mailboxIds.find((id) => live.has(id));
    if (mailboxId === undefined) {
      return undefined;
    }
    // A guard Mailbox holds far fewer than a FETCH page.
    const uids = [...(store.mailboxUids(mailboxId, OWNER)?.uids ?? [])];
    const meta = store.fetchMeta(mailboxId, uids, OWNER)?.page;
    const uid = meta?.find((m) => m.emailId === emailId)?.uid;
    if (uid === undefined) {
      throw new Error(`Email ${emailId} has no UID in Mailbox ${mailboxId}`);
    }
    return { mailboxId, uid };
  };
  /** What an IMAP session last saw of a Mailbox, by `mailboxId:viewer`. */
  const sessions = new Map<
    string,
    { uids: number[]; modseq: number; uidNext: number }
  >();
  /**
   * The MSN-map argument (ADR 0035): the UIDs a session saw plus the delta since equal the UIDs now,
   * and the delta names every message whose MODSEQ for the viewer passed the session's.
   */
  const checkDelta = (
    mailboxId: string,
    viewer: ImapViewer,
    known: { uids: number[]; modseq: number; uidNext: number }
  ): void => {
    const delta = store.mailboxDelta(
      mailboxId,
      viewer,
      known.modseq,
      known.uidNext
    );
    const current = store.mailboxUids(mailboxId, viewer);
    if (!(delta && current)) {
      throw new Error(`Mailbox ${mailboxId} vanished under its read`);
    }
    const kept = delta.present
      ? new Set(delta.present)
      : new Set(known.uids.filter((uid) => !delta.vanished?.includes(uid)));
    const expected = [
      ...known.uids.filter((uid) => kept.has(uid)),
      ...delta.added,
    ];
    if (JSON.stringify(expected) !== JSON.stringify([...current.uids])) {
      throw new Error(
        `delta of Mailbox ${mailboxId} for ${JSON.stringify(viewer)}: ${JSON.stringify(expected)} but ${JSON.stringify([...current.uids])}`
      );
    }
    const old = [...current.uids].filter((uid) => uid < known.uidNext);
    const messages: MessageMeta[] = [];
    for (let at = 0; at < old.length; at += FETCH_META_PAGE) {
      messages.push(
        ...(store.fetchMeta(
          mailboxId,
          old.slice(at, at + FETCH_META_PAGE),
          viewer
        )?.page ?? [])
      );
    }
    checkDeltaFlags(messages, delta, known, new Set(current.uids));
  };
  /** STATUS UNSEEN equals the messages the viewer's FETCH shows without `$seen`, drafts included. */
  const checkUnseen = (
    mailboxId: string,
    viewer: ImapViewer,
    uids: readonly number[]
  ): void => {
    let unseen = 0;
    for (let at = 0; at < uids.length; at += FETCH_META_PAGE) {
      for (const message of store.fetchMeta(
        mailboxId,
        uids.slice(at, at + FETCH_META_PAGE),
        viewer
      )?.page ?? []) {
        unseen += Number(!message.keywords.includes("$seen"));
      }
    }
    const state = store.mailboxStates([mailboxId], viewer).get(mailboxId);
    if (state?.unseen !== unseen) {
      throw new Error(
        `Mailbox ${mailboxId} UNSEEN ${state?.unseen} for ${JSON.stringify(viewer)}, recount ${unseen}`
      );
    }
  };

  const handlers: Handlers = {
    // AddressBook/set as one call makes each change: a create, a rename, a destroy, a new default.
    addressBook: (op) => {
      const found = pick(store.listAddressBooks(), op.which);
      if (op.action === "create" || !found) {
        store.createAddressBook({ name: `Book ${op.name}` });
      } else if (op.action === "rename") {
        store.updateAddressBook(found.id, { name: `Book ${op.name}` });
      } else if (op.action === "destroy") {
        store.destroyAddressBook(found.id, op.removeContents);
      } else {
        store.setDefaultAddressBook(found.id);
      }
    },
    // Calendar/set as one call makes each change: a create, a rename, a destroy, a new default.
    calendar: (op) => {
      const found = pick(store.listCalendars(), op.which);
      if (op.action === "create" || !found) {
        store.createCalendar({ name: `Calendar ${op.name}` });
      } else if (op.action === "rename") {
        store.updateCalendar(found.id, { name: `Calendar ${op.name}` });
      } else if (op.action === "destroy") {
        store.destroyCalendar(found.id, op.removeEvents, { owner: true });
      } else {
        store.setDefaultCalendar(found.id);
      }
    },
    // ContactCard/set as one call makes each change; a uid repeats, and an empty book list is refused.
    // A card's inline photos (`CARD_MEDIA`), typed by the store, which an update may drop, add,
    // change or keep. Two in three name the card as a CardDAV PUT does (ADR 0061), so a name
    // repeats, a replace renames, and a removal keeps the name.
    card: (op) => {
      const books = store.listAddressBooks();
      const photo = { media: CARD_MEDIA[op.name] ?? {} };
      const input = {
        ...(op.which % 3 === 0 ? {} : { href: `card-${op.which % 4}.vcf` }),
        addressBookIds: op.books.flatMap((n) => {
          const book = pick(books, n);
          return book ? [book.id] : [];
        }),
        card: {
          emails: { e: { address: `Person${op.name}@example.com` } },
          name: { full: `Person ${op.name}` },
          uid: `uid-${op.name}`,
          ...photo,
        },
      };
      const found = pick(store.listCardIds(), op.which);
      if (op.action === "create" || found === undefined) {
        store.createCard(input);
      } else if (op.action === "update") {
        const current = store.getCards([found]).get(found);
        store.replaceCard(found, {
          ...input,
          card: {
            ...current?.card,
            ...photo,
            name: { full: `Renamed ${op.name}` },
          },
        });
      } else {
        store.destroyCard(found);
      }
    },
    // A GC slice of a retired viewer id's own $seen rows.
    collectSeen: (op) => {
      store.collectSeen(op.limit);
    },
    // A /copy's creations, in one transaction: names repeat, so a later copy may meet the uid of an
    // earlier one in the same batch, or one the Account already holds.
    copyBatch: (op) => {
      if (op.type === "card") {
        const book = pick(store.listAddressBooks(), op.target)?.id;
        store.createCards(
          op.names.map((name) => ({
            addressBookIds: book === undefined ? [] : [book],
            card: { name: { full: `Copy ${name}` }, uid: `uid-${name}` },
          }))
        );
        return;
      }
      const calendarId = pick(store.listCalendars(), op.target)?.id ?? "";
      store.createEvents(
        op.names.map((name) => ({ calendarId, event: sequenceEvent(name) })),
        eventViewerOf(op.owner, op.viewer)
      );
    },
    createMailbox: (op) => {
      store.createMailbox(
        `Label ${op.name}`,
        op.name === 4 ? (pick(customs(), 0)?.id ?? null) : null
      );
    },
    deliver: (op) => {
      const result = store.deliver(
        record({
          blobHash: `hash-${op.hash}`,
          envelopeTo: `me+${op.to}@example.org`,
          from: [address(PEOPLE[op.from] ?? "x@example.com")],
          inReplyTo: op.inReplyTo < 0 ? [] : [mid(op.inReplyTo)],
          messageId: op.messageId < 0 ? [] : [mid(op.messageId)],
          receivedAt: new Date(BASE + op.day * DAY).toISOString(),
          references: op.references.map(mid),
          size: 1000 + op.hash,
          subject: SUBJECTS[op.subject] ?? null,
          to: [address(PEOPLE[op.to] ?? "y@example.com")],
        }),
        { keywords: op.seen ? ["$seen"] : [], mailboxIds: [target(op.place)] }
      );
      if (result.isErr()) {
        throw new Error(`deliver failed: ${result.error.message}`);
      }
    },
    destroy: (op) => {
      const id = email(op.email);
      if (id) {
        store.destroyEmail(id);
      }
    },
    destroyMailbox: (op) => {
      const found = mailbox(op.which);
      if (found) {
        store.destroyMailbox(found.id, op.removeEmails);
      }
    },
    // A draft save as Apple Mail and Thunderbird make it: APPEND the new draft (the same bytes or
    // changed ones), mark the old one `\Deleted`, UID EXPUNGE it; the new draft must survive.
    draftSave: (op) => {
      const drafts = store.mailboxIdByRole("drafts");
      const old = lastDraft(drafts);
      const saved = appendChecked(
        drafts,
        op.same && old
          ? { hash: old.blobHash, size: old.size }
          : { hash: `hash-${op.hash}`, size: 1000 + op.hash },
        ["$draft", "$seen"],
        false
      );
      if (!old) {
        return;
      }
      checked("draft APPEND");
      const flags: FlagPatch = { deleted: true, keywords: [], mode: "add" };
      store
        .updateByUids(drafts, [old.uid], flags, OWNER, IMAP_LETTERS.owner)
        .unwrap();
      checked("draft STORE");
      store.expunge(drafts, [old.uid], OWNER, IMAP_LETTERS.owner).unwrap();
      const left = new Set(store.mailboxUids(drafts, OWNER)?.uids);
      // A protected notice saved over stays, as EXPUNGE leaves it.
      const kept = (protections.get(old.emailId) ?? 0) > now;
      if (left.has(old.uid) !== kept || !left.has(saved.uid)) {
        throw new Error(`draft save left ${JSON.stringify([...left])}`);
      }
    },
    // CalendarEvent/set as one call makes each change; a uid repeats, every other event recurs and
    // is private, which a sharee may neither set nor change, and a move changes Calendars.
    event: (op) => {
      const viewer = eventViewerOf(op.owner, op.viewer);
      const calendarId = pick(store.listCalendars(), op.calendar)?.id ?? "";
      const found = pick(store.listEventIds({ owner: true }), op.which);
      if (op.action === "create" || found === undefined) {
        store.createEvent(
          { calendarId, event: sequenceEvent(op.name) },
          viewer
        );
      } else if (op.action === "destroy") {
        store.destroyEvent(found, viewer);
      } else {
        const current = store.getEvents([found], { owner: true }).get(found);
        store.replaceEvent(
          found,
          {
            calendarId:
              op.action === "move" ? calendarId : String(current?.calendarId),
            event: { ...current?.event, title: `Renamed ${op.name}` },
          },
          viewer
        );
      }
    },
    // A revoked or new Grant forgets a User's own $seen and their own Calendar and event values, as
    // the Account's forgetUser does; what they wrote in the last `recent` steps stays, as rows
    // written through a credential cached past the change do, and own $seen moves to a new viewer
    // id with its counts.
    forgetUser: (op) => {
      store.forgetSeen(op.viewer, now - op.recent);
      checked("forgetSeen");
      store.forgetCalendarState(op.viewer, now - op.recent);
    },
    identity: (op) => {
      const found = pick(store.listIdentities(), op.which);
      if (op.action === 0 || !found) {
        store.createIdentity({
          email: `id${op.name}@example.org`,
          mayDelete: op.name !== 2,
        });
      } else if (op.action === 1) {
        store.updateIdentity(found.id, { name: `Name ${op.name}` });
      } else {
        store.destroyIdentity(found.id);
      }
    },
    imapAppend: (op) => {
      const found = mailbox(op.which);
      if (!found) {
        return;
      }
      if (op.viewer === "owner" || op.viewer === "a") {
        appendChecked(
          found.id,
          { hash: `hash-${op.hash}`, size: 1000 + op.hash },
          op.keywords,
          op.deleted
        );
        return;
      }
      const result = keepsHidden(op.viewer, "APPEND", () =>
        store.appendIn(
          record({ blobHash: `hash-${op.hash}`, size: 1000 + op.hash }),
          found.id,
          { deleted: op.deleted, keywords: op.keywords },
          imapViewer(op.viewer),
          IMAP_LETTERS[op.viewer]
        )
      );
      // A share's `i` creates in the shared Mailboxes alone (ADR 0057 slice 5).
      const shared = SHARED_ROLES.some(
        (role) => store.mailboxIdByRole(role) === found.id
      );
      if (op.viewer === "mover" && result.isOk() !== shared) {
        throw new Error(
          `APPEND as mover to ${found.id} was ${result.isOk() ? "allowed" : "refused"}`
        );
      }
      mustRefuse(op.viewer, "APPEND", result.isOk());
    },
    // COPY or MOVE within the Account: every source UID maps to a UID the target holds.
    imapCopy: (op) => {
      const found = mailbox(op.which);
      const to = mailbox(op.target);
      if (!(found && to)) {
        return;
      }
      const letters = IMAP_LETTERS[op.viewer];
      const args = [
        found.id,
        picked(found.id, op.uids),
        { accountId: "account-1", mailboxId: to.id },
        imapViewer(op.viewer),
        { source: letters, target: letters },
      ] as const;
      const what = op.move ? "MOVE" : "COPY";
      const result = keepsHidden(op.viewer, what, () =>
        op.move ? store.moveByUids(...args) : store.copyByUids(...args)
      );
      mustRefuse(op.viewer, what, result.isOk());
      if (result.isErr()) {
        return;
      }
      const held = new Set(store.mailboxUids(to.id, OWNER)?.uids);
      if (!result.value.target.every((uid) => held.has(uid))) {
        throw new Error(
          `COPY or MOVE mapped to UIDs ${result.value.target} not held`
        );
      }
    },
    // A cross-Account COPY's target side: a new Email with the source's ids and a fresh UID, or
    // the live copy of the same ids and bytes already there.
    imapCopyIn: (op) => {
      const found = mailbox(op.which);
      if (!found) {
        return;
      }
      const objectIds = {
        emailId: `Eother_${op.hash + 1}`,
        threadId: `Tother_${op.hash + 1}`,
      };
      const result = store.appendCopies(
        [
          {
            blobHash: `hash-${op.hash}`,
            keywords: op.keywords,
            objectIds,
            record: record({
              blobHash: `hash-${op.hash}`,
              size: 1000 + op.hash,
            }),
          },
        ],
        found.id,
        imapViewer(op.viewer),
        IMAP_LETTERS[op.viewer]
      );
      mustRefuse(
        op.viewer === "mover" ? "sharee" : op.viewer,
        "COPY",
        result.isOk()
      );
      if (result.isErr()) {
        return;
      }
      const [uid] = result.value.uids;
      const meta = store.fetchMeta(found.id, [uid ?? 0], OWNER)?.page[0];
      if (meta?.objectIds?.emailId !== objectIds.emailId) {
        throw new Error(`COPY in to ${found.id} gave ${JSON.stringify(meta)}`);
      }
    },
    imapExpunge: (op) => {
      const found = mailbox(op.which);
      if (!found) {
        return;
      }
      const uids = op.uids && picked(found.id, op.uids);
      const result = keepsHidden(op.viewer, "EXPUNGE", () =>
        store.expunge(
          found.id,
          op.moved ? (uids ?? []) : uids,
          imapViewer(op.viewer),
          IMAP_LETTERS[op.viewer],
          op.moved
        )
      );
      mustRefuse(op.viewer, "EXPUNGE", result.isOk());
    },
    imapRead: (op) => {
      const found = mailbox(op.which);
      if (!found) {
        return;
      }
      const viewer = imapViewer(op.viewer);
      const key = `${found.id}:${op.viewer}`;
      const known = sessions.get(key);
      if (known) {
        checkDelta(found.id, viewer, known);
      }
      const selected = store.mailboxUids(found.id, viewer);
      if (selected) {
        sessions.set(key, {
          modseq: selected.highestModseq,
          uidNext: selected.uidNext,
          uids: [...selected.uids],
        });
        checkUnseen(found.id, viewer, [...selected.uids]);
      }
    },
    // STORE by UID as the owner, A or B (a reader, whose letters keep only their own \Seen), at
    // times UNCHANGEDSINCE behind the Mailbox, so some messages pass and some are MODIFIED.
    imapStore: (op) => {
      const found = mailbox(op.which);
      if (!found) {
        return;
      }
      const viewer = imapViewer(op.viewer);
      const hms = store.mailboxUids(found.id, viewer)?.highestModseq ?? 1;
      const shared = sharedEmailState();
      store.updateByUids(
        found.id,
        picked(found.id, op.uids),
        { deleted: op.deleted, keywords: op.keywords, mode: op.mode },
        viewer,
        IMAP_LETTERS[op.viewer],
        op.stale ? Math.max(1, hms - 2) : undefined
      );
      if (
        (op.viewer === "b" || op.viewer === "sharee") &&
        sharedEmailState() !== shared
      ) {
        throw new Error(`STORE as ${op.viewer} wrote a shared Change`);
      }
    },
    // One pull-import batch, one transaction: a message whose blob or Message-ID an Email holds adds
    // the folder's Mailbox to it, and a later one citing several Threads merges them, so Emails
    // noted before a merge, and pairs moved by an earlier merge, are both in play (ADR 0029).
    importBatch: (op) => {
      const current = store.getImport(GUARD_IMPORT);
      if (!current) {
        store
          .createImport({
            credentialExpiresAt: now + 30 * DAY,
            encryptedPassword: "sealed",
            folderMap: null,
            host: "imap.example.net",
            id: GUARD_IMPORT,
            port: 993,
            username: "guard@example.net",
          })
          .unwrap();
        checked("createImport");
      }
      if (current?.status !== "running") {
        store.updateImport(GUARD_IMPORT, {
          progress: (["inbox", "archive", "custom0"] as const).map((name) => ({
            done: false,
            duplicates: 0,
            folder: name,
            imported: 0,
            junk: false,
            lastUid: 0,
            mailboxId: target(name),
            skipped: 0,
            total: 0,
            uidValidity: 1,
            view: false,
          })),
          status: "running",
        });
        checked("updateImport");
      }
      const views = store
        .listEmailIds()
        .map((id) => store.getEmail(id))
        .filter(
          (view): view is EmailView => view !== null && view !== undefined
        );
      const chain = mergeChain(views, op);
      const replies = chain.slice(1).map((view, i) => ({
        keywords: [] as string[],
        record: record({
          blobHash: `chain-${importUid}-${i}`,
          envelopeFrom: null,
          envelopeTo: null,
          messageId: [],
          references: [chain[i]?.messageId ?? "", view.messageId ?? ""],
          subject: chain[0]?.subject ?? null,
        }),
      }));
      const again = chain.slice(0, 1).map((dup) => ({
        keywords: [] as string[],
        record: record({
          blobHash: dup.blobHash,
          envelopeFrom: null,
          envelopeTo: null,
          messageId: dup.messageId ? [dup.messageId] : [],
          size: dup.size,
          subject: dup.subject,
        }),
      }));
      const topicMessages = topicBatch(op.messages, `${importUid}`);
      const batch = [...again, ...replies, ...topicMessages].map(
        (message, i) => ({ ...message, uid: importUid + i + 1 })
      );
      importUid += batch.length;
      store.commitImported(GUARD_IMPORT, op.folder, batch);
    },
    keywords: (op) => {
      const id = email(op.email);
      if (id) {
        store.setKeywords(
          id,
          op.add,
          op.remove.filter((k) => !op.add.includes(k)),
          op.origin,
          op.viewer
        );
      }
    },
    // MDN/send: `$mdnsent` set as a JMAP write, with a move into the Archive when asked.
    mdn: (op) => {
      const id = email(op.email);
      if (id) {
        store.queueMdn({
          emailId: id,
          recipient: "dnt@example.net",
          sendJob: { kind: "mdn" },
          updateEmail: {
            keywords: { add: ["$mdnsent"] },
            ...(op.move
              ? { mailboxIds: { replace: [target("archive")] } }
              : {}),
          },
        });
      }
    },
    move: (op) => {
      const id = email(op.email);
      if (id) {
        store.setMailboxes(id, op.targets.map(target), op.origin);
      }
    },
    // Calendar/set by a User other than the owner: their own name, color and subscription; `b`, an
    // admin of a Shared Account, names and colors it for every User without their own.
    ownCalendar: (op) => {
      const found = pick(store.listCalendars(op.viewer), op.which);
      if (found) {
        store.updateCalendar(
          found.id,
          {
            color: op.name === 3 ? null : "green",
            isSubscribed: op.name % 2 === 0,
            name: `Mine ${op.name}`,
          },
          op.viewer,
          op.viewer === "b"
        );
      }
    },
    // CalendarEvent/set by a sharee of their own per-user values alone; a private event refuses it
    // (mayUpdatePrivate), in the base or in the second occurrence's override.
    ownEvent: (op) => {
      const viewer = eventViewerOf(false, op.viewer);
      const found = pick(store.listEventIds(viewer), op.which);
      const current =
        found === undefined
          ? undefined
          : store.getEvents([found], viewer).get(found);
      if (found !== undefined && current) {
        const { keywords: _, ...event } = current.event;
        if (op.name === 3) {
          event.recurrenceOverrides = {
            ...(current.event.recurrenceOverrides as object),
            "2026-10-08T09:00:00": { keywords: { late: true } },
          };
        } else if (op.name > 0) {
          event.keywords = { [`mine${op.name}`]: true };
        }
        store.replaceEvent(
          found,
          { calendarId: current.calendarId, event },
          viewer
        );
      }
    },
    // A User's own `$seen` alone, so their rows and pair counts are common enough for a forget to
    // keep some and drop others (ADR 0024, ADR 0029).
    ownSeen: (op) => {
      const id = email(op.email);
      if (id) {
        store.setKeywords(
          id,
          op.seen ? ["$seen"] : [],
          op.seen ? [] : ["$seen"],
          "jmap",
          op.viewer
        );
      }
    },
    // A protected share notice (`protectEmail`) marked \Deleted and EXPUNGEd stays; it stays protected
    // for a day, through whatever destroys and moves the ops that follow attempt.
    protect: (op) => {
      const id = email(op.email);
      const at = id === undefined ? undefined : firstMembership(id);
      if (id === undefined || at === undefined) {
        return;
      }
      const { mailboxId, uid } = at;
      store.protectEmail(id, now + DAY);
      protections.set(id, now + DAY);
      const flags: FlagPatch = { deleted: true, keywords: [], mode: "add" };
      store
        .updateByUids(mailboxId, [uid], flags, OWNER, IMAP_LETTERS.owner)
        .unwrap();
      checked("protected STORE");
      const { expunged } = store
        .expunge(mailboxId, [uid], OWNER, IMAP_LETTERS.owner)
        .unwrap();
      if (expunged.length > 0 || !store.getEmail(id)) {
        throw new Error(`EXPUNGE removed the protected notice ${id}`);
      }
    },
    prune: (op) => {
      now += op.advanceDays * DAY;
      store.pruneHistory();
    },
    // The soft limit at the usage, so every card or event write that adds octets is refused, or back
    // at the default (ADR 0028).
    // The IMAP Worker's backfill of an Email's structure: no Change, gone with the Email.
    putStructure: (op) => {
      const id = email(op.email);
      if (id !== undefined) {
        store.putStructure([
          { emailId: id, json: JSON.stringify({ imap: { header: op.email } }) },
        ]);
      }
    },
    quota: (op) => {
      store.writeSettings({
        ...store.settings(),
        quotaSoftBytes: op.tight
          ? store.usedBytes()
          : ACCOUNT_SETTING_DEFAULTS.quotaSoftBytes,
      });
    },
    reload: () => {
      db = harness.reload();
      tracker.reopen(db);
      store = open();
    },
    // One run of the oldest mailbox destroy job, as the Account's alarm runs it (jobs.ts).
    runMailboxDestroyJob: () => {
      const [job] = db.exec<{ id: number; payloadJson: string }>(
        "SELECT id, payloadJson FROM jobs WHERE kind = 'mailbox destroy' ORDER BY id LIMIT 1"
      );
      if (job) {
        const { mailboxId } = JSON.parse(job.payloadJson) as {
          mailboxId: number;
        };
        if (!store.removeDestroyedMailbox(mailboxId, destroyBudget())) {
          db.run("DELETE FROM jobs WHERE id = ?", job.id);
        }
      }
    },
    // Delivery's write-back of a recompiled Sieve script: the first one creates the script.
    sieveCache: (op) => {
      const [script] = store.listSieveScripts();
      if (!script) {
        store
          .createSieveScript({
            astJson: "{}",
            blobHash: "sieve-guard",
            blobSize: 5,
            isActive: true,
            name: "guard",
            scriptText: "keep;",
          })
          .unwrap();
        return;
      }
      store.cacheSieveAst(script.id, `{"version":${op.version}}`);
    },
    // A Sieve run's duplicate record or notification, as delivery writes them, or the vacation prune.
    sieveState: (op) => {
      if (op.prune) {
        store.pruneSieveState();
        return;
      }
      if (op.notify) {
        store.claimNotification();
        return;
      }
      store.recordDuplicates([
        { expiresAt: now + op.seconds * 1000, idHash: `h${op.id}` },
      ]);
    },
    // An SMTP send: no Email, a submitKey that answers a retry with the first Submission.
    smtpSubmit: (op) => {
      const [identity] = store.listIdentities();
      if (!identity) {
        return;
      }
      store.createSubmission({
        emailId: null,
        envelope: { mailFrom: { email: identity.email, parameters: null } },
        holdUntil: null,
        identityId: identity.id,
        messageId: `smtp-${op.key}@client.example`,
        mimeHash: `smtp-mime-${op.key}`,
        mimeSize: 100,
        origin: "smtp",
        recipients: ["to@example.net"],
        submitKey: `key-${op.key}`,
        threadId: null,
        undoWindowSeconds: 0,
      });
    },
    // Ends of a Submission as the send job, a cancel or a suspension make them, one transaction each.
    submission: (op) => {
      const found = pick(store.listSubmissions(), op.which);
      if (!found) {
        return;
      }
      const actions: Record<(typeof SUBMISSION_ACTIONS)[number], () => void> = {
        accepted: () => store.finalizeSubmission(found.id, true),
        // A bounce queues an SMTP Submission's DSN job; the job's commit records it reported.
        bounce: () =>
          store.updateSubmission(found.id, {
            deliveryStatus: {
              "to@example.net": { delivered: "no", smtpReply: "554 5.0.0" },
            },
          }),
        cancel: () => store.cancelSubmission(found.id),
        destroy: () => store.destroySubmission(found.id),
        // A late send event; it moves a finalized SMTP Submission's retention.
        event: () =>
          store.updateSubmission(found.id, {
            deliveryStatus: { "to@example.net": { delivered: "yes" } },
          }),
        failed: () => store.finalizeSubmission(found.id, false),
        forceCancel: () =>
          store.forceCancelSubmission(found.id, "550 5.7.1 Sending suspended"),
        // Retention: no finalized SMTP Submission settled past the 7 days outlives the prune.
        prune: () => {
          store.pruneSmtpSubmissions(now + 8 * DAY);
          const kept = db.exec(
            "SELECT id FROM submissions WHERE origin = 'smtp' AND finalized = 1 AND (settledAt IS NULL OR settledAt < ?)",
            now + DAY
          );
          if (kept.length > 0) {
            throw new Error(
              `SMTP Submissions outlived the prune: ${JSON.stringify(kept)}`
            );
          }
        },
        release: () => store.reserveHeldSubmission(found.id, "2026-10-01"),
        reported: () =>
          store.recordDsnReported(found.id, [
            { action: "failed", recipient: "to@example.net" },
          ]),
      };
      actions[op.action]();
    },
    // A JMAP send of an Email, held or not, with the onSuccess effects applied at create.
    submit: (op) => {
      const id = email(op.email);
      const [identity] = store.listIdentities();
      const view = id === undefined ? null : store.getEmail(id);
      if (!(view && identity)) {
        return;
      }
      store.createSubmission({
        emailId: view.id,
        envelope: {},
        holdUntil: op.held ? now + DAY : null,
        identityId: identity.id,
        mimeHash: `mime-${view.id}`,
        mimeSize: 100,
        onSuccessDestroyEmail: op.effect === "destroy",
        onSuccessUpdateEmail:
          op.effect === "update"
            ? {
                keywords: { add: ["$seen"], remove: ["$draft"] },
                mailboxIds: { replace: [target("archive")] },
              }
            : null,
        origin: "jmap",
        recipients: ["to@example.net"],
        threadId: view.threadId,
        undoWindowSeconds: op.undo ? 30 : 0,
      });
      keptMailboxes(view, "a Submission");
    },
    updateEmail: (op) => {
      const id = email(op.email);
      if (id) {
        // Overlapping add and remove lists exercise the all-or-nothing refusal.
        store.updateEmail(
          id,
          {
            addKeywords: op.add,
            removeKeywords: op.remove,
            ...(op.targets.length > 0
              ? { mailboxIds: op.targets.map(target) }
              : {}),
          },
          op.origin,
          op.viewer
        );
      }
    },
    updateMailbox: (op) => {
      const found = mailbox(op.which);
      if (!found) {
        return;
      }
      const patch: MailboxPatch = { sortOrder: op.sortOrder };
      if (op.name >= 0) {
        patch.name = `Label ${op.name}`;
      }
      if (op.parent >= -1) {
        patch.parentId =
          op.parent === -1 ? null : (mailbox(op.parent)?.id ?? null);
      }
      store.updateMailbox(found.id, patch);
    },
  };
  const apply = <K extends Op["kind"]>(op: Extract<Op, { kind: K }>) =>
    (handlers[op.kind] as (op: Extract<Op, { kind: K }>) => void)(op);

  const initial = tracker.check();
  if (initial.length > 0) {
    throw new Error(`after initialize:\n${initial.join("\n")}`);
  }
  for (const [step, op] of ops.entries()) {
    // Each step a millisecond later, so a forget can keep the rows of the last few.
    now += 1;
    apply(op);
    const violations = tracker.check();
    if (violations.length > 0) {
      throw new Error(
        `step ${step} ${JSON.stringify(op)}:\n${violations.join("\n")}`
      );
    }
  }
};
