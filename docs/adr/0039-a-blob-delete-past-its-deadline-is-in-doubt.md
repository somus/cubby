# A blob delete past its deadline is in doubt: its hash is checked later and restored from the replica

Status: Accepted (decided 2026-10-26)

Decided 2026-10-26, after the 2026-10-25 staging R2 stall, with the R2 call deadlines (`R2_CALL_TIMEOUT_MS`,
`packages/worker/src/r2-deadline.ts`). Amends [ADR 0003](0003-per-account-blob-prefix-and-refcount.md) on
when a deleted object may still disappear.

## Context

The blob delete job deleted a message object while the Account's operation queue held every reference change, so no
Email could take the hash between the check and the delete. Once an R2 call has a deadline, that no longer holds. A
delete the Account stopped waiting for may still be applied by R2 later. By then a delivery, an SMTP submit or an
import of the same bytes may have taken the hash again and put the object back. That Email would then have no bytes.

On 2026-10-25 R2 calls stalled for up to about 100 minutes without answering. A restarted instance does not stop a
request the old one sent, so nothing kept in memory can rule it out.

## Decision

- A delete that fails or times out leaves the rows (as before) and is **in doubt**. In the same run, in SQLite, the
  hash's `do_deleted_blobs` mark is renewed to now and a `blob verify` job for the hash is armed (re-armed if one
  exists).
- The renewed mark makes every revival within the day do one of two things:
  - put the bytes again (`repairBlob` for a delivery or a submit);
  - refuse to count a prepared put (`revivedDeleted` for an import).
- `blob verify` checks at 15 minutes and at 2 hours, past the longest stall seen. When an Email or a job needs the
  hash and R2 has no object, it puts the replica's copy back (`blobVerify` `restored`). With no copy it raises the
  alert `blobBytesMissing` (`blobVerify` `missing`); [its runbook](../ops/blob-bytes-missing.md).

## Consequences

- No Email loses its bytes to a late delete that R2 applies within 2 hours of the timeout, when the replica holds the
  object. Since [ADR 0041](0041-the-replica-is-written-by-the-blob-delete.md) the job copies the object to the replica
  before it sends the primary delete, and the replica's copy expires after 7 days.
- Without a replica bound, the loss is detected and alerted, not repaired: the bytes existed nowhere else. A delete
  R2 applies more than 2 hours late is not caught.
- A failed delete costs one job row per hash until its last check, and up to two R2 heads.
- Refusing revivals while a delete is in doubt was rejected: it would hold deliveries for hours on an assumption the
  verify job needs anyway.
