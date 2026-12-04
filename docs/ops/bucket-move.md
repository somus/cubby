# Moving the mail bucket to another R2 location

An environment's R2 bucket should sit in the Directory's region: an Account object in another region pays 2 to 4 times
on every R2 flow ([ADR 0013](../adr/0013-durable-object-placement.md)). `cubby doctor` warns when it does not.

A bucket's location is fixed when its name is first created, and R2 honours a location hint only then: a deleted name
re-created later keeps its first location. So a move is to a new name, and the old name is never reused for the
environment (`bucketName` in `packages/cli/src/infra.ts` names each environment's bucket: `cubby-<env>`, or the
name a move gave it).

Run it at a planned time, outside the nightly run.

1. Name the new bucket (`cubby-<env>-<region>`) in `bucketName` and in the environment's overlay,
   `packages/worker/environments/<env>.jsonc`, as an `r2_buckets` entry for the `MAIL` binding.
2. `cubby setup infra --env <env> --location <hint>` creates it with its lifecycle rules. It applies at once; it has
   no dry run. Check that GET on the bucket answers the expected `location` and that both lifecycle rules match the
   old bucket's.
3. Copy every object with a temporary Worker bound to both buckets: each put carries the object's HTTP and custom
   metadata, is checked by R2 against its SHA-256 and is conditional on absence. Compare every key's size, SHA-256 and
   metadata between the buckets, and each message's SHA-256 with its key.
4. `bun run deploy --env <env>` with `MAIL` on the new bucket; doctor must be healthy with no bucket warning.
5. Run delta passes of the copy until the old bucket shows no new write. Then check: an Account's Emails, Mailbox counts
   and query state are unchanged, raw downloads hash to their blobIds, `account backups` lists the dumps, and a new
   message lands in the new bucket only. Delete the copy Worker and its secret.
6. Keep the old bucket unchanged as the fallback for at least a week, until a weekly blob reconcile reports clean.
   Then delete its objects (`bunx wrangler r2 object delete <old>/<key> --remote`) and the bucket
   (`bunx wrangler r2 bucket delete <old>`).

Copied objects carry the copy time as `uploaded`, so backup (90 days), trace (7 days) and `directory/backup/`
lifecycle ages restart from the copy.

## History

- 2026-10-19, staging, before the rename to Cubby: `cf-mail-staging` (APAC, created without a hint) to
  `cf-mail-staging-weur`; 28 objects
  (3,021,184 bytes) copied and compared with no difference, deployed as `4fcf64b0`. On 2026-10-27 the old bucket still
  held those 28 objects and nothing newer; they and the bucket were deleted.
