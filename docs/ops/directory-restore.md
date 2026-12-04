# Directory restore rehearsal

Replays a nightly Directory dump into a throwaway Directory object, checks it and deletes it. The live Directory, its
Users and the objects serving Accounts are never touched or repointed. Making a replayed object live is a
[switch](directory-switch.md), which replays a snapshot taken under a freeze rather than a day's dump. Cubby has no
point-in-time recovery for the Directory.

A replayed object is not live: it runs no job, never arms its alarm, and refuses every call but the replay's own with
503 `directoryNotLive`.

Uses the environment's CLI profile and Cloudflare variables ([test-deployment.md](test-deployment.md), "The session").

1. Find the latest dump. The nightly backup writes `directory/backup/<YYYY-MM-DD>.jsonl.gz` at the first cron tick of
   each UTC day unless nothing changed since the last, so the latest may be days old. A day without one answers 404
   `backupNotFound`: start at today's UTC date and step back a day at a time.
2. Replay it into a new name. The object is created with `DIRECTORY_LOCATION_HINT`:

   ```sh
   DATE=$(date -u +%F)  # or the day step 1 found
   cubby() { bun run packages/cli/src/index.ts --profile <env> "$@"; }
   cubby directory restore --from "$DATE" --into "directory-rehearsal-$DATE"; echo "exit $?"
   ```

   It sends the replay a step a request (ADR 0054) and prints each step's phase (`rows`, `held`, `digest`) and frame
   on stderr until the last step answers. If it is interrupted, or a step fails with 422 `replayFailed` (`r2Stalled`,
   say), run the same command again: it goes on from the last step. A reason that is in the dump fails again at the
   same step: `dumpSchema:…` means a deploy migrated the Directory after that dump (the replay does not migrate), so
   delete the object (step 5) and take a newer one. The CLI retries a stalled R2 read, a 5xx or a network error itself,
   up to five times in a row. 409 `targetNotEmpty`: the name holds data or another dump's replay; delete it (step 5)
   or pick another name. 409 `replaySchema`: the replay was started before a deploy that migrated the Directory;
   delete it (step 5) and replay again. The same command after the replay is done answers it again. A delete while
   a step runs is refused with 409 `replayRunning`. Both commands refuse the live name (409 `liveDirectory`); read it
   from `cubby directory status`.
3. Compare. Exit 0 only when `matches` is `true` (`digest` equals `dumpDigest`); exit 6 (`digestMismatch`) prints the
   answer. `rows` counts rows per table. `report` lists what the live Directory changed since the dump:
   `generationsAhead` names Accounts moved or restored since, and the `added` and `removed` ids are what a restore
   from this dump would lose or bring back.
4. Check the colo of `objectId`: in Workers Logs, spans grouped by `cloudflare.colo` for `cloudflare.durable_object.id`
   = `objectId` (`cf o11y telemetry query`; the API token needs Workers Observability Read), or in GraphQL Analytics.
   Expect a colo in the region of `DIRECTORY_LOCATION_HINT`.
5. Delete it:

   ```sh
   cubby directory restore --into "directory-rehearsal-$DATE" --cancel
   ```

   It answers `{ "deleted": true }`. `cubby audit list` holds `directory/restore` and `directory/restore/delete` for the
   name, and doctor is as healthy as before.

Known limits:

- A target replayed into by a build before ADR 0054 is refused (`targetNotEmpty`); delete it and replay again.
- A dump started by a build before ADR 0053's deploy, of more than 15,000 rows or one part, answers
  `matches: false` though its rows are whole: its frames were cut by the earlier slice bound. So does a nightly
  backup that was in progress across that deploy. No dump can be checked by its digest until the first nightly
  backup started after the deploy is written, about a day later; rehearse that one.
- Do not rehearse while a deploy rolls out: the replay and its digest may run on different builds and answer
  `matches: false`. Nothing live is touched; delete the object and replay again once the deploy has rolled out.
- `sqlite_sequence` (the AUTOINCREMENT marks of `audit` and `do_outbox`) is neither dumped nor digested, so a
  replay's marks can sit below the live ones without `matches` showing it. A switch raises them.

## History

- 2026-10-20, staging, version d1c21780: the day's dump replayed with `matches: true` (12,201 rows in 13 tables, 11,917
  audit), an empty report, and a clean delete; the live Directory's alarm ran as before.
- 2026-12-01, staging, version 2524c872: the day's dump replayed with `matches: true` (3,276 rows in 13 tables), an
  empty report, and a clean delete.
