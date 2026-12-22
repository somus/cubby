# A request into the Account parses messages within an allowance

Status: Accepted (decided 2026-10-28)

Decided 2026-10-28, from items 6 and 7 of the CPU audit of 2026-10-27.

## Context

### Where parsing runs

About 1 s of JavaScript CPU in one request replaces the Account's object (ADR 0043, ADR 0044). The target is at most
about 330 ms per client-triggerable request.

Inbound delivery parses in the Worker. Client uploads are parsed in the Account by:

- Email/import (in its preparation, or in the commit)
- Email/copy
- Email/set create (a draft is built, then parsed)
- Email/parse
- IMAP APPEND
- the target of a cross-Account IMAP COPY or MOVE

### What the parses cost

Nothing bounded their sum. In local workerd (2026-10-28, `packages/worker/test/workerd/parse-allowance.bench.ts`, wall
time with local R2), one request of Email/import took:

- 3.1 s for 96 messages of 256 KiB of random words, nearly all of it indexing their text
- 1.2 s for 12 HTML messages of 2 MiB, 0.89 s of it parsing
- 1.24 s for 800 small messages

One message is bounded by the parser's caps (1 MiB of HTML converted, 256 KiB of text indexed) once item 7's
pathologies are fixed. But the caps' cost per message does not shrink with the message's size. So a count of bytes
alone would let through either a 25 MiB message or many small dear ones, never both.

The dearest bytes parse at about 10 ms a MiB read from R2 (quoted-printable text with its links 9.6, lines that start
like a one-letter boundary's delimiter 10.5). So a 25 MiB message is about 250 ms of parsing before its HTML and text.

Parts cost apart from their bytes, because each part's header is read and its record built. That costs about 8 to 15 us
a part in local workerd, however small the part. A message may hold 11,000 parts (the scanner's own and its
encapsulated messages' caps), at most a part every 4 bytes. On host, 10,000 tiny HTML parts took 1.7 s while each was
converted to text.

## Decision

### Parsing stays in the Account

The Worker could parse an Upload before the call, as inbound delivery does, but:

- the Upload's record, the quota, the dedup by hash and a sharee's right to a stored blob are the Account's to check
- the parsed record (up to about 1 MB) would cross the call
- the commit would still index the text in the Account, the dearest part for small messages

A counted allowance at the sites that already parse is the smaller change.

### One allowance per Account request

Each Account request has one allowance, `PARSE_BYTES`: 34 MiB of parse bytes, about 330 ms to 360 ms in all. A parse
byte is what a byte of the dearest message costs to read and parse.

Before it reads a message, a method takes the message's bound from the allowance. The bound is:

- its size
- 48 KiB
- 1.5 KiB for each part it can hold (one every 4 bytes, at most 11,000)
- five times as much of the message as the parser converts from HTML (1 MiB at most)
- when the message is stored, 160 KiB and twelve times as much as the parser indexes (256 KiB of text at most)

These weights were calibrated in local workerd at:

- about 15 us a part
- 50 ms a MiB of dense HTML converted
- 110 ms a MiB of random words indexed
- 0.5 ms and 1.5 ms per message

Once a message is parsed, the method gives back what the record shows the message did not use:

- parts it does not have
- HTML not in the text body
- text shorter than the bound

A message the allowance cannot take is not read, except the first of a request: an untouched allowance takes any one
message. So a message at the import or draft limit always fits a request of its own. That holds though its bound
passes 34 MiB (about 49 MiB at 25 MiB, its parts at their most).

The parts make a mid-size Upload's bound large until it is parsed. One of 64 KiB is taken at about 20 MiB and given
back to about 1 MiB. The import preparation, six at once, has a task that does not fit wait for a running one to give
back before that task is refused.

A stored message (Email/copy, a cross-Account COPY or MOVE, Email/import or Email/parse of a stored blob) is bounded
by the parts its Email's structure shows (`storedParts`). When the stored message has an attached message, its bound
adds the encapsulated scan's 1,000.

### Shared by everything a request parses

The allowance is shared by:

- the Email/import preparation and the method of the same request. The dispatcher's run gets the Account's allowance;
  since ADR 0049 each JMAP call is a request of its own.
- Email/copy
- Email/set create. The draft's bound is taken at its size as the builder sizes it before reading any blob. The draft
  is built only when that bound fits with a third of that size for the build. A draft at the attachment limit,
  built, parsed and stored, took 270 to 300 ms, where Email/import of a 16 MiB message took 330 to 390 ms.
- Email/parse, which takes the bounds of all the blobs it will read at once, with nothing given back. One blob alone
  is taken as a request's first parse, whatever its bound.
- the target of a cross-Account COPY or MOVE, a request per `copyIn` call

A draft an undo stores again is stored in the request while the allowance takes it. Otherwise the draft is left to the
Account's `restore draft` job. An EmailSubmission/set create whose rewritten Sent copy would pass the allowance is
refused `rateLimit` before anything is written. A job's restored draft and the sharing job's notices are outside any
request.

### Import limit and APPENDLIMIT at most 25 MiB

The import limit and APPENDLIMIT are at most 25 MiB (`MAX_STREAMED`, the inbound limit), down from `maxSizeUpload`
(100 MB). The limit applies to:

- Email/import
- Email/copy
- IMAP APPEND
- a cross-Account COPY or MOVE (`NO [TOOBIG]`)
- an IMAP pull Import (skipped as `tooLarge`)

The Session advertises the limit as `urn:cubby:ext` `maxSizeImport`. The CLI's `push-mbox` and `push-maildir` skip a
larger message unsent, listed with its reason.

### Refusals in each method's shape

- Email/import, Email/copy and Email/set create answer a creation past the allowance with the SetError `rateLimit`,
  "may work if tried again later" (RFC 8620 §5.3). Email/import already did so for a preparation that ran out.
- Email/parse has no error per blob (`notParsable` would say the blob is not a message). So it answers the call
  `requestTooLarge` before reading any blob, as it already did past `STREAMED_PER_CALL`.
- A `copyIn` call stops before the first message past the allowance. The session sends the rest in another call, as
  it did past the preparation's deadline.

docs/jmap-conformance.md E12, E13.

### The parser's own pathologies

- A header of short lines is run over, not ended a line at a time.
- The open boundaries are matched in one walk of a trie of their delimiters.
- One message's HTML parts share the 4 MiB read and the 1 MiB converted, and at most 16 of its HTML parts are
  converted (`MAX_CONVERTED_PARTS`).

Each has a counted-work test. They also speed the Worker's delivery parse.

## Consequences

### Measured times

The dearest allowed requests of the bench took 100 to 380 ms in local workerd:

| Dearest allowed request | Time |
| --- | --- |
| 149 of 800 messages of 2 KiB | 320 to 380 ms |
| 35 of 768 of 32 KiB of random words | 240 to 250 ms |
| 4 of 96 of 256 KiB | 110 to 160 ms |
| 2 of 12 HTML messages of 2 MiB | 210 to 230 ms |
| one of 4 of 5 MiB | 160 to 210 ms |
| 2 of 96 messages of 3,000 tiny HTML parts | 130 to 160 ms |
| one of 24 of 10,000 tiny attachments | 100 to 120 ms |
| 47 of 200 drafts of 64 KiB | 330 to 360 ms |

One message of 24 MiB took 570 to 690 ms. Local R2 writes are about 300 ms of that (I/O on Cloudflare: Email/parse of
it took 180 to 210 ms).

The dearest single message took 300 to 320 ms through Email/parse and 660 to 740 ms through Email/import with its
local R2 write. Its bound is about 49 MiB, about 490 ms at the weights. That message is 25 MiB with:

- 1 MiB of dense HTML and 256 KiB of random words in its text body
- 10,000 tiny parts
- an attached message of 1,000 more

These times include local R2 writes and the planning and refusal of up to 800 creations a request. A refused Upload
is answered from its recorded size, unread. The bound is empirical: weights calibrated on one machine's workerd,
checked on these shapes, not measured on Cloudflare.

### What a client sees

A client gets `rateLimit` for creations past the allowance and sends them again in a later request. Per request:

- about 150 small messages
- 35 of random-word text of 32 KiB
- 4 of 256 KiB
- 2 HTML messages of 2 MiB
- one over about 9.7 MiB, only as the request's first parse (its bound at its most parts, HTML and text passes the
  allowance)

The CLI sends such a message in a request of its own.

Messages are given back their parts' and text's bounds after their parse. The preparation takes up to six bounds at
once. A task whose bound does not fit waits for one before it to give back.

A stored message (Email/copy, a cross-Account COPY, Email/import or Email/parse of a stored blob) is bounded by the
parts its Email's structure shows.

An Email/parse of more blobs than the allowance takes at their bounds (about 40 Uploads of 2 KiB, two over about
44 KiB) answers `requestTooLarge`. The client splits it into separate Requests.

A cross-Account MOVE of small messages takes about 125 a call.

### Size limit

A message over 25 MiB cannot be imported, appended or copied across Accounts (E12): the same as cannot arrive by mail.

### Other budgets

`STREAMED_PER_CALL` (four messages of 25 MiB a call) still bounds Blob/copy, and Email/copy of stored messages whose
parts are known.

Each JMAP call is a request of its own into the Account (ADR 0049). So the calls of one JMAP Request no longer share
an allowance, and a call's parses no longer add to another call's searches or destroys.

One call still holds two budgets where its method uses both. An Email/set that creates drafts and destroys Emails
takes up to the allowance and 500 destroys (ADR 0046, 57 to 80 ms measured). The budgets are not coupled.

### Not covered

Not covered here:

- the work of up to 50 refused creations a request beyond their lookups
- the send job's parse

The IMAP pull Import's work is bounded by ADR 0050 and ADR 0051.

A later option is counting an Upload's delimiter lines when it is uploaded. That count would bound the Upload's parts
before it is read, as a stored message's parts are.
