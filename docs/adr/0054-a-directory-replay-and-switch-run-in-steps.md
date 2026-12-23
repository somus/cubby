# A Directory replay and switch run a counted step a request

Status: Accepted (decided 2026-11-03)

Decided 2026-11-03 by the owner, from item 18 of the CPU audit of 2026-10-27, after ADR 0053.

## Context

A restore's replay ran in one request to its target:

1. every frame of the dump read and inserted;
2. the rows of the held tables, after the last frame;
3. then a whole dump of the replayed tables for the digest.

A switch ran in one request to the live Directory: the snapshot written whole, the replay asked for, a whole digest of
the live tables.

About 1 s of CPU in one request replaces the isolate (ADR 0043). At 233,000 rows (ADR 0053's bench) the replay took
4.6 to 5.5 s and the switch's own work 3.2 to 4.5 s. So a Directory past about 40,000 rows could not be restored or
switched.

The options were:

- steps the CLI drives, one a request;
- steps the objects' alarms drive while the CLI polls. Alarms would break the rule that a frozen or replay-only
  Directory arms none;
- a documented size limit. A size limit leaves large Directories without a restore.

## Decision

### The routes are steps

`POST /admin/directory/restore` and `POST /admin/directory/switch` each run one step. Until the step that finishes, a
step answers 202 with `pending: true`, the phase and its progress. The step that finishes answers what the single
request answered.

The CLI repeats the request until then, printing the progress, so a run cut short goes on from the last step when run
again. A request that meets a step still running elsewhere answers 409 `replayRunning` or `switchRunning`, and the CLI
asks again a second later.

After a transient failure (a 5xx, a network error, `replayFailed` with `r2Stalled`), the CLI also sends the step
again. It does so up to five times in a row, 2 to 32 s apart. It stops with `noProgress` when five pending answers in
a row report the same progress.

### The target's replay keeps its position in the replay mark

The mark (`ReplayState` in `restore.replay`) holds the pass, the reader's position, the rows counted, the chain of the
dump's digest, and the digest dump's state.

A step reads frames until 6,000 rows or 2 MiB of plaintext. It commits each frame's rows with the new position in one
transaction, at frames that close every row split across frames. So a failed or interrupted step leaves the replay
where the last commit left it. A failed step answers 422 `replayFailed` and is run again by the rerun.

The held tables' rows are inserted by a second pass over the dump instead of being held in memory. The digest of the
replayed tables is a Directory backup slice a step (ADR 0053).

### What a rerun continues

- A target counts as the same replay when its mark names a replay that:
  - has the same `from` (a day or a snapshot key);
  - started at this build's Directory and Worker schema versions, which the replay's state records.
- An empty object starts one.
- A replay of the same `from` started at other versions is refused with 409 `replaySchema`. So a run that spans a
  deploy that migrates never mixes the rows of two schemas: delete the target and replay again.
- Any other object that holds data or a mark is refused with 409 `targetNotEmpty`: another dump's replay or a former
  live Directory.
- A done replay answers its figures again.

The restore is audited at least once and at most once a replay. The live Directory writes the row, naming the replay
by its mark's start, unless it holds one for that replay already. So a rerun after a lost answer still audits it.

### The switch keeps its position in the live Directory

The position is in `directory.switch` (synchronous KV, outside the dumped tables). The switch runs in this order:

1. the snapshot, a backup slice a step;
2. the target's replay, a step a request;
3. the live tables' digest, a slice a step;
4. the check and the target's post-steps.

What holds across the steps:

- The freeze holds the live tables as the snapshot read them across all of these steps, and the live digest still
  checks it.
- `prepareSwitch` runs once: the target records that it ran, so a rerun of the last step does not audit it twice.
- The answer is kept, and a rerun after it answers it again.
- A check that finds the target replaying anew (it was deleted after a refusal) moves the switch back to the replay.
- A switch into another name drops the one under way, aborting its snapshot's upload.
- The rollback drops it too, and waits for no switch step to run (409 `switchRunning` otherwise, which the CLI waits
  out). So no step writes its state back after it.
- `GET /admin/directory` names the target of the switch under way (`switching`), and the CLI resumes it instead of
  refusing the freeze as another switch's.

### The target stays replay-only

The target stays replay-only from the first step to activation, as before: nothing reads a half-replayed object.

## Consequences

- At 233,000 rows (local workerd, 2026-11-03, `directory-replay.bench.ts`):
  - a replay step took 48 to 260 ms through the target's RPC. The steps were 35 of the first pass, 36 of the second,
    16 of the digest, then the answer with its facts (108 to 110 ms);
  - a switch's snapshot slice took 117 to 318 ms;
  - its live digest slice took 47 to 167 ms;
  - the check's report took 63 to 78 ms.

  A switch is some 120 requests, a restore some 90.
- A switch and a restore take more round trips; across regions each waits for its own, so the freeze lasts longer at
  scale. Not measured on Cloudflare.
- A failed replay no longer needs its target deleted: a rerun goes on. A failure that is in the dump (`dumpSchema`,
  `dumpIncomplete`, `backupUnreadable`, a dangling key) fails again at the same step, and is fixed by deleting the
  target and replaying another dump.
- A target a build before 2026-11-03 marked holds no position and is not read: delete it and replay again.
