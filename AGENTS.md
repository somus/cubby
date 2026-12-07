# Agent notes for Cubby

Read the root README first for what Cubby is, then CONTRIBUTING.md for the checks and how each is judged (exit codes).

## Hot paths carry pinned work budgets

These files are hot paths. A change to one of them runs the perf budget suite (CONTRIBUTING.md "Performance budgets"):

- `packages/jmap/src/mail/`: `email-query.ts`, `email-get.ts`, `email-render.ts`, `email-set.ts`, `snippet.ts`,
  `paging.ts`
- `packages/store/src/store.ts` and every `*-store.ts` module it delegates to, with `core/transaction.ts` (the
  commit), `mail/lookups.ts` and `mail/write-steps.ts`: delivery (`mail/email-store.ts`) and the mutation paths
  above all; and `mail/email-query.ts` (Email/query's SQL)
- `packages/store/src/contacts/`: `cards.ts`, `card-query.ts` and `card-resources.ts` (Contact card writes,
  ContactCard/query's SQL, and CardDAV's member, lookup and sync reads)
- `packages/store/src/calendars/`: `calendar-events.ts`, `calendar-query.ts` and `calendar-resources.ts` (event
  writes, CalendarEvent/query's expansion, and CalDAV's member, lookup and sync reads)
- `packages/calendar/src/`: `expand.ts`, `rrule.ts`, `tz.ts` (the recurrence engine and time zones every expansion runs)
- `packages/sql/src/`: every statement of the store and the Directory runs through its `Db`, guard and transactions
- `packages/worker/src/account/`: `account-do.ts` (jobs and the alarm), `jobs.ts`, `send.ts`, `delivery.ts`
- `packages/mime/src/`: `parse.ts`, `headers.ts`, `part.ts`, `scan.ts`
- `packages/imap/src/`: every IMAP command is parsed and every response serialized here; its perf flows are the IMAP
  session's, and the parser's own counted-work check is `test/property.test.ts`
- `packages/smtp/src/`: every SMTP command is parsed, every message's DATA un-stuffed and every reply serialized here;
  its perf flows are the SMTP session's, and the parser's own counted-work check is `test/property.test.ts`
- `packages/dav/src/`: every CalDAV and CardDAV request body is parsed and every multistatus written here; its perf
  flows are the `CardDAV:` and `CalDAV:` flows, and its parser's counted-work check is `test/property.test.ts`
- `packages/vcard/src/`: every CardDAV read writes a card's vCard here and every PUT reads one; its perf flows are the
  `CardDAV:` flows
- `packages/calendar/src/`: `caldav.ts`, `ical.ts`, `ical-map.ts`, `ical-reading.ts`, `ical-write.ts`, `jcal.ts` and
  `jsprop.ts`, where every CalDAV read writes an event's iCalendar and every PUT reads one; their perf flows are the
  `CalDAV:` flows
- `packages/worker/src/push/push-hub-do.ts`, `packages/worker/src/directory/directory-do.ts`
- `packages/worker/src/account/dav.ts`: the Account's `dav` dispatch, every CalDAV and CardDAV read and write (ADR
  0061)
- `packages/worker/src/dav/`: `carddav.ts`, `caldav.ts` and `query.ts`, every CalDAV and CardDAV request after the
  parser and its calls into the Account
- `packages/worker/src/imap/session.ts`: every IMAP command after the parser, and its calls into the Account
- `packages/worker/src/smtp/session.ts`: every SMTP command after the parser, its R2 put and its calls into the
  Account

For such a change:

1. Run `bunx vitest run --project worker-workers perf-budgets` before and after the change.
2. Put the before and after counts of every flow that moved in the commit message or PR description.
3. A change to `packages/worker/perf-budgets.json` (`bun run perf:pin`) or `packages/worker/bench-baseline.json`
   (`bun run bench:all --update`) is a re-pin: its commit message justifies each number that grew.

## Tests count work

A performance test asserts on counted work: statements, rows read or returned, bytes, calls, header bytes scanned.
Wall time is benchmark output only, never an assertion: inside a Durable Object `Date.now()` advances only across I/O,
so a regression in SQL or CPU work alone is invisible in time.

## Before you change

- Memberships, uids, Changes or Tombstones: read ADR 0012 and `packages/store/src/invariants/invariants.ts`; the
  guard test keeps UIDs and MODSEQ increasing and a Tombstone behind every Membership removal.
- A store mutation: it runs in one synchronous transaction; anything it needs from I/O is read before it opens.
- A store or Worker migration: it runs in the first wake after the deploy and must fit it (ADR 0052). Run the
  migrations bench (`bun run --cwd packages/store bench:v8 migrations`) and add its result to
  `packages/worker/bench-baseline.json`; a rewrite of rows is a job that runs a page an alarm, never the migration.
- Inbound delivery: the R2 write is the point of acceptance and comes before the Account commit (ADR 0005).
- Domain setup: Cubby edits only the DNS records and routing rules it created (ADR 0017).
- Observable JMAP behaviour: check `docs/jmap-conformance.md` and update its item in the same commit; observable IMAP
  behaviour, `docs/imap-conformance.md`; observable SMTP submission behaviour, `docs/smtp-conformance.md`; observable
  CardDAV behaviour, `docs/carddav-conformance.md`; observable CalDAV behaviour, the iCalendar mapping included,
  `docs/caldav-conformance.md`.

## Where each kind of fact lives

- A decision with a trade-off: a new ADR in `docs/adr/`, numbered next.
- A domain term: `CONTEXT.md`.
- An operator procedure: `docs/ops/`.
- A departure from a JMAP RFC or a conformance result: `docs/jmap-conformance.md`; for IMAP,
  `docs/imap-conformance.md`; for SMTP submission, `docs/smtp-conformance.md`; for CardDAV,
  `docs/carddav-conformance.md`; for CalDAV, `docs/caldav-conformance.md`.
- A platform fact learned by experiment: a comment next to the constant or code it explains, with the date measured.
- A package's caller contract or policy the code cannot show: that package's README.
- What each route into Cubby (JMAP, IMAP, the CLI, MCP, CalDAV, CardDAV) can do: `docs/parity.md`.
- What each MCP tool takes, returns and needs: `docs/mcp.md`, in the same commit as the change; its test checks the
  inputs and annotations.
- What each admin HTTP route takes, returns and needs: `docs/admin-api.md`, in the same commit as the change; its
  test checks the route list and the required fields.
- What an Operator or builder will notice in a release: `CHANGELOG.md`.
- An install or upgrade procedure: `docs/install.md`, `docs/upgrading.md`.

What the code already shows (schemas, constants, command lists, file maps) stays in the code only.

## Commits

Small, focused commits in the style of `git log`. Commit messages and PR descriptions carry no AI attribution:
no Co-Authored-By trailer for an assistant, no "Generated with" line, no mention of an AI tool.
