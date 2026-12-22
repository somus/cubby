# SMTP submission runs in the Worker holding the socket; the From Identity is the envelope sender

Status: Partly superseded by ADR 0058 (decided 2026-10-25)

Mail clients send through SMTP submission (RFC 6409) over implicit TLS on port 465 (RFC 8314 §3.3). The session lives
in the stateless Worker invocation that receives the socket. That invocation uses the same `connect()` entry and
transport adapter as IMAP ([ADR 0034](0034-imap-runs-in-the-worker-holding-the-socket.md)). The session calls the
Account's Durable Object twice per message: a `preflight` read at MAIL and one `submit` write at the end of DATA.

The header From, not the client's MAIL FROM, picks the sending Account and Identity. That Identity's address is the
envelope sender handed to Email Sending. Decided with the owner on 2026-10-25.

## Decision

- **465 only.** Spectrum terminates TLS at layer 4 for a whole connection, and the Workers runtime has no server-side
  TLS. So STARTTLS on 587 cannot be offered through Spectrum at all. 587 exists only behind the VPS relay fallback.
  Skipping RFC 8314's SHOULD for both ports, and Spectrum TCP's fixed TLS 1.1 floor against RFC 8996, are recorded as
  Departures with the conformance results.
- **Where things run.** The Worker parses, un-stuffs DATA into a bounded chunk list and checks the header block. It
  assembles the message: Bcc and platform fields are stripped, and Message-ID and Date are added only when absent. It
  writes the final MIME to R2 once under the Account's prefix
  ([ADR 0003](0003-per-account-blob-prefix-and-refcount.md)), and only then calls `submit`.

  The object re-checks what the store owns: Identity, Domain readiness, suspension, budgets and quota. The object ends
  in `createSubmission({origin: "smtp"})` ([ADR 0022](0022-held-submissions-reserve-at-release.md)). So the send job,
  risk scoring, sandbox and retries are JMAP's, unchanged. The object never re-reads the bytes, because:

  - the Worker that built them is the deployment whose Role headers the object already trusts
    ([ADR 0001](0001-account-access-model.md));
  - a contract number on the one `smtp(ctx, op)` RPC catches version skew, as IMAP's does.
- **The From Identity is the envelope sender.** MAIL FROM need only be an Address of an Account where the User is
  member or admin, or `<>` for MDNs. At the end of DATA, From must have exactly one mailbox that matches an Identity of
  such an Account (itself or a `+tag`). At the end of DATA, Sender and Resent-* must match the same Identity.

  The Submission's `envelope.mailFrom.email` is that Identity's address with the client's MAIL parameters. So DKIM
  signs and DMARC aligns on From's Domain, and From's Domain is the one checked and charged. The client's MAIL FROM is
  logged with the Submission id, not stored.
- **250 at the end of DATA means committed** (RFC 5321 §6.1). So everything decidable by then is a synchronous refusal.
  Later outcomes are DSNs, the subject of their own decision
  ([ADR 0037](0037-smtp-outcomes-are-dsns-filed-in-the-sending-account.md)).
- **Extensions**: AUTH PLAIN LOGIN (app passwords only, [ADR 0006](0006-human-login-through-cloudflare-access.md)),
  SIZE at `MAX_SEND_SIZE` less 1 KiB so assembly always fits, 8BITMIME, PIPELINING, ENHANCEDSTATUSCODES and DSN.
  Not offered: STARTTLS, SMTPUTF8, CHUNKING, REQUIRETLS, FUTURERELEASE.
- **No open relay by construction**: nothing reaches MAIL without AUTH, From must be an Identity the User may send as,
  and no listener exists on port 25.
- **Wire format is the pure `packages/smtp`**:

  - the incremental parser with its caps: 2 KiB command lines, 12 KiB AUTH lines and SASL responses, 64 KiB DATA
    lines, a 16 KiB input queue;
  - the ESMTP and DSN parameters;
  - SASL decoding;
  - the DATA reader;
  - the reply serializer.

  Inside DATA:

  - a line ends at CRLF or a bare LF;
  - every stored line ends CRLF;
  - data ends only at CRLF "." CRLF;
  - a lone `.` line beside a bare LF (an SMTP smuggling shape) refuses the message rather than being normalised.

  A module inside `packages/imap` was rejected because the two protocols share no grammar (the input queue is copied
  from imap's parser, not shared).

## Why not the alternatives

- **The socket in the Account object**: a slow client uploading for minutes stalls every JMAP call in the object's
  queue, and the object cannot hibernate while it holds the socket.
- **A Durable Object per session**: duration billing and a hop for nothing; sessions share no state.
- **Relaying to Cloudflare's own SMTP endpoint**: its password is an account-wide API token, and it bypasses
  Identities, budgets, risk scoring and the sandbox.
- **The client's MAIL FROM as the envelope sender**: msmtp and others send the login address as MAIL FROM and a
  Shared Account's alias as From. Email Sending would then sign and charge the wrong Domain, and DMARC would fail on
  From's.
- **Calling `send()` inside DATA**: a few provider errors would become reply codes. But the reply would wait on up to
  50 provider calls and lose the retry schedule and the per-recipient checkpoint. The reply still could not report
  bounces.

## Consequences

- The client's MAIL FROM is not what goes on the wire, recorded as an Interpretation of RFC 6409 §6.1. The server adds
  no Received trace (RFC 5321 §4.4). That is because `Received` is platform-controlled on Email Sending, which adds its
  own.
- Buffered DATA costs isolate memory: up to 5 MiB per message and twice that while it is assembled. The bound is a
  24 MiB per-isolate budget shared with IMAP sessions and at most 4 messages at once. A session past that budget stops
  reading its socket.
- Some printers and scanners that only speak STARTTLS on 587, or TLS 1.0, cannot send; the relay fallback can serve
  them.
- A deploy ends sessions as it does IMAP's. A transaction in flight gets `451 4.3.0` and the client retries, which the
  `submitKey` on `submit` makes safe.
- The platform facts and unknowns are IMAP's (Spectrum's Worker target is in private beta, Spectrum TCP is
  Enterprise-only today). SMTP adds which listener a `connect()` invocation came in on, settled before go-live.

## The session as built

- **One entry, chosen by the dialled address.** IMAP's transport became the shared `MailTransport` in
  `packages/worker/src/mail-session/`. `MailTransport` holds the preamble, the login rate limits (keys under `smtp:`
  for SMTP) and the isolate's byte count.

  A service binding's socket names the address its caller dialled (`socket.opened.localAddress`, workerd,
  2026-10-25). So `imap:993` is IMAP, `submission:465` SMTP, and any other address is closed unanswered. The bridge's
  first frame gains `service`.

  Both protocols share `IMAP_PREAMBLE_SECRET`, because a second secret would guard the same trust. Public clients
  reach the bridge through the VPS relay
  ([ADR 0058](0058-public-imap-and-smtp-reach-the-worker-through-a-tls-relay.md)).
- **A full DATA budget refuses rather than waits.** DATA reserves the declared SIZE (or 1 MiB) out of the 24 MiB that
  the isolate's SMTP buffers and IMAP maps share. At most 4 messages buffer at once, 2 of one User's. The 5-minute
  idle applies between DATA's chunks, so a stalled upload frees its slot.

  The reservation grows with each chunk, and to three times the message at the end of data (the chunks,
  `prepareSubmission`'s joined copy and the assembled one). A reservation that cannot grow is given back at once, and
  the rest of the message is read unkept. Where none fits, the answer is `452 4.3.1`, at DATA or at the end of data.

  Rejected: stopping the socket until room frees, since sessions whose reservations grow can each wait on the others
  for ever.
- **No subrequest meter.** A session makes at most a few calls per transaction:

  - the credential check;
  - address lookups;
  - two preflights;
  - the put;
  - submit with its one retry;
  - a discard.

  A session ends after 100 transactions, 10 refused MAILs or 30 minutes. With so few calls per transaction and these
  limits, a session stays far under the Worker's `limits.subrequests`, and IMAP's meter is not needed.
- **A duplicate costs a put.** The end of data puts the assembled MIME before `submit` can answer a retry with its
  `submitKey`. The Account then discards the second copy, which has the same hash when the client's Message-ID was
  kept.
- **The put has no hold of its own.** The session puts the final MIME before any Account row names it, and no
  unreferenced hold is written first. That is because a hold would cost a third call into the Account per message.
  After the put:

  - a submit that commits references the final MIME;
  - for a submit refused, a duplicate or a stale contract, the Account discards the final MIME (a one-hour
    unreferenced hold, then the blob job);
  - after a submit that failed twice, the session asks for a discard.

  Only when the Account cannot be reached at all does the object stay in R2 with no row. The weekly blob reconcile
  reports that drift as an orphan.
- **RCPT's early budget check is a hint.** RCPT refuses once the recipients reach what the day's budget has left. That
  refusal counts against MAIL FROM's Account's `remaining` from the preflight at MAIL. The refusal does not count
  against From's Account's, which is known only at the end of data. For `<>`, the refusal counts against nothing.

  The Account's `submit` enforces the real budgets of From's Account under its lock. So the early check only spares a
  client an upload the common case would refuse.
