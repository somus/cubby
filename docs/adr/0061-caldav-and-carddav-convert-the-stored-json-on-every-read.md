# CalDAV and CardDAV serve the stored JSCalendar and JSContact, converted on every read

Status: Accepted, amended by ADR 0062 and ADR 0063 (decided 2026-12-01)

Decided 2026-12-01 by the owner.

## Context

Calendars and contacts are served over JMAP only (ADR 0025, ADR 0027), so Bulwark is their one practical client;
ADR 0027 D7 left Apple Calendar, Thunderbird and DAVx5 out. The owner wants Apple Calendar and Contacts on macOS and
iOS to use Cubby's calendars and contacts, and Apple's apps speak only CalDAV (RFC 4791) and CardDAV (RFC 6352).

Both stores were kept ready for this:

- a nullable `href` on `cards` and `calendar_events` (migrations v17 and v20,
  `packages/store/src/core/migrations.ts:1010` and `:1139`);
- removal records per collection for RFC 6578 sync (`card_removals`, `calendar_event_removals`);
- the JSContact and JSCalendar rules in `packages/store` and `@cubby/calendar` rather than in `packages/jmap`.

RFC text checked on rfc-editor.org:

- RFC 4791 §5.3.4 makes `DAV:getetag` a strong entity tag on every calendar object resource. It forbids a strong ETag
  on a PUT whose stored data is not the octets sent.
- RFC 4791 §2 and §7.8 to §7.10 require every calendaring report, `CALDAV:free-busy-query` included.
- RFC 6352 §3 requires vCard 3.0 as a media type, and §8.6 and §8.7 require `addressbook-query` and
  `addressbook-multiget`.
- Both RFCs reject a second resource with a UID already in the collection (RFC 4791 §5.3.2.1, RFC 6352 §6.3.2.1).

## Decision

### The stored JSON stays the only truth, converted on every read

- **No copy of the client's bytes.** A GET, a multiget or a query writes vCard or iCalendar from `cards.cardJson`
  and `calendar_events.eventJson` each time. What does not map is kept in the JSON:
  - vCard properties in `vCardProps` and JSPROP (RFC 9555 §2.15, §3.2.1), as `cubby account import-contacts` keeps
    them today;
  - iCalendar properties and components in the `iCalendar` property of draft-ietf-calext-jscalendar-icalendar
    (§5.1, revision 32 of 2026-12-01), its `properties` in jCal form.

  Both are unknown properties the stores already preserve (ADR 0025, ADR 0027).
- **Rejected: storing the raw object beside the JSON.** It would give byte-exact round-trips and keep a PUT's ETag.
  Against that, it needs a column and a migration that grows every row. It also doubles what counts against the
  128 MiB of card JSON and the event bytes an Account may hold. And it drifts from the JSON whenever JMAP edits the
  object: every JMAP write would have to rewrite or drop it.
- **A PUT returns no ETag when the stored form differs from the bytes sent** (RFC 4791 §5.3.4, which RFC 6352
  §6.3.2.3 mirrors), which is almost always. The client then fetches the resource to learn the ETag and the stored
  form.
- **ETag is `"<updatedChange>"`** of the resource's rows (the largest, for a resource of several events of one uid).
  When a User other than the owner keeps own values of an event (ADR 0027, CAL2), that User gets
  `"<updatedChange>.<updatedAt>"`. The `updatedAt` is that of their `calendar_event_user` row, so their own edit
  moves their ETag and nobody else's. Since v1 serves only the owner (below), only the first form is sent, but the
  form is fixed now.
- **A tzdata change keeps the ETag.** The written iCalendar carries a VTIMEZONE built from the Intl tables (ADR 0027,
  outbound iTIP). So a Cloudflare release with new tzdata can change a resource's bytes under the same strong ETag.
  This is accepted, because:
  - the event did not change;
  - every TZID is an IANA name the client resolves with its own tzdata (Apple's apps do);
  - the offsets that change are the ones the client would apply anyway.

  Folding a tzdata version into the ETag would make every client refetch every event at each release. And workerd
  exposes no tzdata version to fold. docs/caldav-conformance.md records the kept ETag as a Deviation.

### A pure `@cubby/dav` package and a `dav` RPC on the Account

- **`packages/dav`, with no I/O**: a namespace-aware XML parser written in-house, the multistatus writer, and a
  registry of the properties each resource type answers, with how. No dependency fits ADR 0018: `fast-xml-parser`
  does not resolve namespaces, which every DAV body depends on, and `saxes` is ISC. The parser refuses a DOCTYPE, and
  so every entity beyond the five predefined ones. It bounds the body (1 MiB), the depth (32) and the element count
  (10,000) by a meter, as `packages/imap` and `packages/mime` do.
- **One `dav(ctx, op)` RPC on the Account object**, beside `imap` and `smtp` (`account-do.ts:2537`, `:2609`). It has
  a discriminated `DavOp` and a contract number answered `stale` as ADR 0034 does; a stale answer is a 503 with
  `Retry-After`. Each op runs in the operation queue and is one Account request under ADR 0044's bounded work,
  ADR 0047's parse allowance and ADR 0049's per-call accounting. Reads use the hedged policy; writes go once.
- **Routes in the Worker under `/dav/`** on the canonical host: `/dav/principals/<accountId>/`,
  `/dav/<accountId>/calendars/<calendarId>/` and `/dav/<accountId>/addressbooks/<bookId>/`, by JMAP ids, so a
  shared Account later fits the same tree. `/.well-known/caldav` and `/.well-known/carddav` redirect (301) to
  `/dav/`. A collection's href ends in a slash.
- **Auth is the edge's Basic auth with an app password**, scoped as ADR 0056 does. A read-only password gets 403 on
  every write (PUT, DELETE, PROPPATCH, MKCALENDAR, MOVE), checked at the edge before the Account, as JMAP's
  `isReadOnlyMethod` (`packages/jmap/src/methods.ts:188`) is. A password whose scope leaves out the Personal Account
  gets 403 on everything, as IMAP refuses it a login. `/dav/` answers no CORS: every DAV method but GET needs a
  preflight, so a browser's cached Basic credentials cannot ride a cross-site request.

### What a client sees

- **The client floor is `getctag` and ETags**; sync-collection (RFC 6578) is offered on top. Apple's apps poll a
  collection's `CS:getctag` and fall back to a Depth 1 PROPFIND of ETags.
- **macOS Contacts** needs `getctag` and a PROPPATCH-able `CS:me-card`, and syncs only the first address book, the
  default book listed first. The me-card is a `meta` key of the Account, read by CardDAV alone, so it travels with
  a backup and a move and needs no migration.
- **iOS Calendar** runs `calendar-query` with a time range, then `calendar-multiget`. The time range reads the
  event envelope ADR 0027 keeps and expands within its limits.
- **The iOS principal properties** (`calendar-user-address-set`, `schedule-inbox-URL`, `schedule-outbox-URL` and the
  like) are answered, each with an empty value or 404 in the propstat, never failing the PROPFIND.
- **The `DAV` header** (`1, 3, calendar-access, addressbook`) goes on OPTIONS and on every PROPFIND response.
- **Sync tokens are scoped to one collection**: a URI naming the collection and the change counter. A token from
  another collection, or below the collection type's removal floor (`card_removal_floor`,
  `calendar_event_removal_floor`), is `DAV:valid-sync-token` (403), and the client resyncs in full.
- **A collection's ctag**: an address book's is the Account's ContactCard and AddressBook states, since `cards`
  carries no book. A Calendar's is the largest of its own `updatedChange`, its events' and its removal records',
  each one index seek.
- **Resource names.** A PUT keeps the name the client chose in `href`. A row with no `href` (made over JMAP, or
  before this ADR) is served at `<id>.vcf` or `<id>.ics` from its JMAP id. A PUT that would create a new resource
  under a name of that form is refused (403), so a chosen name never shadows a derived one. A card's name is one
  name in every book it is in. An event resource is every row of one uid in one Calendar (a base event and the
  instance rows a received invitation may add), all sharing its `href`.
- **UIDs stay unique in the whole Account**, as both stores already hold. That is stricter than the collection
  RFC 4791 and RFC 6352 require: a PUT with a UID another collection holds is `no-uid-conflict` naming that
  resource. Changing a resource's UID by PUT is the same precondition.
- **MKCALENDAR, PROPPATCH and DELETE of a Calendar** map to Calendar/set's rules:
  - the default cannot be destroyed (403);
  - only VEVENT is accepted (`supported-calendar-component-set`), so iOS cannot make a Reminders list here.

  Address books cannot be made or deleted over CardDAV in v1 (403); Apple's apps do not ask. MKCALENDAR never
  reaches the Worker on Cloudflare (below), so in practice a Calendar is made in Bulwark or over JMAP.

### CardDAV ships first, then CalDAV

- **vCard moves into a shared package** (`packages/vcard`, from `packages/cli/src/vcard.ts`), used by the CLI and
  the Worker. It gains a vCard 3.0 writer, which RFC 6352 §3 requires and Apple's apps send and expect. A client's
  `Accept` or the `address-data` request picks 4.0 or 3.0; 3.0 is the default. Apple's groups,
  `X-ADDRESSBOOKSERVER-KIND:group` cards with `X-ADDRESSBOOKSERVER-MEMBER`, map to JSContact group cards
  (`kind: "group"`, `members`) and back.
- **The iCalendar writer gains a CalDAV shape** beside iTIP's (`packages/calendar/src/ical-write.ts`): no METHOD,
  VALARM written from `alerts`, and the `iCalendar` passthrough written back. The parser (`ical.ts`, `ical-map.ts`)
  fills the passthrough instead of dropping what it does not map.

### The schema migration: indexes for href and sync

The next store migration (owner-approved; v37) adds indexes and nullable columns and rewrites no rows:

- `cards (href)`, unique where `href IS NOT NULL`, and `cards (updatedChange)` for an address book's sync, which
  reads the Account's changed cards and keeps those in the book.
- `calendar_events (calendarId, href)` where `href IS NOT NULL`, not unique, since the rows of one uid share their
  href. The store keeps one uid per href in a Calendar, and the guard test holds it.
- `calendar_events (calendarId, updatedChange)` for a Calendar's sync and ctag. It replaces
  `calendar_events_calendar` (`calendarId` alone), which it covers as a prefix, so an event write still updates one
  index for the Calendar. Every read that used the old index keeps its plan on the new one's prefix
  (`packages/store/test/card-resources.test.ts`).
- An `href` column on `card_removals` and `calendar_event_removals`, added in slice 3. A removal record kept only the
  row id, and a destroyed card's or event's row, with its `href`, is gone. So a sync could not name a resource by
  the name its client chose.
  - A record keeps the name the resource had when it left.
  - Existing records read null and are named by the derived `<id>.vcf` or `<id>.ics`.
  - The records of an Address book being destroyed keep no name, as no client syncs that book again.
  - The event records' name is written from slice 6, when events get one.

The migration fits a wake under ADR 0052: index builds over 25,000 cards and 50,000 events, every `href` null. The
migrations bench seeds `cards` at design scale but not `calendar_events`, so the slice adds that seed first. The
result goes into `packages/worker/bench-baseline.json`:

- 226,268 rows read, 75,007 written and 12 statements;
- 452k units of the 1.2M budget;
- 28 ms in local workerd (2026-12-02).

No earlier migration's counts moved with the new seed.

### Discovery

- `discoveryRecords` (`packages/worker/src/admin/cloudflare.ts:175`) adds these always, as it adds `_jmap._tcp` and
  its route:
  - `_caldavs._tcp` and `_carddavs._tcp` SRV records (RFC 6764) to the canonical host on 443;
  - `<domain>/.well-known/caldav*` and `<domain>/.well-known/carddav*` Worker routes.

  They are added always because CalDAV and CardDAV are HTTPS on the Worker and need no `mail.host`. They are
  discovery records under ADR 0017 and ADR 0045: created and owned by Cubby, and never drifting. Under those ADRs, a
  foreign record at the name is left alone with a plan warning. No TXT `path` record is added: RFC 6764 has clients
  try the well-known URI when there is none.
  Superseded for the SRV records by [ADR 0062](0062-https-services-get-no-srv-records.md) (2026-12-02): neither
  `_caldavs._tcp` nor `_carddavs._tcp` is published, since Cloudflare rewrites an SRV target that is proxied; the
  well-known routes stay.
- `cubby address mobileconfig` adds `com.apple.caldav.account` and `com.apple.carddav.account` payloads for the
  canonical host and the same app password. Its refusal under ADR 0045 is unchanged.

### Scope of v1

v1 serves the authenticated User's Personal Account's own Calendars and Address books, VEVENT only. Each of these
needs a later ADR of its own:

- Shared collections, other Accounts the User holds Grants on, and proxy delegation.
- RFC 6638 implicit scheduling. iOS sends no invitations without it; an event PUT with attendees is stored, and no
  message is sent. Invitations received by mail are still applied (ADR 0032) and show in Apple Calendar.
  Superseded by [ADR 0063](0063-caldav-writes-schedule-on-the-server.md) (2026-12-03): CalDAV writes schedule on the
  server, and the principal advertises `calendar-auto-schedule`.
- VTODO and Reminders: Cubby stores no tasks.
- Free/busy beyond what RFC 4791 requires. `CALDAV:free-busy-query` is a MUST (§7.10), so it is answered on a
  Calendar collection from the busy periods Principal/getAvailability already expands (`busyPeriods`,
  `packages/store/src/calendars/availability.ts:283`), for the owner only. The RFC 6638 outbox POST is not offered.
  Superseded by [ADR 0063](0063-caldav-writes-schedule-on-the-server.md) (2026-12-03): a POST to the outbox is a
  free/busy request.
- Attachments: a VEVENT with an inline BINARY `ATTACH` is refused (403), as JMAP refuses attachments by `blobId`
  (ADR 0027). A URI `ATTACH` is kept.

### Limits

- Every member listing (a Depth 1 PROPFIND, `calendar-query`, `addressbook-query`, sync-collection) is read from the
  Account in pages of at most 1,000 resources a call, as IMAP pages (ADR 0034). Sync-collection answers at most
  1,000 changes, then truncates as RFC 6578 §3.6 allows (507 on the collection and a token to continue).
- A multiget names at most 1,000 hrefs and reads its bodies in pages of at most 4 MiB of JSON a call. Depth
  `infinity` is refused (`DAV:propfind-finite-depth`).
- A PUT body is at most 1 MiB, and the stored JSON keeps the existing limits (256 KiB a card or event, ADR 0025,
  ADR 0027).
- **New hot paths**, added to AGENTS.md with their perf flows as each slice lands:
  - `packages/dav/src/` (the parser and the multistatus writer);
  - `packages/vcard/src/` (both directions);
  - `packages/calendar/src/ical.ts`, `ical-map.ts` and `ical-write.ts` (now on every read);
  - the Worker's DAV routes and the Account's `dav` dispatch.

  The perf budget suite counts a 1,000-resource PROPFIND, a multiget, a sync-collection and a PUT of each type.

### Verification

- **CalDAV**: `caldav-server-tester` 1.8.0 (python-caldav, released 2026-10-30) runs against staging from the
  conformance harness, with a pinned table in `packages/conformance/expected/caldav.json` like the others. It is
  AGPL-3.0-or-later. It runs as a separate process from a pinned install and is never vendored, imported or copied
  from. ADR 0018 does not reach a tool used that way, as for the JMAP suites (`packages/conformance/README.md`).
- **CardDAV**: no maintained suite exists, so workerd tests over the routes plus a manual macOS and iOS checklist in
  `docs/checklists/`.
- `docs/caldav-conformance.md` and `docs/carddav-conformance.md` record departures and results, in the shape of
  `docs/imap-conformance.md`.

### Calendar server alerts stay unfired

ADR 0027's CAL7 stays as it is: no alert fires and `CalendarAlert` is never sent. Apple Calendar fires the VALARMs
the CalDAV shape writes, and Bulwark 1.17.1 computes alerts in the browser and never registers `CalendarAlert`, so
nothing would consume them.

### Slices

1. This ADR and the `@cubby/dav` core.
2. The shared vCard package with the 3.0 writer.
3. The migration and the `dav` RPC.
4. CardDAV.
5. The iCalendar round-trip.
6. CalDAV.
7. Discovery and the mobileconfig payloads.

## Consequences

- Apple Calendar and Contacts become clients of the Personal Account's calendars and contacts, and Thunderbird and
  DAVx5 likely too; D7 of ADR 0027 is superseded for CalDAV.
- Every DAV read converts JSON to text, so its CPU grows with the resources returned; the page limits bound it, and
  the perf budgets count it.
- A client never gets back exactly what it sent: property order, line folding, and anything the passthrough does
  not carry (none is known) come back as Cubby writes them. Clients refetch after each PUT.
- Each Domain gets two more SRV records and two more Worker routes at its next apply, and each plan reads two more
  SRV names: two more Cloudflare calls per apply. Superseded for the SRV records by
  [ADR 0062](0062-https-services-get-no-srv-records.md) (2026-12-02): neither is published.
- One more Account RPC and op contract to keep in step across a deploy.
- Rollback: the migration raises the schema version, so the rollback gate keeps an earlier build from serving a
  migrated Account.
- Cloudflare's edge answers MKCALENDAR itself (below), so Apple Calendar cannot make a Calendar over CalDAV; every
  other method the clients send reaches the Worker.

## Platform facts

- **Measured 2026-12-02 against staging**: Cloudflare's edge answers `MKCALENDAR` with 501 itself, with no Worker
  request id, so the method never reaches the Worker on a Custom Domain. PROPFIND, REPORT, PROPPATCH, OPTIONS,
  MKCOL, PUT, DELETE, MOVE, COPY, ACL and LOCK all reach the Worker. MKCALENDAR is a SHOULD (RFC 4791 §5.3.1), so a
  CalDAV server without it conforms. The consequence:
  - Apple Calendar cannot create a Calendar over CalDAV and shows the 501 as a failure;
  - the existing Calendars sync and their events are fully editable;
  - Calendars are made in Bulwark or over JMAP.

  docs/caldav-conformance.md records this fact as a Deviation when slice 6 writes that document.
- **Extended MKCOL (RFC 5689) is no fallback we can count on.** MKCOL reaches the Worker. RFC 5689 lets a client
  make a calendar with an extended MKCOL whose `resourcetype` names `CALDAV:calendar`. It allows that only once the
  server lists `extended-mkcol` in its `DAV` header, which the header above does not.

  No source found (2026-12-02) says Apple Calendar falls back to extended MKCOL after a refused MKCALENDAR. Nothing
  is built for it in v1, and slice 6's manual checklist records what macOS and iOS do against staging. If a client
  is seen to use it, offering it is a small addition.
- **OPTIONS gets 401 from the auth gate** today, with `WWW-Authenticate: Basic realm="cubby", Bearer realm="cubby"`
  (`packages/worker/src/http/auth.ts`). Neither RFC 4791 nor RFC 6352 asks for OPTIONS without credentials. A
  client answered 401 with a Basic challenge sends the request again with credentials, as Apple's apps do for
  PROPFIND. The only unauthenticated OPTIONS a server must answer is a CORS preflight, and `/dav/` answers no CORS.
  So v1 keeps OPTIONS behind the gate.

  Slice 4's manual checklist confirms Apple's discovery (the well-known redirect, then PROPFIND and OPTIONS)
  completes with OPTIONS behind the gate. An OPTIONS answered without credentials would carry only the `DAV` and
  `Allow` headers, never a resource's properties.
