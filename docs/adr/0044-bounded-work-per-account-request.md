# A request to an Account does bounded work: a Mailbox destroy finishes in a job, and Thread merges are capped

Status: Accepted, amended by ADR 0046 (decided 2026-10-28)

Decided 2026-10-28, from items 1, 9 and 10 of the CPU audit of 2026-10-27.

Amended by [ADR 0046](0046-destroys-share-a-budget-per-request.md): a slice is 250 Memberships within the request's or
the alarm's budget of 500 destroyed Emails. It has no bound on text, as a destroy no longer deletes full-text rows.

## Context

Cloudflare documents 30 s of CPU per request to a Durable Object. Measured on our Accounts, about 1 s of JavaScript CPU
in one request replaces the object's isolate, a reset still unexplained. Either way, a request whose work grows with
the Account fails at design scale (250k Emails). It fails again at each retry: the Account resets, dropping every
client's WebSockets and calls in flight.

Mailbox/set destroy with `onDestroyRemoveEmails` and IMAP DELETE removed every Email of the Mailbox in one request, in
transactions of 500 Memberships. Removing an Email costs about 0.3 ms (its Tombstone, counts, Changes and full-text
rows), and the protected-notice check read two rows per Email at each transaction. Destroying a 250k-Email Mailbox
took 46 s in one request (local workerd, 2026-10-28).

A delivery citing several Threads merged them all, rewriting every Email and Thread reference of the absorbed
Threads: 1.2 s for 49 Threads of 5,000 at 250k. One message became a poison message:

- any sender can cite Threads;
- the same path serves Email/import, APPEND and copies;
- a delivery that fails is retried up to 30 times.

The subject fallback, on a miss, read every Email with the subject in the past 7 days: 0.65 s for 250k same-subject
Threads.

## Decision

- **Mailbox destroy.** The request removes one slice and destroys the Mailbox in one transaction. A slice is at most
  250 Memberships, ending early once the Emails it destroys reach 8 MiB. Each Email is counted as its size capped at
  the 256 KiB of text the index keeps, since deleting an Email's index rows re-tokenizes its text. A Mailbox of one
  slice is gone with its Emails when the call answers, as before.
- Otherwise the transaction queues a `mailbox destroy` job naming the Mailbox, and each run of it removes the next
  slice in one transaction. A run is one slice, about 75 ms at 250k; runs come about a second apart, so 250k Emails
  take about 17 minutes. Each run keeps the same rules:
  - each removed Membership leaves a Tombstone;
  - an Email left in no Mailbox is destroyed;
  - each slice is one change of state, so clients follow it through /changes.
- One slice per request and per alarm, however many Mailboxes:
  - A Mailbox/set destroying several removes a slice of the first whose Emails go and queues the others' whole.
  - An alarm runs one `mailbox destroy` slice and moves the other due ones a second on, since its time budget never
    advances across synchronous SQL.
- The Mailbox row goes in the request rather than being kept and marked.
  - Its remaining Memberships name a Mailbox that no longer exists until the job reaches them. The store's invariant
    6 accepts a Membership of a Mailbox with a pending `mailbox destroy` job.
  - Nothing else reads them through the Mailbox:
    - no Mailbox read lists it;
    - nothing can file into it;
    - an Email/set update of such an Email drops the id rather than refusing it;
    - Email/query of the id is empty;
    - an own `$seen` counts in no missing Mailbox;
    - an IMAP write to it, from a session that had it selected, is refused before it writes.
  - A restore keeps the Memberships of a Mailbox the dump's Changes record as destroyed, and queues its job if the
    dump has none. Without this, it would file those Emails into the Archive.
- The protected-notice check reads the notices first, not the Mailbox's Memberships.
- **Thread merge.** Each cited Thread is counted, Emails and Thread references, up to 10,001. When the Threads other
  than the largest hold more than 10,000 together, nothing merges: the arriving Email joins the largest as counted
  (up to 10,001), the lowest id of equals. Under the cap they merge as before. The merged Emails' Changes are written
  from the absorbed Threads alone, not by reading the surviving Thread at commit.
- **Subject fallback.** It looks only at the Threads of the 500 newest same-subject Emails in its window, ties to the
  lower Thread id. It reads at most 2,000 of their Emails. With no match there, the Email starts a Thread.

## Consequences

- Mailbox/get, Mailbox/query and IMAP LIST lose the Mailbox at once. Email/get and Email/query still show an Email
  the job has not reached, with the Mailbox's id in `mailboxIds` (docs/jmap-conformance.md M15, docs/imap-conformance.md
  N9). Its bytes still count in the Account's usage.
- Keeping the row, hidden by a new column, would have kept every Membership's Mailbox real. But it would have meant
  a migration, and a filter in each of the store's twenty-odd reads of `mailboxes`. The name and child checks would be
  filtered too, so that a new Mailbox could take the name at once.
- A slice of 500 measured 162 ms locally; 250 keeps a run near 75 ms, leaving room for slower CPUs and for the other
  jobs an alarm runs.
- Threads that should be one stay apart once they are large (docs/jmap-conformance.md Q1). A message citing two big
  conversations joins one of them, and later replies join whichever Thread their own references find. A merge at
  the cap measured 28 ms, and the refusal past it 20 ms, its counting reading up to about 500k index rows at 250k.
  Merging past the cap in an Account job was the alternative; it was left out, as it needs a resumable merge and a
  Thread that is half merged meanwhile.
- A refused merge leaves the cited Threads apart, so each later reply that cites them counts them again. That is up
  to about 1M index rows and 40 ms a delivery at 250k, bounded but repeated.
- Rolling back to a Worker without the `mailbox destroy` job leaves a pending job it does not know. It fails that
  job with backoff ("Unsupported Account job kind"), and the Memberships stay until the new code runs again.
  Meanwhile the older invariant 6, which a restore checks, calls them dangling.
- A notification Thread whose newest 500 Emails all fail the participant test, or that other same-subject Threads
  push out of the newest 500, is no longer found by the fallback.
