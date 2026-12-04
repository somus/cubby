# An Account's alarm does a counted amount of work

Status: Accepted, amended by ADR 0051 (decided 2026-10-29)

Decided 2026-10-29, from items 11, 12, 14 and 15 of the CPU audit of 2026-10-27; a restore's finish in pages from
item 13, the same day.

Amended by [ADR 0051](0051-the-pull-import-runs-in-a-queue-consumer.md): a pull-import slice runs in the import
queue's consumer, its Account asked step by step, no longer in the alarm; its allowance per slice stays.

## Context

About 1 s of JavaScript CPU in one incoming request to a Durable Object replaces its isolate (ADR 0043); an alarm is
assumed to be such a request, which was not measured. A reset during an alarm counts as a failed alarm, retried at most
six times, so a step that always needs more than about a second never completes, and each retry drops the Account's
WebSockets and calls in flight. The target is at most about 330 ms per alarm at 250k Emails and 25 MiB messages.

The alarm's work was bounded by wall time, which in a Durable Object advances only across I/O: the job runner stopped
starting jobs after one second, a pull-import slice after 8 minutes, a move's copy and a restore's replay and scan
after 30 seconds. In local workerd at 250k Emails (2026-10-29, `packages/worker/test/workerd/alarm-slices.bench.ts`
and `account-move.bench.ts`): one pull-import slice of 1,000 small messages took 1.1 s, of 24 HTML messages of 2 MiB
2.4 s; a backup run 494 ms; a move's copy and a restore's replay ran in one or two alarms of up to 30 s each.

## Decision

- **The job runner shares one parse allowance** (ADR 0047), about 330 ms, among an alarm's jobs, as ADR 0046 shares
  one destroy budget. Before it starts, a run takes its kind's dearest measured run, in milliseconds at the
  allowance's rate (34 MiB for 330 ms): 20 ms for a page of a periodic job (measured at 1 to 10 ms), 45 for a Mailbox
  destroy slice, 95 for a full-text purge, and the whole allowance for a backup run and a restored
  draft, which so run alone. A send takes its 20 ms, and its risk score its message's parse bound, as Email/import
  would; an SMTP DSN its built message's, stored; a received iTIP message its iCalendar's, as one part. One the
  allowance cannot take waits for the next alarm with its due time and attempts unchanged, a send reserved and its
  message cached. A job the allowance cannot take stays due, and the alarm is armed again at once,
  so it runs first in the next. The first job of an alarm always runs. The one-second wall deadline stays, as the
  bound on jobs that wait on I/O (record posts, R2 deletes, sends).
- **A run's start is marked durably.** Before a job runs, it counts a failed attempt, its due time moves out by its
  failure backoff and `meta` names it as running, made durable with `storage.sync()`. A run that settles undoes the
  mark; one the isolate ends under leaves it, so that job backs off like a failure while the others run, and the
  next alarm reports it as the job's failed run (`jobInterrupted`). Without it, a job whose run always resets the
  isolate stayed due and ran first in every alarm, and nothing after it ever ran.
- **A pull-import slice parses within one allowance.** Superseded for where it runs by
  [ADR 0051](0051-the-pull-import-runs-in-a-queue-consumer.md) (2026-10-29): the slice runs in the import queue's
  consumer, not in the alarm, and keeps this allowance. The import job takes its alarm whole, and its slice runs
  after it with an allowance of its own. A body takes its message's parse bound before it is parsed and gives back
  what it did not use; a group stops at the first body the allowance cannot take, and the next slice fetches it
  again. A message that streams takes its bound before its transfer, so one near the import limit is a slice's only
  parse, and gets its bound back if it is skipped unparsed. Held messages cost no parse, so a slice describes at most
  2,000 UIDs (about 16 us each looked up and committed as held). The due jobs no longer run between groups. The
  wall bounds stay for a server that is slow, not for CPU.
- **A backup run reads at most 16 MiB and 30,000 rows**, one part, and its frames are compressed by the runtime's
  `CompressionStream` instead of fflate in JavaScript: the same gzip members, read by the same restore.
- **A move's copy lands at most 2,000 rows and 8 MiB of row values an alarm**, in as many pages as that takes, each
  asked for what the ones before left; `fts_docs` bytes count four times, as indexing text is the dearest part (about
  110 ms a MiB of random words, ADR 0047). The source reads its rows' sizes first, as a backup does, with
  `octet_length`, which does not load the values (`length(CAST(... AS BLOB))` did, overflow pages included), and then
  only the rows that fit: rows of some 768 KiB of text are never read thousands at a time to keep a few. Among 2,000
  such rows a source's first page took 284 ms with the cast and 13 ms with `octet_length` (local workerd,
  2026-10-29). A restore replays four groups of its dump an alarm
  (each about one 512 KiB frame, inflated by the runtime's `DecompressionStream`) and scans one listing page. Each
  slice arms the next alarm at once, as before.
- **A restore's finish runs in pages.** Its repair, the live facts, the stale full-text list and the invariant check
  are steps, each run once or over windows of keys: about 10,000 Emails, Threads' Emails (2,500 for the work over own
  `$seen`, of which each Email may have one row a viewer id), blobs, 250 cards, or one viewer id. A window ends at
  the key that many rows on (`LIMIT 1 OFFSET`), the first window starting below every key (-2^53, which also sorts
  before any text), so the windows cover every key, rows that name a missing Email or a corrupt id at or below zero
  included, and a rule that spans rows checks them in one window: an Email's Memberships, Keywords and documents
  share its id, a Thread's pairs its Thread, and a blob's references are counted whole. Each page commits with the
  finish's position and the violations found so far, so a reset rolls back one page, which the next alarm runs again.
  An alarm runs pages until they have read 500,000 rows (the store's own count) or 16 pages, the first always; the
  page that applies the live facts starts an alarm, which reads them first. After the last page any violation fails
  the restore with their count and the first. The restored object serves nothing until then: it is the move's
  target, and serves once the scan is done and the move commits. `verifyInvariants` stays whole for the guard and
  the tests; `repairDump`, `repairSeen` and `finishBuild` stay whole for the tests alone, and the benches run the
  windows the finish runs.
- **A deploy mid-finish does not resume in another list of steps.** Each step has a name, and the position is saved
  with the names of the steps it counts in. When they differ the finish starts again from its first step: the repair
  converges to the same store run again. Once the live facts were applied, which raise the Epoch and the change
  counter and so apply once, it starts from the step after them instead; those steps list stale full-text rows and
  check, both safe to repeat. The violations are counted again from there. A step whose keys or work change takes a
  new name.

## Consequences

- Measured in local workerd at 250k Emails (2026-10-29): the dearest pull-import slice of each shape took 186 ms (1,000
  messages of 2 KiB, 7 slices), 145 ms (random words of 32 KiB), 149 ms (256 KiB), 238 ms (HTML of 2 MiB), 86 ms
  (attachments of 5 MiB, one a slice); 1,000 held messages 16 ms in one slice. A backup run took 250 to 290 ms. With
  every periodic job due, the first alarm ran the ten others in 8 ms and left the backup, which then ran alone, an
  alarm a run, at most 276 ms. The
  dearest alarm of a move's copy took 248 ms with the counted budget (pages of 5,000 rows took up to 552 ms; 392 and
  603 ms seen earlier were the gaps between status reads, which lumped alarms together), a restore's replay and scan
  326 ms, each alarm timed around the object's own `alarm` and with the source's export of the page, which runs in the same process locally. These include
  local R2 writes; production CPUs were not measured.
- A message of about 24 MiB is a pull-import slice alone, as it is a request alone (ADR 0047): 0.94 to 1.13 s in
  local workerd including three local R2 transfers of the message (its temporary Upload, the read back and its
  content's put), which ADR 0047 measured at about 300 ms each. Its CPU was not measured apart; it may pass the target.
- An Import runs as more, shorter slices, each logging in to the provider again: about 150 small messages, 35 of
  32 KiB of text or one large attachment a slice, about a second apart. A provider that limits logins may slow or
  refuse it; the slice backs off and retries as for any login failure. Keeping the IMAP session open across alarms
  would avoid the logins and was left out: whether a socket opened in one alarm can be used in the next was not
  checked.
- A message of 44 KiB or more takes about 20 MiB of the allowance until parsed, so a slice parses such messages one
  or two at a time rather than six at once: slower Imports of mid-size mail, not more work.
- An alarm runs fewer jobs: three full-text purges, or about fourteen sends of small messages, where wall time
  allowed up to sixteen jobs of any kind; a backup run delays the others by one alarm.
- A backup is larger: each part holds less than its 5 MiB compressed and is padded to it, 178 MB at 250k Emails where
  it was 131 MB, in 35 runs instead of 26 (R2 needs every part but the last of one size). Accepted for now. A later
  option keeps the sealed frames of an unfinished part across runs, in the job's state or a scratch object, and
  uploads the part once it is full, so a run's read budget no longer decides the part's padding. The Directory's
  backup compresses natively too.
- A move or restore takes more alarms, each a round trip to the source for a move's copy: at 250k Emails, 327 pages
  in one or two alarms became 524 alarms (829 pages), and a restore's 1,961 groups 493 alarms. Locally a move's copy
  took 36 s where it took 33 s, a restore's build 68 s where it took 33 s; across regions each page waits for its
  round trip, so writes wait some minutes at that size (docs/ops/account-move.md).
- A restore's scan with `--recover-newer` parses and stores the messages it puts back within one allowance a call,
  the first always; past it, the next call lists the page again after the last object it counted.
- A restore's finish took 4.1 s at 250k in one transaction (repair 1.7 to 2.1 s, invariant check 2.0 s). In pages it
  ran 65 alarms of at most 157 ms, 3.6 s in all (local workerd, 2026-10-29, `account-move.bench.ts`). With four Users'
  own `$seen` of every Email its pages took 8.3 s, at most 155 ms to an alarm's budget, run in process. A whole step
  reads its tables whole: at 250k the Account-wide checks took up to 109 ms, one viewer id's counter check 52 ms.
- The paged check is the guard's check without the sort keys, as before, with two rules restated: a Mailbox's
  counters are checked against its Thread counts, and a viewer id's against its adjustments, both of which are
  checked against a recount a window of Threads at a time, so the counters are as checked as before. The full-text
  check counts each window's rows apart.
- The Directory's backup slice is bounded by [ADR 0053](0053-the-directory-backup-slices-by-rows.md), its replay and
  switch by [ADR 0054](0054-a-directory-replay-and-switch-run-in-steps.md).
