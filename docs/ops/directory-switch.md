# Directory switch

Moves the live Directory to a new object with no lost write, for a new region or after a restore. The live Directory is
the object `DIRECTORY_NAME` names (`directory` when unset); see [ADR 0002](../adr/0002-single-directory-durable-object.md).

## What the freeze does

From step 2 to step 5 writes are refused with a retryable 503 and `Retry-After: 2`: admin writes, Access sign-in,
logout, WebSocket tickets, Share tokens, outbound records, send reservations, suspension and usage reports, and an
Account's first use. Reads, app-password sign-in, JMAP reads and mail to used Accounts keep working; mail to an
Account's first use waits in the delivery retry queue. An Account's Directory-writing jobs back off and retry; a JMAP
`EmailSubmission/set` fails its reservation with `serverFail` and the client sends again.

A usage report or a single Share token put or delete that the freeze refuses is queued as an Account job, which backs
off and retries like the others.

A provider send event whose outbound record is held back is given up after an hour, so stay well under an hour.
Most of the window is the deploy in step 4, whose typecheck and tests run first: run them on the branch beforehand
and keep it unchanged.

Step 2 runs a step a request (ADR 0054): the snapshot, the target's replay and the live tables' digest. At 233,000
Directory rows that is some 120 requests, each about a quarter second of the Directory's work and its round trip.

Do not start step 2 while a deploy is still rolling out: the live Directory and the target may run different builds,
whose dumps are framed differently (ADR 0053), and the switch answers `switchRefused`. Nothing is switched; recover as
for any failure after the freeze.

## Rules

- Never run the forward switch (step 2) again once step 4's deploy has started.
- Never start a rollback (step 7) while `--activate` (step 5) runs; only after it has exited.
- After a rollback deploy, wait 5 minutes before deleting the target.
- `DIRECTORY_NAME` must always name the object that is live. A deploy that names any other object (an old switch's
  former object, or `directory` by leaving the variable out) serves a frozen or stale Directory.

## Steps

Uses the environment's CLI profile and Cloudflare variables ([test-deployment.md](test-deployment.md), "The
session"). `L` is the current live name, `T` a new name (lowercase letters, digits and dashes; never used before).

```sh
cubby() { bun run packages/cli/src/index.ts --profile <env> "$@"; }
T=directory-<region>-<date>
```

1. Preflight. `cubby directory status` answers `live: true`, `frozen: false`, `awaitingActivation: false`. Note its
   `name` as `L` and its `objectId`. `L` must equal `DIRECTORY_NAME` in the environment's overlay,
   `packages/worker/environments/<env>.jsonc` (or the variable is absent and `L` is `directory`). The deployed build is the one in the tree, and
   doctor is healthy (`bun run packages/cli/src/index.ts doctor --env <env> --profile <env>`). No `account move` or
   `account restore` is under way (the freeze refuses with 409 `moveInProgress`). Make no admin write, doctor run or
   deploy until step 2 has answered: a Domain check or a version record landing during the switch changes the live
   tables and makes it refuse.
2. Freeze and switch:

   ```sh
   cubby directory switch --into "$T"; echo "exit $?"
   ```

   Exit 0. `digest`, `dumpDigest` and `liveDigest` are equal, every list in `report` is empty, `sequences` names the
   `audit` and `do_outbox` marks carried to the target, `from` is the snapshot's key
   (`directory/snapshot/<stamp>.jsonl.gz`) and `objectId` the new object's id: note it. stderr prints the
   `DIRECTORY_NAME` change. `cubby directory status` now answers `frozen: true`.

   stderr prints each step's phase (`snapshot`, `replay rows`, `replay held`, `replay digest`, `liveDigest`) and
   frame. If the command is interrupted, or a step fails (422 `replayFailed` with `r2Stalled`, say), run the same
   command again: the serving Directory is frozen by this switch (`cubby directory status` answers `switching: "<T>"`),
   so it skips the freeze and goes on from the last step. A run after the last step answers it again.

   The CLI stops before freezing (exit 6, `switchRefused`) when `T` is the live name or the serving Directory awaits
   activation, or is frozen by a switch into another name. It stops too when the Directory is frozen with no switch
   under way (`switching: null`), which is also what an interrupted run leaves when its freeze landed and its first
   switch step did not: if that run was yours, `cubby directory switch --into "$T" --rollback` and switch again; if another operator's switch
   froze it, leave it. Exit 6
   `switchRefused` from the server means the Directory changed under the freeze or the replay differs; the answer
   carries the digests and the report, and a rerun answers the same. On it, or another failure a rerun
   does not clear, the live Directory stays frozen: unfreeze it and delete the target, with no deploy (nothing names
   `T` yet), read the report, then switch again into a new name:

   ```sh
   cubby directory switch --into "$T" --rollback; cubby directory restore --into "$T" --cancel
   ```

   The rollback drops the switch under way, so a later switch into `T` starts again from its snapshot. It waits for a
   step still running to answer (409 `switchRunning`, which the CLI retries).
3. In `packages/worker/environments/<env>.jsonc`, set `DIRECTORY_NAME` in `vars` to `T`, replacing `L` (add
   the key if it was absent), and update the comment beside it.
4. Deploy from `packages/cli` with `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` exported, and note the version:

   ```sh
   bun run deploy --env <env>; echo "exit $?"
   ```

   The frozen target takes the version record, `deployment.version` and doctor's checks. For a few minutes old isolates
   still name `L`, which now answers every call with 503 `directoryNotLive`: clients retry, inbound mail through them
   gets `421 4.3.0` and the sender retries, and no write lands there. A deploy that exits 8 only because doctor met
   such a 503 is fine; run doctor again after the wait. Wait until the target answers five reads in a row:

   ```sh
   n=0; for i in $(seq 60); do
     cubby directory status --json | jq -e --arg t "$T" '.name == $t and .live and .awaitingActivation' >/dev/null \
       && n=$((n + 1)) || n=0
     [ "$n" -ge 5 ] && break; sleep 5
   done; echo "consecutive $n"
   ```

   Expect `consecutive 5` and the `objectId` from step 2.
5. Activate:

   ```sh
   cubby directory switch --into "$T" --activate; echo "exit $?"
   ```

   It repeats every 5 s for up to 5 minutes until the request reaches `T`, then answers `activated: true`, `pushed`
   (every Account was pushed its settings) and `pending: 0`. Writes are taken from here.
6. Check: `cubby directory status` answers `frozen: false`, `awaitingActivation: false`; `cubby settings get --json | jq
   '."deployment.version"'` is step 4's version; an app password created and deleted for a test User lands;
   `cubby audit list --action directory/switch` and `--action directory/activate` hold the switch; doctor is healthy;
   mail to a test User arrives; the new object's spans run in the expected region and its alarm runs after the next
   cron tick. Copy the overlay's change to wherever you keep it durably now.
7. Rollback, only before step 5: set `DIRECTORY_NAME` back to `L` (explicitly, even when `L` is `directory`), deploy
   as in step 4, then

   ```sh
   cubby directory switch --into "$T" --rollback; echo "exit $?"
   ```

   It repeats until the request reaches `L`, then answers `name: "<L>"`, `live: true`, `frozen: false`: `L` held
   everything, takes writes again and has its alarm armed. Wait 5 minutes, then
   `cubby directory restore --into "$T" --cancel`. Once step 5 has run the rollback is refused (exit 6,
   `switchActivated`): going back is another switch, from `T` into a new name.

## After a switch

The former object `L` keeps its data and its freeze, runs no job and answers nothing; nothing deletes it, and
`directory restore --cancel` refuses it (`notReplay`). The snapshot stays in R2 and replays with
`cubby directory restore --from <its key> --into <name>`. `sqlite_sequence` is not in a dump; the switch raises the
target's AUTOINCREMENT marks to the live ones, which a plain restore does not.

## History

- 2026-10-20, staging, version 02212a1f to 697f5903: `directory` (NRT, object `53b29b0b…`) to
  `directory-weur-2026-10-20` (LIS, object `ab66484a…`). Writes were refused for 2 min 39 s; 12,128 rows in 22 frames
  (11,935 audit) matched; activation pushed 4 Accounts.
