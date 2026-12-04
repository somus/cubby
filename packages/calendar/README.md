# @cubby/calendar

JSCalendar 2.0 events (draft-ietf-calext-jscalendarbis-22), IANA time zones through `Intl`, the recurrence engine and the
iCalendar mapping, below the store ([ADR 0027](../../docs/adr/0027-calendars-store-jscalendar-and-expand-on-read.md)).
It imports only `@cubby/model` and has no I/O, so the store, the JMAP layer and iTIP processing share it.

## Caller contract

- `checkEvent` is the one validation of a stored event. A protocol layer removes its own properties first (JMAP's `id`,
  `calendarIds`, `isDraft`, `isOrigin`, `baseEventId`, `utcStart`, `utcEnd`, which `checkEvent` refuses) and fills
  what the server sets (`@type`, `version`, `uid`, `created`, `updated`). Top-level nulls are the caller's: JMAP treats
  them as absent on a create.
- Expansion takes a `Meter`, spent by every rule period, candidate and override. A caller sizes it from `LIMITS` and
  answers a spent meter (`"exhausted"`) or too many instances (`"tooMany"`) itself; nothing here throws on a crafted
  rule. Every date stops at 2199-12-31, so a rule that never matches ends even without a meter.
- Local times are "local milliseconds" (the epoch milliseconds of their fields read as UTC). A null zone is floating:
  `toUtc` and `toLocal` read it as UTC, and an expansion reads it in the zone its caller gives.
- Each zone's offsets are cached per isolate, a table per zone and UTC year, so tzdata changes arrive with the runtime.

## CalDAV's iCalendar

`writeCalendarObject` and `readCalendarObject` carry one CalDAV calendar object resource (ADR 0061), the mapping's
departures in [caldav-conformance.md](../../docs/caldav-conformance.md):

- `writeCalendarObject(events)` takes the stored rows of one uid, a series or the instances of one without it, and
  writes them without METHOD, overrides as RECURRENCE-ID VEVENTs, alerts as VALARMs and the `iCalendar` passthrough
  back, folded with CRLF. It reads its own lines back and writes each difference as JSPROP, so
  `readCalendarObject(writeCalendarObject(events))` gives `events` again for any valid stored event. The same JSON and
  tzdata give the same bytes.
- `readCalendarObject(text)` returns `{ events }`, valid as events received from another organizer, or `{ error }` with
  a `problem` the PUT maps to a CalDAV precondition: `syntax`, `timeZone`, `attachment`, `event`, `method`, `uid` or
  `component`. The caller bounds the body's size.
- `linesEventOf(event)` is the event as the written lines alone read back, without JSPROP: what a client that drops
  JSPROP saw, which a PUT's merge needs to tell a property the client removed from one it never had.
- `writeCalendarTimezone(zone, year)` and `readCalendarTimezone(text)` carry a Calendar's `calendar-timezone`: one
  VTIMEZONE written from tzdata, and the IANA TZID read back (null for any other), its rules never read.
- `writeICalendar` stays the iTIP writer: METHOD, one message's VEVENTs, no VALARM and no passthrough. `parseEvents`
  (CalendarEvent/parse) reads as CalDAV does but drops an inline attachment; `readItip` keeps only what maps.

## Tests

```sh
bunx vitest run --project fast packages/calendar
```

`caldav-golden.test.ts` holds the Apple, Thunderbird, Google and RFC 5545 resources; `caldav-property.test.ts` the
round-trip property.
