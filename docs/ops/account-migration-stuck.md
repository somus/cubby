# `accountMigrationStuck`: an Account cannot finish its migration

## What it means

An Account migrates its store when it first wakes after a deploy that added a migration, before it serves anything.
Each wake with a migration pending counts itself in `meta.migration_wakes` before it starts. The alert fires when a
wake finds two or more earlier wakes that did not finish: the migration resets the isolate every time (about 1 s of
CPU in one request, ADR 0052) or throws. Each migration runs in its own transaction, so the store stays at the last
version it finished, and until it reaches the latest one every call into the Account fails with 503.

## Find it

In the Worker's logs (Workers Logs, or `bunx wrangler tail --format json`), the lines with
`"outcome":"accountMigrationRetried"` name the `accountId`, the `wakes`, the store's `schemaVersion` and
`targetVersion`, and the Worker's own `doSchemaVersion` and `targetDoSchemaVersion` (`ACCOUNT_MIGRATIONS` in
`packages/worker/src/account/persistence.ts`): the pair whose version is short of its target is the one stuck.
A line with `"outcome":"accountMigrationFailed"` and an `error` means the migration throws; without one, the runtime
ended it.

## What to do

A rollback to the Worker before the migration is refused (`packages/cli/README.md`, "Deploy and rollback"): other
Accounts may have migrated already. The fix is a release whose migration fits a wake: the migration after
the stuck version becomes a change of the schema alone, leaving the rewrite of rows to a job (ADR 0052). Accounts
that finished it are past it and run neither version. Deploy it; the Account's next wake migrates and the alert
clears within the hour. A thrown migration is a defect to fix the same way.
