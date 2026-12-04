/* oxlint-disable no-await-in-loop -- reservation releases run one by one inside an alarm slice */
import type { AccountStore, Db, SubmissionView } from "@cubby/store";

import type { AccountSettings } from "../contracts";
import { releaseBlobHold } from "./blob-holds";
import { DAY, enqueue, meta, putMeta } from "./persistence";
import { replayAcceptances, sendReply, settleRevert } from "./send";
import type { SendPayload } from "./send";

/**
 * Outbound suspension.
 *
 * A local trigger sets a latch in `meta.do_sending_suspended`. The latch survives settings pushes:
 * `applySettings` writes `sendingSuspended: settings.sendingSuspended || latch`, so a stale Directory
 * snapshot cannot clear it. Only an Operator unsuspend clears it, recognised by the Directory
 * incrementing `AccountSettings.unsuspendSeq` past the last value this Account recorded. The Account
 * reports the suspension to the Directory (`DirectoryRpc.reportSuspension`) through a durable
 * `report suspension` job retried until acknowledged; the Directory records it (alert, doctor) and
 * pushes `sendingSuspended: true` until the Operator unsuspends.
 */
const LATCH = "do_sending_suspended";
const UNSUSPEND_SEQ = "do_unsuspend_seq";
/** When the latch last cleared on an Operator unsuspend; triggers count only what follows it. */
const UNSUSPENDED_AT = "do_unsuspended_at";

/**
 * The start of the window the suspension triggers count: the last 24 hours, but never before the
 * last Operator unsuspend, so the events that caused a suspension cannot raise it again.
 */
export const suspensionFloor = (db: Db, now: number): number =>
  Math.max(now - DAY, Number(meta(db, UNSUSPENDED_AT) ?? 0));

export type SuspensionTrigger =
  | "outboundRisk"
  | "complaint"
  | "rejections"
  | "bounceRate";

export const suspensionLatched = (db: Db): boolean =>
  Number(meta(db, LATCH)) === 1;

/** Whether new sends are refused: the cached settings (Directory) or the local latch. */
export const sendingSuspended = (db: Db, settings: AccountSettings): boolean =>
  settings.sendingSuspended || suspensionLatched(db);

interface ReleasePayload {
  submissionId?: string;
  domain: string;
  count: number;
  day?: string;
}

const envelopeDomain = (submission: SubmissionView): string | undefined => {
  const sender = submission.envelope.mailFrom;
  const email =
    sender !== null &&
    typeof sender === "object" &&
    "email" in sender &&
    typeof sender.email === "string"
      ? sender.email
      : "";
  return email.split("@")[1]?.toLowerCase();
};

const unsentCount = (submission: SubmissionView): number => {
  const accepted = new Set(
    Object.keys(submission.providerIds).map((email) => email.toLowerCase())
  );
  return submission.recipients.filter(
    (recipient) => !accepted.has(recipient.toLowerCase())
  ).length;
};

/**
 * Queues the release of a Submission's never-accepted recipients, carrying the domain, count and
 * day so the release still happens if the Submission is destroyed first. Nothing is queued when
 * there is nothing to release (a held Submission never released reserved nothing) or a release for
 * it is already queued.
 */
export const queueSubmissionRelease = (
  db: Db,
  submission: SubmissionView,
  now: number
): void => {
  const domain = envelopeDomain(submission);
  const count = unsentCount(submission);
  if (
    !submission.reserved ||
    submission.reservationReleased ||
    !domain ||
    count === 0 ||
    db.exec(
      "SELECT 1 FROM jobs WHERE kind = 'release reservation' AND json_extract(payloadJson, '$.submissionId') = ?",
      submission.id
    ).length > 0
  ) {
    return;
  }
  enqueue(db, "release reservation", now, {
    count,
    domain,
    submissionId: submission.id,
    ...(submission.reservationDay ? { day: submission.reservationDay } : {}),
  } satisfies ReleasePayload);
};

/**
 * Cancels a Submission that has not ended, in the caller's transaction: settles what the cancel took
 * back of its create's effects, and queues the release of its unsent recipients' reservation.
 */
const forceCancel = (
  db: Db,
  store: AccountStore,
  id: string,
  now: number,
  code: "E_SENDING_SUSPENDED" | "E_SENDING_REVOKED"
): void => {
  settleRevert(
    db,
    id,
    store.forceCancelSubmission(id, sendReply(code, true)).unwrap(),
    now
  );
  const canceled = store.getSubmission(id);
  if (canceled) {
    queueSubmissionRelease(db, canceled, now);
  }
};

/**
 * Cancels queued and mid-retry sends. Each canceled Submission and each reserved system send gets a
 * `release reservation` job for its recipients that were never accepted. A Submission already
 * finalized, and a system send whose release `finish` already queued, are skipped: their release
 * is queued. Accepted recipients whose bookkeeping never committed are recorded first.
 */
export const cancelPendingSends = (
  db: Db,
  store: AccountStore,
  now: number
): void => {
  db.transaction(() => {
    for (const row of db.exec<{ payloadJson: string }>(
      "SELECT payloadJson FROM jobs WHERE kind = 'send'"
    )) {
      replayAcceptances(
        db,
        store,
        JSON.parse(row.payloadJson) as SendPayload,
        null,
        now
      );
    }
    for (const row of db.exec<{ id: number }>(
      "SELECT id FROM submissions WHERE undoStatus <> 'canceled' AND finalized = 0 AND id IN (SELECT json_extract(payloadJson, '$.submissionId') FROM jobs WHERE kind = 'send')"
    )) {
      forceCancel(db, store, String(row.id), now, "E_SENDING_SUSPENDED");
    }
    for (const row of db.exec<{ id: number; payloadJson: string }>(
      "SELECT id, payloadJson FROM jobs WHERE kind = 'send' AND json_extract(payloadJson, '$.submissionId') IS NULL"
    )) {
      const payload = JSON.parse(row.payloadJson) as SendPayload;
      const domain = payload.mailFrom.split("@")[1]?.toLowerCase();
      const unsent = payload.recipients.filter(
        (recipient) => !payload.providerIds?.[recipient]
      ).length;
      if (
        payload.reserved &&
        !payload.reservationReleased &&
        domain &&
        unsent > 0
      ) {
        enqueue(db, "release reservation", now, {
          count: unsent,
          domain,
          ...(payload.reservationDay ? { day: payload.reservationDay } : {}),
        } satisfies ReleasePayload);
      }
      releaseBlobHold(db, store, row.id, now);
    }
    db.run("DELETE FROM jobs WHERE kind = 'send'");
  });
};

/**
 * A revoked Grant: cancels the held sends `userId` made before `before` (the Directory's time of the
 * revocation) that have not gone out, in one transaction, as a suspension cancels them: the draft
 * comes back, and a reservation taken at release is released for its unsent recipients.
 */
export const cancelHeldSends = (
  db: Db,
  store: AccountStore,
  userId: string,
  before: number,
  now: number
): void => {
  db.transaction(() => {
    for (const id of store.heldSubmissionsBy(userId, before)) {
      forceCancel(db, store, id, now, "E_SENDING_REVOKED");
    }
  });
};

/** Latches the suspension, cancels pending sends, logs the trigger and queues the Directory report. */
export const suspendSending = (
  db: Db,
  store: AccountStore,
  trigger: SuspensionTrigger,
  now: number
): void => {
  const first = !suspensionLatched(db);
  db.transaction(() => {
    putMeta(db, LATCH, 1);
    const settings = store.settings();
    if (!settings.sendingSuspended) {
      store.writeSettings({ ...settings, sendingSuspended: true });
    }
    if (first) {
      enqueue(db, "report suspension", now, { at: now, trigger });
    }
  });
  cancelPendingSends(db, store, now);
  if (first) {
    console.error(
      JSON.stringify({
        accountId: meta(db, "account_id"),
        outcome: "sendingSuspended",
        trigger,
      })
    );
  }
};

/**
 * The settings to cache for a Directory push. The local latch is kept unless `unsuspendSeq` moved
 * past the value recorded with an earlier push; the first push that carries a sequence only records
 * it, so an Account suspended before it ever saw one waits for the next unsuspend.
 */
export const mergeSuspension = (
  db: Db,
  settings: AccountSettings,
  now: number
): AccountSettings => {
  const seq = settings.unsuspendSeq;
  if (seq !== undefined && Number.isSafeInteger(seq)) {
    const recorded = meta(db, UNSUSPEND_SEQ);
    if (recorded !== null && seq > Number(recorded) && suspensionLatched(db)) {
      putMeta(db, LATCH, 0);
      // The triggers start over: risk points are dropped and older events stop counting.
      putMeta(db, UNSUSPENDED_AT, now);
      db.run("DELETE FROM outbound_risk");
      // A report still queued from before the unsuspend must not suspend the Account again.
      db.run("DELETE FROM jobs WHERE kind = 'report suspension'");
      console.error(
        JSON.stringify({
          accountId: meta(db, "account_id"),
          outcome: "sendingUnsuspended",
        })
      );
    }
    if (recorded === null || seq > Number(recorded)) {
      putMeta(db, UNSUSPEND_SEQ, seq);
    }
  }
  return {
    ...settings,
    sendingSuspended: settings.sendingSuspended || suspensionLatched(db),
  };
};

/**
 * Suspension triggers over the last 24 hours (since the last unsuspend, when later), checked in
 * order: the first that holds is the one recorded.
 */
export const evaluateSuspension = (
  db: Db,
  store: AccountStore,
  now: number
): void => {
  const since = suspensionFloor(db, now);
  const [stats] = db.exec<{
    complaints: number;
    rejected: number;
  }>(
    `SELECT count(CASE WHEN kind = 'complaint' THEN 1 END) AS complaints,
      count(DISTINCT CASE WHEN kind IN ('rejected', 'suppressed') THEN recipient END) AS rejected
      FROM do_send_events WHERE at >= ?`,
    since
  );
  // Numerator and denominator cover the same sends: those made after the floor. A bounce counts
  // only when its recipient's send (the `sent` row written on acceptance) is in the window, so a late
  // bounce for a send from before an unsuspend does not count against the sends made since.
  const [bounced] = db.exec<{ n: number }>(
    `SELECT count(*) AS n FROM do_send_events b JOIN do_send_events s
      ON s.providerId = b.providerId AND s.recipient = b.recipient AND s.kind = 'sent'
      WHERE b.kind = 'bounced' AND s.at > ? AND s.at <= ?`,
    since,
    now
  );
  const bounces = bounced?.n ?? 0;
  const sends = store.countRecentRecipients(now - since, now);
  let trigger: SuspensionTrigger | null = null;
  if (store.readOutboundRisk(DAY, now) > 30) {
    trigger = "outboundRisk";
  } else if ((stats?.complaints ?? 0) > 0) {
    trigger = "complaint";
  } else if ((stats?.rejected ?? 0) >= 5) {
    trigger = "rejections";
  } else if (sends >= 20 && bounces / sends > 0.2) {
    trigger = "bounceRate";
  }
  if (trigger !== null) {
    suspendSending(db, store, trigger, now);
  }
};

/**
 * Releases a reservation, then marks a Submission's reservation released. The release uses the
 * domain, count and day queued with it; a Submission's is skipped once the Submission is marked
 * released, and still runs when the Submission was destroyed first.
 */
export const releaseReservation = async (
  db: Db,
  store: AccountStore,
  payloadJson: string,
  release: (domain: string, count: number, day?: string) => Promise<void>
): Promise<void> => {
  const payload = JSON.parse(payloadJson) as ReleasePayload;
  const submission =
    payload.submissionId === undefined
      ? null
      : store.getSubmission(payload.submissionId);
  if (submission?.reservationReleased) {
    return;
  }
  await release(payload.domain, payload.count, payload.day);
  if (submission) {
    db.transaction(() => {
      store.markSubmissionReservationReleased(submission.id).unwrap();
    });
  }
};
