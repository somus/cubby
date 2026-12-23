# Where Cubby departs from the CalDAV specs

Part 1 lists every place where Cubby's CalDAV server departs from one of these specs, narrows it, extends it or picks
one reading of it, with the reason:

- RFC 4791;
- the iCalendar RFCs it carries (RFC 5545, RFC 7986, RFC 9074);
- the JSCalendar mapping it stores by (draft-ietf-calext-jscalendar-icalendar, revision 32).

Part 2 says how CalDAV is verified. Update an item here in the same commit as a change to the behaviour it describes.
The decision behind the whole surface is
[ADR 0061](adr/0061-caldav-and-carddav-convert-the-stored-json-on-every-read.md); the JMAP counterpart for calendars
is [jmap-conformance.md](jmap-conformance.md), and the CardDAV one [carddav-conformance.md](carddav-conformance.md).

This document describes the code. RFC quotes are from the rfc-editor.org text, the draft's from datatracker.ietf.org.
CalDAV serves the authenticated User's Personal Account's own Calendars under `/dav/`, from the stored JSCalendar
events, written as iCalendar on every read.

CalDAV and CardDAV share one router and one session. What the two share is described once, in
[carddav-conformance.md](carddav-conformance.md), and holds here as written there:

- the auth gate;
- the well-known redirect;
- app passwords;
- collections and their slash;
- CORS;
- the iOS principal properties;
- expand-property.

Kinds used below:

| Kind | Meaning |
|---|---|
| Deviation | The code does something an RFC MUST or SHOULD rules out. |
| Narrowing | The RFC allows it, but Cubby accepts or offers less than most servers. |
| Interpretation | The RFC leaves the choice to the server; this is the choice Cubby made. |
| Extension | Not in any RFC; Cubby's own. |

# Part 1. How and why Cubby differs from the specs

## Summary

| # | Item | Spec | Kind |
|---|---|---|---|
| D1 | The `DAV` header is `1, 3, access-control, calendar-access, calendar-auto-schedule, addressbook`; no `extended-mkcol` | RFC 4791 §5.1, RFC 6638 §2 | Interpretation |
| D2 | `/.well-known/caldav` redirects to `/dav/` as `/.well-known/carddav` does | RFC 6764 §5 | Interpretation |
| D3 | Only the caller's own Personal Account's Calendars; no shared Calendars or delegation | RFC 4791 §6 | Narrowing |
| R1 | A Calendar's properties: what it answers, what PROPPATCH changes, and Apple's color and order | RFC 4791 §5.2, RFC 4918 §9.2 | Interpretation |
| R2 | `getctag` and the sync token move with the Calendar's own changes | Calendar Server, RFC 6578 §4 | Interpretation |
| R3 | A resource's ETag is its rows' last change; the bytes can change under it | RFC 9110 §8.8.1 | Deviation |
| R4 | `getlastmodified` and `getcontentlength` are 404 on every event | RFC 4918 §15.4, §15.7 | Deviation |
| M1 | MKCALENDAR never reaches the Worker (Cloudflare answers 501); MKCOL is 403 | RFC 4791 §5.3.1 | Deviation |
| M2 | DELETE of a Calendar is Calendar/set's destroy with its events; the default is 403 | RFC 4918 §9.6 | Interpretation |
| M3 | A PUT never returns an ETag | RFC 4791 §5.3.4 | Interpretation |
| M4 | A PUT merges into the stored rows, VEVENT by RECURRENCE-ID, and schedules (S4) | RFC 4791 §5.3.2 | Interpretation |
| M5 | A UID is unique in the whole Account; a PUT naming one held elsewhere, or changing it, is 409 `no-uid-conflict` | RFC 4791 §5.3.2.1 | Narrowing |
| M6 | A new event cannot take a name of the form `<id>.ics` (403) | none | Extension |
| M7 | The status of each refused write | RFC 4791 §5.3.2.1 | Interpretation |
| M8 | If-None-Match only as `*`; If-Match compares one strong ETag; If-Schedule-Tag-Match one Schedule-Tag; DELETE takes every row of the resource | RFC 9110 §13.1, RFC 6638 §8.3 | Narrowing |
| M9 | MOVE takes an event to its own name in another Calendar of the home, as a change of calendarIds; nothing else moves | RFC 4918 §9.9 | Narrowing |
| P1 | sync-collection: 1,000 changes a response, then 507; removed events named as their client named them | RFC 6578 §3.6 | Interpretation |
| P2 | calendar-multiget reads hrefs in the target Calendar only, at most 1,000 | RFC 4791 §7.9 | Narrowing |
| P3 | calendar-query answers a VEVENT time range and prop-filters; deeper filters are 403 `supported-filter` | RFC 4791 §7.8, §9.7 | Narrowing |
| P4 | `calendar-data` returns the whole resource: `comp`, `expand` and `limit-recurrence-set` are ignored | RFC 4791 §9.6 | Narrowing |
| P5 | free-busy-query answers the owner's availability over every Calendar it includes, not the target's alone | RFC 4791 §7.10 | Interpretation |
| P6 | Other reports are 403 `supported-report` | RFC 3253 §3.6 | Narrowing |
| S1 | The principal's calendar user addresses are the Account's Identities, oldest first, then its other Addresses | RFC 6638 §2.4 | Interpretation |
| S2 | The scheduling Inbox is always empty | RFC 6638 §2.1, §2.2, §4 | Deviation |
| S3 | The Schedule-Tag is a digest of the stored events without the participants' replies; a matching If-Schedule-Tag-Match keeps the others' replies | RFC 6638 §3.2.10, §8 | Interpretation |
| S4 | A CalDAV write schedules as a JMAP set with `sendSchedulingMessages` does: REQUEST and CANCEL as organizer, REPLY as attendee; an attendee may change anything | RFC 6638 §3.2.1, §3.2.2 | Interpretation |
| S5 | A write is never refused for scheduling: a recipient that cannot be sent to gets SCHEDULE-STATUS `5.3`, or `3.7` | RFC 6638 §3.2.9, §3.2.4 | Interpretation |
| S6 | SCHEDULE-AGENT maps both ways; SCHEDULE-STATUS is the server's; SCHEDULE-FORCE-SEND is never stored | RFC 6638 §7 | Interpretation |
| S7 | A POST to the Outbox answers free/busy as Principal/getAvailability does, to the same callers | RFC 6638 §5 | Interpretation |
| I1 | What does not map is kept in the event's and each alert's `iCalendar` property, in jCal | draft §5.1, RFC 7265 | Interpretation |
| I2 | The writer reads its own lines back and writes every difference as JSPROP, guarded by two Cubby parameters | draft §4.2.5 | Extension |
| I3 | Keys round-trip through JSID, written only where the reader would choose another | draft §2.1.4, §4.1.1, §4.2.4 | Interpretation |
| I4 | VALARM both ways: DISPLAY and EMAIL map, any other action is kept; a missing DESCRIPTION is written as `Reminder` | RFC 5545 §3.6.6, RFC 9074 | Interpretation |
| I5 | A custom VTIMEZONE that is not one whole-hour fixed offset is refused; written VTIMEZONEs come from the runtime's tzdata | RFC 5545 §3.6.5, draft §2.1.5 | Narrowing |
| I6 | How times, durations and recurrences are written | RFC 5545 §3.6.1, §3.3.10, draft §3.2 | Interpretation |
| I7 | An inline BINARY ATTACH is refused; a URI one is a link | RFC 5545 §3.8.1.1, draft §2.3.3 | Narrowing |
| I8 | Participants keep RFC 8984's `roles`, not the draft's `role` and `isOwner` | draft §2.3.4, §2.3.27 | Interpretation |
| I9 | What the mapping changes or loses | RFC 5545, draft §1.4 | Interpretation |
| I10 | What a calendar object resource must be to be read, and the typed refusals | RFC 4791 §4.1, §5.3.2.1 | Interpretation |
| I11 | The rows of one uid as one resource | RFC 4791 §4.1, draft §2.1.3 | Interpretation |

## Discovery and the session

### D1. The DAV header

- RFC 4791 §5.1: a server supporting calendar access "MUST include `calendar-access` as a field in the DAV response header from an OPTIONS request".
- Cubby: `DAV: 1, 3, access-control, calendar-access, calendar-auto-schedule, addressbook` on OPTIONS and every PROPFIND, for every path. `calendar-auto-schedule` (RFC 6638 §2) hands scheduling to the server. With it, Apple's clients send no iMIP themselves for the account and offer Accept and Decline for the attendee whose address is in the principal's `calendar-user-address-set` (S1). `extended-mkcol` is not offered (M1). (ADR 0063.)
- Code: `packages/worker/src/dav/carddav.ts` (`DAV_HEADER`).

### D2. The well-known redirect

- Cubby:
  - Any method on `/.well-known/caldav` or below it is a 301 to `https://<canonicalHost>/dav/`, before the auth gate, exactly as `carddav-conformance.md` D3 describes for CardDAV.
  - A Domain's `discoveryRecords` include a `<domain>/.well-known/caldav*` Worker route.
  - No `_caldavs._tcp` SRV record (ADR 0062).
  - `cubby address mobileconfig` writes a `com.apple.caldav.account` payload beside the CardDAV one, at the canonical host with the same principal URL.
  - iOS (27.2, measured 2026-12-03) follows the redirect but sends the principal's requests to the host the user typed. So set up by hand on iOS the server is the canonical host, as `carddav-conformance.md` D3 says.
- Code: `packages/worker/src/http/app.ts` (`davWellKnown`), `packages/worker/src/admin/cloudflare.ts` (`discoveryRecords`), `packages/cli/src/mobileconfig.ts`.

### D3. The Personal Account alone

- Cubby: the principal's `calendar-home-set` is `/dav/<accountId>/calendars/`, whose Depth 1 lists the Personal Account's Calendars, then the Inbox and the Outbox (S2). Calendars shared with the User and other Accounts are left out, and the proxy sets are empty (`carddav-conformance.md` R4), so a client finds no delegation. A sharee or a delegate cannot schedule (ADR 0031). A Calendar's `schedule-calendar-transp` and `schedule-default-calendar-URL` are 404; the second is the Inbox's (S2).
- Code: `packages/dav/src/properties.ts` (`PROPERTIES`), `packages/worker/src/dav/carddav.ts` (`targetOf`, `calendarTarget`).

## Resources and properties

### R1. A Calendar's properties

- RFC 4791 §5.2: a calendar collection carries `calendar-description`, `calendar-timezone`, `supported-calendar-component-set`, `supported-calendar-data` and `max-resource-size`; RFC 4918 §9.2 lets a server refuse any property in a PROPPATCH.
- Cubby:
  - `resourcetype` is `collection` and `calendar`.
  - `supported-calendar-component-set` is VEVENT alone: Cubby stores no tasks or journals (ADR 0061), so iOS makes no Reminders list here.
  - `supported-calendar-data` is `text/calendar` 2.0.
  - `max-resource-size` is 1048576, the PUT body limit (the event is then held to the store's limits, I10).
  - `calendar-timezone` is a VCALENDAR with one VTIMEZONE of the Calendar's `timeZone` when it has one, else 404.
  - `current-user-privilege-set` is the owner's privileges, or `read` alone for a read-only password or a restricted one without `calendars:write` (`carddav-conformance.md` D4).
  - Apple's `calendar-color` is the Calendar's `color` and `calendar-order` its `sortOrder`.
- PROPPATCH sets `displayname` (it cannot be removed), and sets or removes `calendar-description`, `calendar-color`, `calendar-order` and `calendar-timezone`, with one Calendar/set update.
  - Apple writes color as `#RRGGBBAA`: the alpha is dropped and `#RRGGBB` kept, and anything Calendar/set would refuse as a color is 409.
  - An order is digits (409 otherwise); removing it sets 0.
  - A `calendar-timezone` is read for one VTIMEZONE whose TZID is an IANA name (409 otherwise); its rules are not read.
  - Every other property is 403, and when one fails nothing is written and the others are 424, as for an Address book (`carddav-conformance.md` R5).
- Code: `packages/worker/src/dav/carddav.ts` (`calendarValue`, `calendarPatch`, `colorOf`), `packages/worker/src/account/dav.ts` (`setCalendar`), `packages/calendar/src/caldav.ts` (`writeCalendarTimezone`, `readCalendarTimezone`).

### R2. getctag and sync tokens

- Cubby: a Calendar's `CS:getctag` is `<epoch>-<change>`. The change is the largest of the Calendar's own `updatedChange`, its events' and its removal records' (ADR 0061). So unlike an Address book's (`carddav-conformance.md` R6), it moves only with that Calendar. `DAV:sync-token` read by PROPFIND names the Account's change counter at the time.
- A sync token is `https://cubby.invalid/dav/<account>/calendars/<calendar>/?sync=<epoch>-<change>`, with `&event=` while a sync stands inside one change and `&listed=` while a first sync is still listing. Only the path and the query are read back. A token is 403 `DAV:valid-sync-token` when it is:
  - of another Calendar;
  - malformed;
  - from another epoch;
  - past the change counter;
  - below the removal records' floor.
- Code: `packages/worker/src/dav/caldav.ts` (`calendarSyncToken`, `calendarPositionOf`), `packages/store/src/calendars/calendar-resources.ts` (`calendarChanges`, `calendarChangesSince`).

### R3. ETags

- RFC 9110 §8.8.1: a strong validator changes whenever the representation's bytes do.
- Cubby: a resource's ETag is `"<change>"`, the largest `updatedChange` of its rows, as a JMAP write moves it. The resource is written on every read, and its VTIMEZONEs come from the runtime's tzdata (I5). So a Workers runtime with a new tzdata release, or a change to the writer, changes the bytes of an unchanged event under the same ETag.
- Why: the alternative, a hash of the written resource, needs every member written for a listing or a sync. The bytes that change are VTIMEZONE rules and line order, which a client re-reads on its next real change.
- Code: `packages/worker/src/account/dav.ts` (`etagOf`).

### R4. getlastmodified and getcontentlength

- Cubby: both are 404 on every event, and GET sends no Last-Modified, for the reason `carddav-conformance.md` R2 gives.
- Code: `packages/dav/src/properties.ts` (`OBJECT`).

## Methods

### M1. MKCALENDAR and the other refused methods

- RFC 4791 §5.3.1: a server "SHOULD" support MKCALENDAR.
- Cubby: Cloudflare's edge answers MKCALENDAR with 501 before the Worker sees it (measured 2026-12-02, ADR 0061 Platform facts), so no Calendar is made over CalDAV. Calendars are made in Bulwark or over JMAP. Should MKCALENDAR reach the Worker, it is 403, as MKCOL is. `extended-mkcol` (RFC 5689) is not offered, so a client has no other way to make one.
  - DELETE of the root, the principal, the calendar home, the Inbox or the Outbox is 403.
  - COPY, LOCK, UNLOCK and ACL are 405, as are GET, PUT and MOVE on a collection or a card (M9), and POST anywhere but the Outbox (S7).
- Effect on clients: Apple Calendar shows the 501 when asked for a new calendar in the account (`docs/checklists/caldav-apple.md` records what it does next). The existing Calendars and their events are fully usable.
- Code: `packages/worker/src/dav/carddav.ts` (`serveDav`).

### M2. DELETE of a Calendar

- Cubby: DELETE of a Calendar destroys it and its events, as Calendar/set's destroy with `onDestroyRemoveEvents` does; the default Calendar cannot be destroyed (403), as Calendar/set refuses it. A read-only password, or a restricted one without `calendars:write`, is 403 `need-privileges` (`unbind`).
- Code: `packages/worker/src/dav/carddav.ts` (`removeCalendar`), `packages/worker/src/account/dav.ts` (`deleteCalendar`).

### M3. No ETag on PUT

- RFC 4791 §5.3.4: a server "MUST NOT" return an ETag when the stored resource is not the one sent octet for octet.
- Cubby: every event is written from its JSON on each read, so a PUT answers 201 or 204 with no ETag; GET, a multiget or a sync gives it. A PUT of an event with participants answers its Schedule-Tag (S3).
- Code: `packages/worker/src/dav/carddav.ts` (`putEvent`).

### M4. A PUT merges

- Cubby: each VEVENT the client sent is paired with the stored row of the same RECURRENCE-ID (the series, an override folded in it, or a stand-alone instance, I11).
  - A paired row takes the client's event, with what the client saw only as JSPROP (I2) kept. A stored property the written lines did not carry stays unless the client sent that property. A pointer below a property the client sent whole is dropped.
  - A VEVENT with no stored row is created.
  - A stored row the client left out is destroyed.
  - The whole resource is written in one transaction. The resource keeps its name and uid.
- A participant's `scheduleStatus` is the stored one whatever the client sent (S6). After a matching If-Schedule-Tag-Match, every reply of a participant that is not the Account's own is the stored one too (S3). Then the write schedules (S4).
- Code: `packages/worker/src/account/dav.ts` (`calendarPut`, `resourceWrites`, `mergeStored`, `preparing`), `packages/store/src/calendars/event-dav-store.ts` (`writeEventResource`).

### M5. UIDs

- RFC 4791 §5.3.2.1: a UID must be unique within the calendar collection.
- Cubby: unique within the whole Account (ADR 0061). Each of these is 409 with `CALDAV:no-uid-conflict` holding the href of the resource that has the UID:
  - a new resource whose UID another resource holds, in any Calendar;
  - a PUT changing a resource's UID.
- Code: `packages/worker/src/account/dav.ts` (`holderOf`, `calendarPut`), `packages/worker/src/dav/carddav.ts` (`putEvent`).

### M6. Derived names

- Cubby:
  - An event made over JMAP or received by mail has no name and is served at `<lowest row id>.ics`.
  - A new row of a uid that has a name in the Calendar takes it.
  - A row moved to another Calendar takes the name its uid has there, or none.
  - A PUT creating a resource under a name of the derived form is 403.
- Code: `packages/store/src/calendars/calendar-events.ts` (`insertEvent`, `writeRow`), `packages/store/src/calendars/calendar-resources.ts`.

### M7. Refused writes

| Refusal | Answer |
|---|---|
| A body that is not UTF-8, or `readCalendarObject`'s `syntax`, `timeZone`, `attachment` or `event` problem (I10), or an event the store refuses | 403 `CALDAV:valid-calendar-data` |
| `method` or `uid` | 403 `CALDAV:valid-calendar-object-resource` |
| `component` (a VTODO, a VJOURNAL, no VEVENT) | 403 `CALDAV:supported-calendar-component` |
| A `Content-Type` other than `text/calendar` | 403 `CALDAV:supported-calendar-data` |
| A body over 1 MiB, or an event over the store's limits | 403 `CALDAV:max-resource-size` |
| The Account's limits | 507 `DAV:quota-not-exceeded` |
| A PUT into a Calendar that does not exist | 409 |
| A read-only password, or a restricted one without `calendars:write` | 403 `DAV:need-privileges` |
| If-Match, If-None-Match or If-Schedule-Tag-Match not met | 412 |

- Code: `packages/worker/src/dav/carddav.ts` (`icsBody`, `PROBLEMS`, `eventWriteRefused`).

### M8. Conditional requests and DELETE

- Cubby:
  - `If-None-Match: *` makes a PUT create only; If-Match is `*` or one strong ETag compared with the resource's whole, as for a card (`carddav-conformance.md` M8).
  - If-Schedule-Tag-Match on a PUT, DELETE or MOVE is one Schedule-Tag compared with the resource's (S3). A resource without participants has none, so it never matches.
  - A DELETE of a missing resource is 404 whatever its preconditions, since RFC 9110 §13.2.1 has a server ignore them when the request would fail without them.
  - DELETE of an event destroys every row of its resource, the series and every stand-alone instance of its uid in that Calendar.
- Code: `packages/worker/src/account/dav.ts` (`meetsEvents`, `calendarDelete`).

### M9. MOVE of an event

- RFC 4918 §9.9: MOVE rebinds a resource at the URL its Destination names, replacing one there unless `Overwrite: F`.
- Cubby: MOVE moves an event to the same name in another Calendar of the caller's calendar home, as iOS and macOS Calendar send it when an event changes calendar.
  - Every row of the resource changes Calendar in one transaction, as CalendarEvent/set's change of calendarIds, and keeps its name.
  - No scheduling message goes out.
  - The source Calendar records the removal under the name, so its ctag and sync token move and sync-collection reports the name 404. The destination's ctag and sync token move with the arrival (P1).
  - The Destination is read as a path, whatever its host.
- The answers:

| Request | Answer |
|---|---|
| Moved to a name nothing held | 201 |
| Moved over a resource at the name, Overwrite absent or `T`: that resource is destroyed first | 204 |
| No Destination, or one that is not a URL | 400 |
| A Destination that is not an event's name in another Calendar of the home, a different name, or the source itself | 403 |
| A missing source, or a missing source Calendar | 404 |
| A Destination Calendar that does not exist | 409 |
| `Overwrite: F` and a resource at the name, or the source's If-Match not met | 412 |
| A read-only password, or a restricted one without `calendars:write` | 403 `DAV:need-privileges` (`unbind`) |
| A card or a collection | 405 |

- Like PUT (M3), a MOVE returns no ETag; GET, a multiget or a sync gives it. A MOVE of an event with participants answers the Schedule-Tag it has in the destination (S3), and sends no scheduling message (ADR 0063).
- Code: `packages/worker/src/dav/carddav.ts` (`moveEvent`), `packages/worker/src/account/dav.ts` (`calendarMove`), `packages/store/src/calendars/event-dav-store.ts` (`writeEventResource`).

## Reports

### P1. sync-collection

- Cubby:
  - An empty token starts a first sync. It lists the Calendar's resources in (change, row) order, 1,000 a response, from the change it started at.
  - Then each sync reads the Calendar's changes since its token, 1,000 a response, a resource of several rows once, at its latest.
  - Past either, the Calendar's own response is 507 `number-of-matches-within-limits` and the token continues.
  - A resource that left (deleted, or every row moved to another Calendar) is a 404 response under the name it had: its removal records keep the name (ADR 0061).
  - A client `limit` below the response is 507, as for CardDAV (`carddav-conformance.md` P1).
- Code: `packages/worker/src/dav/carddav.ts` (`calendarSync`), `packages/worker/src/account/dav.ts` (`calendarSync`, `calendarListing`), `packages/store/src/calendars/calendar-resources.ts` (`calendarMembers`, `calendarChangesSince`).

### P2. calendar-multiget

- Cubby: the hrefs are resolved against the request URL; one naming a resource of the target Calendar is read, any other is a 404 response. At most 1,000 hrefs, read from the Account in pages of 4 MiB of event JSON.
- Code: `packages/worker/src/dav/carddav.ts` (`calendarMultiget`, `Session.events`), `packages/worker/src/account/dav.ts` (`calendarMultiget`).

### P3. calendar-query

- RFC 4791 §9.7 defines comp-filter, prop-filter, param-filter, time-range and text-match at any depth; §7.7 lets a server refuse what it does not support with `CALDAV:supported-filter`.
- Cubby: the VCALENDAR comp-filter may hold one VEVENT comp-filter with a time-range and prop-filters, each testing that a property is defined, is not, or has a value its text-match meets.
  - A time range finds the resources with an occurrence in it, expanded as CalendarEvent/query expands (in the Calendar's time zone, else UTC, for floating times).
  - A prop-filter is tested on the iCalendar the resource is served as, its value with TEXT escapes undone. `i;ascii-casemap` (the default) folds ASCII and `i;octet` compares as is.
  - A time range on VCALENDAR or on a property, a prop-filter on VCALENDAR, a comp-filter below VEVENT (VALARM) and a param-filter are 403 `supported-filter`.
  - A comp-filter on VTODO or VJOURNAL matches nothing, unless it asks for the component to be absent.
  - At most 1,000 matches; past them, or past the expansion's limits, the Calendar's response is 507 `number-of-matches-within-limits`.
  - Without a time range the whole Calendar is read, 1,000 resources a page.
- Why: Apple's apps query by a VEVENT time range alone; VALARM filters serve server-side alarms, which Cubby does not run (I4).
- Code: `packages/worker/src/dav/caldav.ts` (`eventFilterOf`, `meetsPropFilters`), `packages/worker/src/dav/carddav.ts` (`calendarQuery`), `packages/worker/src/account/dav.ts` (`calendarQuery`).

### P4. calendar-data

- RFC 4791 §9.6 lets `calendar-data` name the components and properties to return, expand recurrences, or limit them to a range.
- Cubby: its `content-type` and `version` are honoured (anything but `text/calendar` 2.0 is 403 `supported-calendar-data`). `comp`, `prop`, `expand`, `limit-recurrence-set` and `limit-freebusy-set` are ignored and the whole resource is returned, series and overrides. The same holds for GET.
- Code: `packages/dav/src/requests.ts` (`reportSelection`).

### P5. free-busy-query

- RFC 4791 §7.10: the report on a calendar collection returns the busy time of the events in it.
- Cubby: on a Calendar or on the calendar home, the owner's busy time in the window as one VFREEBUSY, from Principal/getAvailability's periods (ADR 0061).
  - It covers every Calendar the owner includes in availability, not only the target.
  - It is written with `FBTYPE` BUSY, BUSY-TENTATIVE or BUSY-UNAVAILABLE.
  - The time-range needs both a start and an end (400 otherwise).
  - A window holding more periods than the expansion's limit is 403 `CALDAV:max-date-time`.
- Code: `packages/worker/src/dav/carddav.ts` (`freeBusyQuery`), `packages/worker/src/dav/caldav.ts` (`writeFreeBusy`), `packages/worker/src/account/dav.ts` (`freeBusy`).

### P6. Other reports

- Cubby: sync-collection, calendar-multiget, calendar-query and free-busy-query run on a Calendar, and free-busy-query on the calendar home too. Elsewhere they are 403 `DAV:supported-report`. So is any report but those, the CardDAV ones on an Address book, and expand-property anywhere. `supported-report-set` lists them.
- Code: `packages/worker/src/dav/carddav.ts` (`runReport`, `COLLECTION_REPORTS`).

## Scheduling (RFC 6638)

ADR 0063 decides this surface and slices it; slices 1 and 2 send as attendee and as organizer, and slice 3 answers free/busy requests to the Outbox. Received invitations and replies are applied by mail (ADR 0032).

### S1. The principal's scheduling properties

- RFC 6638 §2.4.1: `calendar-user-address-set` lists the calendar user addresses of the principal; §2.4.2 `calendar-user-type`; §2.1.1 and §2.2.1 `schedule-outbox-URL` and `schedule-inbox-URL`.
- Cubby:
  - `calendar-user-address-set`, the addresses a write schedules as the Account's own:
    - a `mailto:` href for each Identity of the Personal Account, oldest first (the one it starts with, ADR 0059);
    - then each other Address of the Account not already listed, lowercased.
  - `calendar-user-type` is `INDIVIDUAL`.
  - `schedule-inbox-URL` is `/dav/<accountId>/calendars/inbox/` and `schedule-outbox-URL` `/dav/<accountId>/calendars/outbox/`.
  - None is answered to `allprop`.
- Code: `packages/worker/src/dav/carddav.ts` (`COMPUTED`, `Session.addresses`), `packages/store/src/calendars/scheduling.ts` (`calendarUserAddresses`).

### S2. The Inbox and the Outbox

- RFC 6638 §4: a server processes an incoming scheduling message and "in addition" stores it in the Inbox "as an indicator to the client".
- RFC 6638 §5: a POST to the Outbox is a free-busy request.
- Cubby:
  - Both are collections of their resource types (`collection` and `schedule-inbox` or `schedule-outbox`) that a Depth 1 PROPFIND finds empty.
  - Both are members of the calendar home, listed after its Calendars, as Apple's CalendarServer places them. The reason: macOS Calendar offers Availability only when the Outbox is a member of the calendar home. That is from the disassembly of CalDAV.framework, measured on macOS 27.2 and the iOS 26.4 simulator, 2026-12-03. The framework looks the `schedule-outbox-URL` up among the home's Depth 1 responses and reads that response's `supported-calendar-component-set`, absent meaning VFREEBUSY too.
  - Neither is a Calendar: a Calendar id is a decimal number, so `inbox` and `outbox` never name one, and the Outbox answers no `supported-calendar-component-set`.
  - The Inbox's `schedule-default-calendar-URL` is the default Calendar, where a new invitation is added (ADR 0032).
  - `current-user-privilege-set` is `read` with `CALDAV:schedule-deliver` on the Inbox, and on the Outbox `CALDAV:schedule-send` with the three privileges it contains. For a read-only password, or a restricted one without both `calendars:write` and `mail:send`, the Outbox's is `CALDAV:schedule-send-freebusy` alone instead. Such a password may ask free/busy (S7) but sends nothing.
  - GET, PUT and MOVE on either are 405, and DELETE 403. A POST to the Outbox is S7's.
- Why: invitations arrive by mail (RFC 6047) and are applied straight to a Calendar. Apple's clients show an invitation from the event and the address set, so the Inbox copy is left out (a Deviation from §4's "is stored").
- Code: `packages/dav/src/properties.ts` (`scheduleInbox`, `scheduleOutbox`), `packages/worker/src/dav/carddav.ts` (`calendarTarget`, `membersOf`, `schedulingPrivileges`).

### S3. Schedule-Tag

- RFC 6638 §3.2.10: a scheduling object resource has a Schedule-Tag, sent on GET and PUT (and on a MOVE, the destination's). The tag does not change when the server applies an attendee's reply. A PUT whose If-Schedule-Tag-Match matches keeps the other attendees' changes, one that does not is 412.
- Cubby: the tag is derived on read, a 64-bit digest of the stored events of the resource, quoted. The digest leaves out every participant's `participationStatus`, `participationComment`, `scheduleSequence`, `scheduleStatus` and `scheduleUpdated`, in the series and in each override.
  - A received REPLY or a sent message's outcome moves the ETag and not the tag. Any other change, the `updated` a write at the origin sets included, moves both.
  - An event without participants has none: no header, and `CALDAV:schedule-tag` 404.
  - A PUT with a matching If-Schedule-Tag-Match takes the client's events with every reply of a participant that is not the Account's own (S1) as stored. That holds by participant id, in the series and in an override's `participants`. A reply an override holds by pointer, as a received REPLY to one instance is stored, is kept by pointer while that instance stays.
  - An override that holds only replies does not count toward the tag.
  - DELETE and MOVE compare it too (M8).
- Why: no column, so no migration; the digest costs one pass over the JSON of an event with participants, on a read that asks for the tag.
- Code: `packages/calendar/src/schedule-tag.ts` (`scheduleTagOf`, `withStoredReplies`), `packages/worker/src/account/dav.ts` (`meetsScheduleTag`, `keptReplies`, `scheduleTagAfter`), `packages/worker/src/dav/carddav.ts` (`eventValue`, `getEvent`).

### S4. What a write schedules

- RFC 6638 §3.2.1 and §3.2.2: the server sends the organizer's REQUEST and CANCEL, and an attendee's REPLY, after each write; §3.2.2.1 lets it choose what an attendee may change.
- Cubby: a PUT or DELETE whose stored events have participants before or after goes through `scheduleIn` in the write's own transaction. A JMAP set with `sendSchedulingMessages` true does the same (`jmap-conformance.md` CAL5): the same messages, caps, sender checks and VTIMEZONEs.
  - Where the Account organizes:
    - a create sends REQUEST to every attendee the server schedules but the Account's own (the organizer's own ATTENDEE line Apple adds is never sent to);
    - an essential change sends REQUEST, and those taken off the event or an instance get CANCEL;
    - a DELETE, or an EXDATE of one instance, cancels for all.
  - Only an essential change counts: VALARMs (Apple's `ACTION:NONE` placeholder too), X-APPLE-* properties, TRANSP, DTSTAMP, LAST-MODIFIED, CREATED and the replies send nothing and raise no SEQUENCE.
  - A SEQUENCE the client raised is kept, not raised again.
  - An event organized in Bulwark or over JMAP has no ATTENDEE line for its organizer. Apple's first PUT of it adds one, which changes that participant's roles and sends the attendees one REQUEST.
  - Where the Account attends, a REPLY goes out for each of its own participants whose `participationStatus` changed (a DELETE after answering declines).
  - A MOVE never schedules.
  - An event without participants does no more work than before.
  - An attendee's write is never refused: any change is stored, and only the replies are sent. The organizer's next REQUEST replaces the shared properties (ADR 0032).
  - A read-only password writes nothing and sends nothing; a restricted one without `mail:send` writes and sends nothing (S5).
- Code: `packages/store/src/calendars/event-dav-store.ts` (`writeEventResource`, `scheduleRows`), `packages/store/src/calendars/scheduling.ts` (`scheduleIn`, `ScheduleMode`), `packages/calendar/src/itip.ts` (`schedulingMessages`), `packages/calendar/src/jscalendar.ts` (`UNSEQUENCED`, `sharedPassthrough`).

### S5. Never refused for scheduling

- RFC 6638 §3.2.9 reports a delivery's outcome as SCHEDULE-STATUS; a server may refuse a write (§3.2.4), which a client then cannot sync.
- Cubby: where a JMAP set fails whole (`noSupportedScheduleMethods`, `invalidProperties`, `rateLimit`), a CalDAV write is stored and the messages that can go are queued.
  - Each recipient that cannot be sent to gets one of these as `scheduleStatus`, written as SCHEDULE-STATUS:
    - `["5.3"]`: no sendable Identity or ready Domain, an address iMIP cannot take, past a cap;
    - `["3.7"]`: an address that is not `mailto:`.
  - A restricted app password without `mail:send` ([ADR 0065](adr/0065-app-passwords-may-be-restricted-to-named-permissions.md)) sends nothing: its PUT or DELETE is stored and every recipient gets `["5.3"]`. CalendarEvent/set with `sendSchedulingMessages` is refused instead (`jmap-conformance.md` C7).
  - For a REPLY the recipient is the organizer; for a REQUEST or CANCEL each attendee, and past a cap every recipient of the change.
  - The caps still bound what leaves, and a change past the day's cap still counts its addresses.
- Code: `packages/store/src/calendars/scheduling.ts` (`planMessages`, `queueWithinCaps`, `ScheduleMode.sendNothing`), `packages/store/src/calendars/event-dav-store.ts` (`markUnsent`), `packages/worker/src/account/dav.ts` (`answerDav`).

### S6. The scheduling parameters

- RFC 6638 §7.1 SCHEDULE-AGENT, §7.2 SCHEDULE-FORCE-SEND, §7.3 SCHEDULE-STATUS, on ORGANIZER and ATTENDEE.
- Cubby:
  - SCHEDULE-AGENT maps to the participant's `scheduleAgent` both ways, `SERVER` (the default) left out; only a participant the server schedules is sent to, as CAL5 does.
  - SCHEDULE-STATUS maps to `scheduleStatus` and is written from it, on CalDAV only (iTIP messages carry neither). On a PUT the stored value is kept and the client's dropped, and a new resource keeps none.
  - SCHEDULE-FORCE-SEND is taken off before the event is read, never stored:
    - `REPLY` on the ORGANIZER sends the own participants' REPLY though their status did not change (not `needs-action`);
    - `REQUEST` on an ATTENDEE sends that attendee a REQUEST though nothing essential changed, where the Account organizes, and does nothing where it attends;
    - any other value is ignored and sets that participant's SCHEDULE-STATUS to `2.3`.
  - An attendee's REPLY goes out only when the ORGANIZER's SCHEDULE-AGENT is `SERVER` or absent; `CLIENT` or `NONE` sends none (§7.1).
- Code: `packages/calendar/src/ical-map.ts` (`PARAMETERS`), `packages/calendar/src/caldav.ts` (`scheduleParams`, `takeForceSend`), `packages/worker/src/account/dav.ts` (`forcedOf`, `preparing`).

### S7. Free/busy through the Outbox

- RFC 6638 §5: a POST of a VFREEBUSY REQUEST to the owner's Outbox, its ORGANIZER one of the owner's addresses (403 `valid-organizer`). It is answered by a `schedule-response` of one `response` per ATTENDEE with its REQUEST-STATUS and, when found, a VFREEBUSY REPLY. A malformed message is 400 `valid-scheduling-message` (§5.2.1).
- Cubby:
  - The request:
    - The body is `text/calendar`, else 403 `supported-calendar-data`.
    - It is one VCALENDAR with METHOD:REQUEST and one VFREEBUSY (VTIMEZONEs aside), else 400 `valid-scheduling-message`.
    - The VFREEBUSY has ORGANIZER, 1 to 100 ATTENDEEs (`maxParticipantsPerEvent`, an invitation's own cap) and a UTC DTSTART before DTEND, else the same 400.
    - A window longer than P62D (`maxAvailabilityDuration`) is 403 `max-date-time`, as free-busy-query's refusal is.
    - The ORGANIZER is checked against `calendar-user-address-set` (S1).
  - Each distinct ATTENDEE is asked as Principal/getAvailability asks (`jmap-conformance.md` FB1 to FB5), with no second policy:
    - it is a User the caller sees as a Principal, by their Primary Address, or the caller by any of their addresses;
    - it is read with the caller's Grant, a `mayReadFreeBusy` share or the Operator's `availability.default`;
    - each costs one of the caller's calls of the hour and one of the target Account's of the minute.
  - The answers:
    - `2.0;Success` with a METHOD:REPLY VFREEBUSY of the request's UID, window and ORGANIZER, the ATTENDEE, and a FREEBUSY line per busy period. The FBTYPE is BUSY, BUSY-TENTATIVE or BUSY-UNAVAILABLE as P5 writes them.
    - `3.7;Invalid calendar user` for an address that is no `mailto:`, no User of this server, or one the caller does not see.
    - `3.8;No authority` for a User the caller sees but may not read.
    - `5.1;Service unavailable` past a rate cap, past the expansion meter (`tooLarge`), or when the Account cannot answer.
  - A User whose Account was never used answers no busy time.
  - A read-only password may ask (S2).
  - Apple's `X-CALENDARSERVER-MASK-UID` on the VFREEBUSY leaves the event of that UID out of the caller's own busy time, so the event macOS Calendar is editing is no conflict with itself. As in CalendarServer, it masks only the caller's own, never another User's, so it probes no one's events.
- Why: one policy for both protocols; 3.8 tells a client no more than Principal/get's `mayGetAvailability` already does.
- Code: `packages/worker/src/dav/outbox.ts` (`readFreeBusyRequest`, `answerFreeBusy`), `packages/worker/src/dav/caldav.ts` (`writeFreeBusyReply`), `packages/worker/src/dav/carddav.ts` (`outboxPost`), `packages/worker/src/http/availability.ts` (`outboxFreeBusy`, `busyOf`).

## The iCalendar mapping

### I1. The passthrough

- draft-ietf-calext-jscalendar-icalendar §5.1: an `iCalendar` property of type ICalComponent.
  - Its `properties` and `components` hold, in jCal (RFC 7265 §3.3, §3.4), what "did not convert to standard JSCalendar elements".
  - Its `convertedProperties` hold, by JSCalendar path, the parameters of properties that did.
- draft §1.4 lets an implementation convert only what has a standard element; Cubby keeps as much as it can, as ADR 0061 asks.
- Cubby:
  - A VEVENT's properties the mapping does not read, and its subcomponents other than a VALARM it reads, go in the event's `iCalendar`. Such properties are X-APPLE-\*, X-MOZ-\*, X-GOOGLE-\*, COMMENT, CONTACT, RESOURCES, a second SUMMARY and the like.
  - A VALARM's go in its alert's (X-WR-ALARMUID, X-APPLE-DEFAULT-ALARM, ATTACH, REPEAT, DURATION, an ACTION other than DISPLAY or EMAIL).
  - A value's jCal type is its VALUE parameter, else its property's default type, else `unknown`, which keeps the text as it came (RFC 7265 §5).
  - An override's own unmapped properties make its `iCalendar` differ from the series', so the override's patch carries it.
  - Both come back on output: a jCal property is written with VALUE when its type is not the default.
- Parameters of mapped properties the mapping does not read are kept in `convertedProperties` for:
  - SUMMARY (`title`);
  - DESCRIPTION;
  - LOCATION and GEO (`locations/<id>`, `locations/<id>/coordinates`);
  - URL and ATTACH (`links/<id>`);
  - ORGANIZER (`organizerCalendarAddress`);
  - ATTENDEE (`participants/<id>`: EMAIL, SENT-BY, DIR, LANGUAGE, X-NUM-GUESTS and the like; SCHEDULE-AGENT and SCHEDULE-STATUS map, S6);
  - DTSTART, UID, SEQUENCE, STATUS, CLASS, TRANSP, PRIORITY, COLOR, CREATED and LAST-MODIFIED;
  - in a VALARM, TRIGGER, ACTION and ACKNOWLEDGED.
- VALUE is never kept on a mapped property.
- Not kept: VCALENDAR's own properties (CALSCALE, X-WR-CALNAME, X-WR-TIMEZONE), every VTIMEZONE (I5), and the parameters of DTEND, DURATION, RRULE, RDATE, EXDATE, RECURRENCE-ID, CATEGORIES, DTSTAMP and RELATED-TO (beyond RELTYPE).
- CalendarEvent/parse fills the passthrough too (`jmap-conformance.md` CAL14). A scheduling message received by iMIP does not: an invitation keeps only what maps, so a sender's X- properties never grow the stored event (ADR 0032).
- Code: `packages/calendar/src/ical-reading.ts` (`Reading`), `packages/calendar/src/jcal.ts`, `packages/calendar/src/ical-map.ts`.

### I2. JSPROP and its guard

- draft §4.2.5: JSPROP carries a JSCalendar value at a JSON pointer. The JSPROPs of a component form a PatchObject applied after everything else converts, and "a JSON pointer in the PatchObject that points to an existing property MUST be ignored". The value "MUST NOT be the null value".
- Cubby: the writer writes the resource's lines, reads them back as a PUT would, and writes every difference from the stored event as a JSPROP on the series' VEVENT. So reading the resource gives the stored event again (ADR 0061).
  - A JSPROP without Cubby's parameters only adds, as the draft says.
  - Where the read-back holds a value the stored event does not, the JSPROP carries `X-CUBBY-WAS=<fingerprint>` of the value the lines map to. Such a value is a duration normalized, a text with a control character, a participant's derived `email`, or an alert's `action` that the stored alert left to its default.
  - That JSPROP replaces the value, or with `X-CUBBY-ABSENT=TRUE` removes it (its value is then `true`), only while the lines still map to that value. A client that edits the property it came from changes the fingerprint, and its edit wins.
- A JSPROP's value is `null` where the stored event holds a null inside an object, which the draft rules out; Cubby's reader takes it.
- Effect on clients: Apple's apps, Thunderbird and Google read neither parameter. An event a client wrote itself reads back with no JSPROP at all (the golden tests check it), so JSPROP appears only for what a JMAP client stored beyond iCalendar.
- Code: `packages/calendar/src/jsprop.ts`, `packages/calendar/src/caldav.ts` (`writeCalendarObject`).

### I3. Keys and JSID

- draft §2.1.4: a JSID parameter or property gives the key of the JSCalendar object an iCalendar element converts to; other keys are the implementation's, and "SHOULD be stable". A VALARM's key "MAY be the value of the UID property" (§2.2.2).
- Cubby: without a JSID the reader keys:
  - participants `p1`, `p2` in order (ORGANIZER first);
  - locations `l1`;
  - the URL link `u1` and ATTACH links `k1`, `k2`;
  - an alert by its UID when that is a free Id, else `a1`, `a2`.
- The writer writes a JSID only where the reader would choose another key:
  - on every participant line unless the participants are `p1`, `p2` and so on in the order written;
  - on LOCATION unless it is `l1`;
  - on GEO unless it joins the LOCATION;
  - on links unless they are `u1` and `k1`, `k2` in order.
- A VALARM carries its alert's key as UID, or as a JSID property beside a UID the alert kept (one that was no Id, or a duplicate).
- Code: `packages/calendar/src/ical-map.ts` (`keysFor`), `packages/calendar/src/caldav.ts` (`peopleLines`, `locationLines`, `linkLines`, `alarmLines`).

### I4. VALARM

- RFC 5545 §3.6.6: a DISPLAY alarm MUST have a DESCRIPTION; an EMAIL alarm a DESCRIPTION, a SUMMARY and an ATTENDEE. RFC 9074 adds UID, ACKNOWLEDGED and RELATED-TO;RELTYPE=SNOOZE. draft §2.2.2 maps ACTION only when DISPLAY or EMAIL.
- Cubby: TRIGGER (a duration with RELATED, or an absolute UTC time), ACTION (DISPLAY, EMAIL), ACKNOWLEDGED and RELATED-TO map to the alert's `trigger`, `action`, `acknowledged` and `relatedTo`.
  - A RELATED-TO naming another alarm's UID names that alert's key, as §2.3.32 says.
  - `relativeTo` is written as RELATED only when the alert names it.
  - An alarm with any other ACTION (AUDIO) has no `action` and keeps its ACTION.
  - An alarm with ACTION:NONE, or with no TRIGGER Cubby reads, stays whole in the event's passthrough: an alert without `action` is a display alert, and that one never fires. ACTION:NONE is RFC 9074 §7's, and iOS Calendar writes it on an occurrence it moves.
- When the alert keeps none, the writer adds `DESCRIPTION:Reminder` to a DISPLAY or EMAIL alarm, and `SUMMARY:Reminder` to an EMAIL one. The reader takes exactly that line (no parameters) as the writer's and keeps no passthrough for it. An EMAIL alert gets no ATTENDEE unless it kept one: JSCalendar names no recipient.
- Alarms never fire on the server (ADR 0027 CAL7, ADR 0061): Apple Calendar fires the VALARMs itself.
- Code: `packages/calendar/src/ical-map.ts` (`alarmOf`, `alertsOf`), `packages/calendar/src/caldav.ts` (`alarmLines`).

### I5. Time zones

- RFC 5545 §3.6.5 lets a VTIMEZONE define any zone.
- draft §2.1.5: an IANA TZID converts as it is; otherwise an implementation "might determine the name of an IANA time zone which has identical time zone rules".
- Cubby: a TZID is one of:
  - an IANA name;
  - a Windows name (CLDR `windowsZones`);
  - an IANA name ending a vendor prefix (`/mozilla.org/20050126_1/Europe/Lisbon`);
  - a VTIMEZONE of one whole-hour fixed offset (as `Etc/GMT±n`).
- Any other custom VTIMEZONE refuses the resource with the `timeZone` problem (I10), as ADR 0027 decided for CalendarEvent/parse; no rule matching against the IANA zones is attempted. Apple, Thunderbird and Google all send IANA names.
- Written: a VTIMEZONE for each TZID the resource uses (the start's, `endTimeZone`, `recurrenceIdTimeZone`). Each is built from the runtime's Intl tables over the years the event's times fall in (`vtimezone.ts`). So a tzdata release can change the bytes of an unchanged event under the same ETag (R3).
- Code: `packages/calendar/src/ical-map.ts` (`resolveZone`), `packages/calendar/src/vtimezone.ts`.

### I6. Times, durations and recurrences written

- draft §3.2 fixes the value form: DATE when `showWithoutTime` and every time is midnight, UTC for `Etc/UTC`, local for no zone, else a TZID. A duration "converts to the DTEND property if `endTimeZone` is set"; a recurring event lasting days "SHOULD use the DURATION property".
- Cubby, times:
  - DATE when `showWithoutTime` is true, the start is midnight and the duration whole days (a `timeZone` is then written only as JSPROP);
  - `Etc/UTC` as `Z`;
  - no zone as floating.
- Durations:
  - DTEND for a timed event, in `endTimeZone` when set;
  - DURATION for a series lasting days;
  - nothing for a timed event of no length;
  - a date event of no length as `DURATION:P0D`, since a date with no end lasts a day (RFC 5545 §3.6.1).
- The reader leaves a zero duration out (JSCalendar's default) and reads a date with no end as `P1D`.
- Recurrences:
  - RRULE with UNTIL in UTC for a zoned start (RFC 5545 §3.3.10);
  - every excluded override as EXDATE;
  - an override the rule does not make as RDATE;
  - an override that changes anything as a RECURRENCE-ID VEVENT, written from the series with the patch applied.
- The reader folds each RECURRENCE-ID VEVENT back into a patch of the top-level properties that differ. So a patch the stored event held as deep pointers reads back whole and goes as JSPROP (I2).
- Code: `packages/calendar/src/caldav.ts` (`timeLines`, `veventInputs`), `packages/calendar/src/ical-write.ts` (`ruleLine`, `timeProperty`).

### I7. Attachments

- RFC 5545 §3.8.1.1 allows an inline BINARY ATTACH; draft §2.3.3 converts one to a `data:` URL.
- Cubby:
  - A PUT with an inline BINARY ATTACH (`VALUE=BINARY` or `ENCODING=BASE64`), on the VEVENT or a VALARM, is refused with the `attachment` problem (ADR 0061). JMAP likewise refuses attachments by `blobId` (ADR 0027).
  - CalendarEvent/parse and received iTIP drop such a line instead.
  - An ATTACH by URI is a link with `rel: enclosure`, FMTTYPE as `contentType`, FILENAME as `title` and SIZE as `size`.
  - URL is a link with `rel: describedby`.
  - Written back: the first `describedby` link as URL, every other link as ATTACH; a link's other `rel` goes as JSPROP.
- Code: `packages/calendar/src/ical-reading.ts` (`binary`), `packages/calendar/src/ical-map.ts` (`linksOf`).

### I8. Participants

- draft §2.3.4 and §2.3.27 map ROLE to the jscalendarbis `role` and the OWNER parameter or ORGANIZER to `isOwner`.
- Cubby: participants keep RFC 8984's `roles` set, as the store and every other path already do (ADR 0027).
  - An ORGANIZER is an `owner`.
  - An ATTENDEE is an `attendee` unless NON-PARTICIPANT.
  - CHAIR, OPT-PARTICIPANT and NON-PARTICIPANT add `chair`, `optional` and `informational`.
  - One ROLE parameter carries one of these, so a participant with two goes with the first and the rest as JSPROP.
  - An organizer who attends is one participant with both lines.
  - A `mailto:` address gives `email`.
  - ORGANIZER is written only when the event has participants: the reader makes a participant of it.
  - A participant without a `calendarAddress` is written only as JSPROP.
- Code: `packages/calendar/src/ical-map.ts` (`participantsOf`), `packages/calendar/src/caldav.ts` (`peopleLines`).

### I9. What the mapping changes or loses

Reading a client's resource:

- Lost:
  - the length of an RDATE PERIOD (the instance keeps its start and the series' duration);
  - RECURRENCE-ID's RANGE (THISANDFUTURE is read as this instance alone);
  - DTSTAMP when LAST-MODIFIED is present (DTSTAMP is written from `updated`);
  - the VCALENDAR's own properties and the parameters I1 lists;
  - RSVP=FALSE, ROLE=REQ-PARTICIPANT and CUTYPE=UNKNOWN, which are the defaults.
- Changed:
  - property and parameter order, name case, quoting and folding;
  - TEXT escaping;
  - an OPAQUE TRANSP reads as `freeBusyStatus: busy`;
  - LAST-MODIFIED is written even when the client sent only DTSTAMP, with DTSTAMP's value.
- An override VEVENT without a DTSTAMP or LAST-MODIFIED of its own patches `updated` to null.

Writing a stored event, JSCalendar members with no iCalendar form go only as JSPROP (I2):

- `mainLocationId`;
- every location beyond the one LOCATION and one GEO;
- coordinates other than a plain `geo:lat,lon`;
- `virtualLocations`, `locale`, `descriptionContentType`, `prodId`, `hideAttendees`, `mayInviteSelf`, `mayInviteOthers`, `useDefaultAlerts`;
- a participant's `description`, `links`, `scheduleSequence` and the like;
- an UnknownTrigger alert;
- a link's `display`;
- vendor properties.

Apple's apps are expected to drop JSPROP lines when they save; a PUT keeps what the client saw only as JSPROP (M4).

### I10. Reading a calendar object resource

- RFC 4791 §4.1: one VCALENDAR, one type of component, one UID, no METHOD; §5.3.2.1 names the preconditions.
- Cubby: `readCalendarObject` returns the stored events, or a refusal with one of these problems, which the PUT maps to a precondition (M7):

| Problem | When |
|---|---|
| `syntax` | not one iCalendar object, a malformed line, date or BYDAY, more than 50,000 lines, nesting past 8, more than 2,000 components or 1,000 VEVENTs, a JSPROP without a JSPTR, not JSON, or at a prototype name |
| `method` | a METHOD |
| `component` | a component other than VEVENT and VTIMEZONE, or no VEVENT |
| `uid` | VEVENTs of more than one UID, or one without |
| `timeZone` | a TZID Cubby cannot tell (I5) |
| `attachment` | an inline BINARY ATTACH (I7) |
| `event` | an event the store would refuse, checked against the limits of an event received from another organizer (500 participants, 16,000 keys, 256 KiB of JSON) |

- Code: `packages/calendar/src/caldav.ts` (`readCalendarObject`), `packages/calendar/src/ical.ts` (the bounds).

### I11. The rows of one uid

- RFC 4791 §4.1: every component of one UID is one resource. draft §2.1.3: a RECURRENCE-ID component with its main component is a recurrence override; without it, a stand-alone instance.
- Cubby: `writeCalendarObject` takes the stored rows of one uid: a series, written with its overrides, or instances without their series, each its own VEVENT. Reading a resource gives the same rows back. A resource holding a series and an instance row of the same uid reads back as the series with the instance folded in as an override, as the draft says. A series whose overrides need more VEVENTs and VALARMs than the reader's bounds allow (1,000 VEVENTs, 2,000 components) writes a resource the reader refuses (`syntax`).
- Code: `packages/calendar/src/caldav.ts` (`writeCalendarObject`, `veventInputs`).

# Part 2. How CalDAV is verified

- `packages/calendar/test/caldav-golden.test.ts`: resources as Apple Calendar on macOS and iOS, Thunderbird and Google Calendar write them, and RFC 5545's examples (`caldav-fixtures.ts`). Read and written back, they give:
  - the same properties and parameters (compared as iCalendar, VTIMEZONE bodies aside);
  - the same events;
  - no JSPROP.
- `packages/calendar/test/caldav-property.test.ts`: fast-check events with recurrence, overrides, alerts, participants, locations, links and passthrough read back as themselves from their resource, series and stand-alone instances. The writer is deterministic and folds every line within 75 octets.
- `packages/calendar/test/caldav.test.ts`: the draft's own examples (Figures 21, 69, 90), the refusals of I10, and JSPROP's guard.
- `packages/worker/test/workerd/caldav.test.ts`: workerd transcripts through the real Worker, Directory and Account:
  - the well-known redirect and Calendar's discovery (the principal's `calendar-home-set`, the home at Depth 1);
  - a first sync and a multiget of an event JMAP made;
  - a PUT that drops JSPROP and keeps what it carried;
  - a new event at the client's name with If-None-Match;
  - a calendar-query of its week and by text;
  - a delete, a second one with If-Match that is 404, and the sync that names it;
  - the refusals of M5 to M7;
  - PROPPATCH of name, color and order;
  - free-busy-query;
  - MKCOL and Calendar deletes;
  - a read-only password;
  - MOVE of an event between Calendars with each of M9's answers;
  - RFC 6638's principal properties, Inbox, Outbox;
  - Schedule-Tag on PUT, GET, PROPFIND and MOVE;
  - If-Schedule-Tag-Match's 412 and merge;
  - a client's SCHEDULE-STATUS dropped;
  - an organizer's SCHEDULE-STATUS for an attendee not sent to;
  - a reply received to one instance kept through a PUT with the old tag;
  - the Outbox's free/busy:
    - for the caller, a User of the Domain, an unknown address and a User the caller may not read;
    - a mask UID that leaves out the caller's event and not another User's;
    - a read-only password's;
    - its refusals.
- `packages/store/test/calendar-resources.test.ts`: the rows of a uid as one resource, its name, the (change, row) order and the removal records' names.
- `packages/store/test/scheduling.test.ts`:
  - a CalDAV write's REPLY on a change of status, on SCHEDULE-FORCE-SEND and on a DELETE;
  - nothing for a plain event or a MOVE;
  - the `5.3` and `3.7` of a REPLY that cannot go;
  - as organizer, with what Apple's Calendar writes:
    - a create's REQUEST to the attendees alone;
    - a new time's at the client's SEQUENCE;
    - nothing for an alarm or X-APPLE-* change;
    - a CANCEL to an attendee taken off, to all on a DELETE and for an EXDATE;
    - SCHEDULE-FORCE-SEND=REQUEST;
    - `5.3` for attendees not sent to.
- `packages/calendar/test/schedule-tag.test.ts`: the tag over replies and over other changes, and the replies a PUT keeps, an instance's by pointer.
- `packages/worker/test/dav/outbox.test.ts`: RFC 6638 Appendix B.5's request answered, a VFREEBUSY REPLY per User found, 3.7 and 3.8, and the refusals of a request.
- The perf budgets, beside the RPC's own `dav: calendar sync-collection` and `dav: calendar-multiget` flows:
  - `CalDAV: PROPFIND Depth 1 of a 5k-event Calendar`;
  - `CalDAV: calendar-multiget of 100 events`;
  - `CalDAV: PUT of one event`;
  - `CalDAV: PUT of an accepted invitation, its REPLY queued`;
  - `CalDAV: PUT of a new event with two attendees, its REQUEST queued`;
  - `CalDAV: outbox free/busy POST for one user of the server`.
- `caldav-server-tester` (the python-caldav project's, pinned in `packages/conformance/caldav/requirements.txt`): `bun run conformance --suite caldav --target staging`, judged against `packages/conformance/expected/caldav.json` (`packages/conformance/README.md`). It runs against the default Calendar by name (`--caldav-calendar Calendar`) and compares the tool's hints report.
  - Version 1.8.0 ends early on Cubby. PrepareCalendar stores a VTODO before its events. When that is refused (M7) and no calendar can be made (M1), its fallback raises. So none of its fixture events is written and the checks that search them fail or report `unknown`, as the table's `(exit)` entry explains.
  - A local run on 2026-12-02 with that one call guarded wrote the fixtures and passed 70 of 112 features, the text, time-range, old-date and unlimited searches among them. That guarded copy of the tool is used for triage only.
  - Each feature it failed is an item above:
    - MKCALENDAR (M1);
    - VTODO and VJOURNAL (M7);
    - scheduling (D3, since covered by S1 to S6);
    - principal-property-search (P6);
    - sync-collection with a `limit` (P1);
    - `expand` (P4);
    - filters on VALARM or on VCALENDAR (P3);
    - `is-not-defined` on DTEND, since a timed event with a DURATION is served with DTEND (I6).
  - `save-load.event.timezone` failed only because the tool reads the event through vobject, which its lock does not install.
- `docs/checklists/caldav-apple.md`: macOS and iOS Calendar against a test deployment before a release.
