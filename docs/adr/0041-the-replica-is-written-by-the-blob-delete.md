# The replica is written by the blob delete: copy on delete, expire after 7 days

Status: Accepted (decided 2026-10-26)

Decided 2026-10-26 by the owner, after full replication was proposed. Gives
[ADR 0039](0039-a-blob-delete-past-its-deadline-is-in-doubt.md)'s restore a copy to restore from.

## Context

ADR 0039 restores a message object from `MAIL_REPLICA` when an in-doubt blob delete lands after a revival of its
hash. But nothing wrote the replica, so every `blob verify` finding was `missing`. The only objects that race is
content-addressed: `acct/<id>/<hash>`, whose key a revival reuses. A copy is needed only from the moment the primary
delete is sent until R2 can no longer apply it late, which `blob verify` bounds at 2 hours.

## Decision

- **Copy on delete.** Before the blob delete job deletes `acct/<id>/<hash>` from the primary, when `MAIL_REPLICA` is
  bound, it heads the replica's key. A copy younger than `REPLICA_FRESH_DAYS` (6) is enough. Otherwise the primary's
  object is streamed into the replica, with its metadata and, when R2 reports one, its MD5 for R2 to check. An object
  the primary no longer has needs no copy and no delete: its hash is confirmed deleted as it is. Otherwise the primary
  delete is sent only then, so no primary delete goes out without a replica copy younger than 6 days. The replica's copy is never deleted
  by the job.
- **No delete without a copy.** A head, get or put that fails or passes its R2 deadline sends no delete. The hash
  keeps its rows and its `do_deleted_blobs` mark, the run counts as failed, and the next pass tries again. It is not in
  doubt, as no delete was sent.
- **The replica expires itself.** Its one lifecycle rule, `cubby-replica-expiry`, deletes every object
  `REPLICA_EXPIRY_DAYS` (7) after its upload. The day between the two constants (`@cubby/model`) keeps a copy alive
  well past `blob verify`'s last check at 2 hours, so a restore never finds it expired.
- **Placement.** `setup infra --replica-bucket <name>` creates the replica with location hint `eeur`, another region
  than the primary's `weur` and still in Europe, and applies the rule; `doctor --replica-bucket` checks it. Staging
  binds `cubby-staging-eeur`.
- Uploads, Shares, traces and backups are not copied: their keys are random or never revived. Erasure still clears
  the Account's replica prefix.

## Consequences

- A late delete within 2 hours of its timeout is repaired from the replica (`blobVerify` `restored`) whenever the
  replica is bound.
- The replica holds only objects deleted in the last 7 days, so its storage is a week of deletes, not a second copy of
  the mail. It is not a backup: an object lost from the primary for any other reason has no copy.
- A delete costs one replica head, and when the copy is missing or stale a primary get and a replica put of the
  object's bytes. While the replica answers slowly or fails, blob deletes wait and storage is not freed.
- The copy runs inside the Account's operation queue, like the delete it precedes. While R2 stalls, the Account's
  requests can wait behind one copy for the head, get and delete deadlines plus `transferDeadline(size)` for the put.
  That is about 80 s for a 50 MB message, against about 8 s for the bare delete before.
- An Email deleted by a User stays readable to the Operator in the replica for up to 7 days after its bytes leave the
  primary. Erasure still clears the replica prefix, but a copy a blob delete writes while erasure runs can land after
  the prefix is cleared. Such a copy expires within 7 days, plus however late R2 applies the lifecycle rule.

## Rejected

- **Full replication through R2 event notifications** (an `object-create` rule on the primary feeding a queue whose
  consumer copies every content object, a reconcile across both buckets, deletes deferred 7 days).
  - R2 documents no delivery guarantee for notifications, so a reconcile is needed anyway to find what was missed.
  - It doubles storage.
  - It adds a queue, its dead-letter queue, their operations and a consumer to run and watch.
  - It would protect against losses this decision does not, which no incident has shown.
