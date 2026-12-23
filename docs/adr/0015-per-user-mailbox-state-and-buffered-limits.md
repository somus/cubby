# `isSubscribed` and the Mailbox state are per User; blobs held whole are capped at 16 MiB

Status: Accepted (decided 2026-10-14)

Two decisions about what one Account object holds, taken 2026-10-14 and 2026-10-15.

## Per-User `isSubscribed` and Mailbox state

RFC 8621 §2 says two things of `isSubscribed`:

- It "MUST be stored separately per user where multiple users have access to a shared Mailbox".
- It "SHOULD default to false for Mailboxes in shared accounts the user has access to and true for any new Mailboxes created by the user themself".

RFC 8620 §5.1 says a state string SHOULD stay the same while the data is unchanged. Keywords stay shared ([ADR 0001](0001-account-access-model.md)); `isSubscribed` is the one per-User value an Account stores, so only the Mailbox state is per User. Since [ADR 0024](0024-per-user-seen-overlay.md) (2026-10-21) `$seen` is per User too, and so is the Email state.

- The Personal Account owner's value stays in `mailboxes.isSubscribed` (default true, also for Mailboxes others create). Every other User's is a `mailbox_subscriptions` row; a missing row is true for a Grant holder on a Shared Account and false for anyone else (amended 2026-12-04, below). A Mailbox a non-owner creates is subscribed for its creator.
- The Account DO never reads the Directory, so the Worker says on every forwarded call whether the Account is the caller's Personal Account (`ownsAccount`).
- A `reader` may change their own `isSubscribed`: it is the User's preference, not Account data, and IMAP SUBSCRIBE needs no write right. `isReadOnly` and `myRights` are unchanged.
- A change to one User's `isSubscribed` and nothing else of that Mailbox records an `updated` Change scoped to that User (`changes.subscriber`). Their Mailbox state is the larger of `meta.state_Mailbox` and their row in `mailbox_states`, and only their hub is told.
- `mailbox_states` is never pruned: removing a User's mark could move their state backwards. It keeps one row for every User who ever changed a subscription.
- Revoking or creating a Grant forgets that User's rows written before that time (`forgetUser`). So a new Grant starts from the defaults, even when the revoked User wrote through a credential still cached for 60 s.
- No data was migrated (provisional, owner's choice of 2026-10-15), so every User of a Shared Account starts at false. The reasons: no Account had been deployed, the store does not record who set a Shared Account's old column value, and the DO cannot list Grant holders. Seeding them from the old column remains possible. Superseded by the amendment below (2026-12-04): a Grant holder on a Shared Account starts at true.
- Clients checked: Bulwark 1.15.0 reads `isSubscribed` but never filters on it, aerc 0.22.0 ignores it, meli 0.8.13 hides unsubscribed Mailboxes but opens only the primary Account. So a new Grant holder seeing every Mailbox unsubscribed hides nothing in them. Superseded by the amendment below (2026-12-04): Thunderbird lists subscribed folders only.
- Amended 2026-12-04 (owner's choice): a Grant holder on a Shared Account without a row is subscribed, to Mailboxes made later by anyone too, departing from the RFC's SHOULD. A Grant holder on another User's Personal Account and a sharee without one stay unsubscribed. Thunderbird lists subscribed folders only and showed a Shared Account empty. The Account DO does not know its own kind, so the store takes the default from its caller. The Worker already says on each call whether the Account is a Shared Account (`sharedAccount`, from the Directory's Account kind) and whether the caller is a sharee. Existing Grants needed no rows: nobody used them yet.

## Buffered and streamed limits

A Durable Object isolate has 128 MB, shared by objects of one class that the platform co-locates. The upload and download endpoints, Share copies and Share downloads stream, so the plan's body limit bounds them, not memory.

Some JMAP methods hold a blob or message whole plus about one copy of it:

- `Blob/upload`
- `Blob/get` data
- draft builds
- `EmailSubmission/set`
- the buffered paths of `Email/import`, `Email/copy`, `Email/parse` and `Blob/copy`

They take one only up to 16 MiB, checked from sizes known before any read. Past it, `Email/copy`, `Email/parse`, `Blob/copy` and `Email/import` of a stored message stream in the Account's queue up to 25 MiB, at most 100 MiB per call. The constants are `MAX_BUFFERED`, `MAX_STREAMED` and `STREAMED_PER_CALL` in `packages/jmap/src/core/buffered.ts`. The owner chose conservative buffered limits now and streaming later.

- 16 MiB leaves at least 48 MB for the Account's own memory. A 25 MiB buffered limit was measured and rejected: a draft at it reached 86 MiB of ArrayBuffers and RSS +119 MiB (Node 26, 2026-10-14). At 16 MiB no path grew RSS by more than 80 MiB.
- Within one Account the buffered methods do not overlap, since every JMAP request and the alarm run through the operation queue. The exception is `Email/import` preparation, which runs one at a time per Account beside the queue.
- Residual risk across Accounts: measured with the real methods at 16 MiB, one `Blob/upload` holds 40 MiB live (48 with garbage), two at once 80/96, four 160/192. Two co-located Accounts at their limits fit the isolate; four would not. Two co-located Accounts each running their worst streamed pair (about 85 to 87 MiB each) would not. No isolate-wide budget is kept.
- Inbound mail is accepted up to 25 MiB. So a delivered message between 16 and 25 MiB can be read, downloaded, shared, copied, parsed and re-imported (streamed), but not forwarded as an attachment or submitted.
- Draft attachments are capped at 12,212,379 octets (`maxSizeAttachmentsPerDraft`): the most whose base64, in 76-character lines, fits 16 MiB less 64 KiB. A larger file is sent as a Share from an Upload.
- Deferred: streaming `Blob/upload`, draft building and submission assembly, and preparing the streamed methods outside the queue, which would let these limits rise to `maxSizeUpload`.
