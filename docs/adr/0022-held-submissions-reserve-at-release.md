# Held Submissions reserve at release, and hold, cap and release live in the store

Status: Accepted, amended by ADR 0037 and ADR 0068 (decided 2026-10-21)

JMAP send later (RFC 8621 delayed send, FUTURERELEASE of RFC 4865) holds a Submission until a time the client chose, up
to a month by default. Bulwark offers it whenever the Account advertises FUTURERELEASE. Decided 2026-10-21, with the
owner taking each recommended option. RFC text checked on rfc-editor.org (RFC 8621 §1.3.2 and §7, RFC 4865 with erratum
2040, RFC 3461), Bulwark's `lib/jmap/client.ts` read on `main`.

## Budgets and the reservation are taken at release

A Submission until now took its recipient budgets (`send_log`) and the Directory's domain and server reservation at
create, and the send job ran at `sendAt`. A held send does neither at create: `submissions.reserved` is 0. When the
send job first runs, it works in this order:

1. It takes the Account's day budget and burst and the Directory reservation, as it does for a vacation reply or
   redirect (`reserveAtRun`).
2. It writes the `send_log` rows and the reservation day (`reserveHeldSubmission`).
3. Only then does it mark the Submission started.

So a held send a ceiling refuses waits `pending` and can still be canceled.

- Why: a month's hold would otherwise spend today's budget and the Directory's day counters for mail that leaves
  weeks later, and a reservation day long past cannot be released correctly. Stockpiled sends due at one instant are
  spread by the release-time burst and day budgets.
- A create still refuses a recipient count no budget can ever hold (`checkSendBudget` without its rolling windows).
- Every path that releases a reservation skips a Submission that never took one: a JMAP cancel, a suspension's
  `queueSubmissionRelease`, and a failed create's rollback. A restore takes `reserved` and `reservationDay` from the
  live object, so a cancel after it releases what the live object took.
- Rejected: reserving at create and releasing on cancel, which holds counters for weeks; reserving a day ahead, which
  needs a second job per Submission.

## What is checked again at release

A hold can last a month, and the Account can change under it. When the send job first runs a Submission, before it
reserves:

- A held Submission more than a day past `sendAt` fails (`E_RELEASE_EXPIRED`), and its draft comes back as for any send
  no recipient took. Jobs do not run while an Account is disabled; without the limit, re-enabling it would send a
  backlog at once, some of it long stale.
- A Submission whose Identity was destroyed fails (`E_SENDER_NOT_VERIFIED`), as one whose Address left the Account
  already did. The Identity is the sending permission ([ADR 0001](0001-account-access-model.md)), and its Address may
  stay with the Account.
- A held Submission whose Domain is not ready retries every 15 minutes within that day, since DNS readiness can flap;
  an unheld one fails at once, as before.
- `undoStatus` turns `final` at the first accepted recipient, the moment the send can no longer be recalled, rather
  than when the job finishes every recipient.

## A revoked Grant cancels its User's held sends

Without it, a member removed from a Shared Account would still send as the Account a month later. Each Submission
records who made it (`createdBy`: the User, or null for a Personal Account's owner).

The Directory's `revokeGrant` outbox handler already makes the Account forget the User's subscriptions. It also calls
the Account's `cancelHeldSends` with the revocation time, unless the User holds a Grant on the Account again. The
Account cancels the User's held Submissions made before that time that have not gone out, as a suspension cancels
sends. The drafts come back, and a reservation taken at release is released for the unsent recipients. A suspension
still cancels every held send.

- Not covered: a Role lowered from member to reader keeps that User's held sends, and a revoked app password keeps
  the held sends made with it. An Operator listing and cancel of held sends would cover both; it is not built.

## The hold, its cap and the send time live in the store

SMTP submission, planned beside IMAP, will take FUTURERELEASE too, so none of it is JMAP's alone:

- `planHold(params, now, max)` reads HOLDFOR or HOLDUNTIL, the name in any case. It refuses both together, a
  malformed value or a hold past the maximum (`InvalidHold`; JMAP answers `invalidProperties` on the envelope, SMTP
  will answer 501 5.5.4). Other parameters are the protocol's to judge: JMAP refuses them all, since Email Sending
  takes none; SMTP will accept the ones it implements. A HOLDUNTIL already past means no hold.
- `createSubmission` takes `holdUntil` and the undo window (0 for SMTP) and computes `sendAt`, the later of the two,
  and `undoStatus`.
- The per-user quota RFC 4865 §6 asks for: 100 held Submissions waiting (`MAX_HELD_SUBMISSIONS`), and held MIME counts
  against the soft storage limit, as all Submission MIME counts against the quota. Past either the store answers the
  typed `HeldQuotaExceeded`: JMAP's `overQuota`, SMTP's 552 5.7.16.
- The maximum is the Operator setting `outbound.maxDelayedSendSeconds`: 30 days unless set, a year at most, 0 turning
  send later off. The Session advertises it as `maxDelayedSend` and as FUTURERELEASE's interval, with the latest
  release time rounded down to the UTC day. So a client keeping to it is never refused, and the Session `state`
  changes once a day rather than on every fetch.

## SMTP Submissions

Migration v14 does two things:

- It makes `submissions.emailId` and `threadId` nullable, as an SMTP client stores its own Sent copy and its
  Submission has no Email. Amended 2026-12-10 by [ADR 0068](0068-a-send-as-a-shared-accounts-identity-files-a-sent-copy-there.md): a send as a Shared Account's Identity also files a
  copy in that Account's Sent, and the Submission still has no Email.
- It adds `origin` ('jmap' or 'smtp') and `createdAt`, the Arrival-Date an SMTP DSN for a held message must carry
  (RFC 4865 §5.1.2).

JMAP never shows an SMTP Submission and records no Change for one. Ending a Submission no recipient took returns
failure effects per origin:

- JMAP takes back the create's onSuccess effects and stores a destroyed draft again.
- SMTP files a DSN honouring the NOTIFY, ORCPT, ENVID and RET parameters kept verbatim in the envelope.
  [ADR 0037](0037-smtp-outcomes-are-dsns-filed-in-the-sending-account.md) decides those DSNs, and reports a
  NOTIFY=SUCCESS recipient at the `delivered` event rather than at acceptance.

## The Date of a held send

The bytes sent carry `Date:` set to `sendAt`; the stored Email, which is the Sent copy, keeps the client's. Recipients
see when the message was sent, and the Sent copy does not change under the client. RFC 4865 §6 says the Date "remain[s]
unchanged after submission" by the MSA, but lets the sending client date the message at its release. JMAP's server
assembles the message, so it is that client. The rewrite is an assembly option only the JMAP send sets
(`replaceDate`); an SMTP submission's Date stays as written.

## Rollback

v14 raises the Account's schema version, so the rollback gate keeps an earlier build, which would send a held
Submission at `sendAt` without reserving, from serving a migrated Account.
