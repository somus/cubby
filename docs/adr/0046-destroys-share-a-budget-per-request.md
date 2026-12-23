# A request destroys at most 500 Emails, and their full-text rows are deleted later by a job

Status: Accepted (decided 2026-10-28)

Decided 2026-10-28 by the owner, from item 2 of the CPU audit of 2026-10-27, after a first design charged deleted
text to each request.

## Context

About 1 s of JavaScript CPU in one request replaces the Account's object (ADR 0043, ADR 0044). The target is at
most about 330 ms per client-triggerable request at 250k Emails.

Destroying an Email wrote its Tombstones, counts and Changes and deleted its full-text rows, which re-tokenizes all its
indexed text. At 250k Emails in local workerd (2026-10-28, `packages/store/test/workerd/email-destroy.bench.ts`):

- One IMAP expunge call of a page of 2,000 `\Deleted` UIDs took 666 to 773 ms. It took 4.5 to 4.8 s when 128 of
  them held 256 KiB of random words.
- Email/set destroy of 500 took 152 to 196 ms, and one JMAP Request may hold 16 such calls.

Deleting 256 KiB of random words costs 23 to 32 ms, about 30 times what eight repeated words cost. So ADR 0044's
slice of 8 MiB of text, sized on repeated words, could take about a second. Charging deleted text to each request
bounded it but cut ordinary destroys short: a Request could delete only a few large Emails.

## Decision

- **Deferred full-text delete.** A destroy removes the Email, its Memberships, Keywords and Thread link and writes its
  Tombstones and Changes, but leaves its `fts` and `fts_docs` rows.
  - The commit lists the Email's id in `stale_fts` (store v35) and queues the `fts purge` job, due five minutes on.
    The delay lets a run of destroys (an expunge in many calls) come first, and the destroying requests' alarms carry
    none of it.
  - Each run of the job deletes the rows of the lowest listed ids. That is at most 2,000 rows holding at most 1 MiB
    of indexed text in all seven columns, read before any is deleted. A row past that goes alone. The job runs again
    at once while rows are listed.
- **Ids are never reused**, so stale rows can never index a new Email. An Email's id, which is its `fts_docs` rowid,
  comes from `meta.next_email_id`, which only grows. `deliverIn` is the one insert into `emails`; invariant 8 keeps
  every id below it. A restore replays the counter with the rows.
- **Searches see only live Emails.**
  - Every full-text search joins its matches to `emails` or `memberships`, except the count of a filter of text
    alone, which reads the match list without the Emails.
  - While `stale_fts` holds a row (one read when the search is planned), that count probes `stale_fts` for each
    match. The probes are charged to the search budget as a probed list's rows are (ADR 0043).
  - SearchSnippet/get marks only ids it found in `emails`.
- **A count budget per request**, `DestroyBudget`: 500 destroyed Emails, `maxObjectsInSet`, so one Email/set destroy
  is never cut short.
  - The JMAP dispatcher makes one per run, EmailSubmission/set's `onSuccessDestroyEmail` and Email/copy's
    `onSuccessDestroyOriginal` from a source served in the same run included.
  - Since ADR 0049 a run is one JMAP call, whose destroys fit it. Those are an Email/set of at most 500 ids, a
    Mailbox/set's one slice of 250, the implicit destroys of at most 500 creations or copies.
  - An Email/set past it would answer the ids left `rateLimit` (docs/jmap-conformance.md E11).
  - An IMAP expunge call, EXPUNGE, CLOSE or a cross-Account MOVE's source removal, stops where its budget is spent
    and names the next UID, which the session sends again.
  - One alarm's jobs share one: the Mailbox destroy slice keeps its 250 Memberships (ADR 0044, now without its text
    bound), and the Trash and Junk auto-empty its 100.
  - Membership removals alone are not charged: a page of 2,000 bounds them at about 75 ms.

## Consequences

- Measured at 250k Emails:
  - an expunge call of 500 destroys took 73 to 85 ms;
  - Email/set destroy of 500 took 57 to 80 ms;
  - a Mailbox destroy slice of 250 took 36 to 44 ms.
- A purge run of four rows of 256 KiB - 1 of random words took 88 to 95 ms. Of the same as addresses and file names
  it took 53 to 57 ms, and of 1,000 small rows 4 to 5 ms.
- The dearest alarm, a Mailbox destroy slice, the auto-empty and a purge run, stays under 200 ms.
- The timings above are local workerd numbers; production CPUs were not measured.
- A destroyed Email's index rows stay up to minutes, more after a large destroy. The purge deletes about 2,000 small
  rows or 1 MiB of text a second, so 250k destroyed Emails take about two minutes once due, longer for large text.
- Meanwhile the index is larger than its Emails:
  - The Account's SQLite size, and so its usage, falls only as the job runs.
  - A full-text search reads and drops the stale matches.
  - The prefix guard and the search budget (ADR 0043) count the stale pages and probes, refusing a broad search
    sooner.
- Measured in workerd, 2026-10-28:
  - ADR 0043's dearest allowed request, two calls of a word in every Email from position 19,999, took 284 to 291 ms
    at 250k Emails of its Zipf text.
  - With 250k destroyed Emails' rows pending (the same text again, `next_email_id` at 500,001), that request is
    refused, as is every one of the 40 most frequent words.
  - With those rows pending, a sweep ran 55 words from the top ranks to rank 1,200. The dearest request it found took
    169 ms (nine calls of "payment" from position 19,999); with totals, at most 50 ms.
  - The sweep is not the adversarial search ADR 0043 made. The stale rows add pages to every charge, which lowers
    what a request may read, but the shapes built to exploit each charge were not run again.
- A backup copies `stale_fts` and the stale `fts_docs` rows. It reads `fts_docs` before `stale_fts`, and a purge
  between the two writes no Change, so a dump with equal counters can hold rows the purge deleted from `stale_fts`
  alone. A restore therefore deletes no full-text row itself. It lists every `fts_docs` row without an Email in
  `stale_fts`, drops from it any Email the dump brought back, and queues the job. That also keeps a restore of a
  large backlog bounded. An Account move copies both tables and the queued job, and rebuilds the index from
  `fts_docs`, stale rows included, which the job then deletes in the target.
- Each JMAP call has its own budget (ADR 0049): a Request of 16 Email/set calls may destroy 16 times 500 Emails,
  each call in a request of its own. An expunge of 2,000 small messages takes four calls, not one.
- Rolling back to a Worker without the `fts purge` job leaves the job unknown ("Unsupported Account job kind") and the
  stale rows in place. The older invariant calls them out of step, and searches count them until the job runs.
