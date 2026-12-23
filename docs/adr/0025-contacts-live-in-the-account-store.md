# Contacts live in the Account store; sharing is by Account, and the store owns JSContact

Status: Accepted, amended by ADR 0031 (decided 2026-10-21)

JMAP for Contacts (RFC 9610) gives an Account AddressBooks and ContactCards, the cards being JSContact Cards (RFC 9553).
Bulwark 1.16.0 has a full Contacts UI and keeps contacts in the browser when a server lacks the capability, so Cubby
serves them. Decided 2026-10-21, with the owner taking each recommended option, numbered D1 to D13 where this ADR
records them. RFC text checked on rfc-editor.org (RFC 9610, RFC 9553, RFC 9555, and RFC 9670 for `shareWith`), Bulwark's
`lib/jmap/client.ts` and `lib/jmap/contact-wire.ts` read at tag 1.16.0.

## Where contacts live

- An Account's AddressBooks and ContactCards are rows of its own store (`address_books`, `cards`, `card_books`), beside
  its mail, under the store's change log and state strings. The existing `contacts` table is something else: the
  Correspondents an Account has sent to, read by the spam score and the send-risk check. Old backups name it, so it
  keeps its name and the new tables take others.
- A card's JSON is stored whole (`cards.cardJson`, its inline photos apart since v21, below). JSContact is open-ended,
  and RFC 9553 §1.7.4 and §1.8.1 say an implementation MUST preserve unknown and vendor properties. The vCard
  properties without a JSContact form travel as `vCardProps` and JSPROP (RFC 9555 §2.15, §3.2.1), which are such
  properties. Columns hold only what queries, sorts, limits and invariants read, recomputed from the JSON on every
  write.
- JSContact validation, the derived columns, the limits and the query live in `packages/store`, not only in
  `packages/jmap`, so a CardDAV layer later reads and writes cards under the same rules. The JMAP PatchObject over card
  paths stays in `packages/jmap`: CardDAV replaces whole cards.
- No foreign keys: a Move copies tables in name order, one page per transaction, and `card_books` sorts before `cards`.
  The guard invariants and the restore repair keep the references whole.
- A Restore replays a dump into an empty store, so migration v17 creates the default book only in a store that already
  has Mailboxes. A new Account gets it from `initialize`, and a restore repair gives every Account exactly one.

## Sharing is by Account (D2, D12, D13)

- `myRights` follows the Role: a reader may read, a member or admin may also write and delete any book but the default.
  `mayShare` is false and `shareWith` always null; RFC 9610 §2 allows null "if the server does not support [RFC9670]".
  Principals (RFC 9670) are deferred. Principal/get over the Directory's Users is a read the Account object cannot make
  (ADR 0001), and listing every User on the server is a privacy decision of its own.
- A team address book is a Shared Account's book, reached through the Grants, as a team inbox is.
- Amended 2026-10-23 by [ADR 0031](0031-objects-are-shared-per-collection-on-top-of-account-grants.md): Address
  books are shared per book through `shareWith` on top of the Grants. Principals are served at the edge from
  the Directory, so the Account still reads no Directory.
- `isSubscribed` is one value per Account, default true (D3). RFC 9610 has only a SHOULD for the default on shared
  Accounts and, unlike RFC 8621 for Mailboxes, no per-user MUST. A per-User value can follow ADR 0015 if a client needs
  it.
- Amended 2026-12-08 (owner's choice): `isSubscribed` is each User's own, as a Mailbox's (ADR 0015) and a Calendar's
  (ADR 0027). The Personal Account owner's is on the book row, every other User's an `address_book_subscriptions` row,
  the table sharees already used. Without one a Grant holder on a Shared Account is subscribed, to books made later
  too; a Grant holder on another User's Personal Account and a sharee are not. One Grant holder unsubscribing a team
  book unsubscribed it for every one of them. The default is read, never stored, from the Worker's `sharedAccount`, and
  a new Grant forgets the User's rows. No migration: the row's value stays the owner's, and on a Shared Account no User
  reads it.
- The default book cannot be destroyed (D8), as role Mailboxes cannot; clients move the default first with
  `onSuccessSetIsDefault`.
- `mayCreateAddressBook` is false for a reader, so the account capability differs by Role.

## Removal records per book

A card leaving a book, by a patch of `addressBookIds`, a destroy, or its book's destroy, writes a `card_removals` row
(bookId, cardId, changeId), as a Membership removal writes a Tombstone. A plain `updated` Change cannot tell a CardDAV
client which collection lost the card, and RFC 6578 sync-collection needs exactly that. JMAP never reads them. They are
pruned on their own row cap and the history age limit, the Tombstone model of ADR 0020, with their own floor
(`meta.card_removal_floor`). A nullable `cards.href` holds a card's CardDAV resource name once that layer exists.

## Photos, search and limits

- Photos (D4) stay inline: a Media `uri` is stored as the client sent it, `data:` URIs included, because Bulwark writes
  photos as inline JPEGs and reads only `media.uri`. ContactCard/get also names each `data:` Media by a `k` blobId, the
  RFC 9610 §3 SHOULD. It leaves the Media's `uri` out once the call has inlined 4 MiB, so a page of photos fits the
  Response cap. The blobId carries the card's change rather than a hash of the photo. A hash would have to be stored,
  or the photo read, for a card whose `uri` is left out. The change makes a blobId stale whenever the card changes. A
  write may name a photo by blobId; it is read, sniffed for an image type and stored as a `data:` URI.
  `cards.mediaBytes` (v19) keeps each card's `data:` octets, so the budget is planned without reading a card's JSON.
- Amended 2026-10-22 (v21): each `data:` Media a blobId names is stored apart from the card's JSON, as a `card_media`
  row with the type get gives it. The Media in `cards.cardJson` keeps its other properties without the `uri`. Get
  had SQLite parse and patch every card's JSON to leave photos out past the inline budget: 500 cards near 256 KiB cost
  about 200 to 330 ms of CPU. Now it reads a card's `uri` only while it inlines it and parses no JSON in SQL; the same
  get takes about 10 ms. The only change a client can see is a Media's member order: its `uri` now comes last. The
  blobIds, the budget, the sniffed types and the download route stay, and `cards.size` stays the whole Card's octets, so
  the limits and `card_bytes` count as before. A separate table rather than a second column on `cards`, so a card's row
  stays small for the query's scan and a photo's type is read without its octets. The costs:
  - A write adds a statement per photo.
  - A get reads one more row per card with photos.
  - A backup read across writes can pair a card with another version's photos, which the restore repair puts back
    together (dropping a Media whose photo the dump missed).
- Search (D5) is a stored, folded token string per card and a scan capped by the card limit, with no FTS table. A
  second FTS index would need its own handling in four places of backup, move, restore and erasure.
- Amended 2026-10-22 (v24): each name sort has an index in its ascending order, so a first page or a queryChanges stops
  early instead of sorting the book. Each card write updates three more index entries. A descending name sort still
  sorts: no known client asks for one, and a twin index would cost three more entries a write. With no ANALYZE
  statistics SQLite prefers the name index to a `created` or `updated` range however narrow. So a filter with such a
  range keeps its range search and sorts what it finds. A text filter keeps the name index. It reads no more rows than
  the scan it replaces and stops at the page when the text is common. A rare text walks the index and looks up each
  card, more CPU than a plain scan for the same rows.
- Limits (D6, D11) are constants:
  - 100 books an Account
  - 25,000 cards
  - 256 KiB of JSON a card
  - 128 MiB of card JSON an Account
  - 16 books a card (`maxAddressBooksPerCard`)
  - JSON 16 deep with at most 2,000 keys
- No recipient is added as a card automatically (D7): Bulwark builds its own recent recipients from Sent, and a card per
  send would bring back cards the user deleted.

## Later slices, decided now

- A card's email address vouches for its sender in the spam relationship signal as a Correspondent's does (D9).
  `card_emails` holds each card's lowercased addresses from v17 on, so no backfill is needed. Only the address counts:
  the look-alike and contact-domain checks, and the send-risk check, read Correspondents alone.
- vCard import and export go through the CLI over JMAP (D10), with an RFC 9555 subset and everything else in
  `vCardProps` and JSPROP; no server method exists in any RFC.

## Consequences

- `CHANGE_TYPES` gains `AddressBook` and `ContactCard`, the IANA names of RFC 9610 §7, so push clients asking for all
  types receive them. Migration v1 keeps its own frozen list of the eleven `state_*` keys it always wrote.
- Two more `state_*` lookups run in every operation's state snapshot.
- Rollback: v17 raises the Account's schema version, so the rollback gate keeps an earlier build from serving a migrated
  Account.
