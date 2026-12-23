# The store indexes text at delivery and bounds its history

Status: Partly superseded by ADR 0011

Each Account's SQLite store writes two things in the same transaction that records a delivered Email, rather than lazily or by re-reading R2:

- the FTS5 index: subject, addresses, and the decoded text body capped at 256 KB
- the full header block

That is because every later read of headers or search must be answerable without a network hop, and the 10 GB object budget is for metadata only.

In exchange:

- Change and tombstone history is bounded to 30 days or 100k rows, after which clients resync. Tombstones are on a 100k-row cap of their own since [ADR 0020](0020-imap-object-ids-threadid-and-tombstone-retention.md).
- Changing the indexed fields later needs a rebuild over R2, which no job does yet.

## Consequences

- Mailbox counters are maintained transactionally and checked against a recount by the guard test rather than computed per request.
- The `all` Mailbox excludes Trash and Junk, so the invariant "every Email is in `all`" holds only for non-trashed, non-junk mail. Superseded by [ADR 0011](0011-no-stored-all-mail-mailbox.md) (2026-10-14): there is no stored `all` Mailbox, and an Email is in exactly the Mailboxes it was placed in.
- The indexed body text is stored whole in `fts_docs` as well as indexed, so "metadata" is not small: roughly 15 to 20 KB of SQLite per typical Email. An Account is designed for about 250k Emails, not 1M; a contentless FTS table, with snippets read back from R2, would raise that and is a separate project.
- Threads merge and never split. A merge is one synchronous transaction; at 250k Emails across 50 equal Threads, merging 49 costs about 2 s of workerd CPU during which the Account serves nothing (measured 2026-10-15). This stall is accepted. Superseded in part by [ADR 0044](0044-bounded-work-per-account-request.md) (2026-10-28): a merge moves at most 10,000 Emails and Thread references, and past that nothing merges.

## Measurements

SQLite bytes per Email after delivery and an FTS `optimize`, `node:sqlite`, 5,000 to 50,000 Emails per store (2026-10-15). The cost is linear in Email count.

| Mail | SQLite B/Email | Emails at 10 GB | Emails at the 5 GB default soft Quota (R2 counted) |
|---|---:|---:|---:|
| Text, 1.5 KiB header, 2 KiB body | 9,468 | 1,056k | 383k |
| Text, 2 KiB header, 10 KiB body | 18,875 | 530k | 160k |
| Text, 4 KiB header, 32 KiB body | 44,041 | 227k | 62k |
| Mixed corpus, 8% attachments of 100 to 400 KB | 6,872 | 1,455k | 81k |

`fts_docs` is most of it for text mail (12.3 KB of the 18.9 KB per Email). Attachment contents are never indexed, so attachment-heavy mail reaches the Quota long before 10 GB of SQLite. Workers' `databaseSize` may allocate differently from host SQLite, and no real personal mailbox has been measured.
