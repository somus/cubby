# A request's full-text searches share a budget of index pages

Status: Accepted, amended by ADR 0048 (decided 2026-10-27)

Decided 2026-10-27 by the owner ("option 3" of the search CPU note), after the reset below was verified on
staging.

Amended by [ADR 0048](0048-scans-share-the-search-budget.md): IMAP's substring and HEADER scans and JMAP's header
conditions spend the same budget.

## Context

About 1 s of JavaScript CPU within one incoming request to a Durable Object replaces its isolate: in-memory
state is lost, WebSockets are dropped, and calls in flight fail with "Durable Object reset because its code was
updated." It happened in every region, over RPC and `fetch()`, with `cpu_ms` at 300000, at 500 or unset. Yielding
within the request does not help; separate incoming requests do not add up. Synchronous SQLite CPU is mostly exempt
in weur and enam, but in apac it reset about half the time from about 1.1 s. Workers Logs records such invocations
as `ok` (staging, 2026-10-27).

The Account is one Durable Object, and full-text search was its largest CPU a client could ask for. At 250k
Emails of Zipf text three times the size of the bench fixture, in local workerd: 8 three-letter prefixes ORed took
450 ms, 16 1.4 s, 64 5.3 s, as each ORed condition built its own list of matches; with `hasKeyword $seen` beside
them, 64 took 11 s; 64 prefixes ANDed in one condition 837 ms; SearchSnippet/get of 500 ids with 64 ORed prefixes
6.6 s, as it searched the index once per 90 ids. The 64-word cap and the per-prefix page guard (`PREFIX_PAGES`)
bounded memory, not CPU.

## Decision

- **One MATCH for ORed text.** Text conditions ORed in a JMAP filter, under OR or NOT, beside other conditions or
  not, are one FTS5 MATCH expression, as ANDed ones already were. An OR of text inside an AND joins the AND's
  MATCH when the AND has a full-text condition of its own or nothing else; beside other conditions alone it stays
  one list, so a Keyword the AND names can still seed the candidates. IMAP ORed BODY and TEXT keys are one MATCH
  too, and the top-level ones drive the statement as one. Results are the same: property tests compare random
  filters and key trees with one list per condition, with prefixes and with whole words only.
- **SearchSnippet/get searches the index once per call**, not once per 90 ids.
- **The prefixes of one search share the prefix guard's 2,400 pages.** FTS5 merges every prefix of a MATCH in
  memory at once, and the smallest single prefix that ran SQLite out of memory spanned 4,944 pages; now that ORed
  conditions are one MATCH, the first prefixes of a search keep their prefix search up to 2,400 pages in all, and a
  later one is searched as a whole word, as one past the cap alone always was. Not measured: whether three
  prefixes of 2,400 pages each in one MATCH run out of memory; the cap makes that shape impossible instead.
- **A budget per Account request.** The full-text searches of one request into the Account share
  `SEARCH_PAGES`, 9,000 leaf pages of the index (about 36 MB): a JMAP call (Email/query, Email/queryChanges,
  SearchSnippet/get), each a request of its own since ADR 0049, an IMAP SEARCH, and the EmailPush filters of one
  delivery's request.
  A search is charged, before it runs, from the MATCH expressions it will run:
  - each token occurrence, a phrase's included and counted again each time it is written, at the pages it spans
    in the index (`fts_idx`, every form the index may store it in), at most four times the pages of the rarest
    operand of its AND, as FTS5 steps an AND by seeking;
  - a lookup per token: 50 pages for a word, and for a prefix 50 plus 1.2 times its pages, the merge of its terms
    into one doclist, charged whole whatever the AND (calibrated on 2026-10-28: the time a prefix adds beyond its
    matches' rows was about 1 ms at 12 pages, 2.2 ms at 37, 6.4 ms at 150 and 49 ms at 1,250, against about
    37 µs per page charged);
  - for each list SQLite builds into an IN index and probes for every Email or Membership the statement steps,
    its rows over 64 (at most every Email id and the most matches its pages hold) and its probes, every Email id
    over 200 (64 short lists under NOT took 1.73 s over 225k Memberships); a text search sorted other than by
    date, collapsed to Threads, paged from an anchor, read whole (Email/queryChanges) or walked by date to a page
    from position 20,000 on (or from the end) sorts, collapses or probes every row, and its own list pays the
    same; paged from an anchor or read whole, its rows twice, to rank and to page (a word in every Email,
    anchored, took 306 to 349 ms in one call);
  - for a list stepped through once, its rows alone, no probes: every other text search's own list, which it
    counts, walks or joins (a word in every Email, 311 pages, ran 16 times in one request from position 200,000
    in 2.4 s on its pages alone), and the MATCH that drives an IMAP SEARCH, whose hits are each answered;
  - the own list's rows over 96 again for each other condition the search ANDs (a Keyword, a Mailbox, dates,
    sizes; IMAP's other keys), as each is tested on every row it steps, about 0.4 µs a row: `"example"` with
    Archive and three `notKeyword` took 593 ms in two calls from position 190,000;
  - twice, for a JMAP plan whose lists may be read once to count and once to page; for EmailPush, once per Email
    probed.

  Past what is left, or when the index cannot tell its size, the search is refused with the errors that already
  exist: `unsupportedFilter` in JMAP (as for the 64-word cap), `NO [LIMIT]` in IMAP, and an EmailPush filter that
  matches nothing, logged as `emailPushFilterRefused`.
- The target is the worst search a client can send keeping an Account request at or under about 330 ms of CPU at
  250k Emails, a third of the reset, leaving room for the request's other work and for apac's SQLite. The budget
  met it in the bench, Zipf text three times the fixture's with English at the top of the ranks, with shapes
  built to exploit each charge (many short prefixes, prefixes at the shared 2,400-page cap, prefixes ORed with
  `$seen`, collapsed and sorted by subject, lists under NOT, anchors, deep positions, conditions tested per row, a
  request repeating one call 16 times): the dearest allowed request took 287 ms, two calls of a word in every
  Email from position 19,999 (the numbers are in the constants' comments, `packages/store/src/mail/email-query.ts`). The bound is empirical: a calibrated estimate, checked on 2026-10-28
  against shapes built to exploit each charge, not a proof.

## Consequences

- A broad search of a large Account is refused where it used to run for seconds. At 250k Emails of the bench's
  text, 64 common words ORed fit, or 64 short prefixes, a phrase of `the` twice but not eight times, and an IN
  list costs about a seventh of the budget in probes at 250k Emails: in the bench at most two lists of common
  terms fit.
  A word in every Email runs once or twice per request, its first page or its total, once beside `$seen`
  (about 120 ms), and is refused with more conditions or from an anchor.
- Ordinary searches fit: "status of the invoice" as Email/query and SearchSnippet/get in one request is charged
  2,182 pages at 250k Emails (653 at 50k) for its query, and a sentence of twelve words 4,123 (1,453 at 50k);
  both pairs fit, in the whole Account and within the Inbox.
- Calls of one JMAP Request no longer compete (ADR 0049): each has the budget to itself, so an Email/query and a
  SearchSnippet/get of the same filter each run within it, in requests of their own.
- The charge is an estimate read from the index's segment index: two seeks per segment and form, one statement
  per search and one more per IN list. Every search with text costs one or two statements more than before.
- The calibration is from one corpus and local workerd. A corpus whose terms cost more per page than the bench's
  would pass the target; the per-term charges are where to tune it.
- **The per-request target is not met while scans sit outside the budget**, a tracked follow-up. A JMAP `header`
  condition scans the candidates' header blocks with no cap at all, about 1 to 1.5 s at 250k Emails; IMAP's
  substring keys (SUBJECT, FROM, TO, CC, BCC, HEADER) scan the Mailbox's rows up to their own cap of about half a
  second, on top of the text budget: `OR OR SUBJECT x FROM x BODY "of the"` took 844 ms at 250k Emails and 173 ms
  at 50k. SearchSnippet/get's `snippet()` and `highlight()` work on the rows it marks is not charged either, and
  was not measured apart from the search. Resolved by ADR 0048.
