# An SMTP 250 means committed; later outcomes are DSNs filed in the sending Account; SMTP Submissions are kept 7 days

Status: Accepted (decided 2026-10-25)

Decided 2026-10-25, the owner taking each recommendation. RFC text from rfc-editor.org (RFC 5321 §4.5.5 and §6.1, RFC
3461, RFC 3464, RFC 3834, RFC 6522), read 2026-10-25. Amends [ADR 0022](0022-held-submissions-reserve-at-release.md) on
when a NOTIFY=SUCCESS recipient is told.

## Context

By answering 250 at the end of DATA the server takes responsibility for the message and must report a failure (RFC 5321
§6.1). Everything decidable by then is a synchronous refusal ([ADR
0036](0036-smtp-submission-runs-in-the-worker-holding-the-socket.md)). Some outcomes only the send job or Email Sending
learns later: a suppressed recipient, a provider refusal, retries that run out, a bounce, a deferral, a delivery. Those
have to reach the client some other way. JMAP never shows an SMTP Submission, and Email Sending forwards no DSN
parameters and takes no null reverse path, so the remote MTA's own DSNs cannot do it.

## Decision

- **Outcomes are DSNs** (RFC 3464, `multipart/report; report-type=delivery-status`) that the Account builds and files
  itself, honouring NOTIFY, RET, ENVID and ORCPT as RFC 3461 asks of the MTA that accepted them.
- **Where**: into the Inbox of the Account that sent the message, the From Identity's and so the envelope sender's.
  It goes through the ordinary delivery path (the R2 write, then the commit,
  [ADR 0005](0005-inbound-commit-point-is-r2.md)) but without Sieve or spam scoring, so no filter hides a bounce. It
  never goes through Email Sending. From is `Mail Delivery System <mailer-daemon@<sending Domain>>`, with
  `Auto-Submitted: auto-replied`.
- **What NOTIFY gets**: absent means FAILURE only, Postfix's default; NEVER nothing; DELAY only when asked.
  - Failures are reported at the send job's permanent failures, at a suspension or revoked Grant canceling the send,
    and at the `bounced`, `rejected` and `failed` events.
  - A delay is reported at a retryable provider error or a `deferred` event, once per recipient and never after its
    outcome was told.
- **SUCCESS timing** (amending ADR 0022): a NOTIFY=SUCCESS recipient is reported `relayed` at the `delivered`
  event, when the remote MX accepted it, not when Email Sending accepted it. `relayed` rather than `delivered`
  because Email Sending passes no NOTIFY on (RFC 3461 §5.2.2(b)).
- **Events off**: the event subscription feeding the send-event queue is what reports anything after acceptance. The
  Operator setting `outbound.events` (on unless `off`) reaches each Account; off, SUCCESS is reported `relayed` at
  acceptance, and a bounce after acceptance is never reported. Turning it off does not revisit open Submissions.
  Recipients already accepted and waiting for `delivered` get no SUCCESS DSN, since finding them would mean a scan
  of every Account's Submissions on a settings push. Doctor's `sendEventsSilent` warns when it is on but recipients
  were accepted in the last day and no event came ([docs/ops/send-events.md](../ops/send-events.md)).
- **Never twice**: each recipient's `deliveryStatus` entry keeps the actions already `reported`. When a report is
  due, the store's `updateSubmission`, `finalizeSubmission` and `forceCancelSubmission` queue one `smtp dsn` job per
  Submission. So every path that settles a recipient triggers it without code of its own. The job files one DSN for
  every recipient due and records them reported in the commit that files it.
- **Never for a null reverse path** (RFC 5321 §4.5.5, RFC 3461 §5.2), whatever the outcome.
- **Diagnostic-Code** is `smtp; <reply>` only for a remote server's or the provider's text. A reply Cubby wrote
  itself (a send outcome code's, the acceptance's, an event's that carried no text) is `X-cubby; <reply>`. That is an
  extension diagnostic type (RFC 3464 §2.3.6), so no client takes it for a remote server's words. It is kept rather
  than left out because it still names the reason.
- **Quota**: RET=FULL returns the stored MIME as `message/rfc822`, in a Submission's first DSN only and while it fits
  within the soft storage limit. Otherwise, as for RET=HDRS and no RET, the DSN returns its header. Past the hard limit
  the DSN is dropped, its actions recorded reported, and counted in the `dsns` metric that doctor's `dsnDropped` reads.
- **Retention**: a finalized SMTP Submission is destroyed 7 days after its last reportable event (its `settledAt` and
  the daily prune). That is past remote queues' usual 5 days, so late bounces still find it and RET=FULL its MIME. An
  event after the prune still suppresses and adds risk, but reports nothing.

## Why not the alternatives

- Sending the DSN through Email Sending to the envelope sender: it would spend the recipient budget. It would go out
  signed as the sender's own Domain to the sender's own Address, and could bounce in turn. Filing it locally reaches
  the same Inbox with none of that.
- Filing it through Sieve: a User's rule could file or discard bounces away from where the client looks for them.
  Revisit if Users ask to filter DSNs.
- `relayed` at acceptance even with events on (ADR 0022's plan): it tells the client the message left when it has
  only reached Cloudflare, and a later bounce would contradict it.
- A DSN record of its own per Submission (`dsnJson`): `reported` in `deliveryStatus` keeps one source for a
  recipient's state and what was told of it.

## Consequences

- A client sees bounces as mail in its Inbox, as from any MTA; no client needs to speak JMAP to see them.
- Reports past acceptance depend on the event subscription. An Operator without one sets `outbound.events` to off and
  loses bounce reports, not SUCCESS ones.
- A DSN counts against the Account's storage like any delivery, which is why it is downgraded and then dropped near
  the limits rather than refusing a later send.
