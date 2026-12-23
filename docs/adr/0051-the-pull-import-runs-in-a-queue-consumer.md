# The IMAP pull import runs in a queue consumer, its Account asked step by step

Status: Accepted (decided 2026-10-29)

Decided 2026-10-29 by the owner, after the review of ADR 0050's import slices.

## Context

ADR 0050 bounded a pull-import slice to one parse allowance an alarm. So an Import became many short alarm slices, each
a login to the provider about a second apart.

The Account's alarm still held the IMAP session: a slow server could hold it for up to the slice's 8 minutes of wall
time. Every parse, R2 write and commit ran in the Account's invocation.

The Account's own work for an Import is small (its rows, its counts, its full-text rows); the fetch, the R2 writes and
the parse need not run there. A Worker invocation of a queue consumer has its own CPU limit (`limits.cpu_ms` 300,000)
and 15 minutes of wall time, and holds a socket for its whole run.

## Decision

### A consumer runs the Import

The Account's `import` job enqueues a message on the import queue (`cubby-<env>-import`). The message names the
Account, its object generation, the Import and its import limit. The job keeps its due time as a lease (`SLICE_LEASE`,
16 minutes).

The Worker's consumer runs one turn a message:

1. one IMAP login;
2. slices on it, each with its own parse allowance (ADR 0050), until the Import ends or stops or 8 minutes passed
   (`SLICE_BUDGET`; a slice is cut short at 11, `SLICE_ABORT`);
3. a logout.

The consumer writes the bodies to R2 itself, content-addressed and always (whether an Email holds one is the Account's
to say), and parses them.

### The Account is asked step by step

Every read and write of the Import is a step. Each step is its own RPC (`importStep`), and so its own Account request
and operation. A step runs what the alarm's slice ran in the Account before.

The steps (`ImportAccount`): begin, credential, plan, folder progress, held messages, commit of a group, an Upload's
row, room and pause, cleanup rows, complete, fail, finish, release.

A commit holds at most one slice's allowance of messages, so the Account's share of the work, storing and indexing
them, stays within one allowance. Errors the slice acts on (a group refused, a fatal failure) come back as answers, as
an RPC keeps only an error's message.

### A lease, not a lock

The first `begin` of a turn takes a lease (`meta.do_import_lease`, 12 minutes, `IMPORT_LEASE_MS`) that every step
renews.

- A `begin` while another runner's lease is live answers `leased`, and that turn does nothing.
- Any other step whose lease another runner took over is refused (`ImportLeaseLostError`), so that runner commits
  nothing more and stops.
- A lease that expired with nobody taking it over is still its runner's.
- `retain`, the cleanup rows for objects a group wrote and did not commit, needs no lease: it is idempotent and owed
  whoever runs.
- A commit drops any message at or below the folder's committed UID.
- `release` ends the turn: the lease goes, and the job is due when the last slice said (a second for more, a backoff
  after a failure).

### Bodies the blob delete job removed

A body is written seconds or minutes before its commit. When its hash had a refcount-0 row then due, the blob delete
job could delete the object in between and leave an Email without bytes.

As inbound delivery does (ADR 0039), the commit names every object the group wrote that the job removed in the past
day. The runner keeps the group's bodies until then, and writes those objects again; an Email now holds them.

A streamed message's content comes from a temporary Upload the commit ends, so it is not written again
(`importRewriteSkipped` is logged).

### The credential stays sealed in the Account

The consumer reads the sealed password with a step at each login and opens it with `BACKUP_KEY`, as the Account did.
The password is never logged.

### Failures

- A turn killed with its invocation (no finish, no release) leaves the slice's running mark and its lease. The next
  `begin` counts the mark as before (three in a row fail the Import as `noProgress`). The lease passes after 12
  minutes.
- The queue redelivers an unacknowledged message after 900 s, past the lease, up to three times. Past that, or when a
  message is lost, the job's lease (16 minutes) enqueues the Import again.
- A turn that threw (a step refused, the Account out of reach) has the job run again after 60 s, not at once.
- At most four turns run at once (`max_concurrency`).
- A held or moving Account refuses the steps; the turn stops, and the job, which moves with the Account, enqueues it
  again.
- A held Account refuses `retain` too, so a group that failed while it was held leaves its objects without cleanup
  rows. The weekly blob reconcile reports them as orphans, and nothing deletes them.

## Consequences

- The Account's alarm no longer holds an IMAP session or parses: an Import costs its alarm one enqueue, and each
  step a short request. One login a turn of up to 8 minutes instead of one a slice.
- Each step is an RPC from wherever the consumer runs to the Account: a turn makes a few RPCs a group; a far consumer
  slows an Import, not the Account.
- Every message body is written to R2, including content an Email already holds (the object is the same bytes);
  the commit gives each written object its cleanup row as before.
- A move's hold no longer waits for a running slice (`holding`): the steps are refused while the Account is held,
  and the Import resumes on the new object.
- Deploy skew: when the new code deploys, an Account whose alarm runs a slice of the former code loses that slice with
  its isolate. The slice's mark is counted once, and the job's lease enqueues the Import on the new code.
- Rolling back to a Worker without the consumer leaves messages on the queue no consumer reads and the job's
  lease running the former alarm slice again; nothing is lost.
- The new queue must exist before the deploy that binds it: `cubby setup infra --apply` creates it.
- Memory: a turn holds one group's bodies and records, or one streamed message's chunk. On host Node (2026-10-29,
  `packages/worker/test/account/import/stream.perf.test.ts`), the heap grew by:
  - 7.8 MiB at its peak for a group of 27 bodies of 300 KiB;
  - 9.3 MiB for a streamed message of 30 MiB;
  - 10.1 MiB for an HTML-heavy one at the limit.

  So four turns at once stay well within an isolate's 128 MB. workerd's heap was not measured.
- Not verified:
  - the consumer's CPU and memory in workerd at design scale (the bench runs the steps in the Account, not over RPC);
  - the Dovecot conformance run (`bun run test:import-dovecot`), which needs a local Dovecot.
