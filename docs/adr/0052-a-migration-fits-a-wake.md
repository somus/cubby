# A migration fits one wake, and a rewrite of rows is a job

Status: Accepted (decided 2026-10-29)

Decided 2026-10-29, from item 8 of the CPU audit of 2026-10-27.

## Context

An Account runs every pending store and Worker migration in its constructor, under `blockConcurrencyWhile`. It runs
them in the first request after a deploy that added them: a client's call, a delivery or an alarm.

About 1 s of JavaScript CPU in one request replaces the object's isolate (ADR 0043), and the target is at most about
330 ms per request at 250k Emails.

Each migration runs in its own transaction, so one that the runtime cuts short rolls back and runs again at the next
wake. So an Account whose migration alone needs more than about a second resets on every wake, and answers 503 until a
release changes the migration.

Measured in local workerd at 250k Emails and 25k Contact cards with photos (2026-10-29,
`packages/store/test/workerd/migrations.bench.ts`), five released migrations exceed the target:

- v5: 4.8 s (one statement per Email from JavaScript);
- v8: 3.4 s;
- v21: 1.2 s;
- v23: 0.76 s;
- v19: 0.68 s.

The others take at most 165 ms (v22, an index on every Email).

Rebuilding the contact domain keys in one transaction, as a change of the confusables or tldts data requires, takes
1.1 s at 100k Correspondents and 5.8 s at 500k. Correspondents have no limit.

## Decision

### Each store migration fits a wake

At design scale a store migration counts at most 1.2M units of work: a row read is one unit, a row written three, a
statement sixty (`packages/store/test/workerd/migration-budget.ts`).

A unit is about 0.25 us: v5, v8 and v21 take within 6% of their units' time. Index builds and v23 take less (v22
counts 1.25M units for 165 ms). So 1.2M units is about 300 ms, 10% under the target.

The migrations bench seeds one Account at design scale, migrates it a version at a time through a counting Db, and
fails past the budget. Released before the bench, v5, v8, v21, v22 and v23 are exempt.

A new migration runs the bench: `bun run bench:all`, or `bun run --cwd packages/store bench:v8 migrations` with its
result added to `packages/worker/bench-baseline.json`. The fast tests fail while the baseline lacks a migration's
result or holds one past the budget.

### The bench sees the tables it seeds

At design scale, the bench seeds:

- emails, threads, memberships, keywords and mailboxes at v7;
- seen_viewers and user_seen at v16;
- cards and card_books at v17.

Migration v8 writes changes and tombstones for every Email.

A migration that reads or rewrites another table adds a seed of it to the bench first, or its counts say nothing.

### What the counts do not see is read by hand

- Work by the byte within one row shows only in the bench's time. SQL JSON functions and text scans over large values
  are such work (v19 counts 0.13M units for 675 ms). Such a migration is a backfill.
- The migrations of one release run in the same wake, so their sum fits it too.
- Worker migrations (`ACCOUNT_MIGRATIONS` in `packages/worker/src/account/persistence.ts`) follow the same rule, but
  no bench covers them: each is reviewed for the rows it touches.

### A rewrite of rows is a backfill

Its migration changes the schema only (a column added, a table or an index made) and queues a job by a statement of
its own. That statement is `INSERT INTO jobs ... WHERE NOT EXISTS`, so a store whose marker was moved back queues the
job once.

The job rewrites one page a run, with its cursor in its payload, within the alarm's allowance (ADR 0050). It is
charged its dearest measured run in `JOB_MS_BY_KIND`. Each page runs in one transaction and is safe to repeat.

Readers accept both shapes until the job is done, or read the old one until a `meta` key the last page writes says the
new one is whole. `schema_version` keeps its meaning, the schema in place and the rollback gate's version; it never
says that rows are rewritten.

The jobs table travels with a backup and a move. So a restore of a dump taken mid-backfill continues the backfill, and
a restore of a dump from before the migration queues it again.

### The contact domain keys are such a job

When their fingerprint differs, the wake queues `contact domains`. That job rewrites the keys of 1,500 Correspondents
a run in address order, and records the fingerprint after the last page. A run takes 26 to 58 ms and is charged 60.

A run replaces each of its domains' keys in one transaction, so every domain has its whole set of keys throughout. The
keys the job has not reached yet are under the previous data.

An Account without Correspondents records the fingerprint at wake.

A change of domain normalization comes with a Worker migration that empties the keys and their fingerprint, so the job
writes them all again. The reason: rewriting by domain keeps the keys of a domain no Correspondent has.

A restore's finish drops the fingerprint before it migrates, so the job rewrites those keys too. The keys came with
the dump, under the data of the build that wrote it.

### A restore refuses a dump older than v24

The refusal is `dumpTooOld` (owner decision of 2026-10-29). The migrations before v24 that exceed the target (v5, v8,
v19, v21, v23) would run in one alarm of the restore's finish.

### A wake that cannot finish alerts

From the third wake with a migration still pending, the wake counts `accountMigrations` `stuck`, which raises
`accountMigrationStuck` (docs/ops/account-migration-stuck.md).

## Consequences

- The SQL and rewrites a released store migration applies are never changed, so the five over the target stay.
  Every deployed Account is past them, and a new Account's store is empty when they run. A restore, the one place
  they would run on data, refuses a dump from before v24, so none of them runs at design scale. A backup taken
  before v24 shipped, kept for up to 90 days, cannot be restored; point-in-time recovery is not affected.
- Worker migration v5, which made the key table, no longer fills it: the job does. It runs only on a store at Worker
  version 4, which a deployed Account has left and a restore's target reaches empty, so it fills nothing either way.
- A rewrite through a job takes a while to complete: the contact keys of 100k Correspondents take 67 runs, one an
  alarm.
- The rollback gate allows a rollback to a Worker without the `contact domains` job, as no schema version changes.
  Such a rollback leaves a queued job that Worker cannot run: it fails with its backoff until a roll-forward runs it.
  That Worker's own wake rebuilds the keys whenever their fingerprint differs from its data.
- The migrations bench takes about 16 s and stays outside `bun run test`; the fast tests check its recorded results.
- `migration_wakes` counts wakes, not versions: a release of several migrations whose wakes each finish one more
  still alerts at the third.
