# A send over SMTP as a Shared Account's Identity files a Sent copy there

Status: Accepted (decided 2026-12-10)

Decided 2026-12-10 by the owner. Amends [ADR 0022](0022-held-submissions-reserve-at-release.md), under which an SMTP
client stores its own Sent copy and the server files none, and [ADR
0066](0066-a-send-only-password-may-submit-a-raw-message-over-http.md), which carried that rule to `POST /submit`.

## Context

An SMTP Submission has no Email: the client APPENDs its own Sent copy over IMAP (`docs/smtp-conformance.md` E5). IMAP
shows special use in the Personal namespace only (`docs/imap-conformance.md` N8). So a client sending from a Shared
Account's address keeps its copy in the User's own Sent, and the rest of the team never sees the reply.

JMAP and MCP file theirs in the shared Sent through `onSuccessUpdateEmail`. This was gap 5 of `docs/parity.md` Part 3;
the owner asked for the SMTP half to be closed and N8 left as it is.

The message a session submits is assembled (Bcc stripped, a Message-ID and Date added when absent) and put to R2 once,
under the prefix of From's Account. That is the Account the Submission is made in (`prepareSubmission`, ADR 0036). For
a send as a Shared Account's Identity those bytes are already in the Shared Account.

## Decision

- **A submit committed in a Shared Account files a copy in its Sent Mailbox** (role `sent`), over SMTP and over
  `POST /submit`, which takes the same path.
  - The copy is a new Email of exactly the bytes sent.
  - It has `$seen` in the shared Keywords, so it is read for the whole team (ADR 0024, as `onSuccessUpdateEmail` is).
  - It is made by the store's create path: threaded, with its Change, push and IMAP UID.
  - No Sieve or spam scoring runs on it.
  - An Account with no Sent Mailbox gets none.
- **Shared Accounts only**, as the edge marks them on the call (`InternalContext.sharedAccount`, set as for JMAP). A
  Personal Account gets none, its owner's or another User's reached by a Grant. The owner's client already keeps its
  copy in that Account's Sent, and a delegate's client keeps one in the delegate's own Sent. Filing a delegate's sends
  in the owner's Sent would change the owner's mail without either of them asking; the gap was team replies. A later
  decision can extend it to delegates.
- **At acceptance, in the transaction that commits the Submission.** A 250 means committed (ADR 0037), and the copy is
  part of what it commits.
  - JMAP applies `onSuccessUpdateEmail` when the Submission is created, before the send job runs or an undo window or
    hold ends. ADR 0022 makes that Email the Sent copy of a held send.
  - A client APPENDs right after the 250.

  Filing at acceptance keeps the shared Sent consistent with both.

  SMTP has no hold or undo today (FUTURERELEASE is not offered, the undo window is 0), so acceptance and release are
  an alarm apart. If FUTURERELEASE comes, a held message is in Sent from acceptance, as a held JMAP send's Email is.
- **The copy stays when the send fails afterwards.**
  - A send no recipient takes, or one a suspension or a revoked Grant cancels, is reported by a DSN in the Inbox (ADR
    0037), as before.
  - JMAP takes back its onSuccess effects to give the client its draft again. An SMTP send has no draft to give back,
    and the client's own APPENDed copy stays too.
- **A refused submit files nothing, and a retry no second copy.** The copy is made only with a new Submission; a retry
  answered by its submitKey (E4) makes none.
- **The copy references the Submission's object; nothing is written to R2 again.**
  - Both are rows in the same Account naming the same content hash (`blobs` for the Email, `submission_blobs` for the
    Submission).
  - Usage counts the bytes once across them.
  - When the Submission's 7-day retention ends, the Email keeps the object.
- **The Account reads the object back and parses it before its queue**, then commits the Submission and the copy in
  one transaction.
  - Only a send whose context names a Shared Account and passes the role check reads.
  - The cost is one R2 read and one parse of at most `MAX_SEND_SIZE`, which a request's parse allowance always admits
    as its first message (ADR 0047).
  - An object not found, as when the blob delete job interleaves (the submit then answers `repairBlob`), leaves that
    send without a copy rather than refusing it.

## Why not the alternatives

- **Filing the copy when the send succeeds**, in the send job, which parses the message for its risk score anyway. It
  saves the read and the parse, but:
  - the copy would appear only after the alarm;
  - a send every recipient refused would have none while the client and JMAP show one;
  - the job's parse waits on the alarm's allowance.
- **Carrying the bytes in the `submit` op** instead of reading them back: the session holds them. But every send to
  any Account would carry up to 5 MB over the RPC, and the op's contract version would change. The read happens only
  for Shared Accounts.
- **Filing a copy for every Account**: every Personal User's Sent would hold two copies, since their clients APPEND.
- **Showing special use outside the Personal namespace instead** (changing N8): clients would pick a Shared Account's
  Sent as their own across Accounts. N8 stays; it is the IMAP half of the gap.

## Consequences

- A team reply sent over SMTP or `POST /submit` is in the Shared Account's Sent, read, for every member, over JMAP,
  IMAP and MCP. The sender's client still keeps its own copy wherever it was set up, usually the User's own Sent.
- A client set by hand to keep its copy in the Shared Account's Sent stores a second one there. The checklists say to
  keep the client's copy in the User's own Sent, or none.
- The Submission still has no Email (`emailId` null) and JMAP still never shows it. Replies thread with the copy as
  they do with a copy the client stores (`docs/smtp-conformance.md` E3): through the client's Message-ID. So a message
  submitted without one does not link the provider's id.
- The work is pinned as the perf flow `smtp submit: a Shared Account's, its Sent copy filed`; a Personal Account's
  submit does the same work as before.
