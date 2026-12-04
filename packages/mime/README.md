# @cubby/mime

MIME parsing and assembly: the inbound delivery record, part blobIds, body text for search and previews, and outgoing
assembly. Runs on Workers: no Node APIs in `src/`, everything synchronous.

Runtime dependencies: `postal-mime` for address parsing only (RFC 2047 is decoded in `src/rfc2047.ts`, MIME is scanned
in `src/scan.ts`) and `html-to-text`, which bundles for Workers without `nodejs_compat` and ships no types
(`src/html-to-text.d.ts` declares the subset used). Licences: [ADR 0018](../../docs/adr/0018-libraries-and-licences.md).

## Caller rules

- `parseDeliverySafe` never throws on malformed input; each stage degrades with a warning. The import path passes
  `trustAuth: false`: imported mail's authentication headers were not added by our Cloudflare, so `auth` is `null`.
- `assembleOutgoing` takes the original header bytes of the stored message, `raw.subarray(0, headerEnd)` from
  `messageBounds`, never the stored `headerBlock`, which may be truncated. It splices fields out byte for byte and
  decodes nothing.
- `readSenderFields` is the header half of a submission's sender check; the store's `checkHeaderSenders` (JMAP) or
  `identityForFrom` (SMTP) is the other half (the store README's "Submission rules"). Pass
  `recipientsFromHeader` only when the recipients come from To, Cc and Bcc rather than an envelope.
- `partText` decodes a whole part. The delivery record never calls it (see Text budgets); use `src/body-text.ts`
  for anything that may meet a large part.
- Decoders follow postal-mime, so a part blob decodes as postal-mime would: base64 skips characters outside the
  alphabet and treats `=` as the end of a unit; quoted-printable drops trailing white space and keeps invalid escapes
  as text.
- `buildMdn` (on the multipart/report builder in `src/report.ts`, which a DSN builder can share) writes its report
  fields 7-bit and folds none of them. The caller refuses values outside printable ASCII and keeps each field under
  998 characters; the builder drops what is left of control and non-ASCII characters only so that no value can start a
  header field of its own. Message-ID and Date are left to `assembleOutgoing`.
- `parseMdn` may be given the start of a message only: the scanner ends the parts the bytes cut. It reads at most
  `MDN_REPORT_CAP` decoded bytes of the report and `MDN_TEXT_CAP` code units of the human-readable part.

## Header budgets

Headers are read into fields within byte and field budgets, counted on the raw bytes before anything is decoded. A
field is any line that does not start with a space or tab (a folded field is one field; a line with no colon is a
field with no name), and its bytes include its folded lines and line breaks.

| Header | Bytes | Fields | Constant (`src/headers.ts`) |
|---|---|---|---|
| The message's own | 256 KiB | 1,024 | `TOP_HEADER` |
| Each body part's | 64 KiB | 256 | `PART_HEADER` |
| All of one message's together | 1 MiB | 8,192 | `MESSAGE_HEADERS` |

The message's budget is the stored header block's cap. Real mail is far below it: a Received chain of 30 hops with
ARC and DKIM sets is some 100 fields and 30 KiB, and a To list of 1,000 named recipients about 40 KiB in one field.
64 KiB per part leaves room for long RFC 2231 file names. The message total bounds what `MAX_PARTS` (10,000) parts
could otherwise cost while letting some 2,000 parts with three or four fields each be read in full. Without the
budgets, 500,000 fields of `X:a` in a 2.5 MB message took 127 MiB of heap.

Past a budget a header is cut after the last line break that starts a new field, never inside a folded field. A first
field alone over 256 KiB is cut mid-field, backed off by at most 3 bytes to a UTF-8 lead byte. Typed fields, `auth`
and the body scan read only what the cut kept. A part whose header could not be read at all because the message
total was spent becomes an `application/octet-stream` leaf. Part offsets and lengths come from the bytes, not from
what was read, so every blobId still points at its part, and the raw message is stored whole.

Outgoing assembly reads the whole header with no budget, so it strips a Bcc past the cut. EmailSubmission refuses
(`invalidEmail`) a draft whose header is over the budget, since its From could not be checked, and, with no envelope
given, one whose To, Cc or Bcc is over `ADDRESS_LIST_CAP`.

`parseAddressList` and `decodeText` read at most 64 Ki characters wherever they are called: postal-mime's address
parser allocates many times its input (36 MiB for 256 KiB of quoted strings), and the RFC 2047 decoder keeps an object
per encoded word.

## Text budgets

`src/body-text.ts` reads a text part 64 KiB of encoded bytes at a time through `partDecoder` and a streaming
TextDecoder, and stops once the caller has what it needs:

- the index reads a plain part until it holds `TEXT_CAP` code units less what earlier parts gave, so `ftsText` and
  `preview` are exactly those of whole decoding;
- the index and links read a message's HTML parts up to 4 MiB in all (`MAX_HTML_INPUT`), once for both; conversion
  to text takes the first 1 MiB of them in all (`MAX_CONVERT_INPUT`), because html-to-text builds a tree of its whole
  input, 20 to 25 times its size in heap, and costs about 70 ms a MiB of dense tags;
- links read a plain part whole, holding only what may still be a URL between pieces, until 500 links are kept.

Every carry between pieces is bounded (an unfinished base64 group, at most 4 KiB of quoted-printable tail, one CR,
16 Ki characters of URL), so decoding is linear however the part is shaped. The only differences from whole decoding:
a quoted-printable run of white space, CRs and `=` longer than 4 KiB with no line break is kept as text except for its
last part, and unpaired surrogates in UTF-16. A part with no charset, or an unknown one, is read as UTF-8 only when the
whole part is UTF-8. `budgetsReached(warnings)` names the budgets a parse reached, for logs.

HTML whose estimated nesting exceeds 5,000 elements, or which makes html-to-text throw, goes through a naive tag
stripper instead: html-to-text needs seconds for 200,000 nested elements even with its limits, and overflows the
stack without them. The depth estimate, the stripper and link extraction share one `indexOf` tag scanner that never
rescans, so an unterminated tag, comment or raw-text element costs one pass.

## Boundary scanner deviations

`src/scan.ts` states its rules. Where it differs from postal-mime or a naive reading:

- Boundaries are read one character per byte from the raw header, so an 8-bit boundary matches whatever the sender
  wrote.
- When the whole message ends without a line break, postal-mime adds one to the last part's decoded text. The part
  blob is the stored bytes, so the scanner does not.
- A part with no blank line is all header and has an empty body.

## IMAP fields

The delivery parsers scan with `imap`, so every stored body part carries `BodyPart.imap` (`src/scan.ts`): its
header's length, the Content-Type and Content-Disposition parameters, Content-Description, Content-MD5, a
transfer encoding the JMAP field does not name, the LF count of a text/* or message/rfc822 body, and, on the root,
`headerExact`. JMAP shows none of it, and the JMAP tree is the same with `imap` as without. A message/rfc822 part in
7bit, 8bit or binary has its message scanned in the same pass, with `imap.envelope` from its header and
`imap.body` its tree, whose parts have no partId. Those parts count against MAX_DEPTH, and against a part count
(MAX_ENCLOSED_PARTS, 1,000) and header budget (128 KiB) of their own, so an attached message never changes the parts or
header cuts JMAP sees; a message whose scan reached them keeps no `imap.body`. `fitImap` keeps a structure's JSON within
IMAP_STRUCTURE_CAP: past it the encapsulated structures go, then every part's fields but the root's.

The cost: lines are counted as the scan passes them, and a body the scan would run over unseen (a part no
delimiter can end) is walked once with `indexOf` for its LFs when a part needs them. An attached message's header
is read within the budgets and its delimiters matched, where it was a leaf's bytes before. `imapStructure` is the
same scan for a message stored before the fields were recorded, the IMAP Worker's backfill.

## Tests

Tests of pathological input count work, never time: `meterDecoders` (`src/part.ts`), `meterHeaders`
(`src/headers.ts`), `meterScan` (`src/scan.ts`) and `meterHtml` (`src/text.ts`) count the bytes or characters walked
and copied while a test sets them, and the tests bound that count per input byte. For every leaf of every fixture,
`raw.slice(offset, offset + length)` must be the encoded body that was written and `decodePart` of it must equal what
postal-mime decodes for the same part. The 25 MiB parses are `*.perf.test.ts`, in the `perf` project.
