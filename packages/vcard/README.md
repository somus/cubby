# @cubby/vcard

vCard to and from JSContact Cards (RFC 9553), with the RFC 9555 subset, as
[ADR 0061](../../docs/adr/0061-caldav-and-carddav-convert-the-stored-json-on-every-read.md) places it: shared by the
CLI's `account export --contacts` and `account import-contacts` and by CardDAV. It is a pure library: no I/O, no clock
reads, no Workers APIs.

## Caller contract

- `cardOf(text)` reads one vCard, 3.0 or 4.0, folded or not, into a Card, or returns why it is refused: a line that is
  no content line, more than 2,000 lines, a JSPROP that is no JSON or does not fit the Card, or a key that would reach
  a prototype. The caller bounds the text's size; the CLI reads at most 1 MiB a vCard.
- `vcardOf(card, version)` writes one vCard of that version, folded at 75 octets without splitting a UTF-8 sequence,
  with CRLF line breaks. The caller picks the version: the CLI writes 4.0, CardDAV 3.0 unless the client asks for 4.0.
- `cardOf(vcardOf(card, version))` is the card again, in either version: the writer reads its own lines back and
  writes every difference as JSPROP (RFC 9555 §3.3.1). The exceptions are a nested `@type`, implied by its place,
  and a key the reader refuses.
- vCard properties the subset does not read travel in `vCardProps` as jCard (RFC 9555 §3.2.1) and are written back
  as they came in both versions, item group included.
- Nothing here validates a Card: the store does (ADR 0025).

## The subset

FN, N, NICKNAME, EMAIL, TEL, ADR, ORG, TITLE, ROLE, NOTE, BDAY, ANNIVERSARY, DEATHDATE, PHOTO, URL, UID, REV, KIND,
MEMBER and CATEGORIES map to Card properties, and so do Apple's X-ABLabel, X-ABADR, X-ABDATE, X-ABRELATEDNAMES,
X-SOCIALPROFILE, X-ADDRESSBOOKSERVER-KIND and X-ADDRESSBOOKSERVER-MEMBER where they have a JSContact form (below).

## vCard 3.0

3.0 is written as Apple's Contacts reads and writes it: `TYPE=pref` for a `pref` of 1, `TYPE=INTERNET` on EMAIL, a
label as `itemN.X-ABLabel` (Apple's own labels as `_$!<Name>!$_`), a country code as `itemN.X-ABADR`, a wedding as
`X-ABDATE` labelled `_$!<Anniversary>!$_`, a date without a year as `1604-MM-DD` with `X-APPLE-OMIT-YEAR=1604`, a
relation Apple names as `X-ABRELATEDNAMES`, an online service as `X-SOCIALPROFILE`, an inline photo with
`ENCODING=b` and `TYPE`, and a group card as `X-ADDRESSBOOKSERVER-KIND` with an `X-ADDRESSBOOKSERVER-MEMBER` per
member. The reader takes all of these in either version.

## Tests

```sh
bunx vitest run --project fast packages/vcard
```
