# Thread counts are kept per (Mailbox, Thread) pair, not recounted

Status: Accepted (decided 2026-10-22)

A Mailbox's `totalThreads` and `unreadThreads` (RFC 8621 §2), and each User's `unreadThreads` under their own `$seen`
([ADR 0024](0024-per-user-seen-overlay.md)), moved by a recount. Before and after a write, every touched (Mailbox,
Thread) pair counted its Emails, its unread ones, and every current viewer id's own rows on them.

A write to one Email of a large Thread paid for the whole Thread, times the Users with own rows:

- A delivery into a 1k Thread where 10 Users had own rows read 73k rows, 72k of them in the two counts.
- A delivery merging 50 Threads read 357k.
- Marking 500 Emails of a 10k Thread read as a non-owner read 87k.

Decided 2026-10-22 with the owner's approval of the slice.

## Decision

- `thread_counts (threadId, mailboxId, emails, unread)` keeps each pair's Emails and those unread for every User,
  neither `$seen` nor `$draft`. A pair with no Emails has no row.
- `seen_thread_counts (threadId, mailboxId, viewerId, adjustment)` keeps each viewer id's adjustment of the pair's
  unread Emails from its own `$seen` rows, the same per-Email -1, 0 or 1 as `seen_counts` sums. A zero has no row,
  so most pairs of most Accounts have none. A pair is unread for a viewer when `unread + adjustment > 0`.
- A write notes each Email it changes before its first write (`Tx.noteEmails`): its Mailboxes, Thread, shared unread
  and every current viewer id's adjustment, one statement for any number of Emails. At commit the same is read again,
  and each pair moves by the Emails' difference. A merge moves the absorbed Thread's counts to the survivor pair by pair
  (`Tx.mergeThread`), one read per Mailbox of the Thread, whatever its size.
- The Mailbox counters, and each viewer id's difference in `seen_counts`, move by the pairs whose counts crossed zero,
  as before. The pair counts are written once, at commit, in the transaction that changed them.
- A retired viewer id's rows are never read and go with its own `$seen` rows in the `seen gc` job.
- A Restore recounts both tables from the Memberships, Keywords and own rows before it recounts `seen_counts`.
- Migration v23 creates and backfills them in two grouped statements, one pass over the Memberships and one over the
  own rows of current viewer ids.

## Upkeep at write time, not recounts

The cost was the recount, O(Thread × Users with own rows) at every write. It moves to O(Emails written plus viewer ids
with an adjustment on the touched pairs), and one write per pair that moved. The same 1k-Thread delivery reads about
1k rows (its threading), the merge 178k (the merge's own rewrite of the absorbed Emails), the 500 marks 13k.

In exchange:

- Each write returns a few more rows (each Email's Share, before and after).
- A forget writes the kept rows' pair counts.
- The store keeps a second copy of what the Memberships and Keywords already say, which can drift.

## The invariant

The guard recounts both tables from `memberships`, `emails`, `keywords` and `user_seen` and compares them row for row
(`packages/store/src/invariants/invariants.ts`, `threadCounts` and `viewerThreadCounts`). Each of these fails:

- a stored pair the recount lacks
- a recounted pair the table lacks
- a differing count
- a viewer id's row naming no viewer id

The Mailbox counter checks stay, so a drift in either table shows up twice. The guard's sequences write own `$seen`
alone often, and forget at a moving point in time. That is enough that merges, moves, destroys, own rows, forgets
that keep some rows and the GC all move the pair counts.

## Consequences

- A store mutation that changes an Email's Mailboxes, Thread, `$seen`, `$draft` or an own `$seen` row must note it
  first. A test fixture that writes those rows directly calls `recountThreadCounts` after.
- About 30 bytes per pair and per non-zero viewer adjustment: at most a few MB at 250k Emails.
- `Tx.dirty` keeps its role: each touched pair's stored counts before and after, which the Mailbox and viewer deltas
  read.
