# Restoring an Account

`cubby account restore` (options in its `--help`) takes an Account back to a nightly backup (`--from`)
or to a point in time within 30 days (`--at`, `--bookmark`). For a loss under 30 days, point-in-time recovery is the
first choice. Both raise the Epoch, so every client resynchronizes ([ADR 0007](../adr/0007-state-strings-carry-an-epoch.md)),
and both take the live object's facts (id marks, Push hub registrations, queued sends, Shares, Imports) so no id is
handed out twice and no message is sent twice. Refused under hold, while a move or restore runs, and for an Account
never used. Each command ends by printing how to undo it.

## From a backup

An Account writes its first dump 24 hours after its object first starts, then every 24 hours when something changed
since the last (`SEEDED_JOBS` in `packages/worker/src/account/persistence.ts`); the day in the key is the UTC day the
dump started. A new Account therefore lists no backups for its first day. `cubby account backup <id>` makes the next
one due now, which a drill needs on a fresh Account.

`--from <YYYY-MM-DD>` builds a new object generation from that day's dump while the Account is held, as a move does.
`--recover-newer` files into the Inbox the inbound messages that arrived after the dump and that the live object still
held; drafts, sent copies, imports and filtered or deleted mail are counted, not recovered, and recovered mail keeps
neither its folder nor its Keywords. `--undo` within the 24-hour grace returns to the object it replaced.

A dump older than store schema v24 is refused before anything changes: the restore fails with
`dumpTooOld:schema v<n>, oldest restorable v24`. The migrations before v24 rewrite every Email or card in one
transaction, seconds of work at 250,000 Emails, which a restore's finish cannot fit in an alarm (ADR 0052). Pick a
later day's dump, or use point-in-time recovery. A dump whose header lacks its Change counter, start or Epoch
(`dumpHeader`), or whose trailer lacks its Change counter, row counts or id marks (`dumpTrailer`), is refused too: every
build since 2026-10-16 writes them. After the finish, a job rewrites the restored contact domain keys
under the running build's data, a page an alarm (ADR 0052).

Measured in a local workerd (2026-10-16): at 250,000 Emails with 1 KB of full text each, the dump took 21.6 s and the
build 36.9 s, replaying 1,353,388 rows in 1,902 groups over four alarm runs. Since ADR 0050 an alarm replays four
groups or scans one listing page: 557 alarm runs and 67 s for the same build, its finish included (2026-10-29).

What a restore from a backup still takes back to the dump:

- `vacation_replied`: a sender may get a second vacation reply.
- `suppressed_recipients`: an address that hard-bounced since may be sent to.
- Queued `record outbound` jobs: bounces of the last sends may not be routed.
- Live queued sends the dump has no job for: counted as `sendsDropped`, not sent.
- An unfinished Import: it fails with `credentialExpired`, since backups never hold its password.
- Own state a Grant change forgot since the dump (a User's `isSubscribed`, `$seen`, and Calendar and event values): it
  comes back for that User. Revoke and grant again to forget it once more.

Known rare failures, each leaving the Account as it was: a dump part boundary (parts are up to 5 MiB) falling between two
Mailboxes whose parents were swapped while the dump was written fails the finish's invariant check (`in a cycle`); one
between two Mailboxes or Sieve scripts whose names were swapped, or between an undone and a resent Submission of one
draft, fails the replay on a UNIQUE index (`insertFailed`). Restore from the previous day's dump, or by point in time.
Cubby does not repair these. A Contact card destroyed and made again under its uid, or a default Address book that
moved, while the dump was written keeps the row read last.

The finish (the repair, the live facts and the invariant check) runs in pages (ADR 0050), each one step run once or
over one window of keys: 10,000 Emails, Threads holding about 10,000 Emails (2,500 for the work over own `$seen`),
10,000 blobs, 250 contact cards, or one viewer id. Each page commits with its position, so a reset loses one page at
most. An alarm runs pages until they have read 500,000 rows or 16 pages. The restored object serves nothing until the
last page has passed and the scan is done. A failed check fails the restore at the last page, with the count of
violations and the first, as before.

A deploy during the finish that changes its steps does not resume at a position in the old list: the finish starts
again from its first step, or, once the live facts were applied, from the step after them, which never applies them
twice. Nothing to do; the restore takes longer.

Measured in a local workerd at 250,000 Emails (2026-10-29): 65 alarm runs of at most 157 ms, 3.6 s in all, where one
transaction took 4.1 s; with four Users' own `$seen` of every Email the pages took 8.3 s, at most 155 ms an alarm's
worth (run in process). The Account-wide steps grow with the Account: the first invariant page (the Mailbox counters
from the Thread counts and the checks of the whole store) took 87 to 109 ms at 250,000 Emails and reads about linearly
more, so with the pages after it an alarm reaches about a second somewhere from 1.5 to 2 million Emails, past the
Account's 250,000 capacity (README).

## By point in time

Uses the Account's current object only: history from before a move or restore is in the former object (409
`pitrBeforeObject`). The object refuses writes for at most two minutes while the recovery is marked; a cancel is
possible only then. The CLI prints the undo bookmark.

- On a new object, or at a time a few seconds after an earlier recovery, the platform may refuse or resolve oddly (see
  `packages/worker/src/backup/bookmarks.ts`): recover to a time clear of the object's creation and earlier recoveries,
  or to a recorded bookmark.
- `pitrCheckStuck` alert: if `GET /admin/accounts/:id/restore` shows no recovery restoring or finishing, the R2 record
  is a leftover. Delete the recovery's facts (`bunx wrangler r2 object delete
  <bucket>/acct/<id>/pitr/pending/<recovery id>.json --remote`; one object per recovery under `pitr/pending/`) and the
  next write's check finds nothing. While a recovery is restoring, leave it; `pitrRecoveryStalled` covers that case.
- Accepted double-send window: if arming the recovery throws after it armed (`pitrArmUnknown`), the mark's pause lapses,
  the old instance runs queued sends, and the object then restarts onto the recovered time before the job marks again,
  those sends run again. It needs a platform fault and a restart in the same two minutes; nothing guards it.

Local workerd has no point-in-time recovery; dev tests stand in a fake (`PITR_FAKE`). Erased Accounts stay in the
platform's 30 days of history.

## History

- 2026-10-16 and 2026-10-17, staging: four rounds on throwaway Users proved `--from`, `--recover-newer`, `--undo`,
  `--at` and `--bookmark`, each round after review fixes. They found and fixed a restored store overwriting the day's
  dump at once, a leftover recovery mark pausing writes, and the finish not posting Share changes.
- 2026-12-01, staging, version 2524c872: drill on a test User. A manual backup taken with a marker Mailbox,
  the marker then deleted; `--from 2026-12-01` brought it back (generation 1, a new Epoch) and `--undo` removed it
  again (generation 2), each in seconds.
