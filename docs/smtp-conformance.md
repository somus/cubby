# Where Cubby's SMTP submission departs from the RFCs, and why conformance checks fail

Part 1 lists the extensions Cubby's submission server offers. It also lists every place where the server departs from an
SMTP RFC, narrows it, extends it or picks one reading of it, with the reason. Part 2 says how the `smtp` conformance
suite is judged; the reason for each failing check is in its pinned table, `packages/conformance/expected/smtp.json`.
Update an item here in the same commit as a change to the behaviour it describes.

This document describes the code. The decisions behind it are
[ADR 0036](adr/0036-smtp-submission-runs-in-the-worker-holding-the-socket.md) (the session, the envelope sender, the
wire format) and [ADR 0037](adr/0037-smtp-outcomes-are-dsns-filed-in-the-sending-account.md) (what 250 means, DSNs,
retention). RFC quotes are from the rfc-editor.org text, read 2026-10-25.

SMTP submission is off by default (`smtp.enabled`, [docs/ops/imap.md](ops/imap.md)). It reaches the public internet
through the TLS relay ([ADR 0058](adr/0058-public-imap-and-smtp-reach-the-worker-through-a-tls-relay.md),
[docs/ops/go-live.md](ops/go-live.md)) or, for an Operator with Spectrum Enterprise, through Spectrum
([ADR 0064](adr/0064-public-imap-and-smtp-may-reach-the-worker-through-spectrum-enterprise.md)).

Kinds used below, as in [docs/jmap-conformance.md](jmap-conformance.md):

| Kind | Meaning |
|---|---|
| Deviation | The code does something an RFC MUST or SHOULD rules out, or skips something it asks for. |
| Narrowing | The RFC allows it, but Cubby accepts or offers less than most servers. |
| Interpretation | The RFC leaves the choice to the server; this is the choice Cubby made. |
| Extension | Not in any RFC; Cubby's own. |

# Part 1. How and why Cubby differs from the RFCs

## Extensions advertised

EHLO answers, in this order (RFC 6409 §7 gives each one's status on the submission port):

| Keyword | RFC | Notes |
|---|---|---|
| `PIPELINING` | RFC 2920 | Commands run strictly in order; replies go out when the input has no further command (§3.1). |
| `SIZE 5225472` | RFC 1870 | `MAX_SEND_SIZE` (5 MiB less 16 KiB, ADR 0009) less 1 KiB, so the Message-ID and Date assembly may add always fit. |
| `8BITMIME` | RFC 6152 | Bytes pass unchanged; 8-bit data without `BODY=8BITMIME` is accepted too. |
| `ENHANCEDSTATUSCODES` | RFC 2034, RFC 3463 | Every reply carries one except the greeting, EHLO's and HELO's 250, 354 and 334. |
| `DSN` | RFC 3461 | NOTIFY, RET, ENVID and ORCPT are honoured by DSNs filed in the sending Account (R1 to R6). |
| `AUTH PLAIN LOGIN` | RFC 4954, RFC 4616, draft-murchison-sasl-login | App passwords only; offered only when the connection is TLS (A1). |

HELO is accepted and offers none of them, so AUTH after HELO is `503 5.5.1`. Not offered: STARTTLS (P1), SMTPUTF8 (P3),
CHUNKING and BINARYMIME, REQUIRETLS, FUTURERELEASE, DELIVERBY, ETRN; each of their commands is `502 5.5.1`. VRFY answers
`252 2.5.0`, EXPN `502 5.5.1`, HELP `214 2.0.0`.

The 220 greeting and EHLO's first line name `mail.host`, the host clients dial, once the Operator sets it, and
`canonicalHost` until then.

## Summary

| # | Item | Spec | Kind |
|---|---|---|---|
| P1 | Implicit TLS on 465 only; no STARTTLS on 587 | RFC 8314 §3.3, §4 | Deviation |
| P2 | TLS 1.2 floor | RFC 8996 §2, §3; RFC 8314 §4.1 | Narrowing |
| P3 | No SMTPUTF8: a non-ASCII path is `553 5.6.7` | RFC 6531 §3.7.4.1 | Narrowing |
| P4 | Bare LF ends a command line and a DATA line | RFC 5321 §2.3.8 | Deviation |
| P5 | A lone `.` beside a bare LF refuses the message (SMTP smuggling) | RFC 5321 §4.1.1.4 | Interpretation |
| P6 | A space after `MAIL FROM:` and `RCPT TO:` is tolerated; a source route is accepted and dropped | RFC 5321 §4.1.2, Appendix C | Interpretation |
| P7 | Address literals, unqualified domains and numeric top-level labels are refused | RFC 5321 §4.1.2, §4.1.3; RFC 6409 §4.2 | Narrowing |
| P8 | Limits: 50 recipients, 2 KiB command lines, 64 KiB DATA lines, 100 transactions, shorter timeouts | RFC 5321 §4.5.3; RFC 6409 §5.3 | Deviation (recipients) |
| A1 | AUTH only over TLS, only with an app password; no unauthenticated postmaster | RFC 4954 §4, §6; RFC 6409 §4.3, §6.4 | Narrowing |
| A2 | Three failed AUTHs end the session; failures are rate limited | RFC 4954 §4 | Interpretation |
| A3 | A read-only app password, or a restricted one without `mail:send`, authenticates and sends as no Account: MAIL is `550 5.7.1`; one with `mail:send` alone sends here and nowhere else | RFC 6409 §6.1 | Extension |
| E1 | The From Identity, not MAIL FROM, is the envelope sender | RFC 6409 §6.1 | Interpretation |
| E2 | No Received trace header is added | RFC 5321 §4.4 | Deviation |
| E3 | Recipients see the provider's Message-ID | RFC 6409 §8.3 | Deviation |
| E4 | A retried message inside 15 minutes is answered with the first Submission | RFC 5321 §6.1 | Extension |
| E5 | The server files a Sent copy only for a Shared Account | RFC 6409 | Interpretation |
| E6 | SMTP-sent MDNs count against the hourly MDN cap | RFC 8098 §3 | Narrowing |
| R1 | DSNs are filed in the sending Account's Inbox, not mailed | RFC 3461 §6; RFC 3464 | Interpretation |
| R2 | NOTIFY absent means FAILURE only | RFC 3461 §4.1 | Interpretation |
| R3 | SUCCESS is reported `relayed`, at the `delivered` event | RFC 3461 §5.2.2 | Interpretation |
| R4 | With send events off, SUCCESS comes at acceptance and no bounce is reported | RFC 5321 §6.1; RFC 3461 §5.2 | Deviation |
| R5 | `Diagnostic-Code: X-cubby; ...` for replies Cubby wrote itself | RFC 3464 §2.3.6 | Extension |
| R6 | No DSN past the hard storage limit or the 7-day retention | RFC 5321 §6.1 | Deviation |
| H1 | `POST /submit` takes one raw message over HTTP through the same checks, all recipients or none | RFC 6409 | Extension |

## Transport and syntax

### P1. Implicit TLS on 465 only

- RFC 8314 §3.3 asks MSPs to offer both ports "for this transition period", and §4 says they "SHOULD also, in the near
  term" offer STARTTLS on 587.
- Cubby: submission is implicit TLS on 465. No listener exists on 587 or 25, and STARTTLS is `502 5.5.1`.
- Why: the relay ends TLS before the first byte reaches the bridge, and the Workers runtime has no server-side TLS. So
  an in-protocol upgrade would need the relay to speak SMTP up to STARTTLS (ADR 0036, ADR 0058). Cloudflare's own Email
  Service SMTP endpoint makes the same choice.
- Effect on clients: every desktop and mobile client in the checklists handles 465. A device that speaks only STARTTLS
  on 587 needs the relay fallback ([docs/ops/imap.md](ops/imap.md), "Port 587").

### P2. TLS 1.2 floor

- RFC 8996 §2 and §3: implementations "MUST NOT negotiate" TLS 1.0 or 1.1; RFC 8314 §4.1 deprecates submission over
  TLS before 1.1.
- Cubby: the relay (Bun's TLS server, Bun 1.4.4) accepts TLS 1.2 and 1.3 and answers a 1.0 or 1.1 ClientHello with a
  `protocol_version` alert. That was measured on a test deployment's mail host, ports 465 and 993, 2026-11-27. The relay
  is shared with IMAP on 993, and the local bridge is the same relay. Behind Spectrum Enterprise
  ([docs/ops/spectrum.md](ops/spectrum.md)) the floor is Spectrum's for TCP applications, TLS 1.1, which cannot be
  raised (Cloudflare's Spectrum configuration options, read 2026-12-03; not measured).
- Effect on clients: every client in the checklists negotiates 1.2 or 1.3; a device that speaks only TLS 1.0 or 1.1
  cannot connect.

### P3. No SMTPUTF8

- RFC 6531 §3.7.4.1: a server without SMTPUTF8 refuses a non-ASCII path with `553 5.6.7`.
- Cubby: SMTPUTF8 is not offered; as a MAIL parameter it is `555 5.5.4`; a non-ASCII path is `553 5.6.7`. UTF-8 in
  the header passes as 8-bit data, as JMAP sends it.
- Why: Addresses are ASCII, and Email Sending's SMTP endpoint does not advertise it.

### P4. Bare LF ends a line

- RFC 5321 §2.3.8: "Conforming implementations MUST NOT recognize or generate any other character or character sequence
  as a line terminator."
- Cubby: a command line ends at CRLF or a bare LF. Inside DATA a line ends at CRLF or a bare LF too, and every stored
  line ends in CRLF; dot-stuffing is undone after either ending. A bare CR, in a command (`500 5.5.2`) or in DATA
  (`554 5.6.0`), and a NUL (`554 5.6.0`) are refused.
- Why: clients and scripts that send bare LF are common, and Cubby is the last SMTP hop, so no later parser can read
  the stream differently. Stored messages never hold a bare LF or CR, which IMAP's sizes rely on.

### P5. A lone `.` beside a bare LF refuses the message

- RFC 5321 §4.1.1.4: the end of mail data is `CRLF . CRLF`.
- Cubby: only `CRLF . CRLF` ends the data. A `.` line that starts or ends with a bare LF (`LF . LF`, `CRLF . LF`,
  `LF . CRLF`) neither ends it nor is un-stuffed into an empty line. The message is refused with
  `554 5.6.0 Message has a lone dot beside a bare LF` at the real end, so nothing smuggled after it runs as a command.
- Why: SMTP smuggling (2023). Normalising the shape would hand the next hop an ambiguous message; no real client sends it.

### P6. Lenient path syntax

- RFC 5321 §4.1.2's grammar has no space between `FROM:` and the path; Appendix C says a source route must be accepted
  and should be ignored.
- Cubby: one space after the colon is accepted, as clients send it; a source route is accepted and dropped. A path's
  local part is kept as written, quotes included.

### P7. Address literals and unqualified domains are refused

- RFC 5321 §4.1.2 allows an address literal (`user@[192.0.2.1]`) as a path's domain; RFC 6409 §4.2 lets an MSA
  refuse or qualify an unqualified domain.
- Cubby: a recipient domain that is an address literal, unqualified (`localhost`) or ends in an all-digit label
  (RFC 3696 §2) is `553 5.1.3`; MAIL's is `553 5.1.7`.
- Why: Email Sending cannot deliver to any of them.

### P8. Limits

- RFC 5321 §4.5.3.1.8: "The minimum total number of recipients that MUST be buffered is 100 recipients. Rejection of
  messages (for excessive recipients) with fewer than 100 RCPT commands is a violation of this specification."
- Cubby:
  - At most 50 recipients per message; the 51st is `452 4.5.3`, which tells the client to send the rest in another
    transaction (§4.5.3.1.10).
  - Command lines may be 2 KiB (AUTH and SASL responses 12 KiB, RFC 4954 §4), above the 512 octets §4.5.3.1.4 sets as
    the minimum.
  - DATA lines may be up to 64 KiB, above the 1,000 of §4.5.3.1.6.
  - A session takes 100 transactions and 10 refused MAILs.
  - A session times out after 60 s before AUTH, 5 minutes idle, 10 minutes in DATA and 30 minutes in all (`421 4.4.2` or
    `421 4.7.0`). RFC 6409 §5.3 lets an MSA apply shorter timeouts than RFC 5321 §4.5.3.2.
- Why: 50 is Email Sending's per-message limit and the store's (`submissionShape`). The recipient budgets of
  ADR 0022 apply too: past the day's or the minute's, RCPT is `451 4.7.0`, so no message is uploaded only to be refused.
- Conformance: `transcript/rfc5321-100-recipients` fails, pinned (d).

## Authentication

### A1. AUTH only over TLS, only with an app password

- RFC 6409 §4.3: the MSA "MUST, by default, issue an error response to the MAIL command if the session has not been
  authenticated". Its §6.4 lets it accept less for mail to postmaster.
- RFC 4954 §6 names `538 5.7.11` for a mechanism that needs encryption.
- Cubby:
  - MAIL before AUTH is `530 5.7.0`, `MAIL FROM:<>` included, with no postmaster exception.
  - AUTH is advertised and accepted only when the connection is TLS (always, on the production listener); otherwise it
    is `538 5.7.11`.
  - PLAIN (with or without an initial response) and LOGIN take an app password
    ([ADR 0006](adr/0006-human-login-through-cloudflare-access.md)) and one of the User's Personal Account Addresses as
    the username.
  - An authzid other than the username is `535 5.7.8`, a Shared Account's label included, though IMAP accepts it
    ([ADR 0071](adr/0071-an-imap-login-may-act-as-a-shared-account.md)). SMTP needs none, as the address sent from picks
    the Account (A3, E1).
  - No CRAM-MD5 or SCRAM (app passwords are stored hashed), no OAUTHBEARER.
- Why: no open relay by construction (ADR 0036).

### A2. Three failed AUTHs end the session

- Cubby: a wrong credential is `535 5.7.8`; the third failure in a session is followed by `421 4.7.0` and the close.
  Failures are rate limited per client address and username, as IMAP's are, answered `454 4.7.0` after a delay.

### A3. A scoped app password sends only where its scope leaves a writer

- Cubby:
  - AUTH accepts any app password, scoped or not ([ADR 0056](adr/0056-app-passwords-carry-a-fixed-scope.md)).
  - MAIL FROM and each RCPT's sending check take the Account of the address. They need a member or admin Role there as
    the scope leaves it, the owner's implicit admin Grant included. A password whose Accounts do not include the
    sender's is `550 5.7.1 Not authorised to send as this address`, as a reader Grant is.
  - So a password scoped to one Shared Account alone sends as its addresses and no other, the Sent copy filed there
    (E5). That is the password an IMAP client uses to log in as that Account
    ([ADR 0072](adr/0072-an-app-password-scoped-to-one-shared-account-logs-in-as-it.md)).
  - A read-only password, or one restricted to named Permissions
    ([ADR 0065](adr/0065-app-passwords-may-be-restricted-to-named-permissions.md)) without `mail:send`, is
    `550 5.7.1 This app password may not send mail` at every MAIL, `<>` included. That answer comes before its address
    is resolved, so it tells nothing of which addresses exist; the Account checks it again.
  - With `mail:send`, the Role decides as for any password.
  - A DSN is the server's own write and needs no other Permission.
  - A password holding `mail:send` alone, the one set without `read`, sends here exactly as one that also holds `read`.
    SMTP submission, here or over HTTP (H1), is the only thing it reaches, every other route refusing it at login.
- Why: one rule for every protocol; a read-only credential has nothing to submit.

## Envelope and message

### E1. The From Identity is the envelope sender

- RFC 6409 §6.1 lets the MSA enforce submission rights on the envelope and the header.
- Cubby: MAIL FROM need only be an Address of an Account where the User is member or admin (else `550 5.7.1`), or `<>`.
  At the end of DATA, From must hold exactly one mailbox matching an Identity of such an Account (itself or a `+tag`).
  Sender and Resent-* must hold the same Identity. Otherwise the answer is `550 5.7.1`. The envelope sender handed to
  Email Sending is that Identity's address, whatever MAIL FROM was; the client's MAIL FROM is logged, not stored.
- Why: DKIM signs and DMARC aligns on From's Domain, and From's Domain is the one checked and charged (ADR 0036). It
  lets msmtp and others send the login address as MAIL FROM and a Shared Account's alias as From.
- Conformance: `flow/envelope-from-identity` (MAIL FROM a `+tag`, From the Address; the dev send stub refuses a send
  whose envelope sender is not the From address).

### E2. No Received trace header

- RFC 5321 §4.4: a server receiving a message for relaying or delivery "MUST insert trace ("time stamp" or "Received")
  information".
- Cubby: no Received field is added, and one the client sent is stripped with the other platform fields.
- Why: `Received` is platform-controlled on Email Sending, which adds its own. It also keeps the client's address out
  of sent mail.

### E3. Recipients see the provider's Message-ID

- RFC 6409 §8.3: the MSA SHOULD add a Message-ID when absent. Cubby does, on From's Domain, and keeps the client's.
- Email Sending replaces the Message-ID on the wire (ADR 0009), so a recipient's reply cites the provider's id. A third
  party following the chain from the client's own Message-ID, for instance in a Cc'd copy of the Sent message, does not
  find it. Rewriting `In-Reply-To` and `References` on outgoing mail is a later fix that applies to JMAP sends too.
- Cubby's own side does thread such a reply. The provider's id is linked to the Thread of the Sent copy the client
  stores (IMAP APPEND, Email/set create or Email/import). The link goes through the Submission's stored Message-ID
  (`submissions.messageId`), whether the copy arrives before or after the provider accepts.
- Three cases link nothing, and the reply then threads as a message with no known reference does
  (docs/jmap-conformance.md, Q1):
  - a copy whose Message-ID differs from the one submitted;
  - a message submitted without one (the id Cubby adds is not in the client's copy);
  - a copy stored after the Submission's 7-day retention.

### E4. A retried message is answered with the first Submission

- RFC 5321 §6.1 accepts that a lost 250 can make a client send a message twice.
- Cubby: the same MAIL FROM, recipients and uploaded bytes for the same Account inside 15 minutes are sent once. They
  are answered `250 2.0.0 Ok: queued as <id>` with the first Submission's id. A message without its own Message-ID is
  only deduplicated inside its session, so a script sending the same body twice still sends twice.
- Conformance: `flow/duplicate-retry`.

### E5. A Sent copy only for a Shared Account

- Cubby files no Sent copy of a message submitted over SMTP as a Personal Account's Identity, the User's own or another
  User's reached by a Grant. The client APPENDs its own over IMAP
  ([ADR 0022](adr/0022-held-submissions-reserve-at-release.md)). A client or device that never APPENDs keeps no Sent
  copy; the checklists record which do.
- A message submitted as a Shared Account's Identity is also filed in that Account's Sent Mailbox when the end of DATA
  is answered 250. That happens in the transaction that commits the Submission
  ([ADR 0068](adr/0068-a-send-as-a-shared-accounts-identity-files-a-sent-copy-there.md)). The copy is the bytes sent
  (Bcc stripped, with the Message-ID and Date Cubby added), `$seen` for every member, threaded, with no Sieve or spam
  scoring.
- A refused message files none, a retry answered as E4 says no second one, and a send that fails afterwards keeps its
  copy beside its DSN.
- The client still APPENDs its own wherever it was set up (IMAP shows a Shared Account's Sent no special use,
  `docs/imap-conformance.md` N8). One set to APPEND into the Shared Account's Sent stores a second copy there.

### E6. SMTP-sent MDNs count against the hourly cap

- Cubby: a message whose top-level Content-Type is `multipart/report; report-type=disposition-notification` counts
  against the 50 MDNs an hour per Account of [ADR 0023](adr/0023-mdns-are-a-client-request-the-store-limits.md), counted
  by the send job. Past it the job fails the message with `E_MDN_LIMIT_EXCEEDED` instead of sending it. An MDN goes with
  a null reverse path, so no DSN tells the client.

## Reports (DSNs)

### R1. DSNs are filed, not mailed

- RFC 3461 §6 and RFC 3464 describe a DSN sent to the envelope return address.
- Cubby: a DSN is a `multipart/report; report-type=delivery-status` built by the Account. It is delivered straight into
  the Inbox of the Account that sent the message (the From Identity's), without Sieve or spam scoring. It comes from
  `"Mail Delivery System" <mailer-daemon@<sending Domain>>` with `Auto-Submitted: auto-replied`. It never goes through
  Email Sending. None is filed for a null reverse path or NOTIFY=NEVER (RFC 5321 §4.5.5, RFC 3461 §5.2).
- Why: ADR 0037. Mailing it would spend the recipient budget and could bounce in turn.
- Conformance: `flow/dsn-after-bounce`, `flow/dsn-after-delivery`, `flow/dsn-withheld`.

### R2. NOTIFY absent means FAILURE only

- RFC 3461 §4.1: "the absence of a NOTIFY parameter in a RCPT command may be interpreted as either NOTIFY=FAILURE or
  NOTIFY=FAILURE,DELAY."
- Cubby: FAILURE only, Postfix's default; DELAY is reported only when asked, once per recipient.

### R3. SUCCESS is reported `relayed`, at the `delivered` event

- RFC 3461 §5.2.2: an MTA relaying to a server that does not support DSN issues a "relayed" DSN for NOTIFY=SUCCESS.
- Cubby: a NOTIFY=SUCCESS recipient is reported `relayed` (Status 2.0.0) when Email Sending's `delivered` event says the
  remote MX accepted it. That is not when Email Sending accepted it, since Email Sending passes no NOTIFY on (ADR 0037).

### R4. With send events off, SUCCESS comes at acceptance and bounces are never reported

- RFC 5321 §6.1: a server that accepted a message must report its failure.
- Cubby: reports after acceptance depend on Email Sending's event subscription
  ([docs/ops/send-events.md](ops/send-events.md)). With the setting `outbound.events` off, SUCCESS is reported `relayed`
  when Email Sending accepts the recipient, and a bounce, rejection or failure after acceptance produces no DSN.
  Recipients accepted before the switch and still waiting for `delivered` get no SUCCESS DSN.

### R5. `X-cubby` diagnostic codes

- RFC 3464 §2.3.6 types a Diagnostic-Code; `X-` types are for extensions.
- Cubby: `Diagnostic-Code: smtp; <reply>` only for a remote server's or the provider's text. A reply Cubby wrote
  itself (a send outcome code's, the acceptance's, an event's that carried no text) is `X-cubby; <reply>`, so no client
  takes it for a remote server's words.

### R6. No DSN past the hard storage limit or the retention

- Cubby: RET=FULL returns the whole message (`message/rfc822`) in a Submission's first DSN while it fits within the
  soft storage limit; otherwise, and for RET=HDRS or no RET, the header (`text/rfc822-headers`). Past the hard limit a
  DSN is dropped and counted (doctor's `dsnDropped`). A finalized SMTP Submission is destroyed 7 days after its last
  reportable event, so an event after that reports nothing.

## HTTP submission

### H1. `POST /submit` takes one raw message over HTTP

- Cubby:
  - `POST /submit` is for a client that can make an HTTPS request but not hold an SMTP session. It takes one RFC 5322
    message as the body (`Content-Type: message/rfc822`, else 415) and runs it through what a transaction here runs
    ([ADR 0066](adr/0066-a-send-only-password-may-submit-a-raw-message-over-http.md)).
  - The credential is an app password, Bearer or Basic as on every HTTP route; a session token is 403.
  - The query's `from` (once) is MAIL FROM and each `rcpt` a RCPT TO, with no ESMTP parameters, so NOTIFY is FAILURE
    only (R2). Without `from`, MAIL FROM is From's address. Without `rcpt` the recipients are To's, Cc's and Bcc's
    addresses, each once, read before Bcc is stripped (E1).
  - Paths follow P7.
  - The body is sent as given: no dot-stuffing is undone and no line ending rewritten.
- Every check of A3, E1, P8 and the outbound sandbox applies, in the same order, with SMTP's text in
  `{"code", "message"}`. Where SMTP refuses one RCPT and sends to the others, the request is refused whole: HTTP has no
  per-recipient reply.
- A reply's class picks the status:

  | Reply class | Status | Cases |
  |---|---|---|
  | `5.7.x` | 403 | A read-only password or one without `mail:send`, an address it may not send as, a From that is not its Identity, a suspended Account, a recipient outside the sandbox |
  | `5.3.4` | 413 | Over `SIZE` |
  | Any other `5.x.x` | 400 | No recipients, more than 50, a bad path, a header too large to check |
  | `4.7.0` | 429 | A budget |
  | Any other `4.x.x` | 503 with `Retry-After` | An Account that did not answer, a sending Domain not ready, the storage limit, no buffer free |

- Success is `202 {"id": "<id>"}`, the id `250 2.0.0 Ok: queued as <id>` reports. A message sent as a Shared
  Account's Identity is filed in its Sent as E5 says. A retry is answered as E4 says;
  each request is its own transaction, so a message without its own Message-ID is never answered as a retry.
- A send-only password reaches this route and SMTP, and no other HTTP route (A3). The route answers whatever
  `smtp.enabled` says: the switch turns off the listener, not sending.

## N. Not implemented

| Feature | Spec | State |
|---|---|---|
| STARTTLS, port 587 | RFC 3207, RFC 6409 | Not offered (P1); a relay that speaks SMTP up to STARTTLS could offer it. |
| CHUNKING, BINARYMIME | RFC 3030 | Not offered; no target client needs BDAT. |
| FUTURERELEASE | RFC 4865 | Deferred; the store's holds already serve it. |
| REQUIRETLS | RFC 8689 | Not offered: TLS past Email Sending cannot be promised. |
| SMTPUTF8 | RFC 6531 | Not offered (P3). |

# Part 2. How the conformance runs are judged

## How the suite runs

No maintained open-source suite for a submission server exists (searched 2026-10-25). `bun run conformance --suite smtp`
runs Cubby's own checks against `wrangler dev`, reached the way a client reaches port 465. That is over implicit TLS to
a local listener, through the WebSocket bridge to `connect()`
([packages/conformance/README.md](../packages/conformance/README.md), "The smtp suite"). It runs once, under `basic`:
AUTH takes the same app password Basic does.

With `--target staging` it runs against the staging Worker's public mail host instead (`mail.host` on 465, through the
relay of [ADR 0058](adr/0058-public-imap-and-smtp-reach-the-worker-through-a-tls-relay.md)), verified against the
system's trusted roots. The `flow/*` checks need the dev send stub and are pinned as skipped there. The outbound sandbox
is on in both, so mail goes only to the run's own Domain, and locally only to Miniflare's send_email stub.

Each check is one test id, in four groups:

- `transcript/*`: byte-exact sessions in `packages/conformance/smtp/transcripts/`, each line a command or an expected
  reply. They cover:
  - EHLO, HELO, AUTH PLAIN and LOGIN and their refusals;
  - pipelined batches (RFC 2920 §3.1);
  - the null reverse path;
  - the DSN parameters;
  - SIZE at MAIL and after DATA;
  - the smuggling shapes;
  - bare CR, NUL and bare LF in DATA;
  - the recipient cap;
  - path syntax;
  - sender rights;
  - the commands not offered.
- `flow/*`:
  - a retried message;
  - the envelope sender;
  - DSNs filed after an Email Sending event (a bounce, a delivery) queued on the send-event queue for the message the
    dev send stub accepted.
- `swaks/*`: [swaks](https://www.jetmore.org/john/code/swaks/) 20240103.0 with `--tls-on-connect`, judged by its exit
  code:
  - AUTH PLAIN and LOGIN;
  - `--pipeline`;
  - `--quit-after RCPT`;
  - the null reverse path;
  - a wrong password (28);
  - an outside recipient (24).
- `smtplib/*`: Python's smtplib over `SMTP_SSL`:
  - `send_message`;
  - AUTH LOGIN;
  - `sendmail` with BODY, RET, ENVID, NOTIFY, ORCPT and its own `size=`;
  - an over-size SIZE;
  - an outside recipient;
  - the null reverse path;
  - a wrong password.

A non-pass in the table carries a reason starting with its class, as in docs/jmap-conformance.md:

- (a) a server bug;
- (b) a feature missing per the spec;
- (c) a suite, client, harness or environment issue;
- (d) a design decision that intentionally differs.

## Results

Run 2026-10-25 against this branch: 40 checks, 39 pass, 1 fail, pinned. On staging (2026-11-27, through the relay):
34 pass, the same 1 fail, and the 5 `flow/*` checks skipped.

| Check | Result | Class |
|---|---|---|
| `transcript/rfc5321-100-recipients` | fail: the 51st RCPT is `452 4.5.3` | (d) P8 |
| every other check | pass | |

One server defect was found and fixed while building the runner (`packages/worker/src/imap/bridge.ts`). A client closing
its WebSocket to the bridge mid-session left the session waiting for its timeout with its DATA buffer held. So two
clients gone mid-DATA blocked the User's next message with `452 4.3.1` for minutes.

Departures the suite cannot observe locally are recorded above, not checked:

- P1 and P2 are the public listener's TLS, which no check probes;
- E2 and E3 happen on Email Sending (the send stub refuses a message carrying Received);
- R4 and R6 are covered by the Workers tests.

## Re-running and re-pinning

```sh
bun run conformance --suite smtp            # exit 0: every outcome matches expected/smtp.json
bun run conformance --suite smtp --filter 'flow/*'
bun run conformance --suite smtp --update   # rewrite the table from a full run
```

Exit code 0 means every outcome matches the table, 1 a difference or an `UNTRIAGED` entry, and 2 that the harness could
not run. Re-pinning follows docs/jmap-conformance.md: a reviewed diff of the table, every new non-pass with a classed
reason.
