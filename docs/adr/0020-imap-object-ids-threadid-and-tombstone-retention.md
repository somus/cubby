# IMAP object ids are Account-qualified, THREADID is an Email's first Thread, and Tombstones keep their own retention

Status: Accepted (decided 2026-10-21)

Four store shapes that IMAP4rev2 with OBJECTID (RFC 8474) and QRESYNC (RFC 7162) will read, fixed before Sieve `:mailboxid` (RFC 9042) writes the id format into users' scripts. JMAP ids, Threads and behaviour are unchanged. Decided 2026-10-21; RFC text checked on rfc-editor.org.

## Object ids

RFC 8474 forbids one MAILBOXID naming two Mailboxes a login sees at once, and one value serving as both an EMAILID and a THREADID. Bare JMAP ids break both: a Personal and a Shared Account seen in one login each have a Mailbox "3", and Email "5" and Thread "5" coexist. So an object id is a kind letter, the Account id and the JMAP id (`objectId` in `packages/store/src/core/object-ids.ts`):

| Kind | Form | Example |
|---|---|---|
| MAILBOXID | `M<accountId>_<epoch>_<mailboxId>` | `Mabcdefghijklmnopqrstuvwxyz_1_3` |
| EMAILID | `E<accountId>_<emailId>` | `Eabcdefghijklmnopqrstuvwxyz_5` |
| THREADID | `T<accountId>_<firstThreadId>` | `Tabcdefghijklmnopqrstuvwxyz_5` |

- The Account id is the Directory's: 26 lowercase base32 characters, kept by a Move and a Restore, unlike the Object generation. The ids after it are canonical decimal. Every id fits RFC 8474's `[A-Za-z0-9_-]{1,255}`, starts with a letter as its §8.1 advises, and is never `NIL`.
- A MAILBOXID carries the Epoch. A Restore raises the Epoch, which raises UIDVALIDITY ([ADR 0012](0012-imap-readiness.md)), and RFC 8474 §4 forbids reusing a MAILBOXID for a Mailbox whose UIDs no longer hold. A Move keeps the Epoch and so every MAILBOXID. Email and Thread ids are never reused, since a Restore takes the live object's id marks, so their object ids need no Epoch.
- Sieve `:mailboxid` takes a bare JMAP Mailbox id or a MAILBOXID of its own Account at any Epoch (`mailboxIdIn`). So a script restored with its Account still files by the ids it was written with. A MAILBOXID of another Account names nothing.
- Rejected: an opaque hash, which a resolver could not map back without a lookup table; the Object generation, which a Move changes.
- Open for the IMAP phase: a COPY or MOVE from one Account into another within one login (Personal into Shared) stores a new Email in the target. Yet RFC 8474 §5.1 requires the copy to keep the source's EMAILID, and §5.2 the same THREADID for the same EMAILID. Either refuse it with `NO [CANNOT]`, or carry the source's EMAILID and THREADID on the copied Email in nullable override columns. The `E<accountId>_<id>` derivation stays valid under both: an override, where set, is reported instead. Only the MAILBOXID is frozen now, by Sieve scripts; no client sees an EMAILID or THREADID before IMAP ships. Settled by [ADR 0040](0040-imap-copy-and-move-across-accounts.md): the override columns.

## THREADID

A Thread merge rewrites `emails.threadId`, and RFC 8474 §5.2 says a THREADID MUST NOT change once reported. The store keeps `emails.firstThreadId`: null while the Email is in the Thread it was placed in, set by the first merge that moves it, never written again. An Email's THREADID is its first Thread (`EmailView.firstThreadId`). The merge statement sets it in the same UPDATE, so a merge costs no extra statement or row, and delivery writes nothing.

- Within one Account the MUSTs hold: an Email has one THREADID and it never changes. Across Accounts they wait on the COPY and MOVE choice above. The SHOULD that related messages share one breaks only across a merge: the Emails of a merged-in Thread keep its id while new replies take the survivor's. Merges are rare (a message citing two Threads).
- Rejected:
  - Answering NIL, which RFC 8474 allows but which gives clients no thread at all.
  - A per-Email id frozen at delivery for every Email, which costs a write to every row of existing stores for the same result.
- IMAP `SEARCH THREADID` will need an index on `coalesce(firstThreadId, threadId)`; the IMAP phase adds it.

## Tombstone retention

Tombstones serve only IMAP's VANISHED. They were pruned with the Changes on the shared 100,000-row cap, so per-User Mailbox state, and later contacts and calendars, shortened the VANISHED window. Now:

- `pruneHistory` cuts Tombstones on their own 100,000-row cap (`tombstoneMaxRows`) and on the history age limit (30 days). A Tombstone's age is its change id's, known from the retained Changes. So a Tombstone outlives the age limit while every retained Change is younger than it; the row cap still bounds them.
- `meta.tombstone_floor` is the lowest change id from which every Membership removal still has its Tombstone. A client whose MODSEQ is below the floor less one gets every expunged UID of its set, as RFC 7162 §3.2.6 requires. Migration v13 starts it at `oldest_change`, which bounded Tombstones until now.
- One floor per Account, not per Mailbox: pruning cuts whole change ids Account-wide, so the floor is the same for every Mailbox. A per-Mailbox floor only pays with a per-Mailbox cap.
- For the IMAP phase: a Mailbox's HIGHESTMODSEQ takes `tombstone_floor - 1` as its lower bound, so pruning the Tombstone of its newest removal never moves it back. ADR 0012 defines a Mailbox's HIGHESTMODSEQ as the largest of its Emails' `updatedChange` and its Tombstones' `changeId`.
- Guard invariant 4 now also says no Tombstone is below the floor, the floor never goes back, and a Tombstone at or above it stays. Invariant 9 says an Email's first Thread was issued and never changes. It may be the Email's Thread again: a Restore re-creates a Thread merged away while its dump was read, and a later merge may keep that one.

## Rollback

A build before v13 skips the migration. Its `pruneHistory` cuts Tombstones with the Changes and leaves `tombstone_floor` too low, and its merges leave `firstThreadId` null, so the Emails they move report their new Thread. Both are harmless before IMAP ships, since nothing reads either yet; after a roll-forward the floor catches up within the 30-day age limit.

## Change origin

The store's Email writes (`updateEmails`, `updateEmail`, `setKeywords`, `setMailboxes`) take an origin: `jmap`, `imap` or `system` (the server's own writes: EmailSubmission effects and their revert, an import's merge). Every write records the User's Bayes label ([ADR 0019](0019-bayes-trains-from-user-labels-in-a-job.md)) on its transaction, and the commit queues the `bayes train` job, so no write path drops it. Only `jmap` trains now. IMAP clients such as Thunderbird set `$Junk` from their own classifiers, the self-training ADR 0019 rules out, so an `imap` label trains nothing (ADR 0035).
