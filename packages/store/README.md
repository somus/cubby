# @cubby/store

The Account store holds the SQLite schema and the synchronous operations of one Account Durable Object. Per-operation
rules are JSDoc in `src/store.ts`; the guard invariants are `src/invariants/invariants.ts`.

Callers hold one `AccountStore` and import only from `@cubby/store`. Each of its methods delegates to a function in a
domain folder's `*-store.ts` module, which takes the `StoreContext` as `ctx`. The domain folders are `mail/`,
`submission/`, `imap/`, `contacts/`, `calendars/`, `sharing/` and `core/`.

A new operation is such a function plus its delegating method, whose JSDoc holds the contract. The modules import one
another without cycles, which `bun run architecture` checks: an operation two domains call lives in the lower one.

## Transaction rules

These bind every caller (the Account DO, `@cubby/jmap` and the Worker jobs), not only this package.

- Every mutation is one `transactionSync` and contains no `await` (ADR 0010,
  `docs/adr/0010-result-type-at-boundaries-no-effect.md`). The `@cubby/sql` adapters throw a `Panic` on a
  callback that returns a thenable, which rolls the transaction back.
- Network and async work happens before the transaction opens: R2 reads and writes, DQS lookups, MIME parsing,
  hashing. An R2 write therefore precedes the commit that references it (for inbound mail, ADR 0005,
  `docs/adr/0005-inbound-commit-point-is-r2.md`). A refused or failed commit leaves an unreferenced object for the
  blob GC or reconciliation, never a row without its object.
- The Change counter goes up by one exactly when a transaction writes at least one `changes` row. A transaction
  that changes no JMAP object leaves it alone: a dedup recipient append, `pruneHistory`, migrations, no-op
  mutations.
- Work that follows a commit (the StateChange to Push hubs, the usage post to the Directory) runs after it,
  under `waitUntil`, and never inside it.

## IMAP writes

The IMAP writes (`updateByUids`, `expunge`, `copyByUids`, `moveByUids`, `appendIn`, `appendCopies`; ADR 0035) take the
caller's RFC 4314 letters on each Mailbox they name. A Grant holder's letters are the caller's to derive from the Role,
as the JMAP edge does. A sharee's are cut in the store to their share's.

### What `appendIn` needs from its caller

`appendIn` takes a record whose blob the caller has already written to R2 and parsed. Before calling it, the
caller must do what Email/import does before its commit:

- Refuse a message over the import limit (APPENDLIMIT: `maxSizeUpload` up to 25 MiB) before reading it, and one that
  would pass the Account's soft limit (`quotaBudget`).
- When the blob's row already existed with no reference (`blobStatus`), check that the blob delete job has not
  removed the object since the write (Email/import's `revivedSince`). Refuse it if so: the store counts a reference
  to a blob it cannot see.

The Worker's `prepareAppend` and `commitAppend` (`packages/worker/src/account/import/prepare.ts`) do both, with
the code Email/import's preparation runs.

### COPY and MOVE across Accounts

`copyByUids` and `moveByUids` stay within one Account and answer `Cannot` for another. A COPY or MOVE across
Accounts (ADR 0040) is two calls the caller orders:

1. `appendCopies` in the target, with records prepared as `appendIn`'s are. `prepareCopies` and `commitCopies` do the
   checks above for each.
2. For MOVE, `expunge` with `moved` in the source, for the UIDs whose copies committed.

Never the other order: the copy must exist before the source lets go.

Call `copiesHeld` before reading any byte. It checks the target Mailbox and `i`, and names the copies the Mailbox
holds already, which `appendCopies` answers without a record.

The moved `expunge` answers the listed UIDs already gone in `gone`, so a caller trying again after a lost answer
counts them removed.

## IMAP SEARCH

`mailboxSearch` takes the store's key tree, which `packages/worker/src/imap/search.ts` builds from the parsed
command. Where it departs from RFC 3501 and RFC 9051 §6.4.4 is in
[docs/imap-conformance.md](../../docs/imap-conformance.md) (S1 to S6, T1 to T5).

### The caller's part

The caller owns these steps:

- **Sequence numbers.** It resolves message sequence numbers and `$` to UID ranges from its MSN map. An MSN range
  `a:b` becomes the one range `[uid(a), uid(b)]`: the map is sorted, so no UID between them is outside it. It never
  becomes one range per message, since a UID set's cost grows with its ranges.
- **Charset.** It answers a charset other than US-ASCII or UTF-8 with `NO [BADCHARSET]`.
- **Answered UIDs.** It drops answered UIDs at or past its own UIDNEXT until its next sync point.
- **ESEARCH.** It computes ESEARCH's MIN, MAX and COUNT and SAVE from the UIDs, and MODSEQ from each match's in
  `modseqs`.
- **Arguments.** It passes the function that decodes a header field's values, since the store parses no MIME. It may
  pass the request's `SearchBudget`, else the search has its own.

### Limits

`Limit` is `NO [LIMIT]`, for any of these:

- more than 64 keys or 32 substring and HEADER keys;
- a HEADER name over 998 characters or a string over 1,024;
- the BODY and TEXT strings hold more than 64 words in all (`searchTokens`);
- the full-text lists and the scan spend the budget (ADR 0043, ADR 0048).

### SORT and THREAD

SORT and THREAD run the same search with `fields`, the Email columns their criteria read. The columns come back for
each match in `fields`, in the order of `uids`, from the same statement. The caller sorts and threads them; the store
computes no base subject or sent date. The answer is also `Limit` when the fields kept pass `SORT_FIELD_CHARS`
characters.

## Submission rules

`src/submission/submission-rules.ts` holds the rules EmailSubmission/set and SMTP submission share, as pure functions
returning tagged errors. Each protocol maps the tags to its own answers and keeps its own orchestration (reserve,
commit, release on failure).

### Checks both protocols run

Both protocols run, in this order:

1. `checkIdentitySendable` on the Identity's address against the Account's settings: its Address is still the
   Account's and its Domain is ready. Returns the Domain to reserve on.
2. The MAIL FROM rule, which differs. JMAP runs `checkMailFrom`: the chosen Identity's address or a `+tag` of it.
   SMTP runs `checkSmtpMailFrom`, given the Addresses of every Account where the User is member or admin (null is
   `<>`).
3. `@cubby/mime`'s `readSenderFields` on the message bytes, then the Identity rule, which differs. JMAP runs
   `checkHeaderSenders` against the chosen Identity. SMTP runs `identityForFrom`, which picks the Identity (and so the
   Account) From names among those passed. Both return the envelope sender, Sender's mailbox else From's. It is JMAP's
   default `mailFrom`, and for SMTP the `envelope.mailFrom.email` handed to Email Sending whatever MAIL FROM was.
4. `uniqueRecipients`, `checkRecipients` and `checkRecipientCount` (`MAX_RECIPIENTS`); SMTP checks the count at each
   RCPT. Envelope parameters are each protocol's: JMAP takes only the hold parameters (`planHold`).

Then both run `@cubby/mime`'s `assembleOutgoing`, with the Message-ID on the Identity's Domain. SMTP passes no
`replaceDate` (ADR 0022), and refuses an assembled message over `MAX_SEND_SIZE` as JMAP does. Suspension, the budgets
and the hold quota are checked again inside `createSubmission`.

### SMTP creates

An SMTP create passes a `submitKey`. `createSubmission` checks it first in its transaction, before suspension and the
budgets. It answers a key held within 15 minutes with that Submission (`duplicate`), writing nothing, and the caller
releases the reservation it took for it.

`submissionByKey` is the read a caller makes before reserving. The Account's `submit` makes it right after the
caller's role and the request's shape, before suspension, the Identity and the budgets. A retry of a committed message
is therefore answered as committed.

The key's index is unique. A key older than the window is cleared in the transaction that takes it again, and by the
daily prune. So the window holds and the index also rules out two live holders.

An SMTP create is refused past the hard quota (`overQuota`). A finalized SMTP Submission's `settledAt` moves with
every later `deliveryStatus` update, and `pruneSmtpSubmissions` destroys it 7 days after.

### Threading an SMTP Submission

An SMTP Submission has no Thread, so replies thread through its `messageId`, the client's Message-ID. That holds in
whichever order the provider's acceptance and the client's own Sent copy arrive.

At acceptance `recordSentThreadRef` links the provider id to the Thread `thread_refs` already holds for that
Message-ID. `appendIn` and a `clientCopy` `deliver` (Email/set create, Email/import) link the provider ids an SMTP
Submission with the new Email's Message-ID already has. Inbound delivery never probes Submissions.

A link is a `thread_refs` row and lives as long as its Thread. A Sent copy stored after the Submission's 7-day
retention links nothing.

### A Shared Account's Sent copy

A Shared Account's SMTP create carries `sentCopy`, the caller's parse of the submitted bytes (its `blobHash` the
`mimeHash`). The create files it in the Sent Mailbox, `$seen`, in the Submission's transaction (ADR 0068). A record of
other bytes, or an Account with no Sent Mailbox, files none.

### DSNs

An SMTP Submission's outcomes are DSNs (ADR 0037). `dueDsnReports` says which recipients a DSN is due for, from their
`deliveryStatus` and NOTIFY. Each entry's `reported` lists the actions already told, which `updateSubmission` keeps
over a whole entry written without it. No DSN is due for a null reverse path.

`updateSubmission`, `finalizeSubmission` and `forceCancelSubmission` queue the `smtp dsn` job (`SMTP_DSN_JOB`) when
one is due. A caller settling a recipient therefore writes nothing for it. The job calls `recordDsnReported` in the
commit that files or drops the DSN. `forceCancelSubmission` takes the reply its unsent recipients fail with.

## Tests

Run these from the repository root.

```sh
bunx vitest run --project fast packages/store   # node:sqlite tier, including the property-based guard
bunx vitest run --project store-workers         # Workers-pool tier, inside workerd
```

- `test/guard.test.ts` runs random operation sequences against a fresh store and checks every invariant after
  each step. A reload step closes and reopens the database file. The seed is fixed by default and printed on
  failure. `GUARD_SEED=<n>` replays one, `GUARD_RUNS=<n>` sets the number of runs (150 by default).
- `test/workerd/guard.test.ts` runs a short fixed-seed sample of the same sequences inside a SQLite-backed
  `AccountDO` through the Durable Object `Db`. It takes `GUARD_SEED` too, passed into workerd as a binding.
- `bun run nightly` runs both with a fresh seed and 1000 node:sqlite runs.
