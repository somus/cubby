# CalDAV writes schedule on the server

Status: Accepted (decided 2026-12-03)

Decided 2026-12-03 with the owner. Amends the Scope of v1 of ADR 0061; builds on the outbound iTIP of ADR 0027
(amended 2026-10-23) and the received scheduling of ADR 0032.

## Context

Cubby sends iTIP over iMIP only for a JMAP CalendarEvent/set made with `sendSchedulingMessages` (jmap-conformance
CAL5). There, `scheduleIn` (`packages/store/src/calendars/scheduling.ts`) runs in the change's transaction and queues
REQUEST and CANCEL at the origin, REPLY elsewhere.

A CalDAV PUT, DELETE or MOVE goes through `writeEventResource`, which calls no `scheduleIn`, and the server advertises
no scheduling (caldav-conformance D1, D3).

Apple's Calendar sends no iMIP itself for a CalDAV account, so on an iPhone or a Mac today:

- accepting or declining an invitation received by mail changes only the stored copy, and the organizer never hears;
- an event created with attendees is stored with them, and no one is invited.

RFC 6638 is how a CalDAV server takes this on. The server:

- advertises `calendar-auto-schedule`;
- names the user's addresses on the principal;
- sends the scheduling messages itself after each write of a scheduling object resource (an event with an ORGANIZER
  and ATTENDEEs).

Clients that see it hand scheduling to the server; Apple's show Accept and Decline for the attendee that matches the
principal's addresses.

Rejected:

- **Send on CalDAV writes without advertising.** Replies would go out, but iOS would not know which attendee is the
  owner, so it may offer no Accept or Decline. And behaviour outside any specification is hard to keep right.
- **No scheduling over CalDAV, answer in Bulwark.** No work, but an iPhone could not answer an invitation in
  any way the organizer sees.

## Decision

### Advertise RFC 6638 implicit scheduling

- The DAV header adds `calendar-auto-schedule`.
- The principal answers `calendar-user-address-set` with a `mailto:` for each Identity of the Personal Account, oldest
  first (the one it starts with, ADR 0059). Then comes each other Address of the Account. This is the same set
  `scheduleIn` treats as the Account's own.
- `calendar-user-type` is `INDIVIDUAL`.

### Every CalDAV write by the owner schedules

`writeEventResource` and the DELETE of an event call `scheduleIn` with each stored event's before and after, in the
write's own transaction, as a JMAP set with `sendSchedulingMessages` true does.

The messages, caps (100 addresses a change, 200 a UTC day), sender checks, VTIMEZONEs and failure statuses are CAL5's;
nothing new is sent that JMAP would not send.

- MOVE changes Calendar only and sends nothing (caldav-conformance M9).
- Only an event with participants reaches `scheduleIn`, so a write of a plain event costs what it costs today.
- A read-only app password writes nothing and so sends nothing.

### Parameters

- `SCHEDULE-AGENT` maps to `scheduleAgent` both ways, and only `SERVER` (the default) participants are scheduled, as
  CAL5 already does.
- `SCHEDULE-STATUS` is written from `scheduleStatus` on the organizer's copy and is server-set: a client's value is
  ignored.
- `SCHEDULE-FORCE-SEND` (§7.2) is honoured and never stored:
  - `REQUEST` on an organizer's ATTENDEE sends that attendee a REQUEST, even when nothing else changed;
  - `REPLY` on an attendee's ORGANIZER sends a REPLY, even when nothing else changed;
  - any other value is ignored and sets SCHEDULE-STATUS `2.3`.

### An attendee's write is not refused

RFC 6638 §3.2.2.1 lets the server choose what an attendee may change. As in JMAP, any change is stored, and only the
Account's own participants' `participationStatus` changes are sent, as a REPLY to the organizer. The organizer's next
REQUEST replaces the shared properties (ADR 0032).

### A CalDAV write is never refused for scheduling

A JMAP set fails whole on `noSupportedScheduleMethods` or `rateLimit`. A client PUT that fails is left unsynced on the
device with no way to explain why.

So over CalDAV the event is stored and the messages that can go are queued. Each recipient that cannot be sent to (not
`mailto:`, no sendable Identity, past a cap) gets `scheduleStatus` `["5.3"]`, or `["3.7"]` for an address that is not
`mailto:`. The organizer's copy shows that status as SCHEDULE-STATUS. The caps still bound what leaves.

### Schedule-Tag without a migration

RFC 6638 §8.2 and §8.3 make Schedule-Tag and If-Schedule-Tag-Match a MUST on scheduling object resources.

The tag is derived on read. It is a digest of the stored event with every participant's reply fields left out:
`participationStatus`, `scheduleSequence`, `scheduleUpdated`, `scheduleStatus` and the like. So a received REPLY
changes the ETag and not the Schedule-Tag.

The tag is sent on GET, PUT and MOVE of an event with participants and answered as the `CALDAV:schedule-tag` property.

A PUT with a matching If-Schedule-Tag-Match keeps the stored reply fields of every participant that is not the
Account's own. That is the merge §3.2.10 asks for. A tag that does not match is 412.

### Inbox and outbox

The principal answers `schedule-inbox-URL` (`/dav/<accountId>/calendars/inbox/`) and `schedule-outbox-URL`
(`/dav/<accountId>/calendars/outbox/`, see the Amendment) with collections of those resource types.

The inbox:

- It is always empty. Invitations arrive by mail (RFC 6047) and are applied straight to a Calendar (ADR 0032).
- RFC 6638 §4 also keeps a copy of each message in the inbox as a signal to the client. Cubby leaves that copy out, a
  departure recorded in caldav-conformance.
- Apple's clients show an invitation from the event and the address set, which slice 1 checks on a device.
- Its `schedule-default-calendar-URL` is the default Calendar, where ADR 0032 adds new invitations.

The outbox: a POST to it is a free/busy request (§5). It is answered for Users of this server under the gate
Principal/getAvailability uses (ADR 0027, amended 2026-10-24), with REQUEST-STATUS `3.7` for any other address.

### Slices, each verified on a device before the next

1. The properties, Schedule-Tag, the inbox and outbox collections (POST refused with 403 for now), and
   `scheduleIn` on CalDAV writes for REPLY only: an attendee's answer reaches the organizer.
2. REQUEST and CANCEL at the origin: invitations sent from Apple Calendar.
3. The outbox POST.

## Consequences

- Behaviour on Apple's clients changes once the header is sent: iOS and macOS show an invitation's Accept and Decline
  and may send outbox POSTs. Slice 1 is checked on the simulator and real devices before slice 2 sends anything as
  organizer.
- `writeEventResource` is a hot path: each slice runs the perf budgets, and the `CalDAV:` PUT flows gain one with
  participants so the cost of scheduling is counted.
- Schedule-Tag costs a digest per event with participants on each read that answers it; no column, no migration.
- caldav-conformance D1 and D3 change, and new items record the parameters, the attendee policy, the refusal policy
  and Schedule-Tag. The checklist gains the RSVP and invitation steps.
- A sharee or a delegate still cannot schedule (ADR 0031): CalDAV serves only the owner's Personal Account.

## Amendment

Amended 2026-12-03: the Inbox and Outbox move under the calendar home, to `/dav/<accountId>/calendars/inbox/` and
`/dav/<accountId>/calendars/outbox/`. The home's Depth 1 PROPFIND lists them after its Calendars, as Apple's
CalendarServer places them.

The reason: macOS Calendar offers Availability only when the `schedule-outbox-URL` is one of the home's Depth 1
responses. The source is the disassembly of CalDAV.framework, measured on macOS 27.2 and the iOS 26.4 simulator.

The old paths are gone; a Calendar id is a decimal number, so neither segment can name a Calendar.
