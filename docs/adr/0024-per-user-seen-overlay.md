# `$seen` is per User, as an overlay on the shared Keyword

Status: Accepted, amended by ADR 0033 (decided 2026-10-21)

On a Shared Account one User reading a message marked it read for everyone, and the shared `$seen` told every other User
what that User had read. The RFCs say:

- RFC 8621 §10.4.2 registers `$seen` as "Private or Shared on a server: BOTH". It warns that a shared one "may
  disclose that a user considers the message to have been read".
- RFC 8621 §2 asks `unreadThreads` for "the number of unread items the user would see".
- RFC 8620 §5.1 says a state string MUST change when the data does.

So each User now has their own `$seen`, and their Email state is their own. Decided 2026-10-21, with the owner taking
each recommended option; RFC text checked on rfc-editor.org (RFC 8621 §2, §4.1.1, §10.4; RFC 7162 §3.1 and §3.2). This
supersedes [ADR 0001](0001-account-access-model.md)'s "keywords shared" for `$seen` and replaces
[ADR 0012](0012-imap-readiness.md)'s `user_keywords` sketch.

## The overlay

- A User's `$seen` is their row in `user_seen (emailId, viewerId, seen, changeId)` when they have one, else the shared
  Keyword (the base). A row may hold 0, so a User can keep a message unread that the base marks read.
- Who writes the base:
  - the Personal Account's owner
  - a call with no User behind it
  - every write that makes an Email: delivery (with Sieve `addflag`), Email/set create, Email/import, Email/copy, the
    pull import, a restored draft, and `onSuccessUpdateEmail`. So a sent copy is read for the whole team and the undo
    revert is unchanged.

  Every other User, a delegate on a Personal Account included, writes their own row. This is the split ADR 0015 made
  for `isSubscribed` (the viewer is the same Subscriber), with one difference. A User without a row sees the base,
  where a missing subscription reads false.
- Only `$seen` is per User. `$flagged`, `$answered`, `$draft`, `$junk` and custom Keywords coordinate a team, train the
  Account's Bayes model ([ADR 0019](0019-bayes-trains-from-user-labels-in-a-job.md)) or describe the message, and RFC
  8621 separates only `$seen` (`maySetSeen` beside `maySetKeywords`).
- A `reader` may set their own `$seen`: `maySetSeen` is true for every Role and `isReadOnly` stays true, as a reader
  may change their own `isSubscribed`. An Email/set of a reader that changes anything else is refused `forbidden`.
- A row equal to the base stays: it is the User's choice, and a later base change does not move them.
- Rejected defaults:
  - Every message unread for a User without a row (the old sketch, and Cyrus or Dovecot's private `\Seen`). It would
    turn a Shared Account's history unread for its existing Users and cannot be seeded, since the Account object
    cannot list Grant holders.
  - "Everything before the Grant is read", which needs a horizon per User and a count per User at every delivery.

  The cost of the chosen default: a new member of a Shared Account sees what the team left unread as unread, and what
  the base has read as read. A horizon can be added later.

## Counts, states and IMAP

- A User is a small integer `viewerId` (`seen_viewers`), created at their first own write. Counts stay O(1) to read:
  `seen_counts` holds each viewer id's difference from the Mailbox row's `unreadEmails` and `unreadThreads`, and a
  Mailbox read joins it. A write moves the difference only for the viewer ids with rows on the touched (Mailbox, Thread)
  pairs, read in the same statement as the pair's own count. So delivery never loops over Users.
- One User's change to their own `$seen` does three things:
  - It records an Email `updated` Change, and a Mailbox one where their counts moved, that only they see
    (`changes.subscriber`; superseded by [ADR
    0033](0033-mailbox-shares-see-an-email-through-its-memberships.md), 2026-10-24: an `own_changes` row).
  - It moves only their Email and Mailbox states (`email_states`, `mailbox_states`).
  - It posts only to their Push hub.

  It never touches the shared Keyword, `emails.updatedChange`, UIDs or Tombstones.
- IMAP reads the same rows:
  - An Email's MODSEQ for a User is the largest of its `updatedChange`, their row's `changeId` and their floor
    (below). That is the highest value "accessible to the currently logged-in user" (RFC 7162 §3.1).
  - `seen_counts.highestChange` keeps, per viewer id and Mailbox, the last own change that passed the Email's
    `updatedChange`.
  - A User's HIGHESTMODSEQ in a Mailbox is the largest of the Mailbox's own (ADR 0012), their `highestChange` there
    and their floor.
  - A forget retires the viewer id and its `highestChange` rows. So the guard checks that a User's HIGHESTMODSEQ of a
    Mailbox never goes back per User and Mailbox, with the floor in it (ADR 0035). It checks the same of each
    `highestChange` per viewer id and Mailbox.
  - An Email update may carry `unchangedSince`, checked against the viewer's MODSEQ, for STORE UNCHANGEDSINCE; a stale
    one is the store's `Modified` error.
  - STATUS UNSEEN is the count above; SEARCH UNSEEN is Email/query's SQL.

## Revoking or creating a Grant

`forgetUser` retires the User's viewer id in one statement rather than deleting up to an Account of rows at once.

- Rows written at or after the Grant change move to a new viewer id. That is from the first Change at or after that
  time, so a credential cached for 60 s writes into the new Grant, as ADR 0015 keeps for subscriptions.
- The User's Email state gets a floor at the forget's change id, so their older states answer
  `cannotCalculateChanges`.
- Every Email's MODSEQ for them rises to the floor, so an IMAP client re-fetches its flags after a re-grant.
- Their Mailboxes whose counts moved record Changes only they see.
- A `seen gc` job deletes the retired viewer id's rows, 5,000 a run.
- Rejected: a synchronous delete, which is O(Account) inside a control call.

## Consequences

- Most Personal Accounts have no rows, and their reads and writes cost what they did; a count statement adds one
  empty-table probe. A User with rows adds one key probe per candidate Email to a `$seen` filter or sort, and one
  probe per Email of each touched pair to a recount.
- Storage is about 25 bytes per row, counted toward Quota through the database size: 250k Emails and 10 Users with
  rows on all of them is about 60 MB.
- A User's own Changes count toward the 100,000-row history cap, so one busy User shortens everyone's history, as
  shared Changes already do.
  Amended 2026-10-24 by [ADR 0033](0033-mailbox-shares-see-an-email-through-its-memberships.md): own Changes are kept on
  their own cap, and no longer shorten anyone else's history.
- A Restore deletes rows whose Email is gone and recounts every viewer id's differences; the Epoch bump already
  invalidates every state.
- No data moved: v16 creates the tables and copies nothing, so today's shared values are every User's base and
  nothing anyone sees changed on deploy.
