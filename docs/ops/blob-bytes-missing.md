# `blobBytesMissing`: an Email lost its message object

## What it means

A blob delete in an Account's job run failed or passed its R2 deadline, so R2 may still have applied it later. The
`blob verify` job checks such a hash 15 minutes and 2 hours after the failure (ADR 0039). The alert fires when a
check finds that an Email or a job still needs the hash and R2 has no object for it, and the replica has no copy to
put back. A restore from the replica counts `blobVerify` `restored` and raises no alert.

The blob delete copies each object to `MAIL_REPLICA` before deleting it (ADR 0041), so with the replica bound this
alert means the copy was missing too; without one, the bytes existed nowhere else, and nothing Cubby holds can bring
them back.

## Find the affected Email

1. In the Worker's logs (Workers Logs, or `bunx wrangler tail --format json`), find the line with
   `"outcome":"blobMissing"`. It names the `accountId`, the `hash` and the `requestId` of the job run.
2. The R2 key was `acct/<accountId>/<hash>`. Confirm it is gone:
   `bunx wrangler r2 object get <bucket>/acct/<accountId>/<hash> --remote` answers that the object does not exist.
3. The Email's `blobId` is `b<hash>`. Any client with access to the Account finds it with Email/query and then
   Email/get with `properties: ["blobId", "subject", "from", "receivedAt"]`, matching the `blobId`. The next weekly
   blob reconcile also counts it under `missing`.

## What to tell the User

The Email still shows in their mailbox with its sender, subject, date and preview, which are stored apart from the
raw message. Its full body, its attachments and its download are gone and cannot be recovered on the server. If the
message matters, ask the sender to send it again. The empty Email can be deleted like any other.

## After

If the alert repeats for several hashes, look for an R2 incident in the same hours (`r2Stalled` lines in the logs):
each finding means a delete R2 applied after Cubby stopped waiting for it, during a revival of the same bytes.
