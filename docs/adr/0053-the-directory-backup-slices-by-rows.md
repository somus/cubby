# The Directory's backup slice reads a counted number of rows

Status: Accepted, amended by ADR 0054 (decided 2026-11-03)

Decided 2026-11-03, from item 18 of the CPU audit of 2026-10-27.

Amended by [ADR 0054](0054-a-directory-replay-and-switch-run-in-steps.md): the replay and the switch run in steps.

## Context

About 1 s of JavaScript CPU in one request to a Durable Object replaces its isolate. An alarm that does so is retried
at most six times (ADR 0043, 0050). The target is about 330 ms an alarm.

The Directory's nightly backup ran one slice an alarm with the CBY1 writer's defaults: four 5 MiB parts, 20 MiB and
50,000 rows of plaintext. It runs in the same alarm as the prune, the Domain reconcile, the erasures, the object
sweep, the moves and, after them, an outbox drain of 50 rows.

The Directory has no cap on its Users. The bench (local workerd, 2026-11-03,
`packages/worker/test/workerd/directory-replay.bench.ts`) measured a Directory of 233,000 rows, a 21 MB dump:

- 10,000 Users;
- 11,000 Accounts;
- 22,000 Addresses;
- 10,000 Grants and app passwords;
- 20,000 sessions;
- 50,000 outbound records;
- 100,000 audit rows.

At that size:

- a slice with the defaults took 314 to 575 ms;
- an alarm with every job due and 50 settings pushes in the outbox took 408 to 459 ms.

A Directory row is some 300 bytes, so its slice costs more per byte than an Account's.

## Decision

A Directory dump slice uploads one part and reads at most 15,000 rows and 8 MiB of plaintext
(`DIRECTORY_BACKUP_SLICE`, `packages/worker/src/directory/backup.ts`).

The bound applies wherever a Directory dump is made:

- the nightly backup;
- a switch's snapshot;
- a replay's digest.

The reason is that a slice ends its frame and the digest is chained over frames: a dump and its replay must be framed
alike to give the same digest.

## Consequences

- At the bench size, over three runs:
  - a slice took 111 to 295 ms;
  - the dearest alarm with every job due took 279 to 305 ms. It is the first alarm, which also starts the upload,
    prunes and drains the outbox;
  - the other alarms took 58 to 233 ms.

  The backup takes 16 alarms where it took 5.
- A dump is larger: each part holds about 1.3 MB compressed and is padded to 5 MiB, as ADR 0050 accepted for Accounts.
  At the bench size the dump is 79 MB where it was 21 MB. Kept 90 days (`cubby-directory-backup-retention`), a
  Directory that changes daily holds about 7 GB of nightly dumps where it held 1.9 GB. A Directory of at most 15,000
  rows and one part, as staging is, dumps as before.
- A dump of more than 15,000 rows or one part, started by a build before this one's deploy, is framed differently from
  a replay of it now. So its restore rehearsal answers `matches: false` though its rows are whole. So does a nightly
  backup in progress across the deploy, whose slices mix both framings.

  No such dump can be checked by its digest; the first nightly backup started after the deploy can, about a day later.
  For a Directory larger than one slice, that backup is written whatever changed, since its digest differs from the
  last one. A smaller Directory frames as before, and its last dump stays checkable.
- While a deploy rolls out, a switch or a rehearsal can meet two builds, one framing per side: the switch refuses
  (`switchRefused`) or the rehearsal answers `matches: false`. Nothing is written live either way; run them once the
  deploy has rolled out.
- Not covered: a restore's replay and a switch ran whole in one request. At the bench size the replay with its digest
  took 4.6 to 5.5 s in the target. The switch's snapshot and live digest took 3.2 to 4.5 s in the live Directory. So
  a Directory past about 40,000 rows could not be replayed or switched.
  [ADR 0054](0054-a-directory-replay-and-switch-run-in-steps.md) runs them in steps.
