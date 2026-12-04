# Blobs live under a per-Account prefix and die by refcount with a grace period

Status: Accepted, amended by ADR 0039

Every R2 object sits under `acct/<accountId>/`, so blobs are deduplicated only within an Account and never shared across Accounts, because that makes authorization, erasure, export and quota simple prefix operations, and cross-Account dedup would save little when Email Routing already delivers one copy per recipient. Deletion is driven by a refcount in the Account store with a seven-day grace before the object is removed, rather than an orphan sweep or immediate delete, so an accidental destroy is recoverable within the store's point-in-time window and a sweep bug cannot remove live mail; a low-frequency reconciliation exists only to report drift.

## Consequences

- Body parts are served from the message by range with the transfer encoding decoded on the fly; their blobIds encode hash, offset, length and encoding, so no part table exists.
- Uploads are random keys under `up/`, never rewritten under a hash. Their rows expire after 24 hours (`UPLOAD_TTL_MS` in `packages/store/src/core/account-store.ts`) and the hourly `upload expiry` Account job deletes the objects. R2 lifecycle rule prefixes are literal and cannot match `acct/<id>/...`, so `up/`, `trace/` (7 days) and `backup/` (90 days) expire by Account jobs; lifecycle rules cover only `directory/backup/` (90 days) and incomplete multipart uploads (1 day).
- Nothing is deleted immediately: a discarded or rejected write leaves a refcount-0 row due in an hour, and the delete job removes the object only if it is still unreferenced.
- Objects are raw bytes with no compression at rest, so range reads stay cheap.
- Every object carries `customMetadata` (`kind`, `accountId`, `sha256`, `size`, `receivedAt`, envelope recipient) so delivery can be replayed into a fresh store after a loss beyond point-in-time recovery; subject and sender are never in metadata.
- A destroyed Email's bytes count toward `used` until its seven-day grace ends.
