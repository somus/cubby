# A request's scans share its full-text search budget, charged at the dearest content a sender can write

Status: Accepted (decided 2026-10-29)

Decided 2026-10-29, from items 3 and 4 of the CPU audit of 2026-10-27. Amends [ADR 0043](0043-full-text-searches-share-a-budget-per-request.md).

## Context

About 1 s of JavaScript CPU in one request replaces the Account's object, and the target is at most about 330 ms
per client-triggerable request at 250k Emails (ADR 0043). ADR 0043 budgeted the full-text index and left the scans
outside it, a tracked follow-up:

- IMAP SEARCH's substring keys (SUBJECT, FROM, TO, CC, BCC) and HEADER test each candidate row in JavaScript.
  - These keys were capped at 250,000 rows or 96 MiB of the columns they read.
  - The cap counted once per row, whatever the number of keys. So a search of thousands of HEADER keys (up to 64 KiB
    of line and 256 KiB of literals) decoded each block once per key with no bound.
  - One key at the cap took about half a second.
  - The cap sat on top of the full-text budget: `OR OR SUBJECT x FROM x BODY "of the"` took 844 ms at 250k Emails.
- A JMAP `header` condition with no narrowing condition read every Email's header block with no cap. That took 3 s
  at 250k Emails with `Received` in every block (workerd, 2026-10-29), and each further header condition multiplied
  that cost.

What a scan costs turns on what a sender wrote, not on its bytes alone. Over 10k Emails of 2 KB header blocks:

- For ordinary headers (29 fields), one HEADER key took 11 to 20 µs a block.
- For blocks of `X:` fields ended by a bare LF (667 fields), one HEADER key took up to 196 µs.
- Encoded words took about 1.2 µs each. In a charset label the runtime does not know, they took 46 µs each, as each
  threw from the TextDecoder constructor.

A subject of 400 U+FDFA, which NFKD writes as 18 characters each, took 23 µs to case-map. An ASCII subject of 43
characters took about 2 µs, nearly all of it the row.

## Decision

### One budget

A scan spends the same `SEARCH_PAGES` (9,000 pages, about 330 ms) as the request's full-text searches. The budget a
scan spends is:

- For an IMAP SEARCH, the SEARCH's own budget, after what its BODY and TEXT keys took.
- For a JMAP call, the call's own budget, as each call is a request into the Account of its own (ADR 0049).
- For one delivery's EmailPush filters, an equal share of one budget each. So a filter whose headers a sender made
  dear cannot leave the others nothing, whatever their order.

### Charged per key, before the row is tested (`scanPages`)

Each row a key or condition reads is one test, with the bytes of the column it reads, once per key. Bytes come at
two rates:

- ASCII subjects and address lists at 3,000 a page.
- Header blocks and other subjects and address lists at 300 a page, the dearest content measured.

Email/query charges each candidate a test of its own beside one per header condition, for its sort and SQL columns.

A scan stops where the budget runs out, as for a full-text search:

- IMAP answers `NO [LIMIT]`.
- Email/query and Email/queryChanges answer `unsupportedFilter`.
- An EmailPush filter matches nothing (`emailPushFilterRefused`).

### At most 32 substring and HEADER keys in one SEARCH

A SEARCH with more is answered `NO [LIMIT]` before any row is read. The budget bounds the CPU; the count turns away a
search no client sends before its first row.

### At most 64 keys or conditions, operators included (`SEARCH_KEYS`)

The limit holds in:

- An IMAP SEARCH (`NO [LIMIT]`).
- A JMAP filter, where each property of a FilterCondition counts (`unsupportedFilter`).

The other keys are tested or probed for every row and not charged. For example, `NOT UID n` written thousands of
times in one 64 KiB line tested each row thousands of times. 64 still lets a row be tested 64 times. The limit bounds
what was unbounded, not to the target.

### Conditions decided by a subquery are charged too (amended 2026-11-02)

Each of these runs a subquery or a probe for every row the statement steps, anywhere in the tree:

- IMAP's flag and KEYWORD keys.
- JMAP's `hasKeyword`, `notKeyword`, `inMailbox`, `inMailboxOtherThan` and Thread Keyword conditions.
- JMAP's Keyword sorts.

ORed, 63 of them took 4 to 6 s over 250k rows.

Before the statement runs, each is charged the rows it may step, at `TEST_ROWS_PER_PAGE`. That rate is 96 a page,
the rate a text search's own rows already paid for each condition. The rows charged are:

- In IMAP, the Mailbox's Memberships, a top-level UID set's, or an EMAILID's or whole Message-ID's, counted.
- In JMAP, every Email (the Memberships the Mailboxes count, below the next Email id), a small top-level ANDed
  Mailbox's Emails, a seeding Keyword's holders or a Message-ID's Emails. JMAP charges these once, though a count and
  a page may each step them.
- Beside a driving full-text search, the full-text search's own hits instead.

A sort's Comparators count toward `SEARCH_KEYS`. The estimate is the worst case, every row stepped, so a page that
would stop early is charged as one that reads to the end. Column comparisons (`\Deleted`, sizes, dates, MODSEQ) cost
a few nanoseconds a row and stay uncharged.

### A Thread Keyword test is a list built once

When the test ran per row against its own Thread, each row read every Email of its Thread. So cost grew with the
square of a Thread's size, which subject threading does not bound. At 250k Emails, one Thread of 5,000 unread Emails
took 3.1 s for `someInThreadHaveKeyword: $seen`.

SQLite now builds the Threads that have (or, for `all`, lack) the Keyword once. SQLite probes that list per row,
linear in the Account. A Thread condition or sort is charged a probe of each row and every Email once for its list.
The same Thread of 20,000 took 101 to 103 ms.

A query that pages from a Thread condition builds the whole list even when its first page would have stopped early.

A list of a viewer's own `$seen` is charged twice. That is because each Email the list reads looks up the viewer's
row and the shared Keyword (owner 164 to 168 ms, a User 198 to 243 ms).

A sharee's list reads the Memberships of the Mailboxes they read. The sharee's visibility is charged as a test of
each Email and a list of the visible ones:

- Uncharged, a sharee's Thread conditions took 354 to 422 ms for 5,208 to 7,813 pages.
- Charged, 327 to 330 ms are 9,115 and refused, and those admitted run at about 35 µs a page.

Each statement of a page (a count, an anchor's position, the page) builds its lists again. Rebuilding the lists
costs little beside the statement's tests of rows. A page from an anchor pays those tests twice, as it ranks every
row before it pages. For example, a sharee's `noneInThreadHaveKeyword: $flagged` with its total took 265 ms, from an
anchor 480 ms, now charged 13,021 pages and refused.

### A header field name of at most 998 characters and a searched value of at most 1,024

The name's limit is RFC 5322's line. The limits are `SEARCH_NAME_CHARS` and `SEARCH_VALUE_CHARS`, with the same
answers as above.

The limits exist because the name and value are matched against every row, and Email/query builds its probe's RegExp
from the name. A review found a name of about 32K characters failing to compile in V8 (`serverFail`); this was not
reproduced in Bun.

Email/query lowercases a header value once, not for each row.

### Cheaper worst cases, where cheap

- `unicodeCasemap` maps ASCII text with `toUpperCase`, the table's result for ASCII. That is 18 times faster for a
  70-character header value.
- The MIME decoder tries only the labels the Encoding Standard lists, each refused label once. The decoder keeps one
  decoder per label for whole decodes. So an unknown or a CJK charset costs what a known Latin one does. For example,
  HEADER over blocks of short GBK, Shift_JIS and ISO-2022-JP words alternating, at the most that fit, took 160 to
  200 ms.

### A whole Message-ID reads its stored id

Two forms read the stored id when their value is one whole msg-id (`<left@right>`, white space around it trimmed;
`wholeMessageId`):

- An IMAP `HEADER Message-ID` key at the top level of a SEARCH.
- A JMAP `header: ["Message-ID", value]` condition anywhere but under NOT.

Such a key or condition first narrows to the Emails whose stored id is exactly that msg-id, through the
`emails_message_id` index. The stored id (`emails.messageId`) is the first id of the last Message-ID field, angle
brackets dropped. The header is then tested on those Emails alone, and only they are charged.

Finding a message by its Message-ID is what clients send a HEADER search for. Such a lookup costs about 7 pages at
250k Emails (under 1 ms), where the scan would be refused.

This narrowing is a deviation. An Email whose header block holds the id is not found that way if its stored id
differs. That happens with a second Message-ID field, several ids in one, a malformed one, or another case.

### `unsupportedFilter`, not `tooLarge` or a new error

The reasons are:

- RFC 8620 §5.5 names `unsupportedFilter` for a filter "the server cannot process", asking the client to have the
  user simplify the search.
- `tooLarge` is a SetError of /set's create and update (RFC 8620 §5.3).
- ADR 0043 already answers a broad text search so (docs/jmap-conformance.md Q6).

IMAP's `[LIMIT]` (RFC 5530 §3) is for an operation that "ran up against an implementation limit of some kind".

## Consequences

The dearest search each shape lets through, at 250k Emails in local workerd (2026-10-29,
`packages/worker/test/workerd/search-scan.bench.ts`, medians of three, and their range):

| Search | Time |
| --- | --- |
| FROM over 93k typical Emails | 306 ms (295 to 307) |
| SUBJECT over 99k | 272 ms |
| HEADER over blocks of bare-LF `X:` fields | 258 ms |
| HEADER over blocks of encoded words in an unknown charset | 239 ms |
| Email/query over both kinds of block above | 226 to 243 ms |
| 32 HEADER keys | 236 ms |

SUBJECT or a header condition over all 250k is refused after 18 to 202 ms. Timings on this machine varied by up to a
quarter between runs. The bound is empirical, as ADR 0043's is.

- A refused Email/query has read at most one batch of 32 header blocks it does not match. Charging their length from
  SQL first would spare that copy. It would cost a statement more per batch on every scan: 32 more statements and
  2,000 more rows read for the 1,000 Emails of the perf flow. So the length is not charged from SQL first.
- **Header search reaches far fewer Emails.** Charged at the dearest content, a HEADER key or `header` condition
  reads about 1,300 Emails of 2 KB header blocks in one request. IMAP's cap allowed about 48,000. Ordinary blocks
  take about 17 ms at that point. A client narrows (a Mailbox, dates, a UID range, a Keyword) or is refused. Charging
  by fields and encoded words instead of bytes, or a header index (README, Known gaps), would raise that number.
- SUBJECT, FROM, TO, CC and BCC reach about 100k Emails of ASCII text per request, where the cap allowed 250k. A
  non-ASCII subject or address list costs about ten times as much per byte, so fewer of those.
- A call's text searches and scans compete. A SEARCH whose BODY key took most of the budget may be refused for its
  SUBJECT key. An Email/query's header condition may be refused after its own text conditions.
- Before the budget, an Email/query `header` condition was the only supported filter whose cost no limit bounded.
  The condition now fails as a broad text search does, on the Account's size rather than on load.
- **Three Keyword conditions reach a 250k Account** (`search-sql-keys.bench.ts`, 2026-11-02):
  - IMAP `UNSEEN` or one KEYWORD over 250k Memberships spends 2,604 pages.
  - Three NOT KEYWORD spend 7,813 and took 245 to 254 ms.
  - 61 Keywords ORed fit over 14,162 UIDs, 203 ms.
  - Email/query of three `hasKeyword` ORed with its total, the oldest Email alone matching, took 238 to 243 ms.
  - Email/query of `allInThreadHaveKeyword: $seen` ORed with a `hasKeyword`, one Thread of 20,000 unread, took 258
    to 290 ms.

  A fourth such condition is refused at that size unless a UID set, a Mailbox of at most 10,000, a seeding Keyword
  or a text search narrows it. Before that refusal, 4 NOT KEYWORD at that size had taken 307 to 362 ms. A Mailbox of
  2,000 ANDed with three `notKeyword` is charged 63 pages and took 2 to 3 ms.
