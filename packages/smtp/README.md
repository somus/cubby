# @cubby/smtp

SMTP submission's wire format, as [ADR 0036](../../docs/adr/0036-smtp-submission-runs-in-the-worker-holding-the-socket.md)
places it: the command parser with its caps, the ESMTP and DSN parameters, SASL PLAIN and LOGIN decoding, the DATA
reader and the reply serializer. It is a pure library: no I/O, no clock reads, no Workers APIs; it type-checks against
the Workers types only for the platform globals `TextEncoder`, `TextDecoder`, `atob` and `btoa`. Submission policy
(who may send as whom, budgets, the From Identity, sizes against `MAX_SEND_SIZE`) is the session's and the store's.

## Driving the parser

`CommandParser` is fed bytes with `push()` and read with `next()`, which returns the next `ParseEvent` or null when it
needs more input. `push()` takes ownership of the array until it is parsed, so the caller must not reuse it. Read the
socket again only once `next()` has returned null, so the parser never holds more than the chunk it is parsing. Call
`next()` only after answering the event
before it; the parser never parses past what the session has seen, so a pipelined batch (RFC 2920) runs in order and
the session decides how the following bytes are read:

- `command`: answer it. After `354` to DATA, call `startData(maxSize)`; the following bytes are the message. After
  `334` in AUTH, call `expectAuthResponse()`; the next line is an `authResponse` (null for the client's `*`). LOGIN
  takes two responses, so call it again after the first unless the username came as the initial response.
  `decodePlain` returns the authzid as sent: refuse a non-empty one that differs from the username with `535 5.7.8`,
  since a User never acts as another.
- `error`: a line that is not a command, answered with `errorReply(event)`; parsing goes on at the next line. A line
  past its cap (2 KiB, or 12 KiB for AUTH and SASL responses) is answered once, at the cap, and the rest of it is read
  and dropped.
- `data` chunks carry the stored bytes, un-stuffed, every line ending CRLF; the caller keeps them. `dataEnd` follows
  at CRLF "." CRLF. When its `refusal` is set, discard the chunks and answer `dataRefusalReply(refusal)`; no chunk
  comes after a refusal. `dataAborted` means DATA passed `LIMITS.dataHard`: answer `552 5.3.4` and close; no event
  follows.

The counts and times in `LIMITS` (recipients, transactions, failed AUTHs, junk lines after a refused DATA, timeouts)
are the session's to enforce.

## What the grammar accepts and refuses

- Command lines end at CRLF or a bare LF; a bare CR is `500 5.5.2`. Trailing blanks are ignored. Every byte of a
  line, CRs included, counts toward its cap.
- DATA's first line follows the DATA command's line end, so after `DATA` LF a lone `.` CRLF is the LF . CRLF shape and
  refuses the message rather than ending it.
- `MAIL FROM:` and `RCPT TO:` take an optional space before the path, which RFC 5321 does not allow but clients send.
  A source route is accepted and dropped. A path's Domain must be qualified (RFC 6409 §4.2); an address literal is
  refused, since Email Sending cannot deliver to one, and so is a top-level label of digits alone (RFC 3696 §2). A
  path's local part comes back as written, quotes included.
- AUTH's initial or continuation response that is not base64 is `501 5.5.2` (RFC 4954 §4); other bad AUTH arguments
  are `501 5.5.4`.
- MAIL takes SIZE, BODY=7BIT or 8BITMIME, RET, ENVID and AUTH=; RCPT takes NOTIFY and ORCPT. Any other parameter is
  `555 5.5.4`; a bad or repeated one is `501 5.5.4`. xtext values come back decoded and hold printable ASCII only, so
  none can break a DSN header it is later copied into; ENVID is at most 100 characters and ORCPT 500, as sent.
- NOOP's, HELP's and VRFY's arguments are dropped, so no reply can echo them. EXPN, BDAT, STARTTLS, ETRN and the other
  commands not offered are `502 5.5.1`.
- Reply text is generated: `reply()` throws on anything but printable ASCII, a line over 512 octets, or an enhanced
  code of another class.
