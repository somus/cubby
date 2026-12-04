# IMAP mailbox state: stored HIGHESTMODSEQ, `\Deleted`, EXPUNGE, APPEND and UIDVALIDITY across a Restore

Status: Accepted (decided 2026-10-25)

An IMAP session builds its MSN map at SELECT, moves it by deltas, and answers STATUS for every folder a LIST-STATUS
names (RFC 9051, RFC 7162 CONDSTORE and QRESYNC, RFC 8438 STATUS SIZE). [ADR 0012](0012-imap-readiness.md) left a
Mailbox's HIGHESTMODSEQ derived at SELECT, `max(updatedChange)` over its Emails, which is O(Mailbox) for every SELECT
and STATUS, and kept `uidValidity` fixed for ever, which a Restore breaks: it re-creates Memberships from an older dump
and issues again the UIDs given after it. This ADR records the store side, approved by the owner on 2026-10-25, and the
writes: `\Deleted`, EXPUNGE, COPY, MOVE and APPEND.

## Stored HIGHESTMODSEQ and size

- `mailboxes.highestModseq` holds the largest of the Mailbox's Emails' `updatedChange` and its Tombstones' change ids;
  `mailboxes.totalSize` the octets of its Emails. Both start null and the first IMAP read fills them, O(Mailbox) once.
  Migration v31 adds the columns and rewrites no row: the dropped v25 index showed a 250k rebuild inside
  `blockConcurrencyWhile` takes 7 to 11 s.
- `commit` sets `highestModseq` to the transaction's change id for the Mailboxes of each Email whose Change every User
  sees, of each Tombstone written, of each merged Thread and of each new uid. A larger change id is always the largest,
  so a null value may be set this way too. `totalSize` moves by the size of each Email whose Membership moved; null
  stays null.
- The Mailboxes come from what the write already read: each Email's Share after the writes (ADR 0029), which lists its
  Memberships, and the new uid's `uidNext` update, which sets the column in the same row write. Where the Mailbox's
  counts or size move, the value folds into the counter `UPDATE`; the rest take one `UPDATE` per transaction. Every
  Email write notes the Email before it records its Change, so no Membership is read for it; a share change's floor
  Changes are kept apart by their sharee (`Tx.recordFloor`), so they never merge into an Email Change naming a
  collection's id.
- Neither column records a Change, so JMAP Mailbox states do not move: only a count that moved records one.
- A partial index `memberships_deleted (mailboxId, uid) WHERE deleted = 1` lets EXPUNGE and STATUS DELETED read only
  the `\Deleted` Memberships. Its build scans the Memberships once (about 7 ms
  over 250k rows in SQLite on the host, 2026-10-25).

Rejected: deriving at read, which makes LIST-STATUS over 50 folders read the whole Account; and probing the Memberships
of every changed Email at commit, estimated at 500 to 1,000 rows for a 500-Email flag change: the
Share already holds them.

## Per User

A User's HIGHESTMODSEQ in a Mailbox is the largest of its stored value, their `highestChange` there (ADR 0024), their
floor and `tombstone_floor - 1` (ADR 0020), and at least 1, the smallest value RFC 7162 allows. One User's own `$seen`
moves only their `highestChange`, never the stored value, so no other User sees a HIGHESTMODSEQ move for a change they
cannot see. The owner's own `$seen` is the shared Keyword, which moves `updatedChange` and so the stored value. A forget
raises the User's floor and with it every Mailbox's HIGHESTMODSEQ for them.

## UIDVALIDITY across a Restore

RFC 9051 §2.3.1.1 requires a UIDVALIDITY greater than any used before when UIDs do not persist. A Restore now takes a
change id of its own, the counter after the live object's plus one, which no Change records, and sets every Mailbox's
`uidValidity` to it. The value is above every earlier one: a Mailbox's creation change id and any earlier Restore's are
at or below the live counter. This supersedes ADR 0012's "`uidValidity` never changes": it never changes within an
Epoch. A Move keeps the Epoch and every UIDVALIDITY.

- Rejected: "the Restore's first change id" without taking it, which two Restores with no write between
  them would give twice; and UIDVALIDITY packed from the Epoch and the creation change id, which overflows 32 bits for a
  long-lived Account.
- The Restore clears both stored columns; the first IMAP read recounts them.
- UIDVALIDITY is 32 bits on the wire; a change id past 2^32 - 1 is the IMAP layer's to refuse.

## The reads

`mailboxUids` (SELECT: every UID from the `(mailboxId, uid)` index), `mailboxDelta` (since a MODSEQ: UIDs from the
Tombstones, new UIDs, and the messages whose MODSEQ for the viewer passed, from the shared and the viewer's own
Changes), `fetchMeta` (a page of at most 2,000 UIDs) and `mailboxStates` (STATUS and LIST-STATUS: any number of
Mailboxes in one statement, no UIDs) each answer with the Epoch and UIDVALIDITY, so a session that sees either change
ends instead of mixing UIDs from two Restores. Below `tombstone_floor - 1` the delta lists every UID present for the
session to diff with its own; below the retained Changes or the viewer's floor it scans the Mailbox for the messages
whose MODSEQ passed.

- A delta's changed messages are their UIDs and MODSEQs only; the session reads their FLAGS through `fetchMeta`, a page
  at a time. Rejected: whole FETCH metadata in the delta, which for 100k marked read is 100k rows in one answer; and a
  capped, paged delta, which would need a position the session carries between calls.
- The reader is an `ImapViewer`: the owner, a Grant holder by User id, or a sharee, whose User id comes from their share
  access. A read cannot pair one User's access with another's own state, and the owner's own marks, stored under `''`,
  are never looked up under their User id.
- Vanished UIDs are read by the Tombstones' change id index: by the Mailbox's, an Inbox with 10k Tombstones read every
  one of them to return those after the session's MODSEQ (10,014 rows read against 16, 2026-10-25).
- Both paths of a delta test each message's MODSEQ for the viewer against `since`, so a Change after it never lists a
  message whose MODSEQ for this viewer stayed at or below it: CHANGEDSINCE is exact (RFC 7162 §3.1.4).
- `mailboxStates` answers STATUS UNSEEN, the messages without the viewer's `$seen`, drafts included, which JMAP's
  `unreadEmails` leaves out: the counters plus the drafts without the viewer's `$seen`, counted from the `$draft`
  Keyword's index once per statement and grouped by Mailbox, O(drafts in the Account) for any number of Mailboxes.
  Counting per Mailbox read every draft again for each one (LIST-STATUS over 50 Mailboxes with 500 drafts: 25,603
  rows read, against 2,105). O(drafts in the Mailbox) needs a per-Mailbox drafts count or index, a migration this does
  not pay for.

## The writes

Each write is one transaction through the store's existing Email paths with origin `imap`, so uids, MODSEQ, Tombstones
and the stored HIGHESTMODSEQ and size move as they do for JMAP, and none trains Bayes. Each takes the caller's RFC 4314
letters on the Mailboxes it names, from the same Roles and shares the JMAP edge reads (ADR 0031), and the store applies
them. A sharee's letters are cut in the store to their share's, and of those to what a Mailbox share may give (ADR 0033,
and the letters [ADR 0057](0057-mailbox-shares-write-through-their-letters.md) adds), whatever the caller passed; a
Grant holder's stay the caller's to derive from the Role, as for JMAP. STORE drops the flags the letters do not write
(`s` for `\Seen`, `t` for `\Deleted`, `w` for the rest) and is refused when none of those asked is left (RFC 4314 §4);
EXPUNGE needs `e`; COPY `i` on the target; MOVE also `t` and `e` on the source; APPEND `i`, its flags filtered as
STORE's.

- **`\Deleted`** is the Membership's `deleted`, one per Mailbox, never a Keyword. STORE writes it, EXPUNGE reads it
  through the partial index, and a change records an Email Change every User sees, so the Email's MODSEQ moves in
  every Mailbox it is in. JMAP clients see a state change with no visible difference, which RFC 8620 allows. Rejected: a
  per-Membership MODSEQ, a column and a migration for a flag clients set on one message and expunge at once.
- **STORE** (`updateByUids`) decides UNCHANGEDSINCE and the Keyword cap per message (RFC 7162 §3.1.3): the messages
  that pass are stored, the others come back as `modified` or `limited`, and the stored ones are answered with their
  flags and MODSEQ read after the write in the same transaction, for the untagged FETCH. The `\Deleted` it moves is
  written in one statement.
- **EXPUNGE** (`expunge`, all `\Deleted` from the partial index, or UID EXPUNGE of the UIDs it names, probed there)
  removes each Membership with its Tombstone. An Email left in no
  Mailbox is destroyed, as Email/set destroy would: RFC 8621 §4.1.1 holds every Email in at least one
  Mailbox, and IMAP's expunge means gone. Clients delete by MOVE to Trash and expunge there, so the common path is
  JMAP's. A protected share notice (`protectEmail`) stays, still `\Deleted`.
- **COPY and MOVE** within an Account give the same Email a Membership in the target, so the same EMAILID (RFC 8474
  §5.1) and the same Keywords: a flag set on the copy shows on the original, as in Gmail, since Keywords belong to the
  Email (CONTEXT.md). Recorded together as Interpretations: a target that already holds the Email adds nothing and
  COPYUID names its UID there; a copy into Trash or Junk leaves the Email in that one Mailbox, and a copy out of them
  leaves them, as the label rules keep Trash and Junk exclusive (M5), so the source session later sees an EXPUNGE (the
  owner confirmed the copy out of them, 2026-10-25); a copy is never `\Deleted`, whatever the source's `\Deleted`:
  a new Membership starts without it, and one the target already held loses it, with an Email Change, so the UID
  COPYUID names is not taken by the next EXPUNGE. MOVE drops the source Membership with its Tombstone (RFC 6851). Both
  answer the source Mailbox's state from the same transaction, for the session's EXPUNGE or VANISHED. Across Accounts,
  ADR 0040.
- The rights a sharee's COPY or MOVE needs on the other Mailboxes an Email leaves under M5 (into Trash or Junk, or out
  of them) are decided in [ADR 0057](0057-mailbox-shares-write-through-their-letters.md) (D2).
- **APPEND** (`appendIn`) always makes a new Email with a fresh Membership and UID and exactly the flags asked. On bytes
  another Email holds it makes a second Email on the same blob, its refcount one more, where delivery, Email/import and
  Email/copy answer the existing Email: an exception to E1 (docs/jmap-conformance.md). Rejected: a Membership on the
  existing Email, whose flags would overwrite the other copies' Keywords and whose old UID would vanish under a draft
  save (APPEND the new draft, STORE `\Deleted` the old, UID EXPUNGE it) before the client's own EXPUNGE. As ADR 0005 has
  it, the Worker writes the blob to R2 first; the store takes the stored and parsed record, never runs Sieve, and moves
  no EmailDelivery state. Preparing the record is shared with Email/import (`prepareAppend`,
  `packages/worker/src/account/import/prepare.ts`); the checks the caller makes first (APPENDLIMIT, the soft limit, a
  blob the delete job removed meanwhile) are in the store's README.

## FETCH structure and headers

Delivery records what FETCH renders: each body part's IMAP fields ride in
`bodyStructureJson`, and `fetchMeta` reads them, with the header block, when the session asks.

- **Backfill in a column.** Mail stored before the fields is scanned once from R2 by the Worker, which stores the result
  with `putStructure` in `emails.imapStructure` (v32), null until then. Rejected: a table, `imap_parts`;
  deleting from it by Email id read the IN list's rows, 1,000 more on Email/set destroy 500 (11,042 to 12,042, +9%,
  2026-10-25). A column goes with its Email at no cost, records no Change, and counts in Quota through the SQLite size.
- **Bounded structure.** A structure's JSON is at most `IMAP_STRUCTURE_CAP` (1 MiB), so an Email's row stays within the
  2 MB a Durable Object's SQLite row holds: encapsulated messages share 1,000 parts and a 128 KiB header budget, a
  message whose scan passed them keeps no structure, and past the cap the encapsulated structures go, then every
  part's fields but the root's. A JMAP tree alone near 2 MB (10k parts) is kept as it was. `putStructure` refuses a
  structure past the cap. Before this, one attached message of 10k parts in a 1.19 MiB message made 2.8 MB of
  structure.
- **Pages by bytes.** With the structure or header block, a `fetchMeta` page stops once its bytes reach 4 MiB and says
  `more`; the bytes past it are counted in SQLite and never returned, so 2,000 messages of 256 KiB headers stay within
  an RPC message's 32 MiB.
- **ENVELOPE from the stored header block.** ENVELOPE and HEADER.FIELDS read the stored block, and BODY[HEADER] does
  when the root's `headerExact` says the block is the header's bytes. A block cut at `TOP_HEADER` lacks the fields after
  the cut: `fetchMeta` returns `header.truncated`, and for such a message the session reads the header from an R2 range
  `[0, headerEnd)` instead. Rejected: storing each message's envelope, which repeats From, To and Subject
  for every Email to save a parse a session does once per FETCH.

## Consequences

- A write whose keyword change moves no count (MDN/send's `$mdnsent`) writes one more Mailbox row: 17 to 18 rows
  written. Delivery, marking read and destroying keep their counts: the value folds into rows they already write.
- A share change writes its sharee's floor Change of the collection's own type as its own row, where it used to merge
  into the shared Change of the collection: one more statement and four more rows written per shareWith. The floor's
  Change skips the own state upsert, which `floorSharee` has already written at the same change id: two or three
  statements fewer.
- The guard checks that a stored HIGHESTMODSEQ matches a recount, both bounded below by `tombstone_floor - 1`, that a
  stored size matches a recount, that no User's HIGHESTMODSEQ of a Mailbox goes back, and that `uidValidity` changes
  only with the Epoch, and then rises. A guard operation reads like a session, as the owner, a member or a reader, and checks that the UIDs it saw plus the
  delta equal the UIDs now, that the delta lists no message at or below its MODSEQ, and that UNSEEN matches a recount.
  Guard operations STORE, EXPUNGE, UID EXPUNGE, COPY, MOVE and APPEND as the owner, a member, a reader and a sharee
  passed every letter (the reader's and the read-only sharee's refused, but for their own `\Seen`, which writes no shared
  Change), STORE at times UNCHANGEDSINCE behind the Mailbox, APPEND checked to make a new Email at `uidNext` with
  exactly its flags, save a draft, and protect a notice, which EXPUNGE must leave.
- The writes cost about what their JMAP counterparts do, plus the UID resolution and, for STORE, the FETCH answer, in a
  10k Mailbox (perf-budgets, 2026-10-25): STORE `\Flagged` on 500 UIDs 1,545 statements and 12,010 rows read (Email/set
  flag 500: 3,054 and 8,534); STORE `\Deleted` on 500 45 and 12,011; UID EXPUNGE of 500 6,547 and 10,512 (Email/set
  destroy 500: 6,556 and 11,042); UID MOVE of 500 5,057 and 13,521; APPEND 35 statements.
- Rollback: v31 raises the Account's schema version, so the rollback gate keeps an earlier build from serving a
  migrated Account. v31 clears both columns when it runs, so a store whose marker was moved back after an older build
  wrote without keeping them starts from sound values.
