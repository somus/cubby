# Contact cards and calendar events are refused at the storage soft limit

Status: Accepted (decided 2026-10-22)

Cards and events live in the Account's SQLite rows (ADR 0025, ADR 0027), so they already count toward the storage
Quota: `usedBytes()` is `used_bytes` plus the database size. But only mail creations checked the soft limit, so an Account
past it could still add cards and events up to their own caps (128 MiB of card JSON, 256 MiB of event JSON). Decided
2026-10-22 by the owner: one limit covers mail, contacts and calendars.

## Decision

- A card or event create or copy, or a replacement that grows one, is `overQuota` once `usedBytes()` plus the octets
  it adds passes the soft limit. A replacement that keeps or shrinks the size, and every destroy, goes on, as Email
  edits and destroys do.
- A /set or /copy call reads the limit and the usage once, in one statement, at its first write that adds octets
  (`contentQuota`), and takes each write's octets from that room in memory. The writes before the check pay nothing.
- The caps stay: they bound a card search and an event query, which scan, whatever the Operator sets the Quota to.
- The Quota's `types` name Email, ContactCard and CalendarEvent.

## Not `used_bytes`

Adding a card's or event's JSON to `used_bytes` would count it twice, once there and again in the database size. It
would also cost every write a read and write of `used_bytes` and a Quota Change, about seven statements a write in the
ContactCard/set and CalendarEvent/set budgets. So `used_bytes` stays the blobs, Uploads and Shares.

## Consequences

- The room a call takes is measured in JSON octets, while the database grows in pages with the derived columns and
  indexes as well, so a call can pass the soft limit by a little more than the JSON it added.
- A card or event write moves the Quota's `used` only through the database size, which records a Quota Change once it
  drifts by more than 1 MiB.
