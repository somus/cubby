# MDNs go out only at a client's request, and the store limits them

Status: Accepted (decided 2026-10-21)

JMAP MDN (RFC 9007) lets a client ask the server to send a read receipt (MDN/send) and to read one (MDN/parse). An MDN
tells a sender, whose address the message itself names, that a person opened the mail. So a forged
Disposition-Notification-To turns receipts into tracking and mail bombing (RFC 8098 §6). Decided 2026-10-21, with the
owner taking each recommended option; RFC text checked on rfc-editor.org (RFC 9007, RFC 8098, RFC 6533, RFC 6522),
Bulwark's `lib/jmap/client.ts` read on `main`.

## An MDN is a system send the client asks for

The server never sends an MDN on its own, at delivery or by a Sieve rule; only MDN/send does. MDN/send builds no Email
and no Submission. It reserves one recipient as EmailSubmission/set does, and queues a `send` job already reserved,
unlike a vacation reply, which reserves when its job first runs. The job builds the multipart/report (`buildMdn`) and
sends it as any system send, its bytes pinned before the first attempt.

- No Sent copy is stored, so nothing in the Account shows the receipt except `$mdnsent` on the original.
- The MDN goes to exactly one address: the one distinct address of the original's one Disposition-Notification-To
  field. Anything else is `notFound`, which RFC 9007 gives for "no valid Disposition-Notification-To".
- `includeOriginalMessage` returns the original's header only, as text/rfc822-headers (RFC 6522 §4), read in one range
  of at most 256 KiB, never its body.
- Rejected:
  - Automatic MDNs: RFC 8098 §2.1 forbids them when Disposition-Notification-To and Return-Path differ, and our
    Return-Path is Email Routing's.
  - Several addresses, which RFC 8098 already calls for user consent.
  - Returning the whole message, which can carry the body back to a forged requester.

## The store holds the policy

`AccountStore.checkMdn` and `queueMdn` (`packages/store/src/submission/mdn-policy.ts`) decide, whichever protocol asks:

- One MDN per Email (RFC 8098 §2.1): refused as `mdnAlreadySent` in either of two cases:
  - The Email has `$mdnsent`, compared without case as IMAP's `$MDNSent` is the same keyword.
  - `mdn_sent` (store v15) holds the Email, even though a client cleared the keyword since.

  A record lasts 30 days; `$mdnsent` alone stops a later one.
- None for junk: an Email in Junk or with `$junk` is `forbidden`, as is a report (multipart/report) itself.
- At most 50 MDNs an hour, counted in `mdn_sent`, on top of the Account's shared recipient budget and the Directory's
  reservation. So a flood of receipt requests cannot spend the day's sending.
- An MDN a client sends over SMTP counts against the same 50 an hour (2026-10-25, store v33). The send job reads the
  Submission's MIME. It records a message whose top-level Content-Type is multipart/report with an MDN report-type in
  `smtp_mdn_sent` under its Submission, once (the cap counts both tables). Past the cap, the job fails it with
  `E_MDN_LIMIT_EXCEEDED`. The check sits in the Account, where the bytes are read, so a session cannot skip it; the
  refusal comes after SMTP's `250`, as a send failure.
- The update that sets `$mdnsent` (RFC 9007's required `onSuccessUpdateEmail`) is a JMAP write (ADR 0020's change
  origin). It is applied in the transaction that queues the job, records the MDN and counts its recipient in
  `send_log`.

On a Shared Account keywords are shared (E9), so one member's receipt stands for every member, which is what "one MDN
per recipient" asks.

## Consequences

- The envelope sender is the Identity's address, not the null reverse path RFC 8098 §3 requires: `send_email` has no
  null sender, and Cloudflare sends from `bounces@cf-bounce.<domain>` anyway (ADR 0009). Vacation replies have the same
  gap.
- Bulwark builds its own receipts (Email/import into Sent, then EmailSubmission/set) and sets `$mdnsent` with Email/set,
  so it never meets `mdn_sent` or the hourly cap.
- An inbound MDN is not matched to the Submission it answers: `deliveryStatus.displayed` stays `unknown` and
  `mdnBlobIds` empty. That is a later slice.
- Rollback: v15 raises the Account's schema version, so the rollback gate keeps an earlier build from serving a
  migrated Account. Were one to run a queued MDN job anyway, it would find no MIME it knows how to build and fail it on
  the send retry schedule. The job names the original as `originalHash`, never as the `blobHash` a system send sends.
