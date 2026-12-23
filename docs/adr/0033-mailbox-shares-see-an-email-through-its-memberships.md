# Mailbox shares see an Email through its Memberships

Status: Partly superseded by ADR 0057 (decided 2026-10-24)

draft-ietf-jmap-mail-sharing adds `shareWith` to Mailboxes; RFC 8621 §9.5 asks that mail without access be treated as
nonexistent. A Mailbox is a label on Emails, not a container. One Email may be in a shared Mailbox and in others the
sharee cannot see, and a Thread may span both. [ADR
0031](0031-objects-are-shared-per-collection-on-top-of-account-grants.md) gave the shares model; this ADR records what a
sharee sees of mail, built as phase 1, read only, with the owner's decisions.

Decision: accepted; the owner chose to merge phase 1 on 2026-10-24, after its perf pins and the Change-cap bench.

## Decision

- **Read only in this phase.** A Mailbox share carries at most RFC 4314 `l r s` (`mayReadItems`, `maySetSeen`). Any
  other letter is `forbidden` in the store, the guard checks it, and a sharee's one write is their own `$seen` (ADR
  0024) and their own `isSubscribed` (ADR 0015). Superseded by
  [ADR 0057](0057-mailbox-shares-write-through-their-letters.md) (2026-11-04): a share carries the other letters but
  `p` and `a`, and a sharee writes through them.
- **The visibility predicate**: a sharee sees an Email while it has a Membership in a Mailbox their letters read
  (`l r`). It lives in `packages/store` (`mailbox-sharing.ts`, and Email/query's `mailboxes`), over letters, so IMAP
  SELECT, FETCH and SETACL use the same rule. It applies only to a caller with shares alone (`sharesOnly`). Every Role
  already reads every Mailbox, so the owner's and a Grant holder's calls read no shares table and run the plans they
  did.
- **Everything a sharee reads goes through it**:
  - Mailbox/get and /query list the readable Mailboxes, with `parentId` null under a hidden parent.
  - Email/get filters `mailboxIds`.
  - Email/query ANDs the predicate unless the filter is already within a readable Mailbox (Bulwark's `inMailbox` page
    keeps its plan and its count from the Mailbox counters). A Thread's Keywords and an Email's other Mailboxes count
    only visible ones, so a collapsed query's Email of each Thread is visible.
  - Thread/get lists only visible Emails.
  - SearchSnippet/get, Email/parse and the download route refuse the rest as nonexistent.
- **A sharee's changes come from the Tombstones**, which the store keeps apart from the Change cap (ADR 0020).
  - An Email that left every readable Mailbox since the state is `destroyed`, one still in another `updated`, one
    moved in `updated`.
  - Below `tombstone_floor` no sharee Email or Thread state is answered.
  - A Tombstone keeps the Thread its Email was in (v30), so their Thread changes are read from the same Email changes.
    Every Thread change comes with an Email change of its change id, so their Thread state is their Email state.
  - A share change floors their Mailbox and Email states (v30 gives `mailbox_states` its floor).
- **Children inherit**: a Mailbox made under a shared one gets a copy of the parent's shares at create (RFC 4314 §4).
  It gets none while sharing is switched off, and only as many as fit under the Account's cap, so Sieve's and the
  importer's creates never fail for them. A destroyed Mailbox drops its shares, telling each sharee.
- **IMAP views**: MYRIGHTS and GETACL print the same letters; NAMESPACE is ADR 0031's. Built
  in [ADR 0038](0038-imap-names-namespaces-labels-flattened-shares-and-slashes.md).

## Why not the alternatives

- A share-scoped copy of the Email tables or a per-sharee visibility table: every delivery and move would write it.
  The owner's hot paths would pay for sharing they do not use.
- Visibility as a per-Email EXISTS probe in Email/query: a collapsed query over 3 of 50 folders of 20k Emails read
  80,372 rows. Driving it from the readable Mailboxes' Memberships read 5,178 (both measured in workerd, 2026-10-24).
- Thread changes from Thread Changes alone: a move changes what a sharee sees of a Thread without any Thread Change.

## Consequences

- A sharee's call adds, over the owner's same call: one read of their shares (a few rows) and, where the predicate
  applies, the readable Mailboxes' Memberships.
- Pinned flows (2026-10-24), in statements and rows read:
  - Bulwark's Mailbox page as a sharee: 11 statements and 298 rows read.
  - A collapsed query over 3 of 50 shared folders: 13 and 5,178.
  - Thread/get of 50: 10 and 805.
  - Email/changes of 50 with 10 moves: 12 and 270.
  - Mailbox/get of 5 of 500: 11 and 527.
- A sharee of most of a large Account pays O(visible Emails) for a collapsed query with a total, as its list is built
  before the sort.
- A Mailbox destroy and a create under a parent read the shares table once more; no pinned owner flow moved.
- A sharee's Thread changes come only from visible Emails and Tombstones of departed ones, so a hidden sibling's
  change never moves them. When a visible Email of a Thread merged away was in a readable Mailbox before the state,
  the Thread is reported `destroyed` (from `firstThreadId` and the window's Thread Change). Otherwise it is not
  reported.
- A sharee's hub hears no delivered Email ids, so EmailPush is not served to sharees.

## Own-state Changes on their own cap

In the "100k history with 20 Users writing own state" bench, every User of a team inbox marks its mail read as a
Grant holder or a sharee does. Own-state Changes were retained as 89.2% of the shared 100,000-row history, and its span
was cut from 720 hours to 340, for every User. A kind of row that takes more than a third of the history gets its own
cap, as ADR 0020 gave Tombstones. So from v30:

- A Change one Subscriber alone sees is an `own_changes` row (subscriber, type, change id), not a `changes` row.
  `changes` holds only what every User sees, so the owner's and everyone's /changes read no other User's rows. An
  owner's Email/changes of 50 Changes beside 450 of nine other Users' own read 63 rows instead of 512 (measured in
  workerd, 2026-10-24). A Subscriber's /changes reads their own rows beside the shared ones, one more index probe.
- `pruneHistory` cuts `own_changes` on its own 100,000-row cap and the shared history's age limit, and below the
  shared history's cut. Each Subscriber whose own Changes of a type are cut gets the last of them as their floor of the
  type (`own_change_floors`). Below it their states of that type are `cannotCalculateChanges`. No other User's states
  move.
- Measured again (same workloads): the team inbox's shared history spans the full 720 hours with 22,230 rows, the same
  as with no own writes. The own Changes span 381 hours on their own cap. The team calendar and the shared Address
  book keep 720 hours for both.

Rejected:

- A larger shared cap, which costs every Account storage and /changes scan length for a pattern only some have.
- One floor for every Subscriber when own Changes are cut, which would shorten the owner's history again for another
  User's churn.
