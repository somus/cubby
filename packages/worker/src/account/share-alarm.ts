// The owner's notice of a new or widened share (ADR 0031): one protected
// Inbox notice a share, up to MAX_SHARE_ALARMS_PER_DAY in a rolling day, then one digest of every
// change past them, replaced as it grows, and copied to the External identity at its first change
// and when its day ends. A child made through a share is one notice a maker a day (ADR 0057 D4).
import { mimeBuilder, storeMessage } from "@cubby/jmap";
import { NOTICE_PROTECTION_MS } from "@cubby/store";
import type { ShareAuditPayload, ShareChildAlarmPayload } from "@cubby/store";

import { DAY, enqueue, meta, putMeta } from "./persistence";
import type { SharingJobContext } from "./sharing";

/** The single notices a rolling day holds at most; past them, the day's digest. */
export const MAX_SHARE_ALARMS_PER_DAY = 20;

/** The first changes past the cap a digest always lists, so later ones cannot push them out. */
export const DIGEST_FIRST_LINES = 10;

/** The newest changes a digest lists after the first; it counts those in between. */
export const DIGEST_NEWEST_LINES = 40;

/** The job that copies a digest to the External identity: at its first change and its day's end. */
export const SHARE_DIGEST_COPY_JOB = "share digest copy";

const ALARMS_KEY = "share_alarms";
const CHILD_ALARMS_KEY = "share_child_alarms";
const DESTROY_ALARMS_KEY = "share_destroy_alarms";
const DIGEST_KEY = "share_digest";

/** The digest of one rolling day's share changes past the cap. */
interface Digest {
  /** When its first change came; its day ends a day later. */
  since: number;
  /** Its notice in Inbox; null until stored. */
  emailId: string | null;
  count: number;
  /** The first DIGEST_FIRST_LINES changes, oldest first. */
  first: string[];
  /** The newest DIGEST_NEWEST_LINES changes after them, oldest first. */
  newest: string[];
}

/** Who a share was made with, as the Directory names them; null once their User is gone. */
export interface ShareeLabel {
  name: string;
  email: string;
}

interface Mail {
  subject: string;
  text: string;
}

/** What a collection type is called in the owner's notice. */
const NOUNS: Readonly<Record<string, string>> = {
  AddressBook: "address book",
  Calendar: "calendar",
  Mailbox: "folder",
};

/** The most characters of a name or label a notice shows. */
const SHOWN_LENGTH = 100;

/** Controls (C0, C1), line and paragraph separators and bidi marks, which a notice never shows. */
const UNSHOWN =
  /[\p{Cc}\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

/**
 * A name or label a User chose, as a notice shows it: in quotes, with any control, separator or
 * bidi mark replaced by U+FFFD, and cut to SHOWN_LENGTH characters. A Mailbox name may hold CR and
 * LF (only `/` is refused), and a sharee chooses their child's name, their display name and their
 * credential's label, so none may start a line, or reorder one, of the owner's notice or its
 * Subject.
 */
const shown = (value: string): string => {
  const chars = [...value.replaceAll(UNSHOWN, "\uFFFD")];
  return JSON.stringify(
    chars.length > SHOWN_LENGTH
      ? `${chars.slice(0, SHOWN_LENGTH).join("")}...`
      : chars.join("")
  );
};

/** A User as a notice names them: their display name, Address and Principal id. */
const labelOf = (principalId: string, label: ShareeLabel | null) =>
  label === null
    ? principalId
    : `${shown(label.name)} <${label.email}> (${principalId})`;

const credentialOf = (change: Pick<ShareAuditPayload, "credential">) =>
  change.credential === null
    ? "the server's Operator"
    : `${change.credential.kind === "appPassword" ? "the app password" : "a session"} ${shown(change.credential.label)}`;

const nameOf = (change: { name?: string | null; objectId: string }) =>
  shown(change.name ?? change.objectId);

/** The owner's notice of a new or widened share: its subject and text. */
export const noticeText = (
  change: ShareAuditPayload,
  sharee: ShareeLabel | null
): Mail => {
  const noun = NOUNS[change.kind] ?? change.kind;
  return {
    subject: `You shared the ${noun} ${nameOf(change)}`,
    text: [
      `The ${noun} ${nameOf(change)} of this account was shared with ${labelOf(change.principalId, sharee)}.`,
      `Rights given: ${change.after} (were: ${change.before === "" ? "none" : change.before}).`,
      `Made with ${credentialOf(change)}, at ${new Date(change.at).toISOString()}.`,
      "",
      "If you did not do this, revoke the share and the credential that made it.",
      "This notice cannot be deleted or moved for 7 days.",
    ].join("\n"),
  };
};

/** One change as a digest lists it. */
const digestLine = (
  change: ShareAuditPayload,
  sharee: ShareeLabel | null
): string =>
  `${new Date(change.at).toISOString()}: the ${NOUNS[change.kind] ?? change.kind} ${nameOf(change)} with ${labelOf(change.principalId, sharee)}, ${change.before === "" ? "none" : change.before} to ${change.after}, by ${credentialOf(change)}.`;

const digestText = (digest: Digest): Mail => {
  const between = digest.count - digest.first.length - digest.newest.length;
  return {
    subject: `${digest.count} more share changes since ${new Date(digest.since).toISOString()}`,
    text: [
      `More than ${MAX_SHARE_ALARMS_PER_DAY} changes to this account's shares came in a day, each told in its own notice; these came after them, oldest first:`,
      "",
      ...digest.first,
      ...(between > 0
        ? [`... ${between} more in between; the audit log lists them all ...`]
        : []),
      ...digest.newest,
      "",
      "If you did not expect any of these, revoke the shares and the credentials behind them.",
      "This notice is replaced as more changes come, and cannot be deleted or moved for 7 days.",
    ].join("\n"),
  };
};

/** The notice is stored past the soft limit: it must reach the owner (ADR 0031). */
const UNBOUNDED = {
  add: (size: number): void => {
    // Nothing to count against: the budget never refuses.
    void size;
  },
  fits: () => true,
};

/** Stores a notice in Inbox and returns its id; the caller protects it. */
const storeNotice = async (
  context: SharingJobContext,
  mail: Mail
): Promise<string> => {
  const from = context.settings.addresses[0] ?? "postmaster@invalid";
  const built = await mimeBuilder.build(
    {
      bodyValues: { text: { value: mail.text } },
      from: [{ email: from, name: "cubby" }],
      subject: mail.subject,
      textBody: [{ partId: "text", type: "text/plain" }],
      to: [{ email: from }],
    },
    context.blobs
  );
  if (built.isErr()) {
    throw new Error("the share notice did not build");
  }
  const stored = await storeMessage(
    { store: context.store },
    context.blobs,
    built.value,
    {
      keywords: [],
      mailboxIds: [context.store.mailboxIdByRole("inbox")],
      receivedAt: new Date(context.now).toISOString(),
    },
    // A notice the job writes itself, a few lines, is never refused.
    { budget: UNBOUNDED, parses: null, trustAuth: false }
  );
  if (stored.isErr()) {
    throw new Error(`the share notice was not stored: ${stored.error.type}`);
  }
  return String(stored.value.id);
};

/** When the single notices of the last day were stored. */
const alarmsToday = (context: SharingJobContext): number[] =>
  (JSON.parse(String(meta(context.db, ALARMS_KEY) ?? "[]")) as number[]).filter(
    (at) => at > context.now - DAY
  );

/** The digest whose day is not over, if any. */
const openDigest = (context: SharingJobContext): Digest | null => {
  const saved = meta(context.db, DIGEST_KEY);
  const digest = saved === null ? null : (JSON.parse(String(saved)) as Digest);
  return digest !== null && digest.since > context.now - DAY ? digest : null;
};

/**
 * Adds a change to the day's digest: a new digest notice replaces the last, protected in the same
 * transaction, so the day holds one. The first one queues its copy for when the day ends. The
 * steps after the store are synchronous, so nothing runs between them; a failure in the store
 * itself retries the whole change.
 */
const addToDigest = async (
  context: SharingJobContext,
  line: string
): Promise<void> => {
  const open = openDigest(context) ?? {
    count: 0,
    emailId: null,
    first: [],
    newest: [],
    since: context.now,
  };
  const early = open.first.length < DIGEST_FIRST_LINES;
  const next: Digest = {
    count: open.count + 1,
    emailId: null,
    first: early ? [...open.first, line] : open.first,
    newest: early
      ? open.newest
      : [...open.newest, line].slice(-DIGEST_NEWEST_LINES),
    since: open.since,
  };
  next.emailId = await storeNotice(context, digestText(next));
  context.store.replaceProtectedEmail(
    open.emailId,
    next.emailId,
    context.now + NOTICE_PROTECTION_MS
  );
  putMeta(context.db, DIGEST_KEY, JSON.stringify(next));
  // Two copies a day at most: one now, naming the first change past the cap, and the whole
  // digest when its day ends. Jobs of their own, so a failed copy never adds a change twice.
  if (open.count === 0) {
    for (const dueAt of [context.now, next.since + DAY]) {
      enqueue(context.db, SHARE_DIGEST_COPY_JOB, dueAt, { since: next.since });
    }
  }
};

/**
 * One notice of the day's cap, put straight into Inbox past delivery, Sieve and the soft limit, and
 * kept from destroy and move for 7 days; then a copy to a differing External identity through the
 * Directory. Past `MAX_SHARE_ALARMS_PER_DAY` in a rolling day its line joins the day's digest
 * instead. `told` runs once either is stored. Its state is in the payload, so a retry neither
 * stores the notice twice nor skips the copy. `build` null tells nothing.
 */
const alarm = async (
  context: SharingJobContext,
  job: { id: number; payloadJson: string },
  build: () => Promise<{ mail: Mail; line: string } | null>,
  told?: () => void
): Promise<null> => {
  const payload = JSON.parse(job.payloadJson) as { stored?: Mail };
  let mail = payload.stored;
  if (mail === undefined) {
    const built = await build();
    if (built === null) {
      return null;
    }
    const today = alarmsToday(context);
    if (today.length >= MAX_SHARE_ALARMS_PER_DAY) {
      await addToDigest(context, built.line);
      told?.();
      return null;
    }
    ({ mail } = built);
    const emailId = await storeNotice(context, mail);
    context.store.protectEmail(emailId, context.now + NOTICE_PROTECTION_MS);
    putMeta(context.db, ALARMS_KEY, JSON.stringify([...today, context.now]));
    told?.();
    context.db.run(
      "UPDATE jobs SET payloadJson = ? WHERE id = ?",
      JSON.stringify({ ...payload, stored: mail }),
      job.id
    );
  }
  await context.directory.shareAlarmCopy(
    context.internal,
    context.accountId,
    mail
  );
  return null;
};

/**
 * `share alarm`: the owner's notice of a new or widened share, naming the sharee as the Directory
 * knows them.
 */
export const shareAlarmJob = (
  context: SharingJobContext,
  job: { id: number; payloadJson: string }
): Promise<null> =>
  alarm(context, job, async () => {
    const payload = JSON.parse(job.payloadJson) as ShareAuditPayload;
    const sharee = await context.directory.principalLabel(
      context.internal,
      payload.principalId
    );
    return {
      line: digestLine(payload, sharee),
      mail: noticeText(payload, sharee),
    };
  });

/**
 * The owner's notice of a child made, or a folder deleted, through a share: its subject and text.
 */
export const childNoticeText = (
  change: ShareChildAlarmPayload,
  maker: ShareeLabel | null
): Mail => {
  const by = labelOf(change.principalId, maker);
  const principals = `${change.shares} ${change.shares === 1 ? "Principal" : "Principals"}`;
  const name = nameOf(change);
  const [subject, what, shares, how, verb] =
    change.destroyed === true
      ? [
          "deleted a folder you shared",
          `deleted the folder ${name} of this account, shared with them.`,
          `Its shares, with ${principals}, them included, went with it; an email in it stays in its other folders.`,
          "Deleted",
          "delete",
        ]
      : [
          "made a folder in one you shared",
          `made the folder ${name} of this account in a folder shared with them.`,
          `It is shared as its parent is: with ${principals}, them first.`,
          "Made",
          "make",
        ];
  return {
    subject: `${maker === null ? change.principalId : shown(maker.name)} ${subject}`,
    text: [
      `${by} ${what}`,
      shares,
      `${how} with ${credentialOf(change)}, at ${new Date(change.at).toISOString()}.`,
      "",
      `Folders they ${verb} in the next day are not told again; the audit log lists every share.`,
      "This notice cannot be deleted or moved for 7 days.",
    ].join("\n"),
  };
};

/**
 * When each maker through a share was last told of, by Principal id, this rolling day: of their
 * children under CHILD_ALARMS_KEY, of their destroys under DESTROY_ALARMS_KEY (D10).
 */
const childAlarmsToday = (
  context: SharingJobContext,
  key: string
): Record<string, number> =>
  Object.fromEntries(
    Object.entries(
      JSON.parse(String(meta(context.db, key) ?? "{}")) as Record<
        string,
        number
      >
    ).filter(([, at]) => at > context.now - DAY)
  );

/**
 * `share child alarm` (ADR 0057 D4): the owner's notice of a Mailbox a User made through their
 * share, which copied its parent's shares, or destroyed through it (slice 7). One of each a maker a
 * rolling day (D10), counted against the day's cap as any notice, or past it one line of the digest;
 * the maker's later children, or later destroys, that day are in the audit log alone. Told from the
 * payload, so a child destroyed since is still told; one an IMAP CREATE undid when a later level was
 * refused has no job left (`undoMailboxCreate`).
 */
export const shareChildAlarmJob = (
  context: SharingJobContext,
  job: { id: number; payloadJson: string }
): Promise<null> => {
  const payload = JSON.parse(job.payloadJson) as ShareChildAlarmPayload;
  const key =
    payload.destroyed === true ? DESTROY_ALARMS_KEY : CHILD_ALARMS_KEY;
  const today = childAlarmsToday(context, key);
  return alarm(
    context,
    job,
    async () => {
      if (today[payload.principalId] !== undefined) {
        return null;
      }
      const maker = await context.directory.principalLabel(
        context.internal,
        payload.principalId
      );
      const mail = childNoticeText(payload, maker);
      return {
        line: `${new Date(payload.at).toISOString()}: ${mail.subject}, ${nameOf(payload)}, by ${credentialOf(payload)}.`,
        mail,
      };
    },
    () =>
      putMeta(
        context.db,
        key,
        JSON.stringify({ ...today, [payload.principalId]: context.now })
      )
  );
};

/** `share digest copy`: the digest as it stands, to the External identity. */
export const shareDigestCopyJob = async (
  context: SharingJobContext,
  payloadJson: string
): Promise<null> => {
  const { since } = JSON.parse(payloadJson) as { since: number };
  const saved = meta(context.db, DIGEST_KEY);
  const digest = saved === null ? null : (JSON.parse(String(saved)) as Digest);
  if (digest?.since === since) {
    await context.directory.shareAlarmCopy(
      context.internal,
      context.accountId,
      digestText(digest)
    );
  }
  return null;
};
