# Calendars keep JSCalendar 2.0 in the Account store and expand recurrences on read

Status: Partly superseded by ADR 0061, amended by ADR 0031 (decided 2026-10-22)

JMAP Calendars gives an Account Calendars and CalendarEvents, the events being JSCalendar Events. Bulwark has a full
calendar and expects the server to expand recurrences, so Cubby serves them.

Decided 2026-10-22 for slice 1, with the owner taking each recommended option. The options are numbered D1 to D7 where
this ADR records them. Checked for the decision:

- the draft text, on the IETF archive (draft-ietf-jmap-calendars-33, draft-ietf-calext-jscalendarbis-22);
- Bulwark's `lib/jmap/client.ts`, read on its main branch;
- the Fastmail suite's Calendar and CalendarEvent tests, read at the pinned commit.

This is slice 1 of five; the owner re-evaluates after it.

## Which text (D1)

- draft-ietf-jmap-calendars-33 and JSCalendar 2.0 (draft-ietf-calext-jscalendarbis-22): a single `recurrenceRule`, no
  custom `timeZones`, `version` "2.0". RFC 8984 is about to be obsoleted, and Bulwark and Stalwart speak this shape.
  Neither draft is an RFC yet; a re-check pass follows their publication.
- An event's `version` is "2.0"; a create without one gets it. `recurrenceRules`, `excludedRecurrenceRules` and
  `timeZones` are obsolete in 2.0 and refused, as is `method` on a stored event.

## Where calendars live

- An Account's Calendars and CalendarEvents are rows of its own store (`calendars`, `calendar_events`), under its change
  log and state strings, as Contacts are (ADR 0025). An event's JSON is kept whole: JSCalendar 1.7.4 says unknown
  properties MUST be preserved. Columns hold only what queries, limits and invariants read, recomputed from the JSON on
  every write.
- JSCalendar validation, the time zones, the recurrence engine and the iCalendar mapping live in a new package,
  `@cubby/calendar`, below the store: CalDAV and iTIP later need the same rules. The store owns the rows, the limits and
  the rules between events; `packages/jmap` maps JMAP's own properties (`id`, `calendarIds`, `isOrigin`,
  `baseEventId`, `utcStart`, `utcEnd`) and its PatchObject.
- An event is in exactly one Calendar (D4, `maxCalendarsPerEvent` 1): rights, default alerts and the time zone of a
  floating event then come from one place. Moving an event or destroying its Calendar writes a removal record
  (`calendar_event_removals`), as a card leaving a book does. JMAP never reads removal records. They are pruned on their
  own row cap with their own floor.
- A nullable `href` holds a CalDAV resource name once that layer exists; `updatedChange` is an ETag and the change
  counter a sync token.
- Every Account has a default Calendar named "Calendar". It is made as the default Address book is: by migration v20 in
  a store with Mailboxes, by `initialize` for a new Account, and by a restore repair. The default Calendar cannot be
  destroyed, as the default book cannot.
- No foreign keys and no FTS table, so backup, move, restore and erasure carry the new tables with no change of
  their own.

## Recurrences are expanded on read (D2)

### Envelopes

No table of instances is kept. Each event keeps an envelope: the UTC span from its earliest start to its last end, with
two days of slack each side. The envelope's end is null for a rule without end. A query reads the events whose envelope
meets its window, then expands each in JavaScript.

The slack absorbs floating times (up to 14 hours either way) and tzdata changes. A stored instance table would have to
be rewritten on every series edit and rebuilt on every tzdata change.

### The recurrence engine

The engine is in-house. That is because ADR 0018 rules out rrule's BSD licence without an amendment, and the MIT option
ships a Temporal polyfill. The engine's results are those JSCalendar 3.3.3.1 defines:

- each period's candidate days are filtered by every `byX`, then `bySetPosition`;
- `skip` is honoured;
- only the Gregorian `rscale` is accepted.

Amended 2026-10-23: where only a rule's `byMonthDay` or `byDay` can keep days, the days they name are the candidates
instead of every day of the period. Such a rule is a weekly, monthly or yearly rule with no `byWeekNo`, `byYearDay`,
`bySetPosition` or `byDay` counted within the period. The same filters check those candidates.

With those candidates the occurrences are the same, and the meter spends less per occurrence: some 55,600 to 16,500
candidates for a 77-day month of a 10k-event calendar. A property test holds the two paths to the same occurrences.

### Expansion limits

Limits that a crafted rule cannot pass, counted by a meter rather than timed:

- 1,000 instances per event and 10,000 per query;
- 200,000 candidates per query, every day or time a rule tries counting as one;
- a window of at most 400 days (`maxExpandedQueryDuration` P400D, `expandDurationTooLarge` beyond).

A query past a count is `cannotCalculateOccurrences`. A rule without `count` jumps straight to the window instead of
stepping from its start. At write, a rule's last end is found within the same budget; a rule that needs more gets an
open envelope.

One event spends at most 20,000 of a query's candidates. Past that, the event stands for its start alone. So an event no
meter can expand (iCalendar imports may still store one) cannot fail every query that reaches it.

Amended 2026-10-23: the window is at most 800 days (P800D). Bulwark Lite 1.17.1's free scroll, on by default, grows a
month view by up to 365 days a side and out to whole weeks, up to 784 days. It never reads `maxExpandedQueryDuration`
and shows an empty view on `expandDurationTooLarge`.

At 800 days, the counts above still bound the work. A realistic calendar of 2,000 events passes 10,000 instances at
the widest window; 500 events answer with some 2,250 occurrences.

Amended 2026-10-23: an expansion past 1,000 instances of an event or 10,000 in all is `invalidArguments`, in place of
`cannotCalculateOccurrences`. Its description is "the number of expanded recurrences exceeds ...".
docs/jmap-conformance.md CAL12 records the deviation.

Bulwark falls back on that shape alone, matching /expanded recurrences exceeds/i. In the fallback, Bulwark repeats the
query without `expandRecurrences` and expands the base events itself. A query that does not expand answers those base
events within the meter (each event stops at its first occurrence in the window).

Past the 200,000 candidates, an expansion stays `cannotCalculateOccurrences`. That is because that limit stops crafted
rules a client should not expand either.

The fallback is partial. Bulwark's expander stops at 500 occurrences an event, so a daily or finer series shows only its
first 500 from the window's start. The contact panel's upcoming year and remote search, which do not expand, get the
first 500 base events by their own start instead of occurrences. Both were empty before.

### Synthetic ids

Synthetic ids are `<id>_<recurrenceId as YYYYMMDDTHHMMSS>`: deterministic and stable across edits of other overrides. An
update through one is a patch of that override; a destroy excludes the instance, or drops an added one. Unknown and
malformed ids are `notFound`, which Bulwark's probe needs.

### Time zones

Time zones come from `Intl`; workerd embeds full ICU data and has no Temporal. Each zone's offsets are cached per
isolate as transitions per year, found by bisecting `Intl.DateTimeFormat` offsets, so an instance costs a binary search.
A local time in a gap or an overlap takes the offset before the transition (JSCalendar 1.5.5). tzdata follows
Cloudflare's releases. A zone is taken only in Intl's letter case, and the caches are bounded, so no spelling a client
sends grows the isolate.

## Limits

The limits are constants, as for Contacts:

- 100 Calendars and 50,000 events an Account;
- an event's JSON at most 256 KiB, 16 deep, 2,000 keys;
- 2,000 overrides and 100 participants an event;
- every date between 1900-01-01 and 2199-12-31.

Amended 2026-10-24 by [ADR 0032](0032-received-scheduling-messages-apply-behind-an-authentication-gate.md): an event
received from another organizer takes 500 participants and 16,000 keys.

## Scheduling, alerts, notifications and sharing in slice 1

### Scheduling messages

- Superseded by the outbound iTIP amendment below: `sendSchedulingMessages: true` on a change with anyone to tell is
  `noSupportedScheduleMethods`; iTIP is slice 2. iMIP is slice 3. Amended 2026-10-24: received scheduling messages are
  applied behind an authentication gate
  ([ADR 0032](0032-received-scheduling-messages-apply-behind-an-authentication-gate.md)).
- Superseded by the outbound iTIP amendment below: `replyTo` and the other scheduling properties are stored as sent,
  checked only as JSON. That amendment holds the organizer and `replyTo` to the Account's own. Before the server sends
  any scheduling message, `replyTo` needs its shape validated and its addresses restricted to the caller's own.

### Alerts and notifications

- Alerts are stored and returned; the server fires none, and Bulwark fires them itself. The `CalendarAlert` push type is
  accepted and never sent.
- Superseded by [ADR 0031](0031-objects-are-shared-per-collection-on-top-of-account-grants.md) and
  [ADR 0032](0032-received-scheduling-messages-apply-behind-an-authentication-gate.md), whose event writes and applied
  messages create CalendarEventNotifications: CalendarEventNotification is served empty. That is because nothing
  creates one until the server applies changes made by others.

### Per-user properties

Per-user properties (`keywords`, `color`, `freeBusyStatus`, `useDefaultAlerts`, `alerts`, and a Calendar's own) are one
value per Account (D3, a Deviation like K2): a Personal Account has one User. A per-user overlay after ADR 0015 comes
before server alerts, so one User dismissing an alert does not dismiss it for every other.

Amended 2026-10-23 (decided with ADR 0031): the per-user properties are each User's own, docs/jmap-conformance.md
CAL2. The Personal Account's owner keeps theirs in the shared rows and writes them with Changes every User sees. So the
owner's reads and writes run the statements they did.

Every other User has their own values in two tables:

- `calendar_user_state`: a Calendar's, JSON of what they set;
- `calendar_event_user`: an event's, the per-user properties of the base and of each override in one JSON a row, with
  their own `updated`.

These tables are read in the statement that reads the shared rows. For every other User, Calendar and CalendarEvent are
Own state types, with their own states as Mailbox and Email are.

Until they set one, they have the draft's defaults: the owner's name, color and time zone; unsubscribed, out of their
availability, no alerts. A User other than the owner who creates an event or a Calendar keeps its per-user values to
themselves.

A sharee's write is split. Their per-user values and, when that is all they change, their `updated` go to their row.
Anything else is the row's write, the owner's per-user values kept in it.

A Grant change forgets their Calendar rows with a Change each and their event rows with a floor on their CalendarEvent
state, as `forgetSeen` does. Event rows get a floor rather than a Change each because they may be an Account's worth.
One row an event rather than one an override: a read takes one probe an event. Nothing was migrated, as for
`isSubscribed` (ADR 0015).

After review:

- a sharee changes nothing of a private event, own values included (draft 5.7);
- an own override shows only on an occurrence the shared event still makes;
- own values of an event are capped at 4 KiB, as no tally counts them;
- a delegate's new event in a Personal Account seeds the owner's copy;
- a Shared Account's admin sets the name, color and time zone every User inherits (CAL2's Interpretations).

Amended 2026-12-08 (owner's choice): a Grant holder on a Shared Account without a value of their own is subscribed to
its Calendars, those made later by anyone too. That is as they are to its Mailboxes (ADR 0015, amended 2026-12-04). A
Grant holder on another User's Personal Account and a sharee without a value of their own stay unsubscribed. A team
Calendar was hidden in clients until each User subscribed by hand.

The default is read, never stored, from the Worker's `sharedAccount` on each call. Their own `isSubscribed` drives
nothing else: availability reads the Calendar rows, and no alert is sent.

### ParticipantIdentity

ParticipantIdentity is derived from the Account's Identities, `mailto:<email>`, so it follows S7: create, update and
destroy are `forbidden`, and only `onSuccessSetIsDefault` is kept, per User.

### Sharing

Calendars are shared by Account, through Grants (ADR 0001): `shareWith` is null, `mayShare` false and `myRights` follows
the Role. A User reading another's Personal Account, or any User of a Shared Account, is a sharee for `privacy`. For a
sharee:

- a private event shows only the properties JSCalendar 3.4.3 lists;
- a secret event does not exist;
- a sharee cannot set either.

Principals (and `getAvailability`) are slice 5 and need an ADR 0001 amendment.

Amended 2026-10-23 by [ADR 0031](0031-objects-are-shared-per-collection-on-top-of-account-grants.md): Calendars will be
shared per Calendar through `shareWith` on top of the Grants; Principals are answered at the edge. Amended 2026-10-24:
Calendars are shared per Calendar (ADR 0031's Calendar shares). Every change a User other than the owner makes to an
event's shared values is a CalendarEventNotification for the Calendar's other readers (migration v28).

### Event attachments

Event attachments by `blobId` are refused: holding them would need refcounts under ADR 0003.

### Outbound iTIP

Amended 2026-10-23, outbound iTIP: JMAP Calendars 5.9.2's rules are pure functions in `@cubby/calendar` beside an
iCalendar writer. The store queues each message as a `send` job of kind `itip` in the event change's own transaction,
so neither goes without the other.

Invitations to Users of this server leave through Email Sending and come back through Email Routing like any other (a
direct path between Accounts is a later option). No Sent copy is kept. Events organized here keep 100 participants.

One change sends to at most 100 addresses, and an Account to at most 200 distinct addresses a UTC day, a REPLY's
organizer included. A REPLY's organizer is included because a received event may name any organizer. Past either limit,
the change is `rateLimit` and nothing is written or sent, as on a refused sender or recipient.

At the origin the organizer and `replyTo` must be the Account's own. A change also queues at most 200 send jobs and 8 Mi
characters of iCalendar. Each recipient gets one CANCEL however many instances the change cancels.

The iCalendar names IANA zones in its TZIDs and carries a VTIMEZONE for each (decided by the owner on review). Each
VTIMEZONE is made from the Intl tables the recurrence engine reads, so the offsets sent are the ones the server expanded
with. Where one rule makes every change from the year before the event on, the VTIMEZONE holds a yearly rule per
change, in the form of RFC 5545 3.6.5's examples. Otherwise the VTIMEZONE holds each change in the event's years.

Migration v26 adds `itip_sends`, today's recipients (v25 is the per-user Calendar state).

### Free/busy

Amended 2026-10-24, free/busy: Principal/getAvailability is answered at the edge. The edge decides who may ask:

- a Grant;
- a `mayReadFreeBusy` share;
- or the Operator's `availability.default`, default the Users of the caller's Domains.

The edge asks the Principal's Personal Account for its busy time in one read outside the operation queue. That read is
never the Account's first use, at most 120 a minute from all callers.

Busy time is expanded on read under the query limits. An event past its share is busy over its whole span rather than
standing for its start. Past the call's meter, the call is `tooLarge`. Together these keep a list from being partial or
free where the owner is busy.

No event details leave the Account (owner's decision, `event` always null). No migration: `includeInAvailability` and
`isSubscribed` are the owner's values on the Calendar rows (v25), and Calendar shares are `object_shares` rows (v27).
docs/jmap-conformance.md FB1 to FB5.

## Parsing iCalendar

CalendarEvent/parse maps iCalendar to JSCalendar in-house, for the subset clients send: VEVENT with its RRULE, EXDATE,
RDATE and RECURRENCE-ID instances, attendees, organizer and alarms. A TZID is one of:

- an IANA name;
- a Windows name mapped through CLDR's `windowsZones` table (Unicode License v3, as the confusables table);
- an IANA name at the end of a vendor prefix;
- a fixed offset.

Any other custom VTIMEZONE makes the blob not parsable.

## Interop

- Bulwark asks for CalendarEvent/parse with only `urn:ietf:params:jmap:calendars` in `using`; the method is admitted
  under either capability.
- Bulwark pages CalendarEvent/query by 1,000 and stops at the first shorter page, so that query's maximum `limit` is
  1,000.
- Bulwark asks for `utcStart`, `utcEnd` and `recurrenceOverrides` together, which the draft forbids; Cubby answers all
  three rather than refuse the call.

## Consequences

- `CHANGE_TYPES` gains Calendar, CalendarEvent, CalendarEventNotification and ParticipantIdentity, the draft's type
  names, which jmap-client 0.4.3's `DataType` has. Push clients asking for all types receive these four types, and every
  state snapshot reads four more `state_*` rows.
- Rollback: v20 raises the schema version, so the rollback gate keeps an earlier build from serving a migrated Account.
- Without CalDAV, Bulwark is the only practical client; Apple Calendar, Thunderbird and DAVx5 speak CalDAV, which stays
  out of scope (D7).
  Superseded for CalDAV by [ADR 0061](0061-caldav-and-carddav-convert-the-stored-json-on-every-read.md), which
  serves the Personal Account's own Calendars over CalDAV.

## Rejected

- Storing expanded instances: see above.
- `rrule` (BSD-3-Clause) or `ical.js` (MPL-2.0): ADR 0018.
- Several Calendars per event: more rights and alert rules for no client that needs it.
