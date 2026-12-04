# @cubby/imap

IMAP's wire format, as [ADR 0034](../../docs/adr/0034-imap-runs-in-the-worker-holding-the-socket.md) places it: the
command parser, the response serializer, modified UTF-7 Mailbox names, sequence sets and the flag table. It is a pure
library: no I/O, no clock reads, no Workers APIs; it type-checks against the Workers types only for the platform
globals `TextEncoder`, `TextDecoder` and `btoa`. IMAP policy (rights, `\Deleted`, EXPUNGE, APPEND, SEARCH) is the store's, not this package's.

## Driving the parser

`CommandParser` is fed bytes with `push()` and read with `next()`, which returns the next `ParseEvent` or null when it
needs more input. `push()` takes ownership of the array: the parser holds it, without copying, until it has parsed it,
so the caller must not reuse it. Read the socket again only once `next()` has returned null, so the parser never holds
more than the chunk it is parsing. `retained` is the bytes of the chunks still held. Call `next()` only after handling the event before
it; the parser never parses past what the session has seen, so it can change how the following bytes are read:

- `continue`: write a continuation request (`+ ...`) now; a synchronizing literal was accepted.
- `append`: an APPEND reached its message literal. To take it, call `acceptAppend()` (after checking APPENDLIMIT,
  the Mailbox and the quota); `continue` follows for a synchronizing literal, then `appendData` chunks (valid until
  the next `next()`) and `appendDone`; a `bad` in place of `appendDone` (the line did not end after the literal)
  means discard the upload and answer that BAD alone. To refuse it, answer NO and call `next()`: a synchronizing literal never comes,
  and a non-synchronizing one is skipped with the rest of its line. A non-synchronizing literal above
  `appendLimit` never reaches the session: it is a `bye`.
- After an IDLE command the session accepted, call `expectDone(tag)`; the next line is `done`, or a `bad` on the
  IDLE's tag. After `+` in AUTHENTICATE, call `expectAuthenticateResponse(tag)`; the next line is an
  `authenticateResponse` (null response for the client's `*`). If the session refuses either command, it calls
  neither, and the next line is a command.
- `markAuthenticated()` after a successful login raises the literal caps from the pre-authentication ones.
- `CHANGEDSINCE 0` and a QRESYNC mod-sequence of 0 are BAD (RFC 7162's `mod-sequence-value` starts at 1), so the
  session must never advertise HIGHESTMODSEQ 0: a client would echo it back.
- `bad` is answered `<tag> BAD` (or `* BAD` with no tag), with `[TOOBIG]` when `code` says so; when `close` is set
  the connection closes after it. `bye` is answered `* BYE [TOOBIG]` and the connection closes. After either closing
  event `next()` returns null for good.

## Writing responses

Every value that can carry a client's or a sender's bytes goes through `ResponseWriter.string` or `nstring`, which
apply the literal rule; `atom`, the status helpers' text and response codes are for generated tokens only. Set the
writer's `utf8` once UTF8=ACCEPT or IMAP4rev2 is enabled. `take()` returns the bytes written so far; to stream
a body, write `literalHeader(size)`, `take()` and send, then pipe the body's bytes; the line goes on with the next
token. `literalHeader(size, true)` writes a literal8 (`~{size}`), which only a BINARY value may use. Sets (`set`, APPENDUID, COPYUID, MODIFIED,
`vanishedResponse`) must not be empty: the grammar has no empty set, so the writer throws rather than write one; leave
the response or code out instead.

Response text and the literal rule keep values on their line, but not out of a client's display: a Mailbox name
rendered in modified UTF-7 holds no control character, but one rendered in UTF-8 (after IMAP4rev2 is enabled) may, so
the session replaces control characters in rendered names itself.

Flags cross to the store through `storeFlag` and `storeKeyword`, which lowercase Keywords and check them with the
store's own rule (`isValidKeyword` in `@cubby/model`); `displayFlags` shows them in their usual case.

## Rendering FETCH

`fetch.ts` renders from what delivery recorded (`BodyPart.imap`, the scanner's IMAP fields in `bodyStructureJson`)
and never reads a message itself:

- BODY and BODYSTRUCTURE take the root body part with its IMAP fields. A root without `imap` was stored before the
  scanner recorded them: the Worker scans the message from R2 with `imapStructure` (`@cubby/mime`, the scan
  delivery runs), stores it with the store's `putStructure`, and renders that.
- ENVELOPE takes `imapEnvelope` of the message's header fields. Values are the header's, unfolded, encoded words
  left encoded; a header that is not UTF-8 was decoded as windows-1252 when stored, so its 8-bit text goes out as
  UTF-8 in a literal, not as its original bytes. A truncated header block (`fetchMeta`'s `header.truncated`) lacks
  the fields after its cut: read the header from R2 for it (ADR 0035). A quoted local part keeps its quotes.
- Parameters are stored decoded. Without UTF-8 enabled, a non-ASCII value goes out as an RFC 2231 extended value
  (`NAME*` `utf-8''%C3%A9`), which rev1 clients decode; with it, as UTF-8.
- `sectionRange` gives the bytes a BODY[section] names in the stored message, for a ranged R2 read; null when the
  message has no such part. HEADER.FIELDS (.NOT) comes back as the header's range with `fields`: read it, then send
  `headerFields` of it. The message's own HEADER may come from the stored header block instead (`storedHeader`)
  only when the root's `headerExact` is true and the header was not truncated; it is then byte for byte the
  range's bytes. `partialSpan` applies `<offset.length>` to whatever bytes the section gave.
- Line counts are the LFs in a part's encoded bytes, which exclude the line break before the next delimiter, as
  `BODY[n]` sends them. Bodies are sent as stored, bare LF included.
- A message/rfc822 part whose message was not scanned (transfer-encoded, or past the scanner's depth or part
  limits, or one whose structure went to keep the row within `IMAP_STRUCTURE_CAP`) shows an empty envelope and an
  empty text/plain body, so the grammar holds. A part past the cap has no `imap` at all and shows no parameters,
  no lines and no MIME section.
- `fetchMeta` with extras returns a page cut at 4 MiB of structures and header blocks; on `more`, ask again for the
  UIDs after its last.
- `binarySection` gives what BINARY[part] sends: the part's range in the stored message (the whole message, as
  stored, for no part), the transfer encoding to undo (base64 or quoted-printable, for `partDecoder` in
  `@cubby/mime`), and its decoded size from `BodyPart.size`; the value always goes in a literal8. It is `notLeaf` for a
  multipart or message part and `unknown` for a written CTE other than binary, which the session answers
  `NO [CLIENTBUG]` and `NO [UNKNOWN-CTE]`. Decoded bytes keep their line ends.
