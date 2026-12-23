# Where Cubby departs from the JMAP specs, and why conformance checks fail

Part 1 lists every place where Cubby departs from a JMAP RFC, narrows it, extends it or picks one reading of it, with the reason. Part 2 says how the conformance suites and client runs are judged; the reason for each failing or skipped test is in its pinned table, `packages/conformance/expected/<suite>.json`. Update an item here in the same commit as a change to the behaviour it describes.

This document describes the code. RFC quotes are from the rfc-editor.org text.

Kinds used below:

| Kind | Meaning |
|---|---|
| Deviation | The code does something an RFC MUST or SHOULD rules out, or accepts input outside an RFC type. |
| Narrowing | The RFC allows it, but Cubby accepts or offers less than most servers. |
| Interpretation | The RFC leaves the choice to the server; this is the choice Cubby made. |
| Extension | Not in any RFC; Cubby's own. |

# Part 1. How and why Cubby differs from the specs

## Summary

| # | Item | Spec | Kind |
|---|---|---|---|
| M1 | No stored All Mail Mailbox (role `all`) | RFC 8621 §2 | Narrowing |
| M2 | Mailbox/set create with role `all` answers `alreadyExists` with the Archive | RFC 8620 §5.3 | Deviation |
| M3 | Roles are fixed: create takes only `role: null`, and a role never changes | RFC 8621 §2 | Narrowing |
| M4 | A duplicate sibling name is `alreadyExists` | RFC 8621 §2 | Interpretation |
| M5 | Trash and Junk hold an Email alone | RFC 8621 §2, RFC 8620 §5.3 | Deviation |
| M6 | An Email must keep at least one Mailbox | RFC 8621 §4.1.1 | Interpretation |
| M7 | Mailbox/changes always answers `updatedProperties: null` | RFC 8621 §2.2 | Interpretation |
| M8 | `isSubscribed` is stored per User: true by default for the Personal Account's owner and for Grant holders on a Shared Account, false for anyone else | RFC 8621 §2 | Deviation |
| M9 | The Mailbox and Email states are per User: one User's `isSubscribed` or own `$seen` change moves only their own | RFC 8620 §5.1 | Conforms |
| M10 | A Mailbox is shared with every right but `maySubmit` and `mayShare`: a share gives `mayReadItems`, `maySetSeen`, `maySetKeywords`, `mayAddItems`, `mayRemoveItems`, `mayCreateChild`, `mayRename` and `mayDelete`, never `mayAddItems` on Trash or Junk, and `mayShare` is `forbidden` | draft-ietf-jmap-mail-sharing §2; RFC 9670 §4 | Narrowing |
| M11 | A sharee sees an Email only while it is in a Mailbox they read, a Thread only with those Emails, and a Mailbox whose parent they do not read at the top | RFC 8621 §9.5; draft-ietf-jmap-mail-sharing §3 | Interpretation |
| M12 | `mail:share` and `mayShare` only where the caller is admin; a share never gives `maySubmit`; `shareWith` comes with every property only when the Request uses `mail:share` | draft-ietf-jmap-mail-sharing §2; RFC 8620 §5.1 | Interpretation |
| M13 | A Mailbox made under a shared one is shared as its parent is, at its create | RFC 4314 §4 | Interpretation |
| M14 | A new Mailbox name with `/` is `invalidProperties` | RFC 8621 §2 | Narrowing |
| M15 | With `onDestroyRemoveEmails`, a large Mailbox's Emails leave it after the answer, a slice at a time | RFC 8621 §2.5 | Deviation |
| E1 | Same bytes are one Email per Account: create, import and copy answer `alreadyExists`; an IMAP APPEND, an IMAP COPY from another Account, or a sharee's create of bytes they cannot see, makes its own | RFC 8621 §4.7, §4.8 | Narrowing |
| E2 | Email/import takes at most 50 Emails per call | RFC 8621 §4.8 | Narrowing |
| E3 | Email/import and Email/parse accept any readable blob | RFC 8621 §4.8, §4.9 | Interpretation |
| E4 | A null is read as the default for some arguments and create properties | RFC 8620 §3.5, §5.5; RFC 8621 §4.8, §6 | Deviation |
| E5 | A null in a PatchObject sets the default | RFC 8620 §5.3 | Interpretation |
| E6 | `invalidProperties` names properties, not paths inside them | RFC 8620 §5.3 | Interpretation |
| E7 | Email/set create refuses platform header fields | RFC 8621 §4.6 | Narrowing |
| E8 | Body structure, body values and server-chosen `receivedAt` | RFC 8621 §4.1, §4.8 | Interpretation |
| E9 | `$seen` is per User, defaulting to the shared value; every other Keyword is shared | RFC 8621 §2, §4.1.1, §10.4 | Interpretation |
| E10 | An Email holds at most 128 Keywords | RFC 8621 §4.1.1 | Narrowing |
| E11 | A method call destroys at most 500 Emails; an Email/set destroy past that answers `rateLimit` | RFC 8620 §5.3 | Deviation |
| E12 | Email/import takes a message of at most 25 MiB, whatever `maxSizeUpload` | RFC 8621 §4.8 | Narrowing |
| E13 | A method call parses messages within an allowance: past it a creation answers `rateLimit`, an Email/parse `requestTooLarge` | RFC 8620 §5.3; RFC 8621 §4.9 | Deviation |
| Q1 | Threading adds a subject guard and a subject fallback, and caps merges | RFC 8621 §3 | Interpretation |
| Q2 | Two collations; `i;unicode-casemap` is the default | RFC 8620 §5.5 | Narrowing |
| Q3 | /query `limit` null or omitted means 50 | RFC 8620 §5.5 | Interpretation |
| Q4 | A `position` past the end answers the total as `position` | RFC 8620 §5.5 | Interpretation |
| Q5 | /queryChanges ignores `upToId` and may report extra ids | RFC 8620 §5.6 | Interpretation |
| Q6 | Full-text search uses prefix terms and quoted phrases, and has no ranking; a whole Message-ID header condition finds the stored id only | RFC 8621 §4.4 | Interpretation, one Deviation |
| Q7 | State strings carry an epoch, and history is bounded | RFC 8620 §5.2 | Interpretation |
| Q8 | A Response is capped at 16 MiB of JSON, answered with `requestTooLarge` | RFC 8620 §5.1 | Deviation |
| S1 | EmailSubmission create ignores `undoStatus` `pending` or `final` | RFC 8621 §7, RFC 8620 §5.3 | Deviation |
| S2 | `undoStatus` is `final` at create when there is neither an undo window nor a hold, else at the first accepted recipient; without a hold, `sendAt` is the end of the undo window | RFC 8621 §7 | Deviation |
| S3 | Send later: HOLDFOR or HOLDUNTIL are the only SMTP parameters, and a held send is dated its release | RFC 8621 §1.3.2, §7; RFC 4865 | Narrowing |
| S4 | `maxSizeAttachmentsPerEmail` is the send cap, 3,771,468 octets | RFC 8621 §1.3.1 | Interpretation |
| S5 | At most 50 recipients, lowercased and deduplicated | RFC 8621 §7 | Narrowing |
| S6 | From must match the Identity exactly or by `+tag` | RFC 8621 §7.5 | Narrowing |
| S7 | A Personal Account starts with its owner's Identity, a Shared Account with its first Address's; only admins manage Identities | RFC 8621 §6 | Narrowing |
| S8 | onSuccess effects apply at create and are taken back on undo | RFC 8621 §7.5 | Interpretation |
| S9 | `deliveryStatus.smtpReply` is a synthetic reply; a spam complaint leaves the status alone | RFC 8621 §7 | Interpretation |
| C1 | Blob/copy names a missing source `notFound` | RFC 8620 §6.3 | Interpretation |
| C2 | Empty result maps and lists are null where the RFC says so | RFC 8620 §5.3, RFC 8621 §4.9, §5.1 | Interpretation |
| C3 | HTTP surface: `notJSON`, problem details, unknown capabilities (`principals:owner` accepted in `using`), uploads, downloads | RFC 8620 §3.6.1, §6; RFC 9670 §1.5.2 | Interpretation |
| C4 | A method R2 or the Account does not answer in time is `serverUnavailable` when it changed nothing, else `serverFail`, though it may have changed state | RFC 8620 §3.6.2 | Deviation |
| C5 | A /get after another write between a Request's calls on the Account answers the older state where the Request's view ended | RFC 8620 §5.1 | Deviation |
| C6 | An app password's scope narrows the Session: only its Accounts, each `isReadOnly` when it is read only or restricted to `read`, and a read-only password writes nothing; one restricted to `mail:send` alone has no Session (403) | RFC 8620 §2 | Extension |
| C7 | A restricted app password is refused a whole call `forbidden` when its method needs a Permission it lacks, and one object of a /set when that object's change does | RFC 8620 §3.6.2, §5.3 | Extension |
| P1 | A StateChange carries only the types that moved | RFC 8620 §7.1 | Interpretation |
| P2 | "All types" means the RFC-defined types only | RFC 8620 §7.3, RFC 8887 §4.3.5.2 | Deviation |
| P3 | EmailDelivery moves only for inbound mail | RFC 8621 §1.5 | Interpretation |
| P4 | No replay: every connect gets the full current state | RFC 8620 §7.3, RFC 8887 §4.3.5.2 | Interpretation |
| P5 | EventSource `ping` is clamped to an Operator minimum of at most 30 and one hour | RFC 8620 §7.3 | Interpretation |
| P6 | PushSubscription limits | RFC 8620 §7.2 | Narrowing |
| P7 | WebSocket ticket login and the `limit` 503 error | RFC 8887 §4.1, §4.3.4 | Extension |
| P8 | Web Push encryption and VAPID | RFC 8620 §7.2, RFC 8291, RFC 9749 | Conforms |
| P9 | Email Delivery Push, draft-ietf-jmap-emailpush-03 | draft-ietf-jmap-emailpush-03 §2 to §4 | Interpretation |
| U1 | One Quota, `storage`; writes are refused at `softLimit` | RFC 9425 §4.1 | Narrowing |
| B1 | `supportedTypeNames` lists Email, Mailbox and Thread | RFC 9404 §3 | Conforms |
| B2 | Blob limits | RFC 9404 §4 | Interpretation |
| B3 | Blob/lookup: malformed ids in `notFound`, part ids as Email/get shows them, `accountId` | RFC 9404 §4.3 | Interpretation |
| V1 | Sieve is advertised and served only on Accounts the caller administers | RFC 9661, RFC 8620 §3.6.2 | Narrowing |
| V2 | A Sieve notification: a constant mailto method, limited per run and per hour, skipped for a trigger with a null reverse path | RFC 5435 §3, §8, RFC 5436 §2.7 | Deviation |
| V3 | A vacation reply's envelope sender is the Address it is from, not the null reverse path | RFC 3834 §3.3, RFC 5230 §5.1 | Deviation |
| MDN1 | An MDN's envelope sender is the Identity's address, not the null reverse path; an over-long Message-ID is left out | RFC 8098 §3, §3.2.5 | Deviation |
| MDN2 | MDN/send needs exactly one Disposition-Notification-To address, and refuses junk and reports | RFC 9007 §2.1, RFC 8098 §2.1 | Narrowing |
| MDN3 | `includeOriginalMessage` returns the original's header only | RFC 9007 §2, RFC 8098 §3 | Interpretation |
| MDN4 | One MDN per Email, enforced by the server; `$mdnsent` stays set if the send fails | RFC 9007 §2.1, RFC 8098 §2.1 | Interpretation |
| MDN5 | MDN/parse reads a blob's first MiB, and finds `forEmailId` by our Message-ID or the provider's | RFC 9007 §2.2 | Interpretation |
| K1 | Address books are shared per book through `shareWith`; `myRights` is the union of the Role's and the share's | RFC 9610 §2, §2.3; RFC 9670 §1.4 | Conforms |
| K2 | `isSubscribed` is stored per User: true by default for the Personal Account's owner and for Grant holders on a Shared Account, false for anyone else | RFC 9610 §2 | Deviation |
| K3 | The default Address book cannot be destroyed | RFC 9610 §2, §2.3 | Narrowing |
| K4 | Contacts limits | RFC 9610 §1.4.1 | Narrowing |
| K5 | The server sets `uid`, `@type`, `version`, `created` and `updated` where left out; a `uid` is fixed; unknown properties are kept | RFC 9553 §2.1, §1.7.4; RFC 9610 §3 | Interpretation |
| K6 | A `data:` Media gets a `blobId`, and keeps its `uri` only within a per-call inline budget | RFC 9610 §3 | Deviation |
| K7 | Card search matches word prefixes and quoted phrases, with no stemming or ranking | RFC 9610 §3.3 | Interpretation |
| K8 | ContactCard/copy puts a copy without `addressBookIds` in the default book, and reads at most 8 MiB of cards a call | RFC 9610 §3.6; RFC 8620 §5.4 | Interpretation |
| CAL1 | Calendars are shared per Calendar through `shareWith`, each sharee's rights as granted; `myRights` is the union of the Role's and the share's; the default Calendar cannot be destroyed | JMAP Calendars §4, §4.3; RFC 9670 §1.4 | Interpretation |
| CAL2 | Per-user properties of Calendars and events are stored per User; another User's start from the defaults, unsubscribed but for a Grant holder on a Shared Account; a delegate's new event seeds the owner's copy, and a Shared Account's admin names its Calendars | JMAP Calendars §4, §4.3, §5.4, §5.7 | Interpretation |
| CAL3 | Calendars limits: one Calendar an event, 1900 to 2199, and the counts and sizes | JMAP Calendars §1.5.1 | Narrowing |
| CAL4 | Events are JSCalendar 2.0 as stored, with the server-set properties filled; obsolete properties, `method`, other calendar systems and attachments by `blobId` are refused | JMAP Calendars §5, §5.3, §5.9; jscalendarbis | Narrowing |
| CAL5 | Scheduling messages go out over iMIP: essential changes only, no ADD, no Sent copy; 100 addresses and 200 send jobs a change, 200 addresses a day (`rateLimit`) | JMAP Calendars §5.9.2, §9.4; RFC 5546 §3.2; RFC 6047 | Narrowing |
| CAL6 | `utcStart`, `utcEnd` and `recurrenceOverrides` asked together are all answered | JMAP Calendars §5.7 | Deviation |
| CAL7 | A CalendarEventNotification records each change made by a User other than the owner or applied from a received scheduling message, for every other User who reads its Calendar, the oldest past 1,000 removed, and none for a Calendar's destroy; no alert fires, and `CalendarAlert` is accepted as a push type and never sent | JMAP Calendars §6, §7; RFC 6047 | Narrowing |
| CAL8 | Participant identities are the Identities as `mailto:` URIs, a sharee's their own Addresses; only the default is set, per User | JMAP Calendars §3 | Interpretation |
| CAL9 | Synthetic ids are `<id>_<recurrence id>`; a change through one changes its override | JMAP Calendars §5.5, §5.9 | Interpretation |
| CAL10 | A sharee sees a private event's metadata only and no secret event, and sets neither | JMAP Calendars §5.7, §5.9 | Conforms |
| CAL11 | CalendarEvent/query: `limit` up to 1,000; an expanded result cannot be followed with /queryChanges | JMAP Calendars §5.11, §5.12; RFC 8620 §5.5 | Interpretation |
| CAL12 | Expansion is bounded: 800 days, 1,000 occurrences an event, 10,000 a query, 200,000 rule candidates; past the occurrences it is `invalidArguments` | JMAP Calendars §5.11, §9.3.1 | Deviation |
| CAL13 | Event search matches word prefixes and quoted phrases, with no stemming or ranking | JMAP Calendars §5.11.1 | Interpretation |
| CAL14 | CalendarEvent/parse is admitted under either calendars capability, and maps the iCalendar clients send | JMAP Calendars §1.5.3, §5.13 | Deviation |
| CAL15 | CalendarEvent/copy puts a copy without `calendarIds` in the default Calendar, and reads at most 8 MiB of events a call | JMAP Calendars §5.10; RFC 8620 §5.4 | Interpretation |
| CAL16 | A received scheduling message applies only past an authentication gate: DMARC pass, or aligned DKIM where the domain has no DMARC policy, the actor its From with no SENT-BY, within 50 a day from one address and 500 for the Account | RFC 6047 §3; RFC 5546 §6; JMAP Calendars §9.4 | Interpretation |
| CAL17 | Received REQUEST, CANCEL and REPLY are processed, PUBLISH, ADD, REFRESH, COUNTER and DECLINECOUNTER are not; a new invitation is added only from a known sender; nothing is answered | RFC 5546 §3.2; RFC 6047 | Narrowing |
| CAL18 | An event received from another organizer takes 500 participants, one the Account organizes 100 | JMAP Calendars §1.5.1 | Interpretation |
| SH1 | Principal/set changes only the caller's own `timeZone`; anything else is `forbidden`, even their own name | RFC 9670 §2.3 | Deviation |
| SH2 | A Principal is a User, named by their Personal Account id; its changes are known only from the current state | RFC 9670 §2, §2.2 | Interpretation |
| SH3 | Which Users a User sees is the Operator's `principals.visibility`, always with the Principals they reach | RFC 9670 §2.4, §6.1 | Interpretation |
| SH4 | An Account reached by Object shares alone is in the Session, and pushes, only while the sharee is subscribed to a shared record there | RFC 9670 §1.4, §4 | Conforms |
| SH5 | An Account reached by a Grant is always in the Session: a Grant is read as a subscription to the Account | RFC 9670 §1.4 | Interpretation |
| SH6 | A sharee sees only what is shared with them: anything else is `notFound`, and only the shared types' methods and push types are served; a taken `uid` still shows, and so, slowly, does hidden mail of bytes they created arriving or leaving while their Emails live | RFC 9670 §1.4; RFC 9610 §2; RFC 8621 §9.5 | Interpretation |
| SH7 | A sharee's states of the shared types are the Account's: they move, and are pushed, with every change of the type, and their values count every Change in the Account | RFC 8620 §5.1; RFC 9670 §1.4 | Deviation |
| SH8 | A card or event moved into a shared collection is reported `updated`, a card still in another shared book is never `destroyed` | RFC 8620 §5.2 | Interpretation |
| SH9 | `shareWith` lists Object shares only, never Grant holders; a share always reads, never submits; a right given alone brings `mayRead`, or a Calendar's `mayReadFreeBusy` | RFC 9670 §4; RFC 9610 §2.3; JMAP Calendars §4 | Interpretation |
| SH10 | Sharing limits: 50 sharees a collection, 500 shares an Account, 100 changes a User a day; the Operator may switch new shares off | RFC 9670 §6; draft-ietf-jmap-mail-sharing §3 | Narrowing |
| SH11 | ShareNotifications: one per change, the oldest past 500 removed, rights the effective ones; none for a Personal Account never used | RFC 9670 §5 | Interpretation |
| SH12 | A sharee makes no Upload or blob of their own in the Account and copies nothing into it; an IMAP APPEND's literal passes through an Upload its commit ends | RFC 8620 §6.1; RFC 9404 | Narrowing |
| SH13 | A new or widened share puts a notice into the owner's Inbox that cannot be destroyed or moved for 7 days | RFC 9670 §6.2 | Extension |
| SH14 | A sharee sends no scheduling messages: `sendSchedulingMessages` is `forbidden` for them | JMAP Calendars §5.9.2; RFC 9670 §6 | Narrowing |
| GR1 | Grant/get lists an Account's Grants, the owner's implicit one included, to every Grant holder; a sharee sees none | none | Extension |
| GR2 | Grant/changes is known only from the current state | RFC 8620 §5.2 | Extension |
| GR3 | Grant/set is an admin's, or the Operator's, and runs each change as the admin API's Grant routes do | RFC 8620 §5.3 | Extension |
| FB1 | Principal/getAvailability never returns event details: `event` and `accountId` are always null | JMAP Calendars §2.2 | Narrowing |
| FB2 | A User's free/busy is read by their Grant holders, their `mayReadFreeBusy` sharees and, by the Operator's `availability.default`, the Users of the caller's Domains; anyone else gets `forbidden`, never an empty list | JMAP Calendars §2.1, §2.2 | Interpretation |
| FB3 | Busy periods: the owner's reply is their participant by Identity address, periods are cut to the window, and an Account never used is free | JMAP Calendars §2.2 | Interpretation |
| FB4 | Free/busy limits: the owner's own Calendars only, P62D, a too dense event busy over its span, `tooLarge` past the call's meter, 600 calls a User an hour per isolate and 120 a minute per Account (`rateLimit`) | JMAP Calendars §1.5.2, §2.2 | Narrowing |
| FB5 | Principal/getAvailability is admitted under `principals` with either `principals:availability` or `calendars` | JMAP Calendars §1.5.2; RFC 8620 §3.6.2 | Deviation |
| N | Not implemented: server alerts, and others | various | Narrowing |
| X | Extensions: `urn:cubby:ext`, Share, `linkLargeAttachments`, `urn:cubby:ext:grants`, the WebSocket ticket | none | Extension |

## Mailboxes

### M1. No stored All Mail Mailbox

- RFC 8621 §2: a role "MUST be one of the Mailbox attribute names listed in the IANA 'IMAP Mailbox Name Attributes' registry". The registry includes `all` (RFC 6154 `\All`). The same section says: "An account is not required to have Mailboxes with any particular roles."
- Cubby: the Mailboxes created with an Account are Inbox, Drafts, Sent, Trash, Junk and Archive. There is no `all` role. An Email is in exactly the Mailboxes it was placed in. An "All mail" view is a query for everything outside Trash and Junk. Store migration v8 moved Emails that were only in `all` into Archive and destroyed the `all` Mailbox.
- Why: [ADR 0011](adr/0011-no-stored-all-mail-mailbox.md). A stored All Mail caused 16 of the 29 Fastmail suite failures per mode. Fastmail and Stalwart have no stored All Mail either. Clients collide with a stored one:
  - aerc's label mode lists its own virtual "All mail" beside it.
  - Bulwark double-counts it.
  - Every client shows two unread badges for one new message.
  - meli 0.8.13 never shows new mail live when one Email yields two refresh events.
- Effect on clients: "Archive" means "in no other folder". Clients that want an All-mail view build it by query (aerc's label mode does). Importers file Gmail's `[Gmail]/All Mail` into Archive (see M2 and E1).
- Code: `packages/store/src/mail/mailbox-rules.ts` (`ROLE_NAMES`), `packages/store/src/core/migrations.ts` (v8).

### M2. Mailbox/set create with role `all` answers `alreadyExists` with the Archive

- RFC 8620 §5.4 defines `alreadyExists`: "The server forbids duplicates, and the record already exists in the target account. An 'existingId' property ... MUST be included". RFC 8621 does not name it for Mailbox/set.
- Cubby: a create whose `role` is `all` gets the SetError `alreadyExists` with `existingId` set to the Archive Mailbox. It is checked before any other validation of that create. The exception is a create through Mailbox shares, by a sharee or by a reader by Grant who holds shares. That create is `invalidProperties` on `role` (ADR 0057), never naming the Archive.
- Why: JMAP migration tools create a Mailbox for Gmail's `\All` and reuse `existingId` when told it exists. Pointing them at Archive files All Mail there.
- Effect on clients: an importer that reuses `existingId` works without change. A client that only expects `invalidProperties` for an unsupported role sees an unfamiliar error, but one it should already handle.
- Code: `packages/jmap/src/mail/mailbox-set.ts` (`allMailToArchive`).

### M3. Roles are fixed

- RFC 8621 §2: `role: "String|null" (default: null)`. It is not server-set or immutable, so a client may set it on create or update, as long as no two Mailboxes share a role.
- Cubby: a create must leave `role` out or set it to null; any other value except `all` (M2) is `invalidProperties`, and so is `all` for a create through Mailbox shares. An update that changes `role` is `invalidProperties`. The six role Mailboxes cannot be renamed, moved or destroyed. Their `myRights` has `mayRename` and `mayDelete` false, a Mailbox share's included (M10). A rename or move is `forbidden`, and a destroy is `forbidden`.
- Why: every role Mailbox is created with the Account and cannot be destroyed, so the label rules (M5) and IMAP ([ADR 0035](adr/0035-imap-mailbox-state.md)) can rely on the role set being fixed.
- Effect on clients: a client cannot add roles such as `flagged`, `important` or `templates`, or move a role to another Mailbox. Clients that read `myRights` will not offer these actions.
- Code: `packages/jmap/src/mail/mailbox-set.ts` (`CreateObject`, `updateOne`), `packages/jmap/src/mail/mailbox.ts` (`myRights`).

### M4. A duplicate sibling name is `alreadyExists`

- RFC 8621 §2: there "MUST NOT be two sibling Mailboxes with both the same parent and the same name". It names no error.
- Cubby: a create, rename or move that would give two siblings the same NFC-normalised name fails with `alreadyExists`, whose `existingId` is the sibling. Names are at most 200 UTF-8 octets. A top-level case variant of "Inbox" is `invalidProperties` on `name`.
- Why: RFC 8621 forbids the duplicate without naming an error; this follows the jmapio suite maintainer's clarification, and `existingId` lets the client find the sibling.
- Effect on clients: a client can find the existing Mailbox from the error.
- Code: `packages/store/src/mail/mailbox-store.ts` (`createMailbox`, name checks).

### M5. Trash and Junk hold an Email alone

- RFC 8621 §2: "an Email in both the trash and another Mailbox SHOULD be treated by the client as existing in both places". RFC 8620 §5.3: each `updated` entry is an object "containing any property that changed in a way *not* explicitly requested by the PatchObject ... or null if none".
- Cubby: a `mailboxIds` set that contains Trash or Junk collapses to that one Mailbox, for Email/set create and update, import, copy and delivery. Trash and Junk together is `invalidProperties`. An Email in Trash that is patched with `mailboxIds/<inbox>: true` and without `mailboxIds/<trash>: null` stays in Trash only. When the stored set differs from what the request asked for, Email/set answers `updated: { id: { mailboxIds } }` with the Mailboxes the Email kept. In that case Email/set create, Email/import and Email/copy put the same `mailboxIds` in `created`. Otherwise `updated` is null and `created` leaves `mailboxIds` out (since 2026-10-15; before, the answer was always null). The implicit Email/set of an EmailSubmission's `onSuccessUpdateEmail` answers its updates the same way.
- Why: Trash and Junk mean the message is gone from every other view, as in Gmail; IMAP keeps the same rule.
- Effect on clients: a client that adds Trash without removing the other Mailboxes still gets the result it wants. A client that restores from Trash by adding Inbox alone sees nothing happen; it must remove Trash in the same patch, which common clients do. A client that applies its own patch to its cache and then the `updated` entry, as RFC 8620 §5.3 intends, matches the server. A Mailbox share never gives `mayAddItems` on Trash or Junk (M10), so a sharee cannot move an Email there and empty Mailboxes they do not see. They move one out of a shared Trash or Junk with `mayRemoveItems` there, and their `updated` entry names only the Mailboxes they see.
- Code: `packages/store/src/mail/lookups.ts` (`normalizeTargets`), `packages/jmap/src/mail/email-store.ts` (`placedMailboxes`), `packages/jmap/src/mail/email-set.ts`, `packages/jmap/src/mail/submission-set.ts` (`emitEmailSet`).

### M6. An Email must keep at least one Mailbox

- RFC 8621 §4.1.1: `mailboxIds`: "An Email in the mail store MUST belong to one or more Mailboxes at all times (until it is destroyed)."
- Cubby: a create, import or patch that leaves `mailboxIds` empty is `invalidProperties`. Before ADR 0011 the Email silently stayed in `all`. An EmailSubmission create whose `onSuccessUpdateEmail` only removes Drafts (adds no Sent) is refused with `invalidProperties` before anything is sent.
- Why: the §4.1.1 MUST above. With no stored All Mail (M1) there is no Mailbox to fall back to, so the server refuses rather than choose one for the client.
- Effect on clients: a client that "archives" by removing the Inbox gets an error; it must add Archive. A client whose send patch only removes Drafts cannot send until it also adds Sent.
- Code: `packages/jmap/src/mail/email-store.ts` (`PLACEMENT`), `packages/store/src/mail/lookups.ts` (`normalizeTargets`), `packages/jmap/src/mail/submission-set.ts`.

### M7. Mailbox/changes always answers `updatedProperties: null`

- RFC 8621 §2.2: "If the server is unable to tell if only counts have changed, it MUST just be null."
- Cubby: the change log records which objects changed, not which properties, so the answer is always null.
- Why: the store writes one Change row per object and change id, with no property list.
- Effect on clients: after a count change, clients refetch whole Mailboxes instead of the four counts. Mailbox objects are small.
- Code: `packages/jmap/src/mail/mailbox.ts` (`changesHandler("Mailbox", { updatedProperties: null })`).

### M8. `isSubscribed` is stored per User

- RFC 8621 §2: `isSubscribed` "SHOULD default to false for Mailboxes in shared accounts the user has access to and true for any new Mailboxes created by the user themself. This MUST be stored separately per user where multiple users have access to a shared Mailbox."
- Cubby: each User has their own value.
  - The Personal Account owner's is kept on the Mailbox row and defaults to true, as before. Every other User's, on a Personal or Shared Account, is a row in `mailbox_subscriptions`.
  - Without a row, a Grant holder on a Shared Account is subscribed, to Mailboxes made later by anyone too.
  - Without a row, a Grant holder on another User's Personal Account and a sharee are not subscribed (the RFC's default). A share subscribes its sharee when made (SH4).
  - A Mailbox a User creates is subscribed for them (or as the create asks), as a row of their own.
  - A `reader` may change their own `isSubscribed`, and nothing else, in Mailbox/set.
  - A change records a Mailbox `updated` Change only that User sees (M9).
  - A revoked Grant forgets the User's values, and a new Grant starts from the defaults.
  - The Shared Account Grant holder's default departs from the RFC's SHOULD (false in shared accounts).
  - The RFC leaves two choices open: the owner's default for Mailboxes others create (true), and the reader's write (allowed although `isReadOnly` is true).
- Why: the RFC 8621 §2 MUST, decided 2026-10-15 ([ADR 0015](adr/0015-per-user-mailbox-state-and-buffered-limits.md)). Shared Accounts' old column values were not carried to their Users: no Account had been deployed, and the store cannot tell whose they were. The Shared Account Grant holder's default of true is the owner's choice of 2026-12-04. A Grant on a Shared Account is membership of a team Account no User owns. Clients that list subscribed folders only, such as Thunderbird over IMAP, showed a Shared Account empty. A Grant on another User's Personal Account keeps the RFC's default. The Worker says on each call whether the Account is a Shared Account (`sharedAccount`).
- Effect on clients:
  - A Grant holder on a Shared Account sees every Mailbox of it subscribed until they unsubscribe.
  - A Grant holder on another User's Personal Account sees every Mailbox there unsubscribed until they subscribe, so clients that hide unsubscribed Mailboxes show none at first.
  - A sharee sees a shared Mailbox subscribed once it is shared with them.
- Code: `packages/store/src/core/migrations.ts` (v9), `packages/store/src/mail/read-store.ts` (`listMailboxes`), `packages/store/src/sharing/mailbox-share-store.ts` (`listShareeMailboxes`), `packages/store/src/mail/mailbox-store.ts` (`updateMailbox`), `packages/store/src/mail/seen-store.ts` (`forgetSubscriber`), `packages/jmap/src/mail/sharing.ts` (`visibleMailboxes`), `packages/jmap/src/mail/mailbox-set.ts`, `packages/worker/src/account/account-do.ts` (`subscriber`, `forgetUser`), `packages/worker/src/http/jmap.ts` (`ownsAccount`, `sharedAccount`).

### M9. The Mailbox and Email states are per User

- RFC 8620 §5.1: the state string "MUST change" if the data changes. It also says: "If the Foo data is unchanged, servers SHOULD return the same state string on subsequent requests for this data type."
- Cubby: a change to one User's `isSubscribed`, and nothing else of that Mailbox, records a Mailbox `updated` Change only that User sees. A change to one User's own `$seen` (E9), and nothing else of that Email, records an Email `updated` Change only that User sees. It also records a Mailbox one for each Mailbox whose counts moved for them alone. Each moves only that User's Mailbox or Email state, only their /changes and /queryChanges list it, and the StateChange goes only to their hub. A rename, move, `sortOrder`, shared Keyword or shared counter change, create or destroy is seen by every User and moves every User's state, as before. Every other type's state is shared by all Users of the Account, since all their data is. Forgetting a revoked User's values records Changes only they see; for `$seen` it also sets a floor on their Email state, and their states from before it answer `cannotCalculateChanges`. This conforms.
- Why: RFC 8620 §5.1, decided 2026-10-15 for Mailboxes ([ADR 0015](adr/0015-per-user-mailbox-state-and-buffered-limits.md)) and 2026-10-21 for Emails ([ADR 0024](adr/0024-per-user-seen-overlay.md)). It was a Deviation until then: one User's change moved every User's state.
- Effect on clients: none beyond the RFC. A User's Mailbox and Email states differ from another User's of the same Account, as the RFC allows; each is `<epoch>.<changeId>` and only moves forward. A client of a User whose Grant was revoked and given again resyncs its Emails.
- Code: `packages/store/src/core/migrations.ts` (v10, v16), `packages/store/src/core/tx.ts` (`recordOwn`), `packages/store/src/mail/mailbox-store.ts` (`updateMailbox`), `packages/store/src/mail/email-store.ts` (`updateEmailIn`), `packages/store/src/mail/seen-store.ts` (`forgetSubscriber`, `forgetSeen`), `packages/store/src/core/change-tracking.ts` (`changePosition`, `changesSince`), `packages/worker/src/account/account-do.ts` (`#ownStates`, `#postChanges`), `packages/worker/src/push/push-hub-do.ts` (`ownsAccount` on `registerHub` and `currentState`).

### M10. A Mailbox is shared with every right but maySubmit and mayShare

- draft-ietf-jmap-mail-sharing §2 adds `shareWith` to Mailboxes with RFC 8621 §2's MailboxRights and `mayShare`; RFC
  9670 §4 lets the server refuse a change it does not allow. RFC 8621 §2 gives `maySetSeen` and `maySetKeywords` as
  rights to change the Keywords "on all messages in this mailbox". RFC 8621 §4.6 does not say which Mailbox's rights an
  update of an Email in several needs.
- Cubby:
  - **Rights a share gives.**
    - A Mailbox's `shareWith` gives a Principal at most `mayReadItems`, `maySetSeen`, `maySetKeywords`, `mayAddItems`,
      `mayRemoveItems`, `mayCreateChild`, `mayRename` and `mayDelete`.
    - Those are RFC 4314 `l r s w i k x`, and `t e` stored only as the pair. `mayRename` and `mayDelete` are both `x`,
      so either given brings the other.
    - Bulwark Lite 1.17.1's "read" preset is the first two.
    - A value naming `mayShare` true is `forbidden` with this description:

      > "a Mailbox is shared without maySubmit and mayShare, and with mayRemoveItems whole: mayReadItems, maySetSeen,
      > maySetKeywords, mayAddItems, mayRemoveItems, mayCreateChild, mayRename and mayDelete"

    - `maySubmit` is never shared (ADR 0031) and is not stored.
    - A right given alone brings `mayReadItems`, and the stored value is reported.
  - **Trash and Junk.** A share never gives `mayAddItems` on the role Trash or Junk, whatever it stores. Adding there
    takes the Email out of every other Mailbox (M5), the hidden ones too ([ADR
    0057](adr/0057-mailbox-shares-write-through-their-letters.md) D2). So the sharee's `myRights` there shows it false
    while the owner's `shareWith` shows what they gave.
  - **What a sharee writes.** A sharee's writes are their own `isSubscribed` (M8), and an Email's Keywords and
    Mailboxes, on an Email they see (M11).
  - **Keywords.**
    - Their own `$seen` (E9) needs `maySetSeen` on one Mailbox of the Email they see.
    - Any other Keyword needs `maySetKeywords` on every one of those, before or after a move in the same patch (D1).
    - Otherwise the write is `forbidden` with a description that names no Mailbox.
  - **A `mailboxIds` patch.**
    - A `mailboxIds` patch, by path or whole, names only the Mailboxes they see. Each one it adds needs `mayAddItems`
      and each one it removes `mayRemoveItems`, else `forbidden`. The Mailboxes they cannot see stay as they are.
    - Naming one they cannot see in it is `invalidProperties` "Mailbox <id> not found" on `mailboxIds`, as the owner is
      answered for one that does not exist. Removing such a Mailbox by path changes nothing.
    - A patch that leaves none of the Mailboxes they see is `invalidProperties` "an Email must be in at least one
      Mailbox" on `mailboxIds`. That is the owner's answer for an Email left in none (M6), and it is given whether or
      not Mailboxes they cannot see remain. Answering the two apart would tell them of a hidden Membership.
  - **Email/set destroy** (ADR 0057 D3).
    - Taking an Email out of everything they see is Email/set destroy's.
    - It needs `mayRemoveItems` on every Mailbox of the Email they see, else `forbidden` "destroying needs
      mayRemoveItems on every Mailbox of the Email".
    - It takes the Email out of each of those, and destroys it only when no Membership is left. So one also in a Mailbox
      they cannot see stays there for the owner.
    - Either way they get it in `destroyed` and their Email/changes report it destroyed. The removal spends the destroy
      budget as a destroy does (E11), so no answer tells the two apart.
    - An Email in none they see is `notFound`, as one that does not exist.
    - This is IMAP's EXPUNGE and MOVE rule, the protocol's own removals, which take the last Mailbox they see and keep
      the hidden ones (docs/imap-conformance.md W5).
    - Each removal leaves its Tombstone.
  - **What others see of a sharee's write.** A shared Keyword or Mailbox they write is a Change every User sees, the
    owner included, and trains no Bayes model. The owner's Email/changes report an Email that kept a Membership
    `updated`.
  - **Email/set create** (ADR 0057 R11).
    - It is held to a move's and a Keyword write's rules, an Email added to each of its Mailboxes from none:
      - `mayAddItems` on every one, else `forbidden` "creating needs mayAddItems on every Mailbox of the Email", for a
        sharee and a reader by Grant alike,
      - any Keyword but `$seen` `maySetKeywords` on every one (D1),
      - and their own `$seen` (E9) `maySetSeen` on one, with slice 2's descriptions.
    - A Mailbox they cannot see in `mailboxIds` is named in `invalidProperties` "unknown Mailboxes: <ids>" as one that
      does not exist.
    - A blobId of a body part or attachment that names no Email they see, or names an Upload, is `blobNotFound` as one
      that does not exist (SH6).
    - The same bytes held only in Mailboxes they cannot see make a new Email, as bytes never stored would. Held in one
      they see, they answer `alreadyExists` with that Email, as for the owner (E1).
    - The Email is the Account's. Its size counts against the owner's quota (`overQuota`) whatever holds its bytes,
      checked as new bytes within the call.
    - The usage moves as if they had stored the bytes alone, but for the signals of SH6: their Emails of one message
      share a shadow of its blob.
      - The shadow is charged on the first create, at the size beyond what the blob added.
      - It is released with the grace period after their last Email goes, under a hold too.
      - It is never released before the blob's own delete while the blob is unreferenced and the message's sole content
        root (ADR 0057 slice 5).
      - While the shadow is charged, bytes it shares with an Email they cannot see count twice in the owner's usage.
    - The Email's creation is a Change every User sees, and it trains nothing.
  - **Mailbox/set create** (ADR 0057 R8).
    - It makes a child of a Mailbox they see where they hold `mayCreateChild`, else `forbidden` "this Mailbox gives no
      mayCreateChild".
    - One at the top level is `forbidden`, the Account's top being the owner's.
    - A parent they cannot see is `invalidProperties` "parent Mailbox <id> not found" on `parentId`, as the owner is
      answered for one that does not exist.
    - A name a sibling they see holds is `alreadyExists` with its id, as for the owner. A name a sibling they cannot see
      holds is `invalidProperties` "a sibling Mailbox already has this name" on `name`, never with its id (SH6).
    - The child is the Account's and copies its parent's shares (ADR 0033, RFC 4314 §4), the maker's first, while
      sharing is switched off too. So they always see what they made.
    - Of the Account's 500 shares, 100 free ones are a reserve for the owner and admins. A create whose copies would
      leave the Account fewer than 100 free is `overQuota` "an Account holds at most 500 shares, the last 100 for its
      owner" (ADR 0057 D13).
    - Each child counts one of the maker's 100 share changes of the day, whatever it copies. Past them the create is
      `rateLimit` "a User changes at most 100 shares a day", as a `shareWith` change is (owner decision 2026-11-06).
    - Each sharee is told of their share. The owner gets one notice in Inbox a maker a rolling day, counted against the
      day's notices (ADR 0057 D4). The audit log lists every share.
    - Their `myRights` on it are those on its parent, and a child of it in the same call is checked against them.
    - A `role` other than null, for them and for a reader by Grant creating through shares, is `invalidProperties` "a
      Mailbox made through a share takes no role" on `role`. That holds for `all` too: it is never M2's answer naming
      the Archive, whether or not they see it.
    - `isSubscribed` false is kept, past the subscription their copied share gives.
  - **Mailbox/set update** (ADR 0057 R9).
    - It renames a Mailbox they see where they hold `mayRename`.
    - It moves it where they also hold `mayCreateChild` on the new parent, answered as a create's parent is:
      - The top level is `forbidden`.
      - A parent they cannot see is `invalidProperties` "parent Mailbox <id> not found" as one that does not exist.
      - One they see without `mayCreateChild` is `forbidden`.
    - A rename that stays where it is needs `mayCreateChild` on its parent too, as a move there would (ADR 0057 D14).
    - A Mailbox they see at the top is at the Account's top or under a parent they cannot see, and shows `parentId`
      null. Renaming it is `forbidden` "a Mailbox made, moved or renamed through a share needs a parent that gives
      mayCreateChild" before its name is checked. So no name, a hidden sibling's or `Inbox`, answers otherwise there.
      Naming null again moves nothing.
    - A name a sibling holds is answered as at create, and `sortOrder` stays refused.
  - **Mailbox/set destroy.**
    - It needs `mayDelete`, else `forbidden` "this Mailbox gives no mayDelete".
    - One with children is `mailboxHasChild` whether or not they see the children, and one with Emails `mailboxHasEmail`
      without `onDestroyRemoveEmails`, as for the owner.
    - With `onDestroyRemoveEmails`, emptying the Mailbox also needs `mayRemoveItems` there, else `forbidden` "removing
      its Emails needs mayRemoveItems" with nothing removed. An empty Mailbox needs `mayDelete` alone.
    - Each Email leaves the Mailbox with its Tombstone and is destroyed only when no Membership is left (D3), so one
      also in a Mailbox they cannot see stays there.
    - Every removal spends the destroy budget (E11), so no later `rateLimit` tells how many stayed.
    - The Mailbox's shares go with it: each sharee is told, and their Mailbox and Email states are floored, as at the
      owner's destroy.
  - **Shares and notices on a rename, move or destroy.**
    - A move keeps the Mailbox's own shares, as the owner's does, so it changes no one's reach.
    - A rename, move or destroy counts no share change of the day (D8).
    - The owner is told of a destroy as of a child made, counted apart: one notice of each a maker a rolling day (ADR
      0057 D4, D10).
  - **Import and copy.** Email/import and Email/copy stay refused (SH12).
  - **A reader by Grant who also holds Mailbox shares.** They write where their Role and shares together give the right
    (ADR 0031's union, which their `myRights` shows):
    - They write Keywords other than `$seen` where the two give `maySetKeywords` on every Mailbox of the Email.
    - They move it where the two give `mayAddItems` on each Mailbox added and `mayRemoveItems` on each removed.
    - They create it where the two give `mayAddItems` on each of its Mailboxes.
    - They destroy it where the two give `mayRemoveItems` on every Mailbox of the Email. They see all of those, so it is
      destroyed outright.
    - They make a child where the two give `mayCreateChild`.
    - They rename, move and destroy a Mailbox where the two give `mayRename` and `mayDelete`.
    - A reader by Grant without Mailbox shares stays `accountReadOnly`.
  - **The Session.** While none of the caller's Mailbox shares gives a right beyond reading and `maySetSeen`, the
    Session lists the Account as `isReadOnly`. This holds for an Account they reach by Mailbox shares alone, or as a
    reader.
- Why: ADR 0033 shared Mailboxes to read. ADR 0057 adds the letters one slice at a time: Keywords first, then adding and
  removing existing Emails, then creating them, then children, then renaming and destroying. It does so as IMAP checks a
  sharee's letters at one point (`heldMailbox`) and each new letter turns on its IMAP writes. `$seen` on one Mailbox,
  not all, departs from the "all messages" reading: it is the sharee's own value, which changes nothing anyone else
  sees. Every visible Mailbox for the other Keywords keeps a share that only reads from being written through another
  that does not. A Mailbox is a label: the sharee moves an Email only among the labels they were shown, and a hidden one
  answers as nonexistent (SH6).
- Effect on clients: Bulwark's presets that rename or delete are stored and work. A client flagging an Email in two
  shared folders, one shared to read only, is refused. A client moving an Email out of a shared folder into one shared
  to read only is refused. A client that sends the whole `mailboxIds` it sees keeps the Email in the folders it does
  not.
- Code:
  - `packages/store/src/sharing/object-shares.ts` (`setSharesIn`, `shareAccessOf`, `shareEdgeOf`, `inheritSharesIn`)
  - `packages/store/src/sharing/rights.ts` (`MAILBOX_SHARE_LETTERS`, `shareLettersOn`)
  - `packages/jmap/src/mail/mailbox-set.ts` (`creatorOf`, `refusal`, `roleThroughShares`)
  - `packages/jmap/src/mail/email-set.ts` (`shareeRefusal`, `readerRefusal`, `createRefusal`, `draftBlobs`,
    `planUpdate`, `destroyAll`)
  - `packages/jmap/src/mail/email-store.ts` (`placementOf`)
  - `packages/store/src/mail/email-store.ts` (`destroyEmailBatchAs`, `deliverIn`, `createEmailIn`)
  - `packages/store/src/mail/mailbox-store.ts` (`createMailbox`, `creatorRefusal`)
  - `packages/worker/src/account/share-alarm.ts` (`shareChildAlarmJob`)
  - `packages/worker/src/http/session.ts` (`readOnlyShares`)

### M11. A sharee sees an Email only while it is in a Mailbox they read

- RFC 8621 §9.5 and draft-ietf-jmap-mail-sharing §3: data without access is treated as nonexistent.
- Cubby: for a caller reaching the Account by shares alone, an Email exists while it has a Membership in a Mailbox they
  read.
  - Email/get lists only those Mailboxes in `mailboxIds`.
  - Email/query matches only those Emails. `inMailbox` of a Mailbox they do not read matches none, as of one that does
    not exist.
  - A Thread's Keywords (`someInThreadHaveKeyword` and the like) and an Email's other Mailboxes (`inMailboxOtherThan`)
    count only what they see, so a collapsed query keeps a visible Email of each Thread.
  - Thread/get lists a Thread only with its visible Emails, and one with none is `notFound`.
  - SearchSnippet/get, Email/parse and the download route answer an invisible Email or message as one that does not
    exist.
  - Mailbox/get lists only the Mailboxes they read, with the owner's counts, which hold only visible Emails. One whose
    parent they do not read has `parentId` null.
  - Email/changes reports an Email that left every Mailbox they read as `destroyed` from the Tombstones, their own IMAP
    EXPUNGE or MOVE of it out of the last one included. It reports one still in another as `updated` (SH8). A state
    below the Tombstones' floor (Q7) is `cannotCalculateChanges`.
  - Their Thread changes come from the same Email changes, so their Thread state is their Email state. A Thread moves
    only with a visible Email of it, or one that left their Mailboxes, never with a hidden sibling's change. A Thread a
    visible Email was merged out of in the window is `destroyed`, when they saw the Email there before the state.
- Why: the MUST; the visibility predicate lives in the store over RFC 4314 letters, so IMAP reuses it (ADR 0033). A
  property test over random Memberships, Threads and shares calls every method before and after the owner's moves and
  destroys. It finds no other id or count, and no Thread change without a visible Email change.
- Effect on clients: a merged Thread is reported only when the Email that tells of it was visible before the state.
  Otherwise a client keeps it until it fetches the Threads its Emails now name.
- Code: `packages/store/src/sharing/mailbox-sharing.ts`, `packages/store/src/mail/email-query.ts` (`visibleOnly`),
  `packages/jmap/src/mail/sharing.ts`, `packages/jmap/test/sharee-mail-leak.test.ts`.

### M12. `mail:share` and `mayShare` only for an admin

- draft-ietf-jmap-mail-sharing §2: the capability, `Mailbox.shareWith` and `MailboxRights.mayShare`. RFC 8620 §5.1: a
  /get with `properties` null returns every property.
- Cubby: `mayShare` is true where the caller's letters hold `a`: the owner and a Grant admin, while the Operator lets
  Users share. `urn:ietf:params:jmap:mail:share` is advertised in the Session and only in the `accountCapabilities` of
  an Account where the caller is admin, not on one reached by shares alone. `maySubmit` is never given by a share (SH9).
  `shareWith` is returned when asked for by name. It comes with every property only when the Request's `using` has
  `mail:share`, so a get that does not use Mail sharing reads no shares.
- Why: Bulwark Lite 1.17.1 shows its Mailbox share dialog on the capability alone and asks for `shareWith` by name.
  Reading the shares on every owner Mailbox/get would cost every client a statement for a property it ignores.
- Code: `packages/worker/src/http/session.ts` (`ADMIN_ONLY`), `packages/jmap/src/mail/mailbox.ts`,
  `packages/jmap/src/mail/sharing.ts` (`mailboxRightsOf`).

### M13. A Mailbox made under a shared one is shared as its parent is

- RFC 4314 §4: a new mailbox "SHOULD inherit the ACL from the parent mailbox (if one exists)". JMAP says nothing.
- Cubby: a Mailbox created under a shared parent gets a copy of the parent's shares, by any create (JMAP, a Sieve
  `fileinto :create`, the importer). Each copy is a new share with its ShareNotification, audit and owner notice (SH13).
  None while the Operator has switched sharing off. Past the Account's 500 shares (SH10) the create still succeeds, with
  as many of the parent's shares as fit; the rest are dropped. A create through a share is the exception: it copies all
  or is refused, and must leave 100 shares free (M10, ADR 0057 D13). Shares are copied at create alone. Later changes to
  the parent's shares do not flow down, and moving a folder into or out of a shared parent does not change its shares. A
  create's own `shareWith` is written in the same transaction, so a refused one makes no Mailbox.
- Why: ADR 0033 (children inherit, RFC 4314 §4), so JMAP and IMAP creates behave alike.
- Effect on clients: a folder made under a shared one is visible to its sharees at once; the owner's notice says so.
- Code: `packages/store/src/sharing/object-shares.ts` (`inheritSharesIn`), `packages/store/src/mail/mailbox-store.ts` (`createMailbox`).

### M14. A new Mailbox name with `/` is `invalidProperties`

- RFC 8621 §2: a Mailbox `name` is any non-empty string; JMAP has no hierarchy delimiter.
- Cubby: a create or rename to a name holding `/` fails with `invalidProperties` on `name`, from JMAP, a Sieve
  `fileinto :create`, the importer or IMAP. A name that already holds `/` keeps it: the Mailbox can still be moved, and
  IMAP shows its `/` as U+2215 (docs/imap-conformance.md N2). The importer turns a `/` inside a source folder's
  level, on a server whose delimiter is not `/`, into U+2215, so the folder keeps its own Mailbox.
- Why: `/` is IMAP's hierarchy delimiter (ADR 0031); refusing it in new names leaves IMAP's U+2215 rendering to names
  stored before the rule (decided by the owner 2026-10-25,
  [ADR 0038](adr/0038-imap-names-namespaces-labels-flattened-shares-and-slashes.md)).
- Effect on clients: a client that lets a User type `/` in a folder name shows the refusal.
- Code: `packages/store/src/mail/mailbox-store.ts` (`checkName`).

### M15. With `onDestroyRemoveEmails`, a large Mailbox's Emails leave it after the answer

- RFC 8621 §2.5 defines `onDestroyRemoveEmails`. When true, "any Emails that were in the Mailbox will be removed from
  it, and if in no other Mailboxes, they will be destroyed when the Mailbox is destroyed."
- Cubby: the call removes the first 250 of the Mailbox's Emails and destroys the Mailbox, all in one transaction, and
  answers `destroyed`. It removes fewer than 250 when the Request's other calls destroyed more than 250 (E11).
  - A Mailbox that held no more is gone with its Emails at once.
  - Otherwise an Account job removes the rest, one slice per run, a run about every second: about 17 minutes for 250k
    Emails.
  - A call destroying several such Mailboxes removes a slice of the first only, and an alarm runs one slice whatever the
    number of jobs.
  - Meanwhile Mailbox/get and Mailbox/query no longer list the Mailbox, Mailbox/changes reports it `destroyed`, and
    Email/query with `inMailbox` of it is empty.
  - But an Email the job has not reached is still listed by Email/get and by Email/query without that filter, with the
    Mailbox's id in `mailboxIds`.
  - A restore of a backup taken meanwhile queues the job again.
  - An Email/set update of such an Email may leave the id in `mailboxIds` or not: the Email leaves the Mailbox either
    way.
  - When the job reaches an Email, it is destroyed, or reported `updated` without the id when it is in another Mailbox.
    Each slice is one state.
  - Without `onDestroyRemoveEmails` a Mailbox with Emails is `mailboxHasEmail`, as the RFC says.
- Why: removing an Email costs about 0.3 ms of CPU (its Tombstone, counts, Changes and full-text rows). So one request
  for a 250k-Email Mailbox ran 46 s (measured 2026-10-28), past the platform's CPU limit for a request. It reset the
  Account at each try, dropping every client's connections. A slice runs in about 75 ms ([ADR
  0044](adr/0044-bounded-work-per-account-request.md)).
- Effect on clients: a client that keeps showing Emails whose `mailboxIds` names a Mailbox it no longer has sees them
  leave over the following minutes, through Email/changes. The Account's usage falls as they go.
- Code: `packages/store/src/mail/mailbox-store.ts` (`destroyMailbox`, `removeDestroyedMailbox`), `packages/store/src/mail/lookups.ts` (`normalizeTargets`),
  `packages/worker/src/account/jobs.ts` (`mailbox destroy`).

## Emails

### E1. Same bytes are one Email per Account

- RFC 8621 §4.8: "The server MAY forbid two Email objects with the same exact content ... to coexist within an account. In this case, it MUST reject attempts to import an Email considered to be a duplicate with an 'alreadyExists' SetError." §4.7 says the same for Email/copy.
- Cubby: raw messages are stored by SHA-256 within the Account.
  - Email/import, Email/copy and Email/set create of bytes the Account already holds answer `alreadyExists`. Its `existingId` is the lowest-id live Email with that hash, wherever it is filed.
  - The requested `mailboxIds`, `keywords` and `receivedAt` are not applied to the existing Email.
  - A sharee's Email/set create (M10) answers only an Email they see, the lowest-id one in a Mailbox they read. Bytes held only where they cannot see make a new Email on the stored blob, as an APPEND does, so the answer names no hidden Email (SH6).
  - Inbound delivery of a duplicate stores nothing and only records the extra envelope recipient.
  - The exception is an IMAP APPEND, which always makes its own Email, with its own Keywords and Membership, on the stored blob ([ADR 0035](adr/0035-imap-mailbox-state.md)). JMAP then shows two Emails with the same `blobId`, which RFC 8621 allows.
  - An IMAP COPY or MOVE from another Account does the same ([ADR 0040](adr/0040-imap-copy-and-move-across-accounts.md)). The copy has its own JMAP ids, and only IMAP shows the source's EMAILID and THREADID on it.
- Why: raw messages are stored once per Account under their content hash ([ADR 0003](adr/0003-per-account-blob-prefix-and-refcount.md)), and every import path dedups by that hash. So a second Email of the same bytes would only share the first one's blob.
- Effect on clients:
  - An importer that copies one message from two folders gets `alreadyExists` for the second and must add the Mailbox itself with Email/set. The `cubby account push-maildir` CLI does.
  - meli 0.8.13 imports its own copy of every message it sends into Sent, after the server has already put the draft there, and gets `alreadyExists` (the meli table, `send`).
- Code: `packages/store/src/mail/email-store.ts` (`deliverIn`), `packages/store/src/imap/imap-write-store.ts` (`appendIn`), `packages/jmap/src/mail/email-store.ts` (`storeMessage`).

### E2. Email/import takes at most 50 Emails per call

- RFC 8621 §4.8 sets no limit of its own. RFC 8620 §5.3 defines `requestTooLarge` for a /set whose objects exceed `maxObjectsInSet`.
- Cubby: an Email/import with more than 50 entries fails as a whole with the method error `requestTooLarge`. The Session advertises `maxObjectsInSet: 500`; the 50 limit is not advertised.
- Why: raising it to `maxObjectsInSet` waits on a staging measurement of production R2 latency, the one number a local run cannot give (decided 2026-10-14, [ADR 0016](adr/0016-import-bounds.md)).
- Effect on clients: an importer must batch by 50. A client that sizes its batches from `maxObjectsInSet` gets `requestTooLarge` and has to retry smaller.
- Code: `packages/jmap/src/mail/email-import.ts`, `packages/jmap/src/core/types.ts` (`maxImport: 50`).

### E3. Email/import and Email/parse accept any readable blob

- RFC 8621 §4.8: if the blob "is not a valid message [RFC5322], the server MAY modify the message to fix errors ... Alternatively, the server MAY reject the import with an 'invalidEmail' SetError." §4.9: `notParsable` lists "blobs that could not be parsed as Emails".
- Cubby: the MIME parser never fails. Plain text imports and parses as a body-only message. `invalidEmail` is never returned. `notParsable` lists only blobs over 16 MiB, which Email/parse does not read; Email/import and Email/copy answer such a message with the SetError `tooLarge` ([ADR 0015](adr/0015-per-user-mailbox-state-and-buffered-limits.md)). A missing Email/import blob is `invalidProperties` on `blobId`, as §4.8 requires.
- Why: Email/import and Email/parse use the delivery parser, which never throws on malformed input, so mail that arrived is never lost to a parser error.
- Effect on clients: a client that imports a file by mistake gets an Email it has to delete. Two jmapio "recommended" tests fail (pinned in `packages/conformance/expected/`).
- Code: `packages/jmap/src/mail/email-parse.ts`, `packages/jmap/src/mail/email-import.ts`, `packages/mime/src/parse.ts`.

### E4. A null is read as the default for some arguments and create properties

- RFC 8620 §5.5 types a Comparator's `collation` as `"String" (optional)`, RFC 8621 §4.8 types `receivedAt` as an optional UTCDate, and RFC 8621 §6 types Identity `textSignature` and `htmlSignature` as String. None admits null.
- Cubby: a null is read as the argument left out in:
  - a Comparator's `collation`;
  - `receivedAt` of Email/import, Email/copy and Email/set create;
  - `textSignature` or `htmlSignature` of an Identity/set create.
  - Nothing else is relaxed: a null Identity `name` on create is still `invalidProperties`.
- Why: meli 0.8.13 sends `"collation": null` in every sort and `"receivedAt": null` in every import, and without this lists no mail and sends nothing. Bulwark Mail 1.14.2 sends null for every blank signature; 1.15.0 leaves them out of a create, and older self-hosted deployments still send null.
- Effect on clients: those clients work. A report to meli (null arguments) is drafted, not yet filed; Bulwark's (null signatures, bulwarkmail/webmail#1240) is fixed in 1.15.0.
- Code: `packages/jmap/src/mail/collation.ts` (`CollationArg`), `packages/jmap/src/mail/email-store.ts` (`PLACEMENT.receivedAt`), `packages/jmap/src/mail/identity.ts` (`Signatures`).

### E5. A null in a PatchObject sets the default

- RFC 8620 §5.3: in a PatchObject, a null value means "set to the default value if specified for this property; otherwise remove the property".
- Cubby: in an update, a null Identity `name`, `textSignature` or `htmlSignature` sets "", and a null Mailbox `sortOrder` sets 0. A null Email `keywords` sets {} (applied as keyword removals, so unread counts follow). Email `mailboxIds` has no default, so a null there is `invalidProperties`.
- Why: the RFC 8620 §5.3 rule above; this is conformance. Cubby refused these before the Bulwark study.
- Code: `packages/jmap/src/mail/identity.ts` (`PatchObject`), `packages/jmap/src/mail/mailbox-set.ts` (`PatchSortOrder`), `packages/jmap/src/mail/email-patch.ts`.

### E6. `invalidProperties` names properties, not paths inside them

- RFC 8620 §5.3: an update "contains a property that may only be set by the server ... and is different to the current value" is `invalidProperties`. The same section says "it is not an error to include a server-set property in an update as long as the value is identical".
- Cubby: a changed Mailbox `myRights` is reported as `properties: ["myRights"]`, not one path per right. Unchanged server-set properties are accepted on Mailbox, Email, Identity, SieveScript, Share, VacationResponse and PushSubscription updates.
- Why: `invalidProperties` lists properties, and `myRights` is one server-set property; RFC 8620 §5.3 allows repeating any server-set property with its current value, which Cubby accepts for every type listed.
- Effect on clients: none known. Two Fastmail tests expect `myRights/<right>` paths (pinned in `packages/conformance/expected/`).
- Code: `packages/jmap/src/mail/mailbox-set.ts` (`SERVER_SET`, `withoutUnchanged`).

### E7. Email/set create refuses platform header fields

- RFC 8621 §4.6 forbids `Content-*` fields on the Email and `Content-Transfer-Encoding` on a part.
- Cubby: also refuses, on the Email and on parts, `Received`, `Return-Path`, `Authentication-Results`, `DKIM-Signature`, `ARC-*`, `Feedback-ID`, `CFBL-*` and `MIME-Version`, and `Content-Type` on a part (the client sets the type through `type`). It enforces the §4.6 SHOULD rules with `invalidProperties`. The server picks each part's `Content-Transfer-Encoding`. A message/rfc822 part goes unencoded, as 7bit or 8bit (RFC 2046 §5.2.1 allows no base64), with bare LF line breaks written as CRLF. A message/rfc822 part containing NUL, a bare CR or a line over 998 octets is `invalidProperties`.
- Why: these fields carry the platform's own trust and transport signals, and a stored draft must not carry forged ones.
- Effect on clients: a client that copies a received message's full header block into a new draft gets `invalidProperties` naming the field.
- Code: `packages/jmap/src/mail/email-build.ts`.

### E8. Body structure, body values and `receivedAt`

- RFC 8621 §4.1.4 types `subParts` as `EmailBodyPart[]|null`, and leaves the server's own limits on body values open.
- Cubby: leaf parts carry `subParts: null`. A body value reads back with CRLF as LF. Body values of one Email/get or Email/parse call share a budget of 4 MiB of UTF-8; past it, a value is cut and marked `isTruncated`. A `receivedAt` the server picks is whole seconds, like IMAP's INTERNALDATE; one the client gives is kept.
- Why: RFC 8621 §4.1.4 allows `subParts: null` and defines body values with LF line breaks. The shared body-value budget keeps a call within the Response budget (Q8). A server-chosen `receivedAt` is whole seconds so it renders without a fraction and matches IMAP INTERNALDATE.
- Effect on clients: very large bodies may come back truncated even when the client asked for no limit. Two Fastmail tests expect leaf parts to have no `subParts` key (pinned in `packages/conformance/expected/`).
- Code: `packages/jmap/src/mail/email-render.ts`, `packages/jmap/src/mail/email-get.ts` (`BODY_VALUES_BUDGET`), `packages/jmap/src/mail/email-store.ts` (`placementOf`).

### E9. `$seen` is per User; every other Keyword is shared

- RFC 8621:
  - §4.1.1 defines `keywords` per Email and says nothing of Users.
  - §10.4 registers `$seen`, `$draft`, `$flagged` and `$answered` as "Private or Shared on a server: BOTH".
  - §10.4.2 warns that a shared `$seen` "may disclose that a user considers the message to have been read".
  - §2 asks `unreadThreads` for "the number of unread items the user would see", and gives `$seen` its own right, `maySetSeen`.
- Cubby: each User has their own `$seen`.
  - A User who never set it on an Email sees the shared value. The shared value is written by delivery (and Sieve `addflag`), Email/set create, Email/import, Email/copy, `onSuccessUpdateEmail` and the Personal Account's owner.
  - Every other User, a delegate on a Personal Account included, sets only their own. Email/get, Email/query, Email/queryChanges, Mailbox/get's `unreadEmails` and `unreadThreads`, and the states (M9) are theirs.
  - A value equal to the shared one is kept as theirs.
  - A `reader` may set their own `$seen` and nothing else but what their Mailbox shares give (M10): `maySetSeen` is true for every Role while `isReadOnly` stays true.
  - A sharee's `$seen` is their own as well, also on an Email they create through a share by Email/set create or IMAP APPEND, which leaves the shared one unset. The shared Keywords and Mailboxes they write through a share (M10) are every User's.
  - A revoked Grant forgets the User's values, and a new Grant starts from the shared ones.
  - `$flagged`, `$answered`, `$draft`, `$junk` and custom Keywords stay shared by every User of the Account.
- Why: [ADR 0024](adr/0024-per-user-seen-overlay.md), decided 2026-10-21. Shared other Keywords let a team coordinate and train one Bayes model; the RFC separates only `$seen`. Inheriting the shared value moved no data and changed nothing anyone saw on deploy.
- Effect on clients: on a Shared Account, one User reading a message no longer marks it read for the others. A new member sees the shared value until they set their own. Mail delivered since the change is unread for them unless a Sieve rule marked it read, and older mail is as the team left it.
- Code: `packages/store/src/core/migrations.ts` (v16), `packages/store/src/mail/seen.ts`, `packages/store/src/mail/email-store.ts` (`updateEmailIn`), `packages/store/src/mail/read-store.ts` (`getEmail`, `listMailboxes`), `packages/store/src/mail/seen-store.ts` (`forgetSeen`), `packages/store/src/mail/thread-counts.ts` (`contribution`, ADR 0029), `packages/store/src/mail/email-query.ts`, `packages/jmap/src/mail/email-set.ts` (`readerRefusal`), `packages/jmap/src/mail/mailbox.ts` (`myRights`).

### E10. An Email holds at most 128 Keywords

- RFC 8621 §4.1.1 sets no limit on `keywords`; RFC 8620 §5.3 lets a server reject a create or update with `invalidProperties`.
- Cubby: no User sees more than 128 Keywords on an Email.
  - As `$seen` may differ by User (E9), its slot is kept: an Email holds at most 127 other Keywords, counted after lowercasing and removing duplicates.
  - Email/set create, Email/import and Email/copy refuse more with `invalidProperties` on `keywords`.
  - An update, whoever makes it, is refused the same way when it adds a Keyword and the Email would then hold more than 127 besides `$seen`. That covers a User setting their own Keywords, and the server, as when MDN/send's `onSuccessUpdateEmail` adds `$mdnsent`.
  - Inbound delivery (Sieve `addflag`, `setflag` and `:flags`, and `$junk`), the IMAP pull import and a Submission's rewritten Sent copy never fail on Keywords. They keep `$seen`, then `$junk`, the other Keywords starting with `$` and the rest, in that order and in ASCII order within each, up to 127 besides `$seen`.
  - An Email holding more from before the cap keeps them. An update that adds none, such as a removal or a move, still applies.
- Why: decided 2026-10-22. Email/get reads the Keywords of all its Emails, up to 500, in one statement, so a per-Email bound keeps that read bounded.
- Effect on clients: a client tagging an Email with more than 128 Keywords gets `invalidProperties`. No client known to Cubby sets that many.
- Code: `packages/store/src/mail/email-store.ts` (`MAX_KEYWORDS`, `clampKeywords`, `deliverIn`, `planKeywords`), `packages/worker/src/account/delivery.ts` (`deliverMessage`), `packages/jmap/src/mail/submission-set.ts`.

### E11. A method call's destroys share a budget

- RFC 8620 §5.3 lists `rateLimit` as a SetError for create only ("Too many objects of this type have been created
  recently"). It names no SetError for a destroy the server will not do now.
- Cubby: each method call has a budget of 500 destroyed Emails, `maxObjectsInSet`.
  - The budget is for the call's own destroys and its implicit ones:
    - Email/set destroy (a sharee's removal from the Mailboxes they see counted as a destroy, M10),
    - Mailbox/set destroy with `onDestroyRemoveEmails` (whose first slice destroys up to 250, the job the rest, M15),
    - EmailSubmission/set's `onSuccessDestroyEmail`,
    - and Email/copy's `onSuccessDestroyOriginal` when the source is the same Account.
  - An Email/set destroys its ids in order while the budget lasts and answers each id left `rateLimit` in
    `notDestroyed`, a SetError RFC 8620 gives only to create. An unknown or protected id keeps its own error.
  - The implicit Email/set of the other two answers an Email past the budget the same way, and leaves it in place.
  - Each call is a request of its own into the Account ([ADR
    0049](adr/0049-each-method-call-is-its-own-account-request.md)), so the calls of one Request do not share it. No
    single call holds more destroys than the budget.
  - A destroyed Email's full-text rows are deleted by a job minutes later. No search finds it meanwhile.
- Why: destroying an Email costs about 0.15 ms of CPU once its full-text rows are left to the job. Before each call had
  a request of its own, one Account request of 16 calls of 500 could have run for more than a second. That is past the
  CPU at which the platform resets the Account ([ADR 0046](adr/0046-destroys-share-a-budget-per-request.md)).
  `rateLimit` is the SetError whose meaning, "may work if tried again later", fits.
- Effect on clients: none known; an Email/set of at most 500 ids sees them all go, in any Request.
- Code: `packages/store/src/mail/destroy-budget.ts`, `packages/store/src/mail/email-store.ts` (`destroyEmailBatch`,
  `destroyEmailBatchAs`),
  `packages/jmap/src/core/dispatch.ts`.

### E12. Email/import takes a message of at most 25 MiB

- RFC 8621 §4.8 sets no size limit of its own; RFC 8620 §5.3 gives `tooLarge` for an object past a server limit.
- Cubby: Email/import of a message over 25 MiB (26,214,400 octets) answers `tooLarge` with `maxSize` 26214400, unread,
  though `maxSizeUpload` lets an Upload be up to 100 MB. Email/copy and IMAP APPEND, COPY and MOVE across Accounts take
  the same at most. An IMAP pull Import skips a larger message as `tooLarge`. The Session advertises the limit as
  `maxSizeImport` under `urn:cubby:ext` (or `maxSizeUpload` if lower).
- Why: the Account parses an imported message within one request, and a request parses within an allowance of about 330
  ms of CPU ([ADR 0047](adr/0047-a-request-parses-within-an-allowance.md)). A message of 25 MiB, the inbound limit, is
  always admitted as a request's first parse.
- Effect on clients: a message larger than any Cubby can receive by mail cannot be imported either. An importer of
  another server's mail reads `maxSizeImport` and skips such a message unsent; the `cubby account push-mbox` and
  `push-maildir` CLI list it as skipped.
- Code: `packages/jmap/src/mail/email-import.ts` (`importLimit`), `packages/worker/src/imap/transport.ts`.

### E13. A method call parses messages within an allowance

- RFC 8620 §5.3 gives the SetError `rateLimit` to a create when "too many objects of this type have been created
  recently ... It may work if tried again later". RFC 8621 §4.9 answers an Email/parse blob it cannot parse in
  `notParsable` and a missing one in `notFound`; `requestTooLarge` is for too many ids in one call.
- Cubby: the messages one method call parses in the Account share an allowance of 34 MiB of parse bytes. Each call is a
  request of its own into the Account ([ADR 0049](adr/0049-each-method-call-is-its-own-account-request.md)).
  - Before it is read, a message is charged:
    - its size,
    - 1.5 KiB for each part it can hold (at most 11,000, a part every 4 bytes),
    - five times as much of it as may be HTML (up to 1 MiB),
    - when stored, twelve times as much as may be indexed text (up to 256 KiB),
    - and some 200 KiB besides.
  - Once parsed, what its parse did not use is given back.
  - The first message of a call is always taken, whatever its charge, so one message at the import or draft limit always
    fits.
  - Email/import, Email/copy and Email/set create answer a creation past what is left `rateLimit`, unread and unbuilt,
    as Email/import already did for a preparation that ran out.
  - An Email/parse whose blobs pass it together answers `requestTooLarge` before reading any.
  - An EmailSubmission/set create whose rewritten Sent copy would pass it is refused `rateLimit` before anything is
    written.
  - A draft an undo stores again is charged, and past the allowance left to the Account's restore job (S8).
- Why: about 1 s of CPU in one request replaces the Account's object. Parsing and indexing are the dearest work a client
  can ask of it. One Request of 800 small imports, of a few large HTML messages, or of messages of thousands of small
  parts took more than a second ([ADR 0047](adr/0047-a-request-parses-within-an-allowance.md)). `rateLimit`'s "may work
  if tried again later" fits a creation a later call takes. Email/parse has no error per blob for it, and `notParsable`
  would say the blob is no message.
- Effect on clients:
  - An importer gets `rateLimit` past what one call takes and sends the rest in another. One call takes about:
    - 150 messages of 2 KiB,
    - 35 of 32 KiB of random words,
    - 4 of 256 KiB,
    - 2 HTML messages of 2 MiB,
    - one over about 9.7 MiB, whose bound passes the allowance at its most parts, HTML and text, only as a call's first
      parse.
  - Such a message goes in a call of its own, as the CLI sends it, in a Request of its own.
  - Unless it parses one blob, one Email/parse takes about:
    - 40 Uploads of 2 KiB,
    - or two of more than about 44 KiB (each may hold 11,000 parts),
    - and more stored messages, whose parts are known.
  - A client splits a larger one into separate calls.
- Code: `packages/jmap/src/core/parse-allowance.ts`, `packages/jmap/src/core/dispatch.ts`,
  `packages/worker/src/account/import/prepare.ts`.

## Query, threads and changes

### Q1. Threading adds a subject guard and a subject fallback, and caps merges

- RFC 8621 §3: "The exact algorithm for determining whether two Emails belong to the same Thread is not mandated". It suggests grouping when a message id is shared and the stripped subjects are the same.
- Cubby: the suggestion, plus two rules. A reply whose normalised subject differs from every Email in the candidate Thread starts a new Thread (the subject guard). An Email with no In-Reply-To and no References joins a Thread with the same normalised subject, an Email in the last 7 days and a participant in common. This is the subject fallback. It looks at the Threads of the 500 newest Emails with that subject in those 7 days, newest first, and at no more than 2,000 of their Emails. Threads merge and never split, but a merge moves at most 10,000 Emails and Thread references together. An Email citing Threads whose all but the largest hold more joins the largest, as counted up to 10,001 (the lowest id of equals), and the others stay apart.
- Why: RFC 8621 §3 leaves the algorithm open. The subject guard keeps a reply that changes the subject out of an unrelated conversation, and the fallback groups mail without references, such as notifications, by subject and participants. Threads never split, and a merge runs inside the delivery ([ADR 0004](adr/0004-store-indexes-at-delivery-and-bounds-history.md)). Any sender can cite Threads. So an uncapped merge let one message rewrite most of an Account (1.2 s at 245k Emails), fail as the Account reset, and be retried 30 times. A fallback that missed read every same-subject Email of the week (0.65 s at 250k). Both now stay under about 30 ms ([ADR 0044](adr/0044-bounded-work-per-account-request.md)).
- Effect on clients: replies that change the subject start a new conversation. Messages without references, such as some notifications, group by subject and participants. A message citing several very large conversations joins the largest and leaves the others separate. Four Fastmail tests build Threads that these rules group differently (pinned in `packages/conformance/expected/`).
- Code: `packages/store/src/mail/write-steps.ts` (threading, `FALLBACK_WINDOW_MS`), `packages/store/src/core/subject.ts`.

### Q2. Two collations

- RFC 8620 §5.5: if `collation` is omitted, "the default algorithm is server dependent, but: 1. It MUST be unicode-aware."
- Cubby: the Session advertises `i;ascii-casemap` and `i;unicode-casemap`. `i;unicode-casemap` (RFC 5051) is the default for every string sort: Email from, to and subject, and Mailbox, SieveScript and Quota names. Any other collation, `i;ascii-numeric` included, is `unsupportedSort`.
- Why: RFC 8620 §5.5 makes the default unicode-aware; `i;unicode-casemap` (RFC 5051) is that, applied exactly from a checked-in table generated from UnicodeData 16.0.0, and the stored sort keys use it.
- Effect on clients: names sort without regard to case, so "aaa" sorts before "Archive". One Fastmail test expects code-point order (pinned in `packages/conformance/expected/`).
- Code: `packages/jmap/src/mail/collation.ts` (`COLLATIONS`), `packages/worker/src/http/session.ts`.

### Q3. /query `limit` null or omitted means 50

- RFC 8620 §5.5 on `limit`:

  > "If null, no limit presumed. The server MAY choose to enforce a maximum ... if a greater value is given (or if it is null), the limit is clamped to the maximum; the new limit is returned".

- Cubby: every /query (Email, Mailbox, EmailSubmission, SieveScript, Quota, Share and ContactCard) reads a null or omitted `limit` as 50 and clamps a larger one to 500. Both are returned in `limit`. An explicit `limit` of 500 or less, 0 included, is used as given and not echoed. A negative `limit` is `invalidArguments`.
- Why: the RFC's clamp would make null mean 500. That was tried on 2026-10-15 and reverted for one supported client; the choice is provisional, for the owner to confirm:
  - aerc 0.22.0 (go-jmap v0.5.3) sends every Email/query without a `limit`: ``Limit uint64 `json:"limit,omitempty"` `` (go-jmap `mail/email/query.go:23`), never set in `worker/jmap/directories.go:157-161` or `:219-222`. Its folder is the ids returned.
  - For a command on marked messages (`:mark -a` then `:read` or `:archive`), aerc fetches headers for every marked message it has none for. `fetchEntireThreads` (`worker/jmap/threads.go:18-36`) sends one Thread/get of their Threads and one Email/get with `#ids` = `/list/*/emailIds`, unbatched. At 500 Threads that Email/get passes `maxObjectsInGet` (500) whenever a Thread has more than one Email, and fails `requestTooLarge` ("Encountered error while fetching headers").
  - meli 0.8.13 sends `limit` = min(`maxObjectsInGet`, 500) and pages (`melib/src/jmap/protocol.rs:301-310`); its search omits `limit` but chains nothing.
  - Bulwark 1.15.0 sends a `limit` on every Email/query (`lib/jmap/client.ts`) and batches Thread and Email gets by `maxObjectsInGet` (`lib/jmap/client.ts:3614`, `:3641`).
  - jmap-client 0.4.3 sets no default and has no Thread chain; the interop run omits `limit` only for queries whose results it does not expand.
- Effect on clients: a client that leaves out `limit` and ignores the returned `limit` sees only the first 50 results; aerc users see the newest 50 messages of a folder. Clients that page by the returned `limit` or by `total` are unaffected.
- Code: `packages/jmap/src/mail/paging.ts` (`effectiveLimit`), `packages/jmap/src/core/types.ts` (`queryDefaultLimit`).

### Q4. A `position` past the end

- RFC 8620 §5.5 only requires empty `ids` when `position` is past the end.
- Cubby: answers empty `ids` with `position` equal to the total.
- Code: `packages/jmap/src/mail/paging.ts` (`pageList`).

### Q5. /queryChanges

- RFC 8620 §5.6 lets a server report extra `removed` and `added` ids and makes `upToId` an optimisation.
- Cubby: `upToId` is accepted and ignored. With `collapseThreads`, a thread-keyword filter or a thread-keyword sort, every Email in the touched Threads is reported. A state from before a re-sort of stored keys (store migration v5) answers `cannotCalculateChanges`.
- Why: the store tracks which Emails a change touched, not which result positions moved, so a thread-collapsed or thread-keyword query reports whole touched Threads. Store migration v5 re-sorted stored keys without writing Changes, so states from before it cannot be diffed.
- Effect on clients: the extra ids are harmless but not free. The answer holds every Email of each touched Thread, an Account-sized set when one Thread holds most of the mail. Past a `maxChanges` the client gave it is `tooManyChanges`, so the client runs the query again.
- Code: `packages/jmap/src/mail/paging.ts` (`queryChanges`).

### Q6. Full-text search

- RFC 8621 §4.4 leaves text matching to the server.
- Cubby:
  - **What is indexed.** FTS5 over subject, addresses, the decoded body and attachment names. Attachment contents are not indexed.
    - Of the decoded body, the first 256 KB is indexed.
    - Of HTML-only text, at most 1 MiB of HTML in at most 16 parts is converted. So a multipart/mixed message of more than 16 HTML parts is searchable in its first 16 alone ([ADR 0047](adr/0047-a-request-parses-within-an-allowance.md)).
  - **Terms and phrases.**
    - Each term is a prefix match.
    - But a term whose last word is under three characters is matched as a whole word: `in` finds "in", not "invoice"; `inv` finds both "invoice" and "invite".
    - So is a prefix whose words fill more than 2,400 pages of the index (about 10 MB), such as `the` in a large Account.
    - A term or condition repeated, case aside, is looked up once.
    - Text in matched double quotes, or in single quotes at word boundaries, is a phrase of adjacent words with no prefix (RFC 8621 §4.4.1). A backslash escapes `'`, `"` and `\` inside it.
    - A quote never matched is part of a term.
    - In scripts written without spaces, such as Chinese and Japanese, a word is the whole run of characters between spaces or punctuation. A term matches only the start of a run, and a term under three characters only a whole run.
    - Text conditions ORed, under OR or NOT and beside other conditions or not, are searched as one FTS5 expression, as ANDed ones are.
  - **The 64-word cap.**
    - A filter whose text conditions hold more than 64 words in all is `unsupportedFilter` in Email/query, Email/queryChanges and SearchSnippet/get, and an invalid EmailPush filter.
    - Words are counted as IMAP SEARCH counts them, never fewer than the index makes.
    - The count is one for each character that may start a token after none that surely continues one. A character that may start a token is anything but white space, a control character or ASCII punctuation. One that surely continues a token is a letter, digit or private-use character.
    - So a plain word counts one. A word with a mark (U+093E, or an accent written apart) or a character newer than the index's tables (U+0898) counts more.
  - **The search budget.** The full-text searches of one request into the Account share a budget of 9,000 pages of the index ([ADR 0043](adr/0043-full-text-searches-share-a-budget-per-request.md)).
    - Each is charged, before it runs:
      - the pages each word it writes spans (a phrase's words each time they are written; beside a rarer one in an AND at most four times the rarer one's),
      - a lookup per word (50) and per prefix (50 and 1.2 times its pages, the merge of its words),
      - the rows of its own list, which it steps through to count, walk or join,
      - and the rows of each list it builds into an index. It also probes that index for every Email (every Email id over 200), as it does its own list when sorted other than by date or collapsed to Threads.
    - A call past what is left, or whose index cannot tell its size, is `unsupportedFilter` in Email/query, Email/queryChanges and SearchSnippet/get. So a request whose query takes most of the budget may get `unsupportedFilter` for a SearchSnippet/get after it.
    - The prefixes of one search keep their prefix search up to 2,400 pages in all; a later one is a whole word.
    - At 250k Emails of the bench's text:
      - 64 common words or 64 short prefixes ORed fit,
      - and Email/query and SearchSnippet/get in one request fit for "status of the invoice" (2,182 pages for its query) and a sentence of twelve words (4,123);
      - both pairs fit within the Inbox too.
    - A word in every Email can be searched once or twice per request.
    - The filters of one delivery's EmailPush request have a budget too, an equal share each of one. A stored filter made before the cap and over it, or whose probes of the Emails just delivered pass what is left, matches no Email. Each delivery it would have been decided for logs `emailPushFilterRefused`.
    - Results follow the requested sort; there is no relevance ranking.
  - **`header` conditions.** A `header` condition scans the stored header block of the candidates, and spends the same budget ([ADR 0048](adr/0048-scans-share-the-search-budget.md)).
    - It spends, for each candidate, a row of its own and one for each header condition.
    - It spends each block read once for each header condition, at the rate of the dearest headers a sender can write (300 bytes a page).
    - A call that spends what is left is `unsupportedFilter` in Email/query and Email/queryChanges, and an EmailPush filter matches nothing.
    - With nothing to narrow it, a `header` condition reads about 1,300 Emails of 2 KB header blocks before it is refused.
  - **Conditions and sorts tested on each Email.** Conditions and sorts SQLite tests each Email for spend the same budget, at 96 Emails a page, charged before the call runs.
    - That is each `hasKeyword`, `notKeyword`, `inMailbox`, `inMailboxOtherThan` and Thread Keyword condition, and each `hasKeyword` and Thread Keyword sort, once for every Email the query may step.
    - Those are:
      - the Account's every Email (the Memberships its Mailboxes count, at most, or the next Email id less one while a Mailbox's destroy job is queued);
      - the Emails of whichever holds fewer, of a Mailbox of at most 10,000 that the filter ANDs at its top level and a shared Keyword it ANDs there. Those seed the candidates, its own test aside;
      - or, for a `header` scan narrowed by a whole Message-ID, the Emails with that id.
    - A page from an anchor, which ranks every row before it pages, pays each of those tests twice. Email/queryChanges, which reads the whole result in one statement, pays them once.
    - Beside a full-text condition at the top level, each is a test of the text search's own matches instead.
    - A Thread Keyword condition or sort also builds a list of Threads once, charged every Email once more. It is charged twice for the viewer's own `$seen`, whose every Email is looked up twice.
    - A sharee's queries are charged their visibility the same way: a test of each Email and a list of the Emails in the Mailboxes they read. Their Thread lists read only those Emails.
    - A lone `inMailbox`, whose result size its counters hold, is not charged at any size unless a Keyword sort tests every Email anyway.
    - So at 250k Emails a filter or sort of three such tests over every Email runs. At that size one of four is `unsupportedFilter` in Email/query and Email/queryChanges unless a Mailbox of at most 10,000, a seeding Keyword or a text condition narrows it.
    - Uncharged, 63 `hasKeyword` ORed took 3.9 s and 16 `hasKeyword` sorts 0.7 s (workerd, 2026-11-02).
  - **Size caps.**
    - A filter and sort is `unsupportedFilter` before it runs when it holds more than 64 conditions, operators and Comparators in all (each property of a FilterCondition counting). The same goes for one with a header name over 998 characters or a header value over 1,024.
    - A sort of more than 64 Comparators is `unsupportedSort`.
    - The filters of one delivery's EmailPush request split one budget in equal shares.
  - **A whole Message-ID.** This is a `header: ["Message-ID", value]` condition, outside NOT, whose value is one whole msg-id (`<left@right>`, white space around it trimmed).
    - It first narrows to the Emails whose stored id (the first id of the last Message-ID field) is exactly that id. Then it tests the header on those alone, at about 7 pages at 250k Emails.
    - This is a deviation: an Email whose header holds the id but whose stored id differs (a second Message-ID field, several or malformed ids, another case) is not found.
  - **Snippets.** A SearchSnippet `preview` is at most 255 octets of HTML, `<mark>` tags and entities included (RFC 8621 §5). When the text before the first highlight would push it out, the preview starts with "…" shortly before that highlight.
- Why:
  - The store indexes text at delivery ([ADR 0004](adr/0004-store-indexes-at-delivery-and-bounds-history.md)). Attachment contents are never indexed. A query keeps the requested sort: JMAP defines no relevance sort (RFC 8621 §4.4.2), so there is no relevance score.
  - The index reads every match of each word again, so a query costs about its words times its matches, and a prefix costs the matches of every word it starts. Over 250k Emails (workerd, 2026-10-26):
    - 64 copies of the prefix `in` took 11.4 s and one 151 ms, with the statements and rows read the same;
    - 64 distinct two-letter prefixes took 2.6 s;
    - the one-letter prefix `t` ran SQLite out of memory.
  - Length bounds neither: FTS5 merges a prefix's words in memory. With three times that text `the*` ran out of memory too, while a whole word never did, `"the"` over 15M positions included (workerd, 2026-10-27).
  - So each prefix is checked against the index first, two index lookups per segment for each form the index may store it in (as typed, lowercased, Latin accents removed). One past 2,400 pages, half the smallest size that failed, is searched as a whole word. A prefix the index stored in a form not on that list would be counted short.
  - What the guard leaves is many distinct prefixes under the cap. With three times the text, 64 distinct three-letter ones took 0.85 s ANDed, and ORed 5.3 s when each condition was its own list, 1.1 s as one expression.
  - About 1 s of CPU in one request replaces the Account's object, dropping its connections and failing its calls in flight (staging, 2026-10-27). So the budget keeps the dearest search it allows at about 330 ms at 250k Emails. The dearest allowed request took 287 ms, shapes built to exploit each charge and calls repeated 16 times in one request included.
  - The bound is empirical, a calibrated estimate checked against those shapes on 2026-10-28, not a proof.
  - A search's own list is charged its rows again (over 96) for each other condition it tests on them. It is charged twice and probed when it is paged from an anchor, and probed when walked from position 20,000. So at 250k Emails a word in every Email runs once beside `$seen`, and is refused with more conditions or from an anchor.
  - A `header` condition's scan with no narrowing took 3 s at 250k Emails before it was charged. The dearest one the budget lets through, over blocks a sender wrote to cost the most per byte, took 253 to 255 ms (workerd, 2026-10-29).
  - SearchSnippet's marks are not charged.
  - Some filters are still searched again in each statement of a page, and the budget charges those twice:
    - a lone word or prefix, cheaper to search again than to keep;
    - a search only inside NOT or OR, unless the page counts its whole result;
    - a filter whose candidates come from a Keyword.
  - RFC 8620 §5.5 names `unsupportedFilter` for a filter the server cannot process, and asks the client to have the user simplify the search.
- Code: `packages/jmap/src/mail/email-filter.ts`, `packages/store/src/mail/email-query.ts`, `packages/jmap/src/mail/snippet.ts`.

### Q7. State strings and bounded history

- RFC 8620 §5.2: state strings are opaque; a server returns `cannotCalculateChanges` when it cannot compute changes since a state.
- Cubby: every state is `<epoch>.<changeId>`; a paged /changes may return `<epoch>.<changeId>.<n>`. A restore bumps the epoch, and a state from another epoch is `cannotCalculateChanges`. History older than 30 days or beyond 100,000 rows is pruned, and states before it are `cannotCalculateChanges`. Changes one User alone sees (their own `$seen`, `isSubscribed` and per-user values) are kept apart on their own 100,000-row cap and the same age limit. So they never shorten anyone else's history. A User whose own Changes of a type were cut gets `cannotCalculateChanges` for their states of it from before the cut. `maxChanges` defaults to 1024 and is capped at 4096. The Session `state` is a hash of the User's Grants and the advertised capabilities.
- Why: [ADR 0007](adr/0007-state-strings-carry-an-epoch.md) and [ADR 0004](adr/0004-store-indexes-at-delivery-and-bounds-history.md).
- Effect on clients: a client offline for more than 30 days, or after a restore, resyncs from scratch.
- Code: `packages/store/src/core/changes.ts`, `packages/store/src/core/change-tracking.ts` (`changeRows`, `pruneOwnChanges`), `packages/jmap/src/core/types.ts`.

### Q8. A Response is capped at 16 MiB

- RFC 8620 §5.1 and §5.3 define `requestTooLarge` for too many ids or objects in one call.
- Cubby: the method responses of one Request may add up to 16 MiB of JSON. A read call whose result would pass that, or any call after the budget is spent, answers `requestTooLarge`. A write's result is never dropped. No Session limit advertises this.
- Why: a Worker must not build an unbounded response in memory. A write's result is never dropped because it may have committed, so the error is per call, not the request-level `limit` problem.
- Effect on clients: a client that asks for many large Emails in one Request gets `requestTooLarge` and must split the request.
- Code: `packages/jmap/src/core/budget.ts`, `packages/jmap/src/core/dispatch.ts`.

## Submission and Identities

### S1. EmailSubmission create ignores `undoStatus` `pending` or `final`

- RFC 8621 §7: `undoStatus` "is server set on create". RFC 8620 §1.1: for a server-set property, "The client MUST NOT send this property when creating a new object".
- Cubby: a create's `undoStatus` of `pending` or `final` is ignored, and the server sets its own. `canceled`, or any other value, is `invalidProperties`.
- Why: meli 0.8.x sends `"undoStatus": "final"` with every Submission and could not send at all otherwise. A report to meli is drafted, not yet filed.
- Effect on clients: meli can send.
- Code: `packages/jmap/src/mail/submission-validate.ts` (`Create.undoStatus`).

### S2. `undoStatus` is `final` at create when there is neither an undo window nor a hold, else at the first accepted recipient; without a hold, `sendAt` is the end of the undo window

- RFC 8621 §7: `final` means "The message has been relayed to at least one recipient in a manner that cannot be recalled". A `pending` Submission "MAY transition to `final` when the server knows it definitely cannot recall the message". `sendAt` is the release time when FUTURERELEASE was used; "otherwise, it MUST be the time the EmailSubmission was created".
- Cubby: with an undo window of 0 (the default) and no hold (S3), a Submission is created `final` and the send job runs at once. With a window or a hold, it is `pending`, can be canceled until the job starts sending, and turns `final` when Email Sending accepts its first recipient. One no recipient took ends `final` too, when the job finalizes it. A suspension or a revoked Grant that stops a send some recipient already took leaves it `final`; one no recipient took becomes `canceled`.
  - Without a hold, `sendAt` is the end of the undo window, when the send job runs, not the creation time; with a window of 0 the two are the same. This is a Deviation from §7's MUST while a window is set.
- Why: `final` tells the client cancelling is no longer possible, which is true from the first acceptance. Bulwark lists only `pending` Submissions as scheduled, so a held send leaves that list once it goes out. `sendAt` names when the message leaves, which is what a client showing an undo countdown needs; the creation time is the Sent copy's `receivedAt`.
- Code: `packages/jmap/src/mail/submission-set.ts`.

### S3. Send later: HOLDFOR or HOLDUNTIL are the only SMTP parameters, and a held send is dated its release

- RFC 8621:
  - §1.3.2: `maxDelayedSend` and `submissionExtensions`.
  - §7: envelope `parameters`, and `sendAt`: with FUTURERELEASE it "MUST be the time when the server will release the message".
- RFC 4865:
  - §3: the date-time per erratum 2040, RFC 3339 §5.6.
  - §4.2: one hold parameter, refuse past the maximum, never release early.
  - §6: a per-user quota on held mail; "the Date field, remain[s] unchanged after submission", while "a sending client MAY elect to place the future-message-release-time as the date".
- Cubby: `maxDelayedSend` is the Operator's `outbound.maxDelayedSendSeconds`, 2,592,000 (30 days) unless set, at most 31,536,000 (a year). `submissionExtensions` is `{"FUTURERELEASE": [interval, date-time]}`: that maximum, and the latest release time rounded down to the UTC day, so the Session `state` changes once a day. A setting of 0 advertises `maxDelayedSend: 0` and `{}`, and refuses every hold.
  - `envelope.mailFrom.parameters` may hold `HOLDFOR` (1 to 999,999,999 seconds) or `HOLDUNTIL` (an RFC 3339 date-time with any offset), the name in any case. Two hold parameters, a malformed value or a hold past the maximum is `invalidProperties` on `envelope`; past the maximum the description reads `Requested hold time exceeds maximum of <N> seconds`. A `HOLDUNTIL` already past sends at once. Any other `mailFrom` parameter, and any `rcptTo` parameter, is `invalidProperties` on `envelope`. The envelope is kept as given and EmailSubmission/get returns it; none of it reaches Email Sending.
  - A held Submission is `pending` with `sendAt` the later of the hold and the end of the undo window, and can be canceled until it is released. It takes its recipient budgets and Directory reservation at release, not at create ([ADR 0022](adr/0022-held-submissions-reserve-at-release.md)); only a recipient count no budget can hold is refused at create. More than 100 held Submissions waiting, or held MIME past the soft storage limit, is `overQuota`.
  - The bytes sent carry `Date:` set to `sendAt`; the stored Email, the Sent copy, keeps its own Date.
    - At release:
    - A held send more than a day past `sendAt` (its Account disabled meanwhile, say) fails every recipient with `554 5.4.7 ... (E_RELEASE_EXPIRED)`.
    - One whose Identity was destroyed, or whose Address left the Account, fails with `550 5.7.1 Sender not verified (E_SENDER_NOT_VERIFIED)`.
    - One whose Domain is not ready waits, retrying every 15 minutes within that day.
    - A failed held send returns its draft as S8 says.
  - Removing a User's Grant cancels the held sends that User made on the Account and returns their drafts; a suspension cancels every held send.
- Why: Bulwark offers send later on FUTURERELEASE. Cloudflare Email Sending takes no SMTP parameters, so the hold is kept by Cubby and no other parameter can be honoured. Cubby assembles the message, so it is the "sending client" RFC 4865 §6 lets date the message at its release. Recipients see when it was sent, not when it was written.
- Effect on clients: Bulwark shows send later when FUTURERELEASE is present and `maxDelayedSend` is above 0, and sends `HOLDFOR` in seconds. It learns a lower limit from the description above, and lists scheduled mail as `pending` Submissions with a `sendAt` in the future.
  - A held send waiting past its `sendAt` for a budget or for its Domain (at most a day) is still `pending` but its `sendAt` is in the past. So Bulwark's scheduled list leaves it out meanwhile. It can still be canceled over JMAP (EmailSubmission/set `undoStatus: canceled`).
  - Bulwark 1.17.0 and later reschedule by canceling the first Submission and then creating a second. That works, as a canceled Submission does not count against an Email's one active Submission (bulwarkmail/webmail#1308). Bulwark 1.16.0 and earlier created the second first; Cubby refuses that create, so the reschedule fails and the original stays scheduled.
- Code: `packages/store/src/submission/submission-hold.ts` (`planHold`, `MAX_HELD_SUBMISSIONS`), `packages/jmap/src/mail/submission-validate.ts`, `packages/jmap/src/mail/submission-set.ts`, `packages/worker/src/delayed-send.ts`, `packages/worker/src/http/session.ts`.

### S4. `maxSizeAttachmentsPerEmail` is the send cap

- RFC 8621 §1.3.1: "The maximum total size of attachments, in octets, allowed for a single Email object. A server MAY still reject the import or creation of an Email with a lower attachment size total ... Note that this limit is for the sum of unencoded attachment sizes."
- Cubby: advertises 3,771,468 octets (or `maxSizeUpload` if lower). That is the most unencoded bytes that fit the 5 MiB minus 16 KiB send limit once base64-encoded, leaving 64 KiB for headers and text. Drafts may carry attachments up to 12,212,379 octets (or `maxSizeUpload` if lower), advertised as `maxSizeAttachmentsPerDraft` under `urn:cubby:ext`. That is the most whose base64 fits the 16 MiB a draft build may hold in memory. A send above the limit fails with `tooLarge` unless it opts into the Share-link rewrite (X).
- Why: it used to equal `maxSizeUpload`, so Bulwark let users attach far more than could be sent and failed only at EmailSubmission/set. The send limit is Cloudflare's ([ADR 0009](adr/0009-outbound-is-a-job-with-our-own-message-id.md)); the draft limit is the buffered limit ([ADR 0015](adr/0015-per-user-mailbox-state-and-buffered-limits.md)).
- Effect on clients: composers warn at attach time. A send at the cap with more than about 64 KiB of text can still fail `tooLarge`, which §1.3.1 allows. A message/rfc822 attachment goes unencoded (E7) and counts as twice its size toward the 16 MiB, so a draft of them within `maxSizeAttachmentsPerDraft` can still be `tooLarge`.
- Code: `packages/jmap/src/mail/submission-rewrite.ts` (`MAX_SEND_ATTACHMENTS`), `packages/worker/src/http/session.ts`, `packages/jmap/src/mail/email-set.ts`.

### S5. Recipients

- RFC 8621 §7 lets a server refuse with `tooManyRecipients` and keys `deliveryStatus` by recipient address.
- Cubby: at most 50 envelope recipients. Recipients are lowercased and deduplicated before counting, and `deliveryStatus` keys are the lowercased addresses.
- Why: the outbound ceilings count recipients, so each address counts once whatever its case; 50 is Cloudflare Email Sending's recipient limit per message.
- Effect on clients: a client that looks up `deliveryStatus` by the exact case it sent must compare without case.
- Code: `packages/store/src/submission/submission-rules.ts` (`MAX_RECIPIENTS`, `uniqueRecipients`).

### S6. From must match the Identity

- RFC 8621 §7.5 allows `forbiddenFrom` and `forbiddenMailFrom` without fixing the rule.
- Cubby: the message must have exactly one From field with one mailbox, equal to the Identity's address or a `+tag` of it. Sender, Resent-From and Resent-Sender follow the same rule. The display name may differ. A mismatched `envelope.mailFrom` is `forbiddenMailFrom` and is never substituted. An Identity whose Domain is not ready for sending is `forbiddenFrom`.
- Why: the Identity is the sending permission ([ADR 0001](adr/0001-account-access-model.md)); a From or Sender the Account does not own would go out signed with its Domain's DKIM.
- Code: `packages/jmap/src/mail/submission-validate.ts`.

### S7. Identities

- RFC 8621 §6 defines Identity/set and the `forbiddenFrom` SetError for an address the user may not send from.
- Cubby: a Personal Account starts with one Identity, made at its first use: the owner's Primary Address, named with their display name (empty when they have none) ([ADR 0059](adr/0059-a-personal-account-starts-with-its-owners-identity.md)). An Address added to a Shared Account that has no Identity becomes one, named with the Account's display name. A Shared Account first used with Addresses starts with its earliest ([ADR 0067](adr/0067-a-shared-accounts-first-address-makes-its-first-identity.md)). No other Identity is created with an Account or Address; an admin creates them with Identity/set. Identity/set needs the admin Role (`forbidden` otherwise). `email` must be one of the Account's Addresses (`forbiddenFrom`) and cannot change. Removing an Address destroys its Identities.
- Why: Identities belong to the Account and only its admins manage them ([ADR 0001](adr/0001-account-access-model.md)).
- Effect on clients: a User's own Account can send from its Primary Address at once, and a Shared Account from its first Address once it has one. Any other new Address has no Identity until an admin adds one. Members of a Shared Account can send as its Identities but not edit them.
- Code: `packages/jmap/src/mail/identity.ts`, `packages/worker/src/directory/identities.ts`, the first use in `packages/worker/src/account/account-do.ts` (`#settle`) and its `startIdentity`.

### S8. onSuccess effects apply at create

- RFC 8621 §7.5: `onSuccessUpdateEmail` and `onSuccessDestroyEmail` run after a successful create, with an implicit Email/set response.
- Cubby: they apply in the create's transaction.
  - These take them back:
    - undo,
    - a send every recipient refused (a held send released more than a day late among them, S3),
    - or a suspension or revoked Grant before any acceptance.
  - Taking them back reverts an update if its properties still hold what it set, and stores a destroyed draft again as a new Email with a new id.
- Why: RFC 8621 §7.5 puts the implicit Email/set in the same Response, so the effects must apply at create. The send job may then still be undone or refused, so what undo needs is kept to take them back.
- Effect on clients: after an undo, the draft returns to Drafts. A destroyed draft comes back with a new id, reported in the cancel's implicit Email/set `created` under the Submission's id. When the call has parsed as much as one call may (E13), the draft is left to the Account's restore job instead, which stores it moments later. The cancel then reports no Email created, and its own `onSuccessUpdateEmail` for that draft answers `notFound`.
- Code: `packages/jmap/src/mail/submission-set.ts`, `packages/jmap/src/mail/email-store.ts` (`restoreDraft`).

### S9. `smtpReply` is synthetic

- RFC 8621 §7: `smtpReply` is the reply from relaying or a later DSN. It says: "For messages relayed via an alternative to SMTP, the server MAY generate a synthetic string". Then it MUST be a 3-digit reply code, a space, an enhanced status code (RFC 3463), a space and human-readable text.
- Cubby: every `smtpReply` is synthetic, in that form, or a provider event's own reply.
  - A provider acceptance reads `250 2.0.0 Accepted for delivery`.
  - A refusal or provider error carries its machine code at the end of the text, as in:
    - `550 5.7.1 Sender not verified (E_SENDER_NOT_VERIFIED)`,
    - `550 5.7.1 Recipient outside the outbound sandbox (E_RECIPIENT_OUTSIDE_SANDBOX)`,
    - or, for a held send released too late (S3), `554 5.4.7 Delivery time expired: not released within a day of its send time (E_RELEASE_EXPIRED)`.
  - An Email Sending event carries the provider's text (its SMTP response, bounce reason or rejection detail).
    - It is joined into one line as §7 asks for a multi-line reply, with every run of control characters, format characters (such as bidi overrides) and spaces one space.
    - It is kept as given when it starts with a reply code, an enhanced status code of the same class and text, the class the event's (2, 4 or 5).
    - Else it follows the event's codes, as in `554 5.0.0 Mailbox unavailable` or `451 4.0.0 550 5.1.1 No such user`.
    - It is cut to 512 characters.
  - A `failed` event, an error inside the provider rather than a remote server's reply, always reads `554 5.3.0 Delivery failed`.
  - An event without text becomes, for example, `250 2.0.0 Delivered` or `554 5.0.0 Bounced`.
  - A retryable error reads 4xx while `delivered` is "queued". Once its retries are spent and `delivered` is "no", it reads 5xx, as in:
    - `554 5.4.7 Delivery time expired: sending rate limit exceeded (E_RATE_LIMIT_EXCEEDED)`
    - or `554 5.3.0 Sending provider error (E_INTERNAL_SERVER_ERROR)`.
  - A spam complaint (a feedback report about mail already delivered) leaves `delivered` and `smtpReply` as they were. It only suppresses the recipient and counts toward outbound risk.
  - Submissions recorded before this form keep their earlier values, such as `250 accepted` or a bare `E_SENDER_NOT_VERIFIED`.
- Why: Cubby relays through Cloudflare Email Sending, not SMTP. Its error codes and event kinds map onto reply and enhanced status codes. A provider event's text is passed on, as it tells the sender why a recipient's server refused the message; it is shown only to the Submission's own Account.
- Effect on clients: a client can read the first digit or the enhanced code as for any SMTP reply.
- Code: `packages/worker/src/account/send.ts` (`SEND_REPLIES`, `FINAL_REPLIES`), `packages/worker/src/account/send-job.ts` (`EVENT_REPLY`).

## Core, Blob/copy and the HTTP surface

### C1. Blob/copy names a missing source `notFound`

- RFC 8620 §6.3: a "'notFound' SetError error may be returned if the blobId to be copied cannot be found"; §5.4 defines `fromAccountNotFound` for an inaccessible `fromAccountId`.
- Cubby: a missing Blob/copy source is `notFound`. A `fromAccountId` the caller cannot read is `fromAccountNotFound`, for Blob/copy, Email/copy and ContactCard/copy.
- Why: RFC 8620 §6.3 names `notFound`; `blobNotFound` is RFC 8621 §4.6's error for Email/set body parts. This is the one reviewed exception to the required jmapio bar.
- Effect on clients: none. The jmapio suite expects `blobNotFound` (RFC 8621 §4.6, which is for Email/set body parts), and two Fastmail tests expect `accountNotFound` (pinned in `packages/conformance/expected/`).
- Code: `packages/jmap/src/mail/blob.ts`, `packages/jmap/src/mail/email-import.ts`, `packages/worker/src/http/jmap.ts`.

### C2. Empty result maps and lists

- RFC 8620 §5.3, §5.4: `created`, `updated`, `destroyed` and the `not*` maps are "null if none". RFC 8621 §4.9 and §5.1 make `parsed`, `notParsable` and `notFound` null when empty.
- Cubby: every /set, /copy and /import response, Blob/upload, Blob/copy and PushSubscription/set answer an empty map as null. SearchSnippet/get and Email/parse answer empty lists as null. The standard /get methods keep `notFound` as a list.
- Why: the RFC text quoted above.
- Code: `packages/jmap/src/mail/common.ts` (`setResponse`).

### C3. HTTP surface

- RFC 8620 §3.6.1 and §6.
- Cubby: an API POST whose `Content-Type` is not `application/json` is the `notJSON` problem (400). Every request-level error is `application/problem+json`, and a WebSocket `RequestError` carries the same fields. A `using` that names a capability the Session lacks is `unknownCapability`, except `urn:ietf:params:jmap:principals:owner`. RFC 9670 §1.5.2 makes it an account capability that never appears in the Session, and a `using` may name it (Interpretation). The download path may end in an empty name, served with no filename. The upload endpoint needs a `Content-Length`, which Cloudflare's edge always supplies; only `wrangler dev` presents a chunked body, answered 411. CORS exposes `Retry-After`.
- Why: the RFC 8620 §3.6.1 and §6 rules, as the conformance and client runs exercised them.
- Effect on clients: none known. The helpers of jmap-client, which list eleven capabilities in every `using`, are accepted now that Contacts, Calendars and Principals are advertised. Its `unknownCapability` check names a made-up capability.
- Code: `packages/worker/src/http/app.ts`, `packages/worker/src/http/jmap.ts`, `packages/jmap/src/core/dispatch.ts`.

### C4. A stalled R2 call or Account is `serverUnavailable` only when nothing changed

- RFC 8620 §3.6.2: `serverUnavailable` is "Some internal server resource was temporarily unavailable. Attempting the same operation later (perhaps after a backoff with a random factor) may succeed"; `serverFail` is "An unexpected or unknown error occurred during the processing of the call. A description property should provide more details about the error. The method call made no changes to the server's state."
- Cubby: every R2 call of an Account has a deadline (8 s, or 8 s plus the bytes at 1 MB/s for a whole read or a put). A method whose call passes it answers `serverUnavailable` when it wrote nothing to the Account, and the rest of the Request runs. A method that had already committed something (the first creation of an Email/set or EmailSubmission/set whose second put stalled) answers `serverFail` instead, though it changed state. Outside a method (a download, an upload) the same fault is HTTP 503 with `Retry-After`.
- Cubby: the edge sends each method call to its Account alone ([ADR 0049](adr/0049-each-method-call-is-its-own-account-request.md)). That call has a deadline too (ADR 0042): 25 s for a read-only call, 40 s for a write.
  - A call that passes it, or fails in transit, answers a method error and the rest of the Request runs, other Accounts' results included. The error is `serverUnavailable` for a read-only call. For a write, which may have committed, it is `serverFail` with the description "outcome unknown; resynchronise with /changes before repeating the call".
  - The Account's later calls in the same Request are not sent and answer `serverUnavailable`.
  - A refusal the Account raised before any work keeps its own answer: 410 is `accountNotFound`, and the Account's later calls are not sent.
  - Another status (503 while it moves, 409 on hold, 507 when its store is full) depends on what has run:
    - While no call of the Request has run on an Account or the Push hub, it is the Request's HTTP status.
    - After one has, so that the answers before it are kept, it answers the call `serverUnavailable` (`overQuota` for 507), a write included since it did not run. The Account's later calls are still sent.
  - A request-level problem the Account raises after a call has run answers that call `serverFail` with the problem's detail.
- Deviation: RFC 8620 §3.6.2 says a `serverFail` call "made no changes to the server's state"; here a `serverFail` write may have committed all or part of its work.
- Why: a retry of a method that committed part of its work would make those creations twice; `serverFail` tells a client not to repeat it blindly. The RFC has no error for a partial failure of a /set, nor for a call whose outcome the server does not know. A per-creation error would need every create loop to catch platform faults. `serverPartialFail` would fit an unknown write, but RFC 8620 §3.6.2 strongly discourages it, and `serverFail` keeps one answer for every unknown write.
- Effect on clients: a client that retries `serverUnavailable` gets the deadline's benefit. After a `serverFail` from a /set, the client resynchronizes with /changes before trying again. A client whose own request timeout is under 40 s (the conformance harness had 10 s) gives up on a stalled write before the answer comes.
- Code: `packages/worker/src/r2-deadline.ts`, `packages/worker/src/account/account-do.ts` (`onFault`), `packages/worker/src/http/rpc-call.ts`, `packages/worker/src/http/jmap.ts` (`callAccount`).

### C5. A /get after another write between a Request's calls answers an older state

- RFC 8620 §5.1 on a /get's `state`:

  > "A (preferably short) string representing the state on the server for all the data of this type in the account (not just the objects returned in this call). If the data changes, this string MUST change."

- Cubby: each method call is a request of its own into the Account ([ADR 0049](adr/0049-each-method-call-is-its-own-account-request.md)). So a delivery, a job or another client's write can land between two calls of one Request. The Account tells the edge where its Changes stood as each call started and ended. Once something wrote between two of the Request's calls on an Account, the `state` of every later /get on that Account in the Request is capped. It is at most `<epoch>.<counter>` of where the call before that write ended. Three keep their own values: /changes `oldState` and `newState`, /set `oldState` and `newState`, and /query `queryState`. With nothing between the calls, every state is the Account's own.
- Deviation: such a /get's state is older than the data it returns, and does not change for the write that came between.
- Why: take a client that runs Email/query and then Email/get in one Request, and keeps the Email/get state as its sync point. It would otherwise never learn of an Email delivered between the two calls: the query did not list it, and Email/changes from the newer state does not return it. Likewise Foo/changes then Foo/get. Bulwark 1.17.1 keeps the Email/get state of its Email/query, Email/get (and Thread/get) Request as its list's sync point and calls Email/changes from it. It also keeps a Mailbox/get state for Mailbox/changes. The jmap-client interop run keeps an Email/get state from a Request of its own. A state of a change id up to the counter is a valid position for every type (ADR 0007). So the older one only has /changes answer again what the client already holds.
- Effect on clients: after such a Request, the next /changes returns the objects the write between touched, and may return some the client already fetched. A /set with `ifInState` set to such a state answers `stateMismatch`, and the client resynchronises.
- Code: `packages/worker/src/http/jmap.ts` (`capState`, `dispatchCalls`), `packages/worker/src/account/account-do.ts` (`#jmap`).

### C6. An app password's scope narrows the Session and the rights

- RFC 8620 §2: the Session's `accounts` are those "the user has access to", each with `isReadOnly`.
- Cubby: an app password may be created read only, limited to some Accounts, or both ([ADR 0056](adr/0056-app-passwords-carry-a-fixed-scope.md)).
  - **Limited to some Accounts.**
    - The Session of a limited one lists only its Accounts, and a call naming another is `accountNotFound`, its `fromAccountId` `fromAccountNotFound`.
    - `primaryAccounts` names the Personal Account only when the scope keeps it.
    - The list is fixed, the rights within it live. A Grant raised or given on an Account in the list raises the password's rights there, never past a reader's when it is read only.
  - **Read only.** A read-only one lists every Account `isReadOnly` and writes nothing.
    - Every method that is not a read answers `accountReadOnly` before it reaches the Account. That includes `$seen`, `isSubscribed`, a Calendar's own values and notification destroys, which a reader may make (E9, M8).
    - An upload is 403.
    - Every `myRights`, a Mailbox's own `maySetSeen` and its Object shares' alike, keep only the read rights.
    - No read sets `$seen`.
  - **Any scoped password.**
    - Push, EventSource, WebSocket and Web Push, carries only the scope's Accounts.
    - A scoped password cannot use the admin API (403).
  - **Restricted to named Permissions.** A password restricted to named Permissions ([ADR 0065](adr/0065-app-passwords-may-be-restricted-to-named-permissions.md), `allow`) names them in each Account's `urn:cubby:ext` as `appPassword: { "allow": [...] }`, absent for any other credential.
    - Its Session:
      - lists an Account `isReadOnly` when the set names nothing but `read` (or the Role is a reader's),
      - leaves out `urn:ietf:params:jmap:sieve` and `urn:ietf:params:jmap:mail:share` without `manage`,
      - and answers `mayCreateTopLevelMailbox` false without `manage`, `mayCreateAddressBook` false without `contacts:write` and `mayCreateCalendar` false without `calendars:write`.
    - Each Mailbox's, Address book's and Calendar's `myRights`, its Role's and its shares' alike, keep only the rights its Permissions give (C7).
    - A set of `read` alone writes nothing, each method that is not a read `accountReadOnly`, as a read-only password; any other set is judged as C7 says.
  - **`mail:send` alone.** A set of `mail:send` alone, the one without `read`, sends over SMTP submission only.
    - It sends over SMTP or as a raw message to `POST /submit` (`docs/smtp-conformance.md` H1), the one HTTP route it reaches.
    - The Session, `/jmap/api`, upload, download, EventSource, WebSocket and its ticket answer it 403 with `{"code": "forbidden", "message": "This app password may only send mail"}`.
    - The Account and the Push hub refuse it again on any entry but those two.
- Why: a person can give an agent or a client less than their own rights.
- Effect on clients: none for an unscoped password. A client given a scoped one sees fewer Accounts or read-only ones, as with a User holding those Grants.
- Code: `packages/directory/src/directory.ts` (`scopedReach`, `verifyCredential`, `checkedAllow`), `packages/model/src/index.ts` (`sendOnly`), `packages/worker/src/http/app.ts`, `packages/worker/src/http/submit.ts`, `packages/worker/src/http/session.ts` (`sessionAccount`, `withAllow`), `packages/worker/src/http/jmap.ts` (`accountContext`, `METHOD_NEEDS`), `packages/worker/src/account/account-do.ts` (`#shareAccess`), `packages/worker/src/push/push-hub-do.ts` (`resolveCaller`, `withinScope`).

### C7. A restricted app password is refused by its Permissions, a whole call or one object

- RFC 8620:
  - §3.6.2: `forbidden` is "The method and arguments are valid, but executing the method would violate an Access Control List (ACL) or other permissions policy."
  - §5.3 lets a /set answer each create, update or destroy on its own, with a SetError of type `forbidden` for "(create; update; destroy). The action would violate an ACL or other permissions policy."
- Cubby: a restricted password's rights are what its User holds (Role and Object shares) cut to what its Permissions give ([ADR 0065](adr/0065-app-passwords-may-be-restricted-to-named-permissions.md)). A reader's Role stays a reader's whatever it names.
  - **Whole calls.** Every JMAP method is classified by the Permissions it needs.
    - A method whose needs the set lacks is `forbidden` with the description "this app password lacks" and the Permission (or "one of" several). It is refused before it reaches the Account and again inside it.
    - A method that writes is `accountReadOnly` for a set of `read` alone.
    - A method the table does not classify is `forbidden`.
  - **Objects of a /set.** Inside a /set the call runs and each object is judged by what it changes.
  - **Email/set.**
    - A create needs `mail:compose`.
    - An update that changes Keywords or Mailboxes needs `mail:organise`. One that changes nothing needs nothing, as for a reader.
    - A destroy needs `mail:destroy`.
    - Moving an Email to Trash is an update, and taking it out of one Mailbox while it stays in another is too.
  - **Mailbox/set.**
    - Changing `isSubscribed` needs `mail:organise`.
    - A create and every other update need `manage`.
    - A destroy needs `manage`, and also `mail:destroy` when `onDestroyRemoveEmails` would destroy Emails in it.
  - **EmailSubmission/set.**
    - A create needs `mail:send`. It is refused before anything is reserved or sent when its `onSuccessUpdateEmail` needs `mail:organise` or its `onSuccessDestroyEmail` `mail:destroy` that the set lacks.
    - An update needs `mail:send` and a destroy `mail:destroy`, with the same onSuccess rule.
  - **Email/import and Email/copy.** Both need `mail:compose`, and Email/copy with `onSuccessDestroyOriginal` `mail:destroy` as well, refused whole.
  - **Other methods.**
    - Identity/set, Share/set, Import/set and Principal/set need `manage`.
    - SieveScript/set and VacationResponse/set need `manage` and `mail:send`, as both send with no further call.
    - MDN/send needs `mail:send`.
    - ShareNotification/set needs `mail:organise`.
  - **Blobs.** A Blob/upload or Blob/copy, and an HTTP upload, needs one of `mail:compose`, `contacts:write` or `calendars:write` (else 403 over HTTP). A download needs `read`.
  - **A Mailbox's `myRights`.** They show only the rights its Permissions give:
    - `read`: the read rights,
    - `mail:organise`: `maySetSeen`, `maySetKeywords` and `mayAddItems`,
    - `mail:compose`: `mayAddItems`,
    - `mail:destroy`: `mayRemoveItems`,
    - `mail:send`: `maySubmit`,
    - `manage`: `mayCreateChild`, `mayRename`, `mayDelete` and `mayShare`.
  - **Contacts and Calendars.**
    - AddressBook/set, ContactCard/set and ContactCard/copy need `contacts:write`.
    - Calendar/set, CalendarEvent/set and /copy, ParticipantIdentity/set and CalendarEventNotification/set need `calendars:write`. So a Calendar's own values and a notification's dismissal, which a reader may make, need it too.
    - A create or update of an Address book or a Calendar that changes `shareWith` also needs `manage`, refused as that object alone.
    - CalendarEvent/set with `sendSchedulingMessages` true also needs `mail:send`, an argument of the whole call. So the call is refused and nothing is stored or sent (a CalDAV write that schedules is stored instead, `caldav-conformance.md` S5).
    - An Address book's `myRights` show `mayWrite` and `mayDelete` only with `contacts:write`.
    - A Calendar's `myRights` show `mayWriteAll`, `mayWriteOwn`, `mayUpdatePrivate`, `mayRSVP` and `mayDelete` only with `calendars:write`.
    - Both show `mayShare` only with `manage`.
    - A share keeps its write only with the matching Permission, and a reader's Grant gains nothing.
  - **Push.** The same Permissions hold over EventSource and WebSocket.
- Why: an agent or a client given a narrow password gets the rest of a mixed /set done and learns which Permission each refusal lacks. Refusing the whole call by its method alone would refuse an organise-only client every Email/set that also creates a draft.
- Effect on clients: a client using a restricted password sees `forbidden` where its User would succeed. `mayRemoveItems` false on a Mailbox where the client may still move an Email out (it organises) is a narrowing of what the right means. The right shows a removal that destroys.
- Code: `packages/jmap/src/core/permissions.ts`, `packages/jmap/src/core/dispatch.ts` (`run`), `packages/jmap/src/methods.ts` (`METHOD_NEEDS`), `packages/jmap/src/mail/email-set.ts`, `packages/jmap/src/mail/mailbox-set.ts`, `packages/jmap/src/mail/submission-set.ts`, `packages/jmap/src/mail/email-import.ts`, `packages/jmap/src/mail/sharing.ts` (`mailboxRightsOf`), `packages/jmap/src/mail/collection.ts` (`shareWithRefusal`), `packages/jmap/src/contacts/sharing.ts` (`bookRights`), `packages/jmap/src/calendars/sharing.ts` (`calendarRightsOf`), `packages/jmap/src/calendars/calendar-event.ts` (`CALENDAR_EVENT_SET_NEEDS`), `packages/worker/src/http/jmap.ts` (`restrictedDenial`, `denial`), `packages/worker/src/http/blobs.ts`.

## Push

### P1. A StateChange carries only the types that moved

- RFC 8620 §7.1: `changed` holds "the state of data types that have changed for that account since the last StateChange object was pushed".
- Cubby: each Account DO call or alarm run posts the types whose state moved; a hub sends only those. One StateChange may cover several transactions of one call.
- Why: the hub used to resend every type it had seen, which woke EmailDelivery subscribers on every change.
- Code: `packages/worker/src/push/push-hub-do.ts`.

### P2. "All types" means the RFC-defined types

- RFC 8620 §7.3: EventSource `types=*` means "Changes to all types are pushed". RFC 8887 §4.3.5.2: `dataTypes` null means "changes will be pushed for all supported data types". RFC 8620 §7.2 gives PushSubscription `types: null` the same meaning.
- Cubby: all three mean every RFC-defined type the server serves (`STANDARD_CHANGE_TYPES`); the `CalendarAlert` pseudo-type is accepted by name (CAL7). Cubby's own types (Share and Import) go only to clients that name them. A StateChange left empty is not sent.
- Why: jmap-client cannot parse a StateChange that names a type outside its `DataType` enum and drops the whole frame. The enum of jmap-client 0.4.3 has AddressBook and ContactCard (docs.rs, read 2026-10-21), so RFC 9610's types are among all types since they were added. Its enum has the four JMAP Calendars types and CalendarAlert too (ADR 0027).
- Effect on clients: a client that wants Share changes must ask for `Share` by name.
- Code: `packages/worker/src/contracts.ts` (`STANDARD_CHANGE_TYPES`), `packages/worker/src/push/state.ts` (`filterChanged`).

### P3. EmailDelivery moves only for inbound mail

- RFC 8621 §1.5: the EmailDelivery state "MUST change whenever a new Email is added to the store, but it SHOULD NOT change upon any other change to the Email objects".
- Cubby: it moves when inbound delivery stores a new Email, wherever it is filed (Junk and Sieve `fileinto` included). It does not move for Email/set create, Email/import or Email/copy, nor for a duplicate delivery that stores nothing. Its value is the Email state of that delivery and never passes `state_Email`.
- Why: this reads the MUST narrowly. The rationale and example of §1.5 set new mail apart from the user's own changes, and counting drafts would wake Bulwark's service worker on every draft save.
- Effect on clients: push clients notify on arriving mail only. Spam filed to Junk also wakes them.
- Code: `packages/store/src/mail/email-store.ts` (`deliver`, `placement.inbound`), `packages/worker/src/account/delivery.ts`.

### P4. No replay

- RFC 8620 §7.3: the server "SHOULD send a new event id that encodes the entire server state" and, given `Last-Event-ID`, "SHOULD send these changes immediately on connection". RFC 8887 §4.3.5.2: given a `pushState`, "the server SHOULD immediately send all changes since that state token."
- Cubby: on every connect and every WebSocketPushEnable, the hub sends a StateChange with the current state of every type of every reachable Account. `Last-Event-ID` is ignored. `pushState` and the EventSource `id` are the hub's own message counter.
- Why: the hub keeps no replay buffer. The full state lets the client find what it missed with /changes, which is what a replay is for.
- Code: `packages/worker/src/push/push-hub-do.ts`, `packages/worker/src/push/eventsource.ts`.

### P5. EventSource `ping`

- RFC 8620 §7.3: "The server MAY modify a requested ping interval to be subject to a minimum and/or maximum value. For interoperability, servers MUST NOT have a minimum allowed value higher than 30 or a maximum allowed value less than 300."
- Cubby: `ping=0` sends no pings; any other value is clamped to [`push.minPingSeconds`, 3600]. The setting defaults to 30, and the admin API accepts 1 to 30; a larger value stored before 2026-10-15, when any positive integer was accepted, counts as 30. `closeafter=state` closes after the first change after the connect snapshot.
- Why: RFC 8620 §7.3 forbids a minimum above 30; the Operator setting lets a deployment lower it.
- Code: `packages/worker/src/push/eventsource.ts` (`pingInterval`), `packages/worker/src/directory/settings-schema.ts` (`push.minPingSeconds`).

### P6. PushSubscription limits

- RFC 8620 §7.2:

  > "The server MAY choose to set an expiry if none is given by the client or modify the expiry time given by the client to a shorter duration."

- Cubby: `expires` is capped at 7 days and returned in `created`. Unverified subscriptions are deleted after 24 hours. The URL must be `https:` and not `localhost` or a literal private address. A User has at most 16 subscriptions.
- Why: Web Push fan-out from one invocation is bounded by subrequests and open connections ([ADR 0008](adr/0008-per-user-push-hub.md)), and a callback URL must not reach a private network.
- Effect on clients: clients renew weekly.
- Code: `packages/worker/src/push/subscriptions.ts`.

### P7. WebSocket ticket login and the `limit` 503 error

- RFC 8887 §4.1: the upgrade is an authenticated HTTP request. RFC 8887 defines no request-level server-failure type.
- Cubby: non-browser clients send `Authorization` on the upgrade. Browsers, which cannot, exchange a Bearer credential for a single-use 60-second ticket at `POST /jmap/ws-ticket` and open `/jmap/ws?ticket=...`; a Basic credential there is refused with 403. An internal failure on a socket is a `RequestError` of type `limit` with status 503.
- Why: a browser cannot set `Authorization` on a WebSocket upgrade, and a credential in the URL would leak into logs; the ticket is single-use and short-lived ([ADR 0014](adr/0014-cross-site-writes-without-cookies.md)).
- Code: `packages/worker/src/http/app.ts`, `packages/worker/src/push/push-hub-do.ts`.

### P8. Web Push encryption and VAPID

- RFC 8620 §7.2, RFC 8291 and RFC 9749 (VAPID for JMAP).
- Cubby: payloads are `aes128gcm`, requests are signed with a server VAPID key, and `urn:ietf:params:jmap:webpush-vapid` advertises the public key. The capability is left out when no key is configured. This conforms.
- Code: `packages/worker/src/push/web-push.ts`, `packages/worker/src/push/crypto.ts`, `packages/worker/src/http/session.ts`.

### P9. Email Delivery Push

- draft-ietf-jmap-emailpush-03 (4 May 2026), implemented as that revision reads.
  - §2.1: `urn:ietf:params:jmap:emailpush` is an empty object in the Session and in each supporting Account's `accountCapabilities`.
  - §4: PushSubscription `emailPush` maps Account ids to an EmailPushConfig (`filter`, `properties`, `urgency`).
  - §3: an EmailPush carries `accountId`, the new `emails` with the requested properties in the config's order, and the Email `state`, within the push channel's size.
- Cubby: every Account advertises the capability, for every Role.
  - `emailPush` is a PushSubscription property only in a Request whose `using` names the capability. Otherwise create and update refuse it as an unknown property and get leaves it out.
  - A config holds:
    - `filter`: any Email/query filter, null for every new Email;
    - `properties`: any Email/get properties, at most 64 and none twice, required;
    - `urgency`: an RFC 8030 urgency, `normal` by default and returned in `created` or `updated` when filled in.
  - A malformed value is `invalidProperties` naming `emailPush`; an Account the credential cannot reach is `forbidden`.
  - An update replaces the whole value; a patch path inside it is `invalidPatch`.
  - New mail is what moves EmailDelivery (P3): inbound delivery, Junk and Sieve filing included, never the User's own creates, imports or copies.
  - The filter is decided, and the properties read, as the subscription's User sees the Email ($seen their own, E9), a moment after the delivery commits ([ADR 0030](adr/0030-email-push-is-read-by-the-hub-after-delivery.md)).
  - Emails that arrive while a post to the subscription waits are batched into it. Each post is at most 3,993 bytes of JSON, one aes128gcm record. An Email too large alone leaves out each property that would pass that, in order.
  - Posts carry the config's `urgency` as the `Urgency` header.
  - A subscription without `keys` is accepted, as for StateChange pushes (the draft's §6 MUST is on the client, and Bulwark's relay subscribes without keys).
  - But its posts travel in the clear to the push service, so its configs may name only `id`, `threadId`, `mailboxIds`, `keywords`, `receivedAt` and `size`. Any other property is `invalidProperties` naming `emailPush`, on create and on update, and `keys` cannot change after create.
  - EmailPush ignores `types`: a subscription with `types: []` gets EmailPush and no StateChange, as in the draft's §5 example.
  - Only verified, unexpired subscriptions are pushed.
  - A Mailbox id in a filter that names no Mailbox matches nothing, as in Email/query.
  - A subscription's posts, StateChange and EmailPush alike, go out in order, so a post in retry backoff (1, 5 and 30 minutes) holds back the ones queued behind it.
- Why: the draft leaves the server's limits, its filter timing and the treatment of the `using` capability open. These follow the StateChange push and Email/query and Email/get as they already are.
- Effect on clients: Bulwark 1.17.1 (full edition, through its relay) creates its subscription with `types: ["EmailDelivery"]` and a per-Account config of `properties: ["id", "threadId"]` and `urgency: "high"`. It receives both the StateChange and the EmailPush, which its service worker deduplicates by Email id. Bulwark Lite does not subscribe (its build turns Web Push off). EventSource and WebSocket connections carry no EmailPush: the draft extends only PushSubscription.
- Code: `packages/worker/src/push/subscriptions.ts`, `packages/worker/src/push/push-hub-do.ts`, `packages/worker/src/push/email-push.ts`, `packages/worker/src/account/account-do.ts` (`emailPush`), `packages/jmap/src/mail/email-push.ts`, `packages/store/src/mail/email-query.ts` (`emailsMatching`).

## Quotas (RFC 9425)

### U1. One Quota, and writes are refused at `softLimit`

- RFC 9425 §4.1: `warnLimit` "can be used to send a warning to an entity about to reach the hard limit soon, but with no action taken yet". `softLimit` "can be used to still allow some operations but refuse some others".
- Cubby: Quota/get returns one Quota, `storage` (octets, scope `account`, types [Email, ContactCard, CalendarEvent]).
  - `used` is the Account's blobs, Uploads and Shares plus its SQLite size, which holds its Contact cards and calendar events.
  - `softLimit` is the Account's soft limit. Once usage plus the new bytes passes it, these fail with `overQuota`:
    - uploads, imports, Email/set create, copies, Share create,
    - and a ContactCard or CalendarEvent create, copy or replacement that grows one.
  - Edits, destroys and sending go on.
  - A ContactCard or CalendarEvent /set or /copy reads usage once and counts its own writes' JSON octets against the room (ADR 0028).
  - `warnLimit` is null, since there is no warning-only threshold.
  - Inbound mail is refused as mailbox full above `hardLimit`.
  - There is no `messages` Quota.
  - Quota/changes answers `updatedProperties: ["used"]` unless a limit changed, and a limit change moves the Quota state, so it is pushed.
  - Until 2026-10-15 the soft limit was reported as `warnLimit`, with `softLimit` null.
- Why: RFC 9425 requires a numeric `hardLimit`, and no message-count limit is enforced.
- Effect on clients: Bulwark 1.15.0 takes `softLimit` as its bar's 100% when it is below `hardLimit`, and `warnLimit` as its warning threshold (`lib/quota.ts` `toStorageQuota`, bulwarkmail/webmail#1242). So the bar fills where writes stop. Bulwark 1.14.2 read only `used` and `hardLimit`, so its bar's 100% was the hard limit, soft plus 10 percent, and writes started failing at about 91% of that bar. That is fixed in 1.15.0. A client that reads `softLimit` sees where writes stop.
- Code: `packages/jmap/src/mail/quota.ts`, `packages/jmap/src/mail/email-store.ts` (`storeMessage`), `packages/store/src/core/account-store.ts` (`contentQuota`).

## Blob (RFC 9404)

### B1. `supportedTypeNames` lists Email, Mailbox and Thread

- RFC 9404 §3: `supportedTypeNames` is "An array of data type names that are supported for Blob/lookup."
- The IANA JMAP Data Types registry marks Email, Mailbox and Thread as able to reference blobs.
- Cubby: Blob/lookup answers for Email, Mailbox and Thread, and the capability lists exactly those. This conforms. The list was empty from 2026-10-15 to 2026-10-21, while Blob/lookup was missing.
- Why: the RFC 9404 §3 rule above.
- Code: `packages/worker/src/http/session.ts`, `packages/jmap/src/mail/blob-lookup.ts`.

### B2. Blob limits

- RFC 9404 §4 leaves sizes to the server.
- Cubby: `maxSizeBlobSet` is 16 MiB (16,777,216 octets), or `maxSizeUpload` if lower; `maxSizeUpload` itself stays 100 MB, since HTTP uploads stream. Blob/upload and Blob/copy above `maxSizeBlobSet` fail with `tooLarge`, checked before anything is read. An encoded part counts as the most its encoded length can decode to, so one up to about 3% under the limit can be refused. Blob/get that would return more is `requestTooLarge`. A Blob/upload object takes at most 64 `data` sources, advertised as `maxDataSources` (an RFC 9404 §3 MUST; it was missing from the capability until 2026-10-15). Only `sha-256` digests are offered. blobIds are scoped to the Account (RFC 8620 §6 allows this).
- Why: these methods hold their result in memory, and a Durable Object has 128 MB; streaming them is deferred ([ADR 0015](adr/0015-per-user-mailbox-state-and-buffered-limits.md)).
- Code: `packages/jmap/src/mail/blob.ts`.

### B3. Blob/lookup reading

- RFC 9404 §4.3: a blob that "is not visible to a user or does not exist on the server at all" MUST still get "an empty array for each type". Yet the §4.3.1 example answers `"not-a-blob"` in a `notFound` list that the response's parameters do not define. Which blobId an object references is left loose: "you could discover this blobId by looking at this object".
- Cubby:
  - An id that cannot be a Cubby blobId goes in `notFound`, which is null when empty (as in C2). Such an id is not a message `b`, part `p`, Upload `u` or Share `s` id, or is a `p` id that does not decode.
  - Any other id is listed, with an empty array for each type it matches nothing in.
  - An Email references its message blobId and the blobId of each part Email/get shows.
  - A hand-built `p` id over some other byte range matches nothing, though the download endpoint serves it. Nor does the `p` id of a part inside an attached message, which Email/parse shows but the Email's own body structure does not.
  - Upload and Share ids match nothing.
  - A repeated id is answered once.
  - The response carries `accountId`.
  - At most `maxObjectsInGet` (500) ids per call, else `requestTooLarge`.
- Why: the MUST covers well-formed ids and the example covers garbage; a part id matches only what a client could discover through Email/get. RFC 9404 lists only `list` in the response; `accountId` is added, as Stalwart does.
- Code: `packages/jmap/src/mail/blob-lookup.ts`, `packages/store/src/mail/blob-lookup.ts`.

## Sieve (RFC 9661) and VacationResponse

### V1. Sieve is advertised and served only on Accounts the caller administers

- RFC 9661 says nothing of roles; the capability is per Account, and RFC 8620 §3.6.2 answers a method on an Account that does not support it with `accountNotSupportedByMethod`.
- Cubby: an Account's `accountCapabilities` carry `urn:ietf:params:jmap:sieve` only when the caller is its admin (the Personal Account's owner is).
  - On an Account where the caller is a member or reader, every SieveScript method, `/get`, `/query` and `/changes` included, answers `accountNotSupportedByMethod`. The Session-level capability stays, so naming it in `using` is not `unknownCapability`.
  - Until 2026-10-15 the capability was advertised to every Role and those calls answered `forbidden`.
  - At most 10 scripts of 64 KiB, one active.
  - `notificationMethods` is `["mailto"]` (item V2) and `externalLists` is null.
  - The advertised extensions are:
    - fileinto, envelope, encoded-character, comparator-i;ascii-numeric, relational, imap4flags, reject, ereject, vacation, spamtest, spamtestplus, copy, mailbox, body, variables, date, subaddress, index, mailboxid, special-use,
    - mime (RFC 5703 §4 only: `:mime` and `:anychild` on header, address and exists, with `:type`, `:subtype`, `:contenttype` and `:param`, so Bulwark's attachment rules compile; [ADR 0021](adr/0021-sieve-extensions-and-refusals.md)),
    - duplicate (RFC 7352, ids kept hashed),
    - enotify (RFC 5435, mailto only, item V2)
    - and vacation-seconds (RFC 6131, replying at most hourly; [ADR 0026](adr/0026-sieve-duplicate-enotify-and-vacation-seconds.md)).
  - A `:mailboxid` takes the Mailbox's JMAP id or its MAILBOXID ([ADR 0020](adr/0020-imap-object-ids-threadid-and-tombstone-retention.md)), so a filter keeps filing after a rename.
  - VacationResponse is advertised on every Account. Every Role may read it, and members and admins may edit it (a reader's edit is `accountReadOnly`, which `isReadOnly` announces). Create and destroy are `singleton`.
- Why: Sieve scripts are admin-only ([ADR 0001](adr/0001-account-access-model.md)), and RFC 8620 §3.6.2 gives the answer for a method on an Account that does not support it.
- Effect on clients: a client that reads `accountCapabilities` offers filters only where the User can manage them. A client that ignores them gets `accountNotSupportedByMethod` on a Shared Account the User does not administer.
- Code: `packages/worker/src/http/session.ts` (`capabilitiesForRole`), `packages/jmap/src/mail/sieve.ts` (`requireAdmin`, kept as a second check), `packages/sieve/src/limits.ts`.

### V2. A Sieve notification: a constant mailto method, limited per run and per hour, skipped for a trigger with a null reverse path

- RFC 5435:
  - §3: the method is a URI; an unsupported one is a run-time error.
  - §8 says implementations "SHOULD NOT allow the use of variables containing values extracted from the email message" in it. It also says that the number of notify actions "SHOULD be set to 1".
- RFC 5436 §2.7:
  - no notification for a trigger whose Auto-Submitted is other than "no",
  - `Auto-Submitted: auto-notified` with `owner-email`,
  - and "If the envelope sender of the triggering message is empty, the envelope sender of the notification message MUST be empty as well",
  - while "Implementations MUST allow messages with empty envelope senders to trigger notifications".
- Cubby: mailto is the one method.
  - A method with a variable is a compile error, even one holding no message data. So is a mailto URI Cubby would not send to: no recipient or more than it allows, an address that is not plain printable ASCII, a bad escape.
  - Another scheme aborts the run, which keeps the message; `valid_notify_method` on it is false and `notify_method_capability` answers `maybe` for `online`.
  - URI fields other than to, cc, subject and body are ignored.
  - A notify past a run's limit is dropped with a warning.
  - No notification for mail in the spam band, with Auto-Submitted other than "no", or with a null reverse path, and none past the Account's hourly limit.
  - The notification goes from an Address the Account owns: `:from` when owned, else the trigger's first own recipient, else the Primary Address. That Address is also its envelope sender. Its first field is `Auto-Submitted: auto-notified; owner-email="<primary>"`.
  - Its subject is `:message`, else the URI's, else the trigger's, on one line; its body the URI's, else the trigger's From, Subject and Date.
  - It reserves and is limited as a vacation reply is.
  - `:encodeurl` is supported, though no notify method can use what it builds.
- Why: a method chosen from the message would let a sender make the Account mail any address. A URI checked when the script is saved fails there rather than at each delivery. `send_email` takes no null reverse path. So a notification for a trigger without one could only go out from an Address, against RFC 5436, and is skipped as a vacation reply is. The Auto-Submitted field is what stops two Accounts notifying each other. [ADR 0026](adr/0026-sieve-duplicate-enotify-and-vacation-seconds.md).
- Effect on clients: a script that builds its notify URI from variables, or names a mailto URI Cubby would not send to, does not save (`invalidSieve`); a fixed address works. A bounce of a notification goes to Cloudflare's bounce address.
- Code: `packages/sieve/src/notify.ts`, `packages/sieve/src/validate.ts` (`notify`), `packages/worker/src/account/delivery.ts` (`enqueueNotification`), `packages/store/src/mail/sieve-policy.ts`.

### V3. A vacation reply's envelope sender is the Address it is from

- RFC 3834 §3.3:
  - "The primary purpose of the MAIL FROM address is to serve as the destination for delivery status messages and other automatic responses",
  - "a MAIL FROM address of <> MAY be used for this purpose",
  - or one "which will not automatically respond to any message sent to it".
- RFC 5230 §5.1: "The SMTP MAIL FROM address of the message envelope SHOULD be set to <>."
- Cubby: a vacation reply, from VacationResponse or a Sieve `vacation` action, goes out as an ordinary Submission whose envelope sender is its From, an Address the Account owns.
  - It carries `Auto-Submitted: auto-replied`, `Precedence: bulk` and `X-Auto-Response-Suppress: All`.
  - None is sent:
    - to a null or unusable reverse path,
    - to a message with Auto-Submitted other than "no" or a bulk, list or junk Precedence,
    - to an automated address or one of the Account's own,
    - or to a sender already answered and still on the skip list.
- Why: `send_email` documents no null reverse path. The skip list and the Auto-Submitted field are what stop two responders answering each other.
- Effect on clients: none sees the envelope. A bounce of a vacation reply comes back to the Address as a DSN, which has a null reverse path and so gets no reply.
- Code: `packages/worker/src/account/delivery.ts` (`vacationAllowed`, `vacationEmail`, `enqueueVacation`), `packages/worker/src/account/send.ts` (`mailFrom`).

## MDN (RFC 9007)

Decisions and their reasons: [ADR 0023](adr/0023-mdns-are-a-client-request-the-store-limits.md). The server sends no MDN on its own: only MDN/send does, and it stores no Sent copy. An inbound MDN is not matched to the Submission it answers, so `deliveryStatus.displayed` stays `unknown` and `mdnBlobIds` empty.

### MDN1. The envelope sender is the Identity's address, and an over-long Message-ID is left out

- RFC 8098:
  - §3: "The envelope sender address (i.e., SMTP "MAIL FROM") of the MDN MUST be null (<>)".
  - §3.2.5: Original-Message-ID "MUST be present if and only if the original message contained a Message-ID header field".
- Cubby: the MDN goes out with the Identity's address as envelope sender, as a vacation reply does. An original Message-ID longer than 900 characters is left out of Original-Message-ID, In-Reply-To and References (and `originalMessageId` answers null). An Original-Recipient that long is not reported. So no line of the MDN passes RFC 5322's 998 octets.
- Why: Email Sending's `send_email` binding takes no null reverse path, and Cloudflare rewrites the envelope sender to `bounces@cf-bounce.<domain>` anyway ([ADR 0009](adr/0009-outbound-is-a-job-with-our-own-message-id.md)). A field cannot be folded inside a msg-id, and a line past 998 octets is not a message RFC 5322 allows.
- Effect on clients: a receiving server that bounces the MDN sends the bounce to Cloudflare's bounce address, not to a person. The MDN itself never asks for an MDN.
- Code: `packages/worker/src/account/send.ts` (`mdnMime`), `packages/jmap/src/mail/mdn.ts` (`messageIdOf`, `originalRecipientOf`).

### MDN2. One Disposition-Notification-To address; no MDN for junk or a report

- RFC 9007 §2.1: `notFound` when "forEmailId" "cannot be found or has no valid "Disposition-Notification-To" header field". `forbidden` when the send "would violate an Access Control List (ACL) or other permissions policy". RFC 8098 §2.1 asks for the user's confirmation when the field names more than one distinct address, and says "An MDN MUST NOT be generated in response to an MDN."
- Cubby: the Email must have one Disposition-Notification-To field naming one distinct ASCII address, else `notFound`. An Email in Junk or carrying `$junk` is `forbidden`, and so is any multipart/report. At most 50 MDNs an hour per Account (`rateLimit`), within the shared recipient budget and the Directory's reservation. `finalRecipient` defaults to `rfc822;<the Identity's address>`; a client's must name the Identity's address, a `+tag` of it or another Address of the Account (`forbiddenFrom`, RFC 9007 §5). The RFC's §3.1 sample sends an `extension` key; it names no property and is `invalidProperties`, as is any server-set property. `reportingUA`, `finalRecipient` and `extensionFields` go into the 7-bit report as written, so a value outside printable ASCII is `invalidProperties`. `subject` and `textBody` take any UTF-8, sent as RFC 2047 encoded words and a base64 text part. MDN/send needs `urn:ietf:params:jmap:mail` in `using` (`unknownMethod` without it) and the member or admin Role (`accountReadOnly` for a reader).
- Why: a forged Disposition-Notification-To turns receipts into tracking and mail bombing (RFC 8098 §6); junk is where forged requests land.
- Effect on clients: a receipt for a message with several requesters, or in Junk, cannot be sent through MDN/send.
- Code: `packages/jmap/src/mail/mdn.ts` (`planMdn`), `packages/mime/src/mdn.ts` (`mdnRecipient`, `isReport`), `packages/store/src/submission/mdn-store.ts` (`checkMdn`).

### MDN3. `includeOriginalMessage` returns the header only

- RFC 9007 §2: with `includeOriginalMessage`, "the content of the original message will appear in the third component of the multipart/report". RFC 8098 §3 leaves to the sender whether to return "the original message or a portion of the message".
- Cubby: the third component is the original's header as text/rfc822-headers (RFC 6522 §4), at most 256 KiB, cut at its last whole line; never its body. A header that is not 7-bit (8-bit bytes, or a line past 998 octets) goes base64-encoded. RFC 6522 §4's quoted-printable and RFC 6533 §5's message/global-headers are what those RFCs suggest, not what they require. When the original is gone by the time the job runs, the MDN goes without it.
- Why: the body would go back to whoever the message named as requester, forged or not.
- Code: `packages/worker/src/account/send.ts` (`mdnMime`), `packages/mime/src/report.ts`.

### MDN4. One MDN per Email, and `$mdnsent` stays

- RFC 9007 §2.1: `mdnAlreadySent` when "The message has the "$mdnsent" keyword already set"; the server "MUST reject an "MDN/send" that does not result in setting the keyword". RFC 8098 §2.1: no more than one MDN "on behalf of each particular recipient".
- Cubby: MDN/send refuses with `mdnAlreadySent` an Email with `$mdnsent` (IMAP's `$MDNSent` is the same keyword). It also refuses one the server sent an MDN for in the last 30 days though a client has cleared the keyword since. The `onSuccessUpdateEmail` for the creation id must add `$mdnsent`, else `invalidProperties`; it applies with the queuing, and stays set if the send later fails. On a Shared Account keywords are shared (E9), so one member's receipt stands for every member.
- Why: a receipt is sent once per recipient; a failed send is not retried by asking again.
- Effect on clients: a client cannot resend a receipt whose delivery failed. Clients that build receipts themselves, as Bulwark does (Email/import, then EmailSubmission/set), never meet the server record.
- Code: `packages/store/src/submission/mdn-store.ts` (`checkMdn`, `queueMdn`), `packages/store/src/submission/mdn-policy.ts`.

### MDN5. MDN/parse limits and `forEmailId`

- RFC 9007 §2.2: `forEmailId` may be null "if the server cannot efficiently calculate the related message"; `requestTooLarge` when there are too many ids.
- Cubby: at most 50 blobIds a call. Each blob is read from its first MiB: a stored message or Upload past it in one range, a part blobId past it not at all (`notParsable`). An unknown or malformed id is in `notFound`. A blob is parsed when it is a multipart/report of report-type `disposition-notification` or `global-disposition-notification` (RFC 6533) with a Final-Recipient and a Disposition RFC 8098 defines; the disposition comes back lowercased. `forEmailId` is the one Email whose Message-ID is the report's Original-Message-ID, or else the sent Email whose Submission the provider accepted under that id; none or several give null.
- Why: recipients see the provider's Message-ID, not the one our Sent copy keeps ([ADR 0009](adr/0009-outbound-is-a-job-with-our-own-message-id.md)); a report sits at the start of its message.
- Code: `packages/jmap/src/mail/mdn.ts` (`mdnParse`), `packages/mime/src/mdn.ts` (`parseMdn`), `packages/store/src/submission/submission-store.ts` (`emailForMessageId`).

## Contacts (RFC 9610)

`urn:ietf:params:jmap:contacts` is advertised on every Account, with `maxAddressBooksPerCard` 16 and `mayCreateAddressBook` false for a reader only ([ADR 0025](adr/0025-contacts-live-in-the-account-store.md)).

### K1. Address books are shared per book

- RFC 9610:
  - §2: `shareWith` maps Principal ids to AddressBookRights, is null when the book is shared with no one, and "may be modified only if the user has the mayShare right".
  - §2.3: a change of `shareWith` without the right "MUST be rejected with a 'forbidden' SetError", and a user may not give rights they do not have.
- RFC 9670 §4: the Principal owning the Account MUST NOT be in `shareWith`.
- Cubby: a book's `shareWith` holds each sharee with all four AddressBookRights, or null.
  - It may be written whole or one sharee at a time (`shareWith/<principalId>`, Bulwark's write, with every key or null). The caller's `myRights.mayShare` must be true: the owner, an admin by Grant, or a sharee given `mayShare`.
  - A caller may give a sharee only rights they hold, except those the sharee already has, which they may rewrite or remove (`(new - old) ⊆ held`); otherwise `forbidden`.
  - A key that is no Principal the caller may see (SH3), or the Account's own Principal, is `invalidProperties` on `shareWith/<key>`.
  - `myRights` is the union of the Role's rights and the caller's own share's. A member or admin has `mayWrite` and, but on the default book, `mayDelete`. `mayShare` needs the admin Role or a share's, and the Operator's `sharing.objects` (SH10).
  - A sharee's cards in a shared book read and write under its rights:
    - A change to a card's content needs `mayWrite` on every book the card is in, one the sharee cannot see included (`forbidden`, with a description that names no book).
    - Adding a card to a book or taking it out needs `mayWrite` there.
    - A destroy needs it on every book of the card.
  - A card's `addressBookIds` shows a sharee only the books they see, and a whole `addressBookIds` they write keeps the card in the others. Those count toward `maxAddressBooksPerCard`, so a sharee's add of a book can be refused for books they cannot see.
  - Destroying a shared book tells each sharee (SH11).
- Why: [ADR 0031](adr/0031-objects-are-shared-per-collection-on-top-of-account-grants.md); rights are RFC 4314 letters in the store (`packages/store/src/sharing/rights.ts`), so IMAP reads the same ones.
- Effect on clients: Bulwark Lite 1.17.1 shares a book from its own Account (`myRights.mayShare`), one sharee a call with all four keys, and reads `updated[id]` back.
- Code: `packages/store/src/sharing/object-shares.ts`, `packages/store/src/sharing/sharee-views.ts`, `packages/jmap/src/contacts/address-book.ts`, `packages/jmap/src/contacts/sharing.ts`, `packages/jmap/src/contacts/contact-card.ts`.

### K2. `isSubscribed` is stored per User

- RFC 9610 §2: `isSubscribed` "SHOULD default to false for AddressBooks in shared accounts the user has access to and true for any new AddressBooks created by the user themself". Unlike RFC 8621 §2 for Mailboxes, it does not say the value is stored per user.
- Cubby: each User has their own value, as for Mailboxes (M8) and Calendars (CAL2).
  - The Personal Account owner's is kept on the book row and defaults to true. Every other User's is a row in `address_book_subscriptions`.
  - Without a row, a Grant holder on a Shared Account is subscribed, to books made later by anyone too.
  - Without a row, a Grant holder on another User's Personal Account and a sharee are not subscribed. A share subscribes its sharee when made (RFC 9670 §4 leaves the first value to the server, SH4).
  - A book a User other than the owner creates is subscribed for them (or as the create asks), as a row of their own. The owner's value of it is true.
  - A `reader` may change their own `isSubscribed`, and nothing else, in AddressBook/set.
  - A change records an AddressBook `updated` Change only that User sees. Setting the value a User has by default writes nothing.
  - A revoked Grant forgets the User's values, and a new Grant starts from the defaults. The end of a share leaves the sharee's value, which may be theirs as a Grant holder too.
  - CardDAV lists every book, subscribed or not.
- Why: the owner's choice of 2026-12-08 ([ADR 0025](adr/0025-contacts-live-in-the-account-store.md), amended). With one value per Account, one Grant holder unsubscribing a Shared Account's book unsubscribed it for every Grant holder, where a Mailbox or a Calendar is each User's own. The Shared Account Grant holder's default of true departs from the RFC's SHOULD for M8's reason. A Grant on a Shared Account is membership of a team Account no User owns. A Grant on another User's Personal Account keeps the RFC's default. The Worker says on each call whether the Account is a Shared Account (`sharedAccount`). Nothing was migrated: the book row's value stays the Personal Account owner's, and on a Shared Account, which has no owner, no User reads it any more. Bulwark 1.17.1 requests `isSubscribed` and never filters on it or writes it.
- Effect on clients:
  - A Grant holder on a Shared Account sees every book subscribed until they unsubscribe, which changes only their own. A book a Grant holder unsubscribed for everyone before 2026-12-08 shows subscribed to each of them again.
  - A Grant holder on another User's Personal Account sees every book there unsubscribed until they subscribe, where before they saw the owner's value.
  - A sharee sees a shared book subscribed once it is shared with them, as before.
- Code: `packages/store/src/contacts/address-books.ts` (`listAddressBookRows`, `writeBookSubscription`), `packages/store/src/contacts/address-book-store.ts` (`createAddressBook`, `updateAddressBook`), `packages/store/src/sharing/object-share-store.ts` (`subscribeAddressBook`), `packages/store/src/mail/seen-store.ts` (`forgetSubscriber`), `packages/jmap/src/contacts/address-book.ts`.

### K3. The default Address book cannot be destroyed

- RFC 9610 §2: `isDefault` "SHOULD be true for exactly one AddressBook in any account"; §2.3 lets the server refuse a change "for policy reasons".
- Cubby: every Account has exactly one default book, "Contacts" when the Account is made. Its `mayDelete` is false and a destroy is `forbidden`; `onSuccessSetIsDefault` moves the default first. An unknown id there, or a call with any failed create, update or destroy, leaves the default where it was, with no error, as §2.3 says.
- Why: ADR 0025 D8, as role Mailboxes cannot be destroyed (M3); clients need a book to put new cards in.
- Effect on clients: a client that destroys every book keeps the default one.
- Code: `packages/store/src/contacts/address-book-store.ts` (`destroyAddressBook`, `setDefaultAddressBook`), `packages/jmap/src/mail/collection.ts` (`applyDefault`).

### K4. Limits

- RFC 9610 sets no limits beyond `maxAddressBooksPerCard`.
- Cubby:
  - At most 100 Address books an Account; a create past it is `overQuota`.
  - A book name is 1 to 255 UTF-8 octets and `sortOrder` below 2^31, as RFC 9610 §2 requires.
  - A card is in at most 16 books (`maxAddressBooksPerCard`).
  - A card's JSON is at most 256 KiB (`tooLarge`), and nests at most 16 deep with 2,000 keys in all (`invalidProperties`).
  - An Account holds at most 25,000 cards and 128 MiB of card JSON (`overQuota`).
  - ContactCard/get with `ids` null is `requestTooLarge` once the Account holds more than `maxObjectsInGet` (500) cards.
  - Cards count toward the storage Quota through the SQLite size; a create, copy or growing replacement whose JSON passes `softLimit` is `overQuota` too (U1, ADR 0028).
- Why: ADR 0025 D6; constants, not Operator settings. The card cap bounds a search, which scans the cards (K7). ADR 0028: one Quota covers mail, contacts and calendars, and the caps stay as a backstop.
- Code: `packages/store/src/contacts/address-books.ts` (`MAX_ADDRESS_BOOKS`, `MAX_BOOKS_PER_CARD`), `packages/store/src/contacts/cards.ts` (`MAX_CARDS`, `MAX_CARDS_BYTES`), `packages/store/src/contacts/jscontact.ts` (`MAX_CARD_BYTES`).

### K5. The server sets `uid`, `@type`, `version`, `created` and `updated` where a client leaves them, and a `uid` is fixed

- RFC 9553 §2.1 makes `@type`, `version` and `uid` mandatory; RFC 9610 §3: "there MUST NOT be more than one ContactCard with the same uid in an Account". RFC 8620 §5.3: the server reports in `created` and `updated` any property it set otherwise than asked.
- Cubby:
  - A create without `@type`, `version`, `uid` or `created` gets "Card", "1.0", a `urn:uuid:` (v4) and the time of the write, each reported in `created`.
  - `updated` is the time of every write, reported in `created` or `updated`.
  - A second card with a `uid` is `alreadyExists` naming the first in `existingId`. A change of `uid` is `invalidProperties`.
  - Properties RFC 9553 registers are typed. Any other property with a valid name (RFC 9553 §1.7.2, §1.8.1), `vCardProps` and `vCardParams` (RFC 9555 §2.15) among them, and every member of a nested object, is kept as sent.
  - These are `invalidProperties`:
    - a name that differs from a registered one only in case,
    - `extra`,
    - and `constructor`, `prototype` and `__proto__` as a property name or as a key at any depth of a property. Such keys include a set member such as a keyword, a map key and a vendor property's own members.
  - `invalidProperties` names top-level properties (E6).
  - An update is a PatchObject over the card's paths; a path whose parent is missing, into an array, or a prefix of another is `invalidPatch`.
- Why: Bulwark 1.16.0 sends no `@type` or `version`, and the Fastmail suite creates cards with no `uid`; RFC 9553 §1.7.4 requires unknown properties to be kept. A fixed `uid` is what CardDAV's no-uid-conflict asks too (RFC 6352 §5.1).
- Code: `packages/store/src/contacts/jscontact.ts` (`checkCard`), `packages/store/src/contacts/cards.ts` (`createCardIn`, `replaceCardIn`), `packages/jmap/src/core/patch.ts`, `packages/jmap/src/contacts/contact-card.ts`.

### K6. A `data:` Media gets a `blobId` and keeps its `uri` while the call's inline budget lasts

- RFC 9610 §3:
  - "any Media with a URI that uses the 'data:' URL scheme SHOULD return a 'blobId' property and omit the 'uri' property";
  - "The 'mediaType' property MUST also be set";
  - clients "MAY send a 'blobId' instead of the 'uri' property".
- RFC 9610 §3.5: the server "MUST reject attempts to set a file that is not a recognised image type as the photo".
- Cubby: photos are stored inline, as the `data:` URI they were sent as or made from.
  - **Reading.** ContactCard/get gives every `data:` Media a `blobId` (`k<card>-<change>-<key>`) and a `mediaType` (the URI's own when the Media has none). It keeps the Media's `uri` while the call's `data:` octets, counted in card id order, stay within 4 MiB. Past that, a card's `data:` Media carry `blobId` and `mediaType` alone, the SHOULD form.
  - **A `k` blobId.** It reads through Blob/get, Blob/copy within its own Account and the download URL. It finds nothing (`notFound`, 404) once its card changes, since the change is in the id. Blob/copy from another Account does not resolve one (`notFound`), and a ContactCard/copy carries the photos inline instead.
  - **Writing by `blobId`.** A write may name a photo by any blobId of the Account (an Upload, a part, a `k` blobId) instead of its `uri`.
    - It is read whole, at most 192 KiB a photo and 4 MiB a call (`tooLarge`).
    - It must sniff as JPEG, PNG, GIF, WebP or AVIF, never SVG (`invalidProperties` on `media`).
    - It is stored as a `data:` URI with its sniffed `mediaType`, and the changed `media` is reported in `created` or `updated`.
  - **A Media with a `uri`.** A Media that has a `uri` keeps it, and any `blobId` beside it is dropped unread. So writing back what get gave keeps the photo, and a `k` blobId exported from another Account copies nothing in. Only a Media with no `uri` has its `blobId` read.
  - **What may be inline.**
    - Only a photo or a logo may be inline. A `data:` URI of any other kind (`sound`, a vendor kind), one that does not decode, or one whose octets are none of those image types, is `invalidProperties` on `media`. A sound names a remote `uri`.
    - An inline photo or logo is stored under the type its octets sniff as. Its `mediaType` and its `data:` URI's type are rewritten to it, the URI to base64, and the changed `media` is reported in `created` or `updated`.
    - The download URL serves the octets under the `type` the URL asks for, as for any blob.
    - A Media key over 200 characters keeps its `data:` URI inline with no `blobId`.
- Why: Bulwark 1.16.0 writes photos as inline `data:` JPEGs and reads only `media.uri`, so the SHOULD form alone would hide every photo in it (ADR 0025 D4). The budget keeps a 500-card page of photos under the Response cap (Q8), which the whole photos would pass.
- Effect on clients: Bulwark shows the photos of the cards within the budget and initials for the rest of that page; a client that follows `blobId` gets every photo.
- Code: `packages/store/src/contacts/cards.ts` (`renderCards`, `cardMedia`), `packages/store/src/contacts/media.ts`, `packages/jmap/src/contacts/card-media.ts`, `packages/worker/src/http/blobs.ts` (`readCardMedia`).

### K7. Card search matches word prefixes and quoted phrases, with no stemming or ranking

- RFC 9610:
  - §3.3.1 leaves matching to the server: text SHOULD match without case, quoted text SHOULD be a phrase, whitespace-separated tokens MUST all be present, and tokens MAY be stemmed.
  - §3.3.2: `created` and `updated` MUST sort, the name parts SHOULD.
- Cubby: every FilterCondition of §3.3.1 is supported, under AND, OR and NOT. Text is folded (i;unicode-casemap, NFKD, marks dropped) and split into words on anything but letters and digits. Each token outside quotes matches as a word prefix, so `555-01` finds `+1-555-0100` and `ann.smith@ex` finds `ann.smith@example.com`. Text in matched single or double quotes is a phrase of whole words within one value (a name's components count as one value). `text` reads names, nicknames, organizations and units, titles, emails and labels, phones and labels, online services, addresses, notes and keywords; each field condition reads only its field. There is no stemming and no relevance order: results follow the requested sort, by id when none is given. Sorts are `created`, `updated`, `name/given`, `name/surname` and `name/surname2`, the name parts by their i;unicode-casemap keys with cards lacking the part last; `i;ascii-casemap` on a name part is `unsupportedSort`. A filter that binds more than 90 parameters is `unsupportedFilter`. ContactCard/queryChanges reports touched ids (Q5).
- Why: ADR 0025 D5: a folded column and a scan bounded by the card limit (K4), with no FTS table to keep in the backup, move, restore and erasure paths. The name keys are stored in one collation.
- Effect on clients: Bulwark 1.16.0's search (`text`, `limit` 50) finds cards by any word's start.
- Code: `packages/store/src/contacts/card-query.ts`, `packages/jmap/src/contacts/contact-card-query.ts`.

### K8. ContactCard/copy

- RFC 9610 §3.6: "a standard '/copy' method as described in Section 5.4 of [RFC8620]".
- RFC 8620 §5.4: the properties of each create "are set on the copy", the others copied; a `fromAccountId` that is the `accountId` is not a copy.
- RFC 9610 §3: at most one ContactCard per `uid` in an Account.
- Cubby: each copy is the original's Card with the item's top-level properties over it, made as a ContactCard/set create would make it (K5, K6).
  - `uid`, `created` and every unknown property travel.
  - A `uid` the destination holds is `alreadyExists` with `existingId`.
  - A copy without `addressBookIds` goes in the destination's default book.
  - The source's cards are read once, by their stored sizes first: past 8 MiB of card JSON in one call it is `requestTooLarge` before any is read.
  - `onSuccessDestroyOriginal` needs the member or admin Role on the source (else `accountReadOnly`, nothing copied) and adds the source's implicit ContactCard/set. The source destroys the originals itself, as for Email/copy.
  - A `fromAccountId` outside the caller's Session is `fromAccountNotFound`, as RFC 8620 §5.4 defines (C1).
- Why: the source's book ids mean nothing in the destination, and clients copy a contact into "the" address book. The bound keeps one call's photos in memory below the Response cap.
- Code: `packages/jmap/src/contacts/contact-card-copy.ts`, `packages/worker/src/account/account-do.ts` (`readCardsForCopy`, `destroyCardsForCopy`).

## Calendars (JMAP Calendars)

`urn:ietf:params:jmap:calendars` is advertised on every Account, with `maxCalendarsPerEvent` 1, `minDateTime` 1900-01-01T00:00:00Z, `maxDateTime` 2199-12-31T23:59:59Z, `maxExpandedQueryDuration` P800D, `maxParticipantsPerEvent` 100 and `mayCreateCalendar` false for a reader only. The text is draft-ietf-jmap-calendars-33 over JSCalendar 2.0 (draft-ietf-calext-jscalendarbis-22); neither is an RFC yet ([ADR 0027](adr/0027-calendars-store-jscalendar-and-expand-on-read.md)).

### CAL1. Calendars are shared per Calendar, and the default Calendar stays

- JMAP Calendars:
  - §4:
    - `shareWith` maps Principal ids to CalendarRights, "may only be modified if the user has the mayShare right", and the owning Principal "MUST NOT be in the map".
    - `mayWriteAll` makes `mayWriteOwn`, `mayUpdatePrivate` and `mayRSVP` true.
    - A user is an owner of an event when a participant with the owner role is one of their Participant identities.
  - §4.1: a Calendar with only `mayReadFreeBusy` "MUST NOT be returned in Calendar/get or Calendar/changes".
  - §4.3:
    - A user "cannot give a right to a Principal if the Principal did not already have that right and the user making the change also does not have that right".
    - `isDefault` "SHOULD be true for exactly one calendar in any account", and a change may be refused "for policy reasons".
- Cubby: as Address books are (K1).
  - **`shareWith`.**
    - It holds each sharee with all eight CalendarRights, or null.
    - It is written whole or one sharee at a time (`shareWith/<principalId>`, Bulwark's write, with every key or null). The caller's `myRights.mayShare` must be true: the owner, an admin by Grant, or a sharee given `mayShare`.
    - The ceiling is `(new - old) ⊆ held`, a right implied by one held counting as held.
    - A key that is no Principal the caller may see, or the Account's own, is `invalidProperties`.
    - A sharee's value in `shareWith` is the rights as granted. On the default Calendar it keeps the `mayDelete` given, while the sharee's own `myRights` has `mayDelete` false there, as everyone's does.
  - **`myRights`.** It is the union of the Role's rights and the caller's own share's:
    - A reader has `mayReadFreeBusy` and `mayReadItems`.
    - A member or admin has every right but `mayShare`, and `mayDelete` on every Calendar but the default.
    - `mayShare` needs the admin Role or a share's, and the Operator's `sharing.objects` (SH10).
  - **What a sharee sees.** A sharee sees the Calendars they may read; one shared for free/busy alone is not returned and does not subscribe them.
  - **A sharee's event writes.** In a shared Calendar a sharee's event writes follow their rights there:
    - `mayWriteAll` writes any event.
    - `mayWriteOwn` creates, changes and destroys an event no one owns or one whose owner participant is at one of their own Addresses (CAL8). Moving an event needs that on both Calendars.
    - `mayRSVP` alone changes only the `participationStatus`, `expectReply`, `scheduleSequence` and `scheduleUpdated` of their own participants, in the event or one occurrence's override. It adds themselves under `mayInviteSelf` and others under `mayInviteOthers` (without roles), and adds no occurrence.
    - Their per-user values need `mayUpdatePrivate` or a right to write the event.
    - Anything else is `forbidden`.
    - A sharee creates no Calendar and moves no default.
  - **The default Calendar.**
    - Every Account has one default Calendar, "Calendar". Destroying it is `forbidden`, so a client moves the default first with `onSuccessSetIsDefault`.
    - An unknown id there, or a call with a failure, leaves the default where it was.
  - **A destroy.** Destroying a shared Calendar tells each sharee (SH11).
- Why: [ADR 0031](adr/0031-objects-are-shared-per-collection-on-top-of-account-grants.md); the rights are RFC 4314 letters with digits for the four calendar rights IMAP has no letter for (`packages/store/src/sharing/rights.ts`). Bulwark Lite 1.17.1's share dialog compares a sharee's value with its four presets on all eight keys, strictly. Reporting the default Calendar's `mayDelete` as granted lets its "manager" preset match there, where no one can destroy that Calendar anyway.
- Effect on clients: a client that reads `shareWith` as each sharee's effective rights sees `mayDelete` on the default Calendar that the sharee's `myRights` does not have.
- Code: `packages/jmap/src/calendars/calendar.ts`, `packages/jmap/src/calendars/sharing.ts`, `packages/store/src/sharing/calendar-sharing.ts`, `packages/store/src/calendars/calendar-events.ts` (`shareeWriteRefusal`, `destroyCalendarIn`), `packages/calendar/src/event-rights.ts`.

### CAL2. Per-user properties are stored per User

- JMAP Calendars:
  - §4.3: a Calendar's `name`, `color`, `sortOrder`, `isVisible`, `timeZone`, `includeInAvailability` and default alerts "are always stored per-user". `name`, `color` and `timeZone` are inherited from the owner's copy until a User sets their own, the others start at their defaults.
  - §4: `isSubscribed` "SHOULD default to false for Calendars in shared accounts", `includeInAvailability` "should default to ... none for calendars shared with the user".
  - §5.4: an event's `keywords`, `color`, `freeBusyStatus`, `useDefaultAlerts` and `alerts`, in the base and in each override, "MUST be stored per-user"; "Sharees initially receive the default value". `updated` written with per-user properties alone is stored for that user, and the later of the two is returned.
  - §5.7: a private event shared with another user MUST reject any modification by them, "even if only modifying per-user properties".
- Cubby: the Personal Account's owner keeps their values in the shared rows, as before.
  - Every other User (a Grant holder, or any User of a Shared Account) has their own. Until they set one, they have the owner's name, color and time zone and the defaults for the rest:
    - `isSubscribed` false (true for a Grant holder on a Shared Account, to Calendars made later by anyone too; a sharee's stays false),
    - `includeInAvailability` "none",
    - `isVisible` true,
    - `sortOrder` 0,
    - no default alerts,
    - and no per-user event properties.
  - A User's change of their own values records a Change only they see and moves only their Calendar or CalendarEvent state. `description`, and everything else of an event, stays shared.
  - A User other than the owner who creates a Calendar is subscribed to it, and one who creates an event keeps its per-user properties as their own. Every other sharee starts from the defaults.
  - A sharee changes nothing of a private event, its per-user properties included (`forbidden`, §5.7).
  - A User's own override of an occurrence shows only while the shared event still has that occurrence, so an owner moving a series leaves no stale one behind.
  - A User's own values of one event are at most 4,096 octets (`tooLarge`): no Quota tally counts them.
  - A reader may set their own Calendar values (anyone subscribed may, §4.3), and nothing shared.
- Interpretations, decided by the owner 2026-10-23:
  - (1) An event a User other than the owner creates in another User's Personal Account also gives the owner's copy (the row) its per-user properties. This is as a delegate makes an event for the owner. On a Shared Account, which has no owner, the row takes none.
  - (2) On a Shared Account, an admin's write of a Calendar's `name`, `color` or `timeZone` is the Calendar's, unless the admin holds their own value of it. Every User without their own value inherits the Calendar's. The admin's other per-user properties stay their own. Without (2) no User could rename a team Calendar for the team.
  - Revoking or creating a Grant forgets what the User set before it, as it forgets their `isSubscribed` and `$seen`.
  - Nothing was migrated: today's values stay the owner's, and every other User starts from the defaults.
  - (3) A Grant holder on a Shared Account without a value of their own is subscribed, as to its Mailboxes (M8), departing from §4's SHOULD; an explicit unsubscribe holds. The store takes the default from the Worker's `sharedAccount` on each call, as for Mailboxes; no default is stored.
- Why: the §4.3 and §5.4 MUSTs, on the Own state machinery of [ADR 0015](adr/0015-per-user-mailbox-state-and-buffered-limits.md) and [ADR 0024](adr/0024-per-user-seen-overlay.md) ([ADR 0027](adr/0027-calendars-store-jscalendar-and-expand-on-read.md), amended 2026-10-23). Unsubscribed by default is safe for Bulwark: Lite 1.17.1 never reads a Calendar's `isSubscribed`. Each of its 18 uses in the bundle writes true on a create, defaults a Mailbox's to true, or lists the property to fetch (checked 2026-10-23). So it shows a Grant holder every Calendar of a team Account as before. It reads `isVisible`, which stays true. Interpretation (3) is the owner's choice of 2026-12-08: clients that show subscribed Calendars only hid a team Calendar until each User subscribed by hand. A User's own `isSubscribed` drives no server behaviour: availability reads the Calendar rows of the Principal's Account (FB2), and no alert is sent.
- Effect on clients:
  - A Grant holder on a Shared Account sees every Calendar of it subscribed until they unsubscribe. One on another User's Personal Account sees them unsubscribed until they subscribe.
  - On a Shared Account, one User hiding a Calendar or dismissing an alert does it for themselves only.
  - Alerts, colors and keywords set before this change on a Shared Account's events are no User's but the store's, and are not shown to its Users.
- Code: `packages/store/src/calendars/calendars.ts` (`listCalendarRows`, `writeOwnCalendar`), `packages/store/src/calendars/calendar-events.ts` (`replaceAsSharee`, `shareeDraft`), `packages/calendar/src/views.ts` (`withOwnValues`).

### CAL3. Limits

- JMAP Calendars §1.5.1 lets the server set `maxCalendarsPerEvent`, `minDateTime`, `maxDateTime` and `maxParticipantsPerEvent`.
- Cubby:
  - An event is in exactly one Calendar; `calendarIds` with none or several is `invalidProperties`.
  - Every date of an event (`start`, `created`, `updated`, a rule's `until`, an override's key) is from 1900 to 2199.
  - At most 100 Calendars (`overQuota`), 50,000 events and 256 MiB of event JSON an Account (`overQuota`).
  - An event's JSON at most 256 KiB (`tooLarge`), 16 deep, 2,000 overrides, and 2,000 keys and 100 participants (16,000 and 500 for an event received from another organizer, CAL18).
  - A Calendar's name 1 to 255 UTF-8 octets, `sortOrder` below 2^31, 50 default alerts in each map, their ids unique across the Account.
  - CalendarEvent/get with `ids` null is `requestTooLarge` past `maxObjectsInGet`.
  - Events count toward the storage Quota through the SQLite size; a create, copy or growing replacement whose JSON passes `softLimit` is `overQuota` too (U1, ADR 0028).
- Why: ADR 0027; constants, not Operator settings. One Calendar an event keeps rights, default alerts and a floating event's time zone in one place. ADR 0028: one Quota covers mail, contacts and calendars, and the caps stay as a backstop.
- Code: `packages/store/src/calendars/calendars.ts`, `packages/store/src/calendars/calendar-events.ts`, `packages/calendar/src/jscalendar.ts`.

### CAL4. Events are JSCalendar 2.0, checked, with server-set properties filled

- JMAP Calendars:
  - §5.9: if omitted on create the server sets `@type`, `version`, `uid` and `created`. At the origin `updated` is the server's time and `sequence` goes up on a change of anything but per-user properties. `method` MUST NOT be set.
  - §5.3 lets a Link name a `blobId`.
- Cubby:
  - A create gets "Event", "2.0", a `urn:uuid:` and now where left out, reported in `created`.
  - `updated` is set at every write at the origin (and when missing elsewhere) and `created` no later than it.
  - `sequence` goes up by one unless the client raised it, reported in `updated`.
  - A top-level null on create is the property left out.
  - Properties jscalendarbis registers are typed; unknown and vendor properties, and members of nested objects Cubby does not read, are kept.
  - Refused as `invalidProperties`:
    - `recurrenceRules`, `excludedRecurrenceRules` and `timeZones` (obsolete in 2.0),
    - `version` other than "2.0",
    - `method`,
    - a name differing only in case from a registered one,
    - a prototype key (`__proto__`, `constructor`, `prototype`) at any depth,
    - an `rscale` other than "gregorian",
    - an override pointer 3.3.4 forbids or whose parent is missing,
    - a Link with a `blobId`,
    - and a second event with one `uid` and `recurrenceId` (`alreadyExists`).
  - A time zone is any name `Intl` knows. `utcStart` or `utcEnd` written without a `timeZone` gives the event its Calendar's, else the Account's `timeZone` setting, else Etc/UTC.
  - A `uid` is fixed; `isDraft` may go from true to false only.
- Why: ADR 0027 D1. Attachments by `blobId` would need reference counts ([ADR 0003](adr/0003-per-account-blob-prefix-and-refcount.md)).
- Code: `packages/calendar/src/jscalendar.ts` (`checkEvent`), `packages/store/src/calendars/calendar-events.ts` (`createEventIn`, `replaceEventIn`).

### CAL5. Scheduling messages over iMIP

- JMAP Calendars §5.9.2, with `sendSchedulingMessages` true:
  - The server MUST send iTIP messages after a successful change, and MUST reject it with `noSupportedScheduleMethods` when a recipient has no calendar address it can send to.
  - At the origin it MUST NOT send to participants it would receive back in the Account.
  - Over iMIP it MAY send only the updates it deems essential.
- JMAP Calendars §9.4 asks for limits on scheduling recipients.
- RFC 5546 §3.2.5: a CANCEL may carry several instances of one UID.
- Cubby: the messages are queued in the change's own transaction and leave as Email through Email Sending (RFC 6047). Each is `multipart/alternative` of a `text/plain` summary and `text/calendar; method=<METHOD>; charset=UTF-8`, each part 7bit when it is ASCII and base64 otherwise. It is From the Identity of the organizer or of the replying participant. No Sent copy is filed. The iCalendar carries a VTIMEZONE for each TZID, made from the same time zone data the server expands with. It is a yearly DAYLIGHT and STANDARD rule where the zone's changes follow one from the year before the event, else each change in the event's years as RDATEs.
- At the origin (`isOrigin`):
  - REQUEST goes to every participant the server schedules (`scheduleAgent` "server", the default) who is not an address of the Account. It goes on a create, or when anything changed but:
    - the per-user properties,
    - the server-set ones (`created`, `updated`, `sequence`),
    - the participants' own replies,
    - and the VALARMs and X-APPLE-* properties of the `iCalendar` passthrough.
  - CANCEL with `STATUS:CANCELLED` goes to everyone on a destroy and on `status` set to "cancelled", and for an instance the rule makes now excluded or an added instance removed. Then no REQUEST goes unless something else changed too. An invitee of single instances is told only of those instances.
  - CANCEL without a STATUS, listing only them, goes to a participant taken off the series or off one instance.
  - Each recipient gets one CANCEL holding a VEVENT per series or instance they are told of, and recipients told of the same ones share it. So excluding 300 instances sends each attendee one message.
  - An invitee of single instances gets only those instances in a REQUEST; one taken off an instance gets it as an EXDATE.
  - With `hideAttendees` each recipient gets a message listing only the organizer and them.
  - SEQUENCE is the event's, which the store raises with the change (CAL4); a destroy's CANCEL carries one more.
  - ADD, PUBLISH, REFRESH, COUNTER and DECLINECOUNTER are never sent.
  - Changing the organizer to an address not the Account's makes the event no longer the origin, and sends nothing.
- Elsewhere:
  - REPLY goes to `organizerCalendarAddress` for each participant that is the Account's and that the server schedules, whose `participationStatus` changed to anything but "needs-action". It is for the series, or for one RECURRENCE-ID when only an instance changed.
  - Destroying an event already answered replies "declined".
  - No REPLY goes out unless the organizer's participant, where listed, has `scheduleAgent` "server" (RFC 6638 §7.1).
- A draft sends nothing, and the update that makes it final counts as its create.
- Refusals and caps:
  - The event's SetError is `noSupportedScheduleMethods` for:
    - a recipient or sender whose address is not a `mailto:` one Email Sending takes,
    - a sender with no Identity (an Address of the Account without one included),
    - or an Identity whose Domain is not ready (S6).
  - At the origin a missing `organizerCalendarAddress`, or a `replyTo` naming an address not the Account's, is `invalidProperties`.
  - One change sends to at most 100 distinct addresses (`maxParticipantsPerEvent`) in at most 200 send jobs holding at most 8 Mi characters of iCalendar. A `hideAttendees` event repeats the whole event in each message.
  - An Account sends to at most 200 distinct addresses a UTC day, REQUEST, CANCEL and REPLY alike.
  - Past any of these the event's SetError is `rateLimit`.
  - On any refusal nothing is written or sent.
- Each recipient also counts against the daily send budget and the Directory's reservation when the send runs, as a vacation reply does.
- Alerts are not sent.
- Any iMIP message (REQUEST, CANCEL or REPLY) that does not reach a participant sets that participant's `scheduleStatus` on the event, a Change of CalendarEvent.
  - The codes are RFC 6638 §3.2.9's, as RFC 8984 §4.4.6 takes them:
    - `["5.3"]` when the outbound sandbox refuses the recipient or Email Sending rejects it by policy,
    - `["5.2"]` when it bounces after acceptance,
    - `["5.1"]` when Email Sending reports it failed.
  - The statuses after acceptance need Email Sending's events (`outbound.events` on, docs/ops/send-events.md).
  - A message sent or delivered writes no status, so a failure's status stays until a client's change replaces it.
  - A CANCEL for a destroyed event marks nothing, and the status is advisory: a write the store refuses (quota, size) is skipped.
- Why: ADR 0027 (outbound iTIP, amended 2026-10-23). A recipient on one of the server's own Domains, a catch-all address included, goes out and comes back through Email Routing like any other. It cannot loop, as a received scheduling message sends nothing. The day cap counts a REPLY's organizer too: a received event can name any organizer, so an RSVP would otherwise be an uncapped send to an arbitrary address. A CalDAV write schedules through the same path and caps, but is never refused (`caldav-conformance.md` S4, S5).
- Code: `packages/calendar/src/itip.ts` (`schedulingMessages`), `packages/calendar/src/ical-write.ts`, `packages/calendar/src/vtimezone.ts`, `packages/store/src/calendars/scheduling.ts` (`scheduleIn`), `packages/mime/src/itip.ts`, `packages/worker/src/account/send.ts`, `packages/worker/src/account/send-job.ts` (`noteSandboxRefusals`, `updateSendEvent`).

### CAL6. `utcStart`, `utcEnd` and `recurrenceOverrides` together

- JMAP Calendars §5.7: if `utcStart` or `utcEnd` is requested, "the recurrenceOverrides property MUST NOT be requested".
- Cubby: all three are answered, the UTC times those of the base event, a floating one read in the call's `timeZone`.
- Why: Bulwark asks for all three in every CalendarEvent/get (`CALENDAR_EVENT_PROPERTIES` in `lib/jmap/client.ts`, read 2026-10-22); refusing would break its calendar.
- Code: `packages/jmap/src/calendars/event-view.ts` (`renderEvent`).

### CAL7. Notifications of others' changes and of received scheduling messages; no alerts fired

- JMAP Calendars §7:
  - The server "should create a CalendarEventNotification whenever an event is added, updated or destroyed by someone else".
  - One "MUST only be created for users that are allowed to see those details". For a private or secret event (before or after) it is created for no one but "the Principal that owns the calendar".
  - A single instance may serve every user, the server keeping "track of which users have yet to destroy the notification".
  - It MAY limit them and remove the oldest.
- JMAP Calendars §6.4: the server MUST support registering for `CalendarAlert`.
- Cubby:
  - **A User's change.**
    - A User other than the Account's owner (a Grant holder, a sharee, any User of a Shared Account) makes one notification, in the same transaction, with each:
      - create of an event,
      - change of the shared event (not of the caller's per-user values alone),
      - and destroy of an event.
    - `event` is the shared event before the change (after a create).
    - `eventPatch` is a top-level PatchObject to the shared event after it.
    - `changedBy` is the User's display name, Primary Address, Principal id and `mailto:` calendar address.
  - **Who sees it.**
    - Every other User who reads the event's Calendar then sees it, the owner included, but its author.
    - It stays with the Calendar the event was in when it changed, so moving the event later moves no notification.
    - Only the owner sees one of an event private or secret before or after, and on a Shared Account, which no one owns, no one does.
    - When the owner makes an event private or secret, its earlier notifications become the owner's alone. A User other than the owner then gets `cannotCalculateChanges` for a notification state from before.
    - A reader who may not modify an event with `hideAttendees` sees, in `event` and `eventPatch`, only its owners and their own participants, as CalendarEvent/get shows them (§5.7).
  - **Dismissal and the cap.**
    - A destroy dismisses it for the caller alone, a Change only they see.
    - Past 1,000 in the Account the oldest go, each reported destroyed only to a User who could have seen it. So no one is told of one they could not see.
  - **Query.** /query filters by `after`, `before`, `type` and `calendarEventIds` and sorts by `created` only.
  - **Received scheduling messages.** A change applied from a received scheduling message (CAL16) makes one too, in the transaction that applies it.
    - `changedBy` is the sender's From name and address with its `mailto:` calendar address and no Principal id.
    - `comment` is the message's COMMENT.
    - Every User who reads the Calendar sees it, the owner included.
    - A REQUEST for an event held from a new organizer changes nothing. From a known sender it makes one `updated` notification a day for that uid and sender, with an empty `eventPatch`, a `comment` saying so and the sender's address as `changedBy.name`.
  - **None made, none fired.**
    - Destroying a Calendar with its events makes none.
    - Alerts are stored and returned; the server fires none, and a push client may ask for `CalendarAlert`, which never comes.
- Why: ADR 0027, ADR 0031, ADR 0032. JMAP Calendars §4.3 says a Calendar's destroy MAY make notifications and that many are "unlikely to be useful". Bulwark computes and fires alerts in the browser, and fetches the notifications of its primary Account.
- Code: `packages/store/src/calendars/calendar-notifications.ts`, `packages/store/src/calendars/calendar-events.ts` (`notify`), `packages/store/src/calendars/calendar-itip.ts` (`notifyReceived`), `packages/jmap/src/calendars/participant-identity.ts`.

### CAL8. Participant identities follow the Identities, a sharee's their own Addresses

- JMAP Calendars:
  - §3: the set "depends on the authenticated user". A delegate acting for another sees their identities, and "in a shared team calendar account, where each user acts as themselves, each user sees only their own identities".
  - §3.2: the state and changes "MUST reflect that user's view".
  - §3.3: identities "configured out of band" have every create, update and destroy rejected with `forbidden`, and an `onSuccessSetIsDefault` not permitted is ignored. `isDefault` may differ per User.
- Cubby:
  - The owner and a Grant holder, who act for the Account, have one ParticipantIdentity per Identity, with its id, name and `mailto:` address.
    - `onSuccessSetIsDefault` sets the caller's own default, and a User without one has the lowest id.
    - A change of default is an `updated` Change every User sees.
  - A sharee, who acts as themselves, has one per Address of their own Personal Account, never the owner's. So does a reader with a Grant who also holds Calendar shares, whose rights are then per Calendar.
    - Each is named by their display name, with an id derived from the address, and their Primary Address is the default.
    - Their state is a hash of that list, /changes from any other state is `cannotCalculateChanges`, and their `onSuccessSetIsDefault` is ignored.
  - Create, update and destroy are `forbidden` for everyone.
  - The event rights read these identities (CAL1), so a sharee's `mayRSVP` answers only for their own participants.
- Why: Identities are managed by an admin (S7); ADR 0027; the owner's identities would let a sharee with `mayRSVP` answer for the owner.
- Code: `packages/store/src/calendars/participant-identities.ts`, `packages/jmap/src/calendars/participant-identity.ts`, `packages/jmap/src/calendars/sharing.ts` (`shareeIdentities`).

### CAL9. Synthetic ids

- JMAP Calendars §5.5, §5.9: a synthetic id "uniquely identifies the base event id + recurrence id"; an update through it updates the override, a destroy removes the instance.
- Cubby: a synthetic id is `<event id>_<recurrence id as YYYYMMDDTHHMMSS>`, stable across edits of other overrides. CalendarEvent/get answers the occurrence as the base with its override applied, with `baseEventId`, `recurrenceId` and `recurrenceIdTimeZone`, and `recurrenceRule` and `recurrenceOverrides` null when asked for. An update's pointers go into that occurrence's override; a pointer inside a value the override already sets is applied there. A destroy excludes an occurrence the rule or the start makes, and drops the override of one only an override added. An id that names no occurrence, or no event, is `notFound`.
- Why: deterministic ids need no table; Bulwark's probe of an unsupported id reads `notFound` as support.
- Code: `packages/jmap/src/calendars/event-view.ts`, `packages/jmap/src/calendars/occurrence-set.ts`.

### CAL10. Private and secret events

- JMAP Calendars §5.7, §5.9: a private event shows another user only its time and metadata. A secret one does not exist for them. Neither may be set or changed by them.
- Cubby: the Account's owner is the User whose Personal Account it is. Every other User with a Grant, every User of a Shared Account, and every User a Calendar is shared with (ADR 0031) is a sharee.
  - A sharee gets a private event with the properties jscalendarbis 3.4.3 lists and the per-user ones, never a secret event, and creating or changing either is `invalidProperties` or `forbidden`.
  - All events with one `uid` have one `privacy`.
  - A secret event's id never reaches a sharee:
    - A Grant holder's CalendarEvent/changes reports a secret event destroyed rather than created or updated.
    - One with Calendar shares alone is never told of a secret event at all. An event made secret sets a floor on their CalendarEvent state instead, so they fetch again.
  - A sharee's create with a secret event's `uid`, or that of an event in a Calendar they do not read, is `invalidProperties` on `uid`, not `alreadyExists` with its id.
  - A sharee's Calendar/set destroy with `onDestroyRemoveEvents` removes only what they could destroy one by one. So a Calendar holding a private or secret event, or one their rights do not let them destroy, stays `calendarHasEvent` for them.
  - This conforms.
- Code: `packages/calendar/src/views.ts` (`privateView`), `packages/store/src/calendars/calendar-events.ts`.

### CAL11. Paging and following CalendarEvent/query

- RFC 8620 §5.5 lets the server clamp `limit`; JMAP Calendars §5.12 makes /queryChanges standard.
- Cubby: CalendarEvent/query takes a `limit` up to 1,000 (other /query methods 500, Q3), and a null one is 50.
  - A query that does not expand answers `canCalculateChanges: true` and is followed by /queryChanges as other types are (Q5). Its /queryChanges runs the query only when an event changed or a total is asked for, so a query past the CAL12 limits answers `cannotCalculateOccurrences` only then.
  - An expanded one answers false, and /queryChanges on it is `cannotCalculateChanges`, since synthetic ids never appear in /changes (§5.8).
  - Sorts: `start` (the absolute start; a floating event read in the call's `timeZone`), `uid`, `id`, `created`, `updated`; any other is `unsupportedSort`.
- Why: Bulwark pages CalendarEvent/query by 1,000 and stops at the first page shorter than that, without reading the `limit` a server answers. That is `queryCalendarEvents`, `getCalendarEvents` and `getAccountCalendarTasks` in Bulwark Lite 1.16.0's bundle, read 2026-10-22. So with 500 it would silently see only the first 500 events. It never chains `#ids` into CalendarEvent/get: it fetches the ids it gathered in slices of the Session's `maxObjectsInGet`.
- Effect on clients: a client that chains a page of more than 500 ids into CalendarEvent/get by `#ids` gets `requestTooLarge` for that get. It can ask for a `limit` of at most 500.
- Code: `packages/jmap/src/calendars/calendar-event-query.ts`.

### CAL12. Expansion limits

- JMAP Calendars §9.3.1: "Servers MUST be careful to not allow resources to be exhausted when expanding"; §5.11 names `expandDurationTooLarge` and `cannotCalculateOccurrences`.
- Cubby:
  - `expandRecurrences` needs a FilterCondition with both `after` and `before` (else `invalidArguments`), at most 800 days apart (`maxExpandedQueryDuration` P800D, else `expandDurationTooLarge`).
  - An expanded query that would make more than 1,000 occurrences of one event or 10,000 in all is `invalidArguments`. Its description is "the number of expanded recurrences exceeds 1000 for one event or 10000 in all; query without expandRecurrences or narrow the window".
  - A query, expanded or not, that would try more than 200,000 rule candidates (every period, day and time a rule considers counts) is `cannotCalculateOccurrences`.
  - A FilterOperator evaluates its conditions in the order given and stops once its result is known, so a condition it skips spends no candidates.
  - A query that does not expand stops at each event's first occurrence in the window, so it meets no occurrence limit.
  - One event may spend at most 20,000 of those candidates. An event whose rule needs more to reach the window stands for its start alone, matched and returned only when its start meets the window, and the query goes on. Such a rule is a huge `count` of a secondly rule, say, which iCalendar imports may still store.
  - A rule without `count` starts near the window rather than at its start.
  - The synthetic ids of one CalendarEvent/get or /set share one 200,000-candidate meter: once it is spent, each remaining id that no override names is `notFound`.
  - A /get finds all of one event's ids together, at the first of them it reaches. So its `notFound` ids are grouped by event rather than by their position in the request. A /set checks each id in turn.
- Why: ADR 0027; the limits are counted, not timed, so a crafted rule cannot hold the Account. The 800 days cover Bulwark Lite 1.17.1's widest free-scroll month view, 784 days, since Bulwark never reads `maxExpandedQueryDuration`. Past the occurrence limits §5.11's `cannotCalculateOccurrences` would fit, but Bulwark Lite 1.17.1 falls back only on `invalidArguments` whose description matches /expanded recurrences exceeds/i. It then sends the same query without `expandRecurrences` and expands the base events itself. On any other error its view goes empty, which a realistic calendar of 2,000 events meets at its widest window (784 days, past 10,000 occurrences). The candidate meter stays `cannotCalculateOccurrences`: it stops crafted rules, which a client should not be asked to expand.
- Effect on clients:
  - A client that tells the errors apart sees `invalidArguments` where the draft suggests `cannotCalculateOccurrences`. The description names the cause, and the same query unexpanded, or a narrower window, answers.
  - A client asking for a window past the candidate meter gets `cannotCalculateOccurrences` and can ask for a narrower one.
  - Bulwark's own expander stops at 500 occurrences (and 2,000 steps) an event. So on the fallback a daily, hourly or minutely series shows only its first 500 occurrences from the window's start, where the view was empty before.
  - Its contact panel's upcoming year (limit 500) and its remote search use the results without expanding. So on the fallback they list the first 500 base events by their own start, the oldest series first, rather than occurrences. Before, they were empty.
- Code: `packages/calendar/src/rrule.ts` (`Meter`), `packages/calendar/src/expand.ts` (`LIMITS`), `packages/store/src/calendars/calendar-query.ts`, `packages/jmap/src/calendars/calendar-event-query.ts` (the refusals).

### CAL13. Event search

- JMAP Calendars §5.11.1 leaves matching "deliberately not defined", with case-insensitive matching, quoted phrases and tokens all present.
- Cubby: as card search (K7): a token is a folded word prefix and quoted text a phrase of whole words. `text` reads the title, description, location names and participants' names and email addresses; `title`, `description`, `location`, `owner` and `participant` their own. Without expansion the overrides' text counts too; with it, each occurrence is matched as its override makes it. A sharee's search reads a private event as the sharee sees it, so its hidden text never matches.
- Code: `packages/store/src/calendars/calendar-query.ts`, `packages/calendar/src/views.ts` (`eventText`).

### CAL14. CalendarEvent/parse

- JMAP Calendars §1.5.3: `urn:ietf:params:jmap:calendars:parse` "represents support for the CalendarEvent/parse method"; §5.13 maps by draft-ietf-calext-jscalendar-icalendar.
- Cubby: both capabilities are advertised, and the method runs when the Request's `using` names either (RFC 8620 §3.6.2 would make it `unknownMethod` without `calendars:parse`).
  - It reads at most 50 blobs a call, each at most 1 MiB (a larger one is `notParsable`).
  - It counts each blob's result against the Response budget as it is made: past it, the call is `requestTooLarge` (Q8) before another blob is read. MDN/parse does the same.
  - It maps VEVENTs:
    - start, end or duration, all-day dates, summary, description, location and GEO,
    - URL and URI attachments as links,
    - status, transparency, class, priority, sequence, the dates, categories, colour, organizer and attendees, RELATED-TO,
    - alarms (keyed by their UID, with ACKNOWLEDGED and snooze relations),
    - RRULE, EXDATE, RDATE and RECURRENCE-ID instances (as overrides of their series, or alone without one),
    - and METHOD as `method`.
  - What does not map is kept in the event's and each alert's `iCalendar` property and JSPROP lines apply, as CalDAV reads them (`caldav-conformance.md` I1 to I9). An inline BINARY attachment is dropped.
  - A TZID is an IANA name, a Windows name (CLDR `windowsZones`), an IANA name ending a vendor prefix, or a VTIMEZONE of one whole-hour offset. Any other, a malformed stream, or a result Cubby could not store makes the blob `notParsable`.
  - `id`, `baseEventId`, `calendarIds`, `isDraft` and `isOrigin` are null when asked for.
- Why: Bulwark calls CalendarEvent/parse with only `urn:ietf:params:jmap:calendars` in `using` (`parseCalendarEvents` in `lib/jmap/client.ts`, read 2026-10-22); ADR 0027.
- Code: `packages/jmap/src/calendars/calendar-event-parse.ts`, `packages/calendar/src/ical.ts`, `packages/calendar/src/ical-map.ts`, `packages/calendar/src/ical-reading.ts`, `packages/calendar/src/jcal.ts`, `packages/jmap/src/core/dispatch.ts` (`alsoUsing`).

### CAL15. CalendarEvent/copy

- JMAP Calendars §5.10: a standard /copy. A sharee may not copy a private event (`forbidden`) and a secret one does not exist (`notFound`). A copy into an Account not the caller's must stay public.
- Cubby: as ContactCard/copy (K8), between two Accounts the caller reaches, on this object or another. Each item's properties go over the original's; one without `calendarIds` goes into the destination's default Calendar; `isDraft` is false unless the item sets it. The source's events are read in one go, refused as `requestTooLarge` past 8 MiB of JSON, before any is read. A synthetic id is no copy source (`notFound`). A `uid` the destination holds is `alreadyExists`. `onSuccessDestroyOriginal` has the source destroy the originals, answered as an implicit CalendarEvent/set.
- Code: `packages/jmap/src/calendars/calendar-event-copy.ts`, `packages/worker/src/account/account-do.ts` (`readEventsForCopy`, `destroyEventsForCopy`).

### CAL16. The authentication gate for received scheduling messages

- RFC 6047 §3: the receiver should check that the sender may act for the ORGANIZER or ATTENDEE, and an acting-for relationship (`SENT-BY`) needs the user's decision. RFC 5546 §6 lists spoofing and flooding; JMAP Calendars §9.4 asks for limits.
- Cubby:
  - A delivered Email carrying a text/calendar part with a `method` (the first one, at most 256 KiB decoded) queues one `itip` job. It does so when the Email is stored, scores clean and is not filed in Junk or Trash.
  - The job applies it only when the header has one From field of one address, and one of these holds:
    - that address's domain passes DMARC in Cloudflare's Authentication-Results, the result's `header.from` that domain (compared in ASCII),
    - or, where that domain publishes no DMARC policy, the header has a passing DKIM signature. Its `d=` is the From domain or its organizational domain (private Public Suffix List entries counted).
  - SPF alone never counts.
  - The actor must be the From address: the ORGANIZER of a REQUEST or CANCEL, the one ATTENDEE of a REPLY, never through `SENT-BY`.
  - The other side must be the envelope recipient's Address or an Identity of the Account.
  - The part's `method` must match its METHOD.
  - At most 50 messages a UTC day from one sender address, and 500 that change something for the Account, are processed. The caps are checked before the Directory is asked anything.
  - A message that fails any of these stays an ordinary Email for the client's invitation banner.
- Why: ADR 0032: DMARC alone would refuse small domains without a policy; any DKIM or SPF pass is forgeable through forwarders and unrelated signers. A cap per address, not per domain, keeps one sender from blocking a company.
- Code: `packages/mime/src/itip.ts` (`itipPart`), `packages/worker/src/account/itip.ts`, `packages/store/src/calendars/calendar-itip.ts` (`itipCappedIn`, `MAX_ITIP_PER_SENDER`, `MAX_ITIP_PER_ACCOUNT`).

### CAL17. What a received scheduling message does

- RFC 5546:
  - §3.2 defines PUBLISH, REQUEST, REPLY, ADD, CANCEL, REFRESH, COUNTER and DECLINECOUNTER, ordered by SEQUENCE then DTSTAMP (§2.1.5).
  - §3.2.3 lets an organizer ignore a REPLY from someone not invited.
  - §6.1.3 warns of an ORGANIZER replaced.
- Cubby:
  - Only REQUEST, CANCEL and REPLY past CAL16 are processed; the other methods are left to the client.
  - A REPLY updates only the replying participant's `participationStatus`, `scheduleSequence` and `scheduleUpdated` on an event the Account organizes (in an occurrence's override for one with a RECURRENCE-ID). It makes no update when it answers an older `sequence` than the event's or is older than what is stored. A replier not among the participants is ignored, and the event's `sequence` does not move.
  - A CANCEL from the stored organizer, no older than the stored `sequence`, sets `status` to "cancelled" and keeps the event:
    - It sets it on the event, or on that occurrence's override for a CANCEL of one occurrence.
    - For one occurrence the stored `sequence` is the occurrence's own, which the CANCEL then stores in the override, leaving the series'.
    - An occurrence's CANCEL dated before the occurrence's (else the event's) `updated` is refused as a replay.
  - A CANCEL for an unknown uid is dropped.
  - A REPLY or CANCEL with a RECURRENCE-ID the series does not make is not processed.
  - A REQUEST for a held uid:
    - From the stored organizer, not older, it replaces the shared properties and keeps the per-user ones, `privacy` and `created`. It also keeps the Account's own participants' replies unless `sequence` rose.
    - From another organizer it is refused, and noted (CAL7) only for a known sender, once a day for each uid and sender.
    - Naming only some occurrences of a series held whole, it is left to the client.
  - A REQUEST for a new uid is added only when both of these hold:
    - its sender is a known sender (a Correspondent, a Contact card's address, or a User the Account's owner may see as a Principal),
    - the Account's `itipAutoAdd` setting is not false.
  - It is then added to the default Calendar, not as a draft, with alerts removed and `useDefaultAlerts` true.
  - A message that changes nothing is not written.
  - No message is ever sent in answer, and none is filed anywhere but where delivery filed it.
- Why: ADR 0032. Bulwark Lite 1.17.1 looks an invitation's uid up before its Accept, so an event the server added is answered with an RSVP update, not a second create.
- Code: `packages/store/src/calendars/calendar-itip.ts` (`applyItipIn`), `packages/worker/src/account/itip.ts` (`standing`), `packages/worker/src/directory/directory-do.ts` (`visibleSender`).

### CAL18. Limits of received events

- JMAP Calendars §1.5.1: `maxParticipantsPerEvent` is the server's.
- Cubby:
  - An event the Account organizes (`isOrigin`) keeps 100 participants, the advertised `maxParticipantsPerEvent`, and 2,000 keys.
  - One whose organizer is another takes 500 participants and 16,000 keys, whether a received scheduling message adds it or a client creates it. CalendarEvent/parse maps such an event.
  - A received message whose event passes 500 participants, 2,000 overrides or 256 KiB is not processed (CAL17).
- Why: ADR 0032: invitations from large organisations pass 100 attendees, and the client import of one should not fail where the server's own processing succeeds.
- Code: `packages/calendar/src/jscalendar.ts` (`ORIGIN_LIMITS`, `RECEIVED_LIMITS`), `packages/store/src/calendars/calendar-events.ts` (`prepare`).

## Sharing (RFC 9670)

`urn:ietf:params:jmap:principals` is in the Session. Each caller's Personal Account carries it as an account capability,
`{currentUserPrincipalId}`. Every Personal Account they reach carries `urn:ietf:params:jmap:principals:owner`
(`{accountIdForPrincipal, principalId}`), which `using` may name but the Session never lists (RFC 9670 §1.5.2).

The edge answers Principal/get, /changes, /query, /queryChanges and /set on the caller's Personal Account only
(`accountNotSupportedByMethod` elsewhere); the Personal Account answers ShareNotification's methods, for its owner only
([ADR 0031](adr/0031-objects-are-shared-per-collection-on-top-of-account-grants.md)). Address books (K1), Calendars
(CAL1) and Mailboxes (M10) are shared. A Principal's Calendars capability names its Personal Account when the caller
reaches it by a Grant or a Calendar share. It says `mayShareWith` for every other Principal while the Operator lets
Users share.

### SH1. Principal/set changes only the caller's own `timeZone`

- RFC 9670:
  - §2.3: the server SHOULD let a user update the `name`, `description` and `timeZone` of their own Principal.
  - §6.1 warns that a Principal's name can be used to spoof another.
- Cubby:
  - An update of the caller's own Principal that names `timeZone` and nothing else writes their Personal Account's
    `timeZone` setting (an IANA name, or null for none). It does so as an admin's patch of the Account does, and is
    answered in `updated`.
  - A name `Intl` does not know is `invalidProperties`.
  - Every other update (another property, with or without `timeZone`, or another Principal), every create and every
    destroy is `forbidden`.
  - A read-only app password is answered `accountReadOnly`.
  - `newState` is the state after the write on the isolate that made it; another isolate shows the new zone and state
    within 60 s.
- Why: a Principal's name and email are the User's display name and Primary Address, which the Operator sets in the
  admin API. A User renaming themselves in the shared directory is the spoofing §6.1 describes. A time zone spoofs
  nobody, and it is where the User's floating event times are read (FB3).
- Effect on clients: none known; Bulwark never calls Principal/set.
- Code: `packages/jmap/src/principals/principal.ts`, `packages/worker/src/http/principals.ts` (`withOwnTimeZone`).

### SH2. A Principal is a User, named by their Personal Account id

- RFC 9670 §2: a Principal's `id` is an Id and its `type` one of five; §2.2: a directory-backed server may answer
  `cannotCalculateChanges`.
- Cubby:
  - Each User is one Principal, `type` `individual`, whose id is their Personal Account's id, so a Principal id and an
    Account id share one namespace.
  - Its properties:
    - `name` is the display name, or the Primary Address when there is none.
    - `email` is the Primary Address.
    - `description` is null.
    - `timeZone` is the Personal Account's `timeZone` setting, or null. The User sets that setting with Principal/set
      (SH1), and an Account admin or the Operator sets it in the admin API.
    - `accounts` is the Principal's Personal Account when the caller reaches it (by a Grant, or a share of anything but
      free/busy), else null.
  - Its `urn:ietf:params:jmap:calendars` capability gives:
    - that Account when the caller reaches its Calendars that way (or null),
    - `calendarAddress` `mailto:<Primary Address>`,
    - `mayGetAvailability` true where the caller may read its free/busy (FB2),
    - and `mayShareWith` true for every Principal but the caller while the Operator lets Users share (SH10).
  - Shared Accounts are no Principals and carry no `principals:owner`.
  - Principal/changes and /queryChanges answer from the current state only, any other is `cannotCalculateChanges`, and
    /query reports `canCalculateChanges` false.
  - Results are in Primary Address order; no sort property is supported.
  - Text filters match case-insensitive substrings; `type` and `timeZone` match exactly; `calendarAddress` matches
    exactly, ignoring case.
- Why: Bulwark Lite 1.17.1 drops from its share picker the Principal whose id is its mail Account's, as Stalwart names
  them. The Personal Account id survives moves and dies with the User. The state is a hash of the visible list and the
  caller's Session state, as no Principal history is kept.
- Code: `packages/worker/src/http/principals.ts`, `packages/directory/src/directory.ts` (`visiblePrincipals`).

### SH3. Which Users a User sees is the Operator's choice

- RFC 9670 §2.4 lets Principal/query list whom the server chooses; §6.1 asks servers to consider what a directory
  discloses.
- Cubby: the server setting `principals.visibility` is `all`, `domain` (the default: Users whose Primary Address is on
  a Domain where the caller's Personal Account has an Address) or `none`. Under each the caller also sees themselves
  and the owner of every Personal Account they hold a Grant on. Principal/get of any other id is `notFound`, as for an
  unknown one; under `none` a caller reaching nobody gets their own Principal alone, never `forbidden`. A User whose
  Personal Account is deleted is no Principal. An isolate keeps each User's list for 60 s, as it keeps the caller.
- Why: one setting covers one organisation (`all`), several families or companies on one server (`domain`), and a
  server that lists nobody (`none`); Bulwark shows `forbidden` as a broken directory.
- Code: `packages/directory/src/directory.ts` (`principalRows`), `packages/worker/src/directory/settings-schema.ts`.

### SH4. A shares-only Account is in the Session while the sharee is subscribed in it

- RFC 9670:
  - §1.4: the Session `accounts` "MUST only include" Accounts the user owns or "is subscribed to at least one record
    in". Once they unsubscribe from every one, the server MUST drop the Account and stop sending StateChanges for it.
  - §4: the initial `isSubscribed` of a newly shared record is the server's choice.
- Cubby:
  - A new share subscribes the sharee to the shared book or Calendar (their own `isSubscribed`). So the Account joins
    their Session within the 60 s an isolate keeps a caller, and answers a call, upload or download that names it at
    once. A caller that does not reach a named Account is asked of the Directory again, at most once in 5 s.
  - A Calendar shared for free/busy alone, which they cannot see, subscribes them to nothing until it is shared for
    reading.
  - Once they are subscribed to no shared book or Calendar they read there, it leaves their Session and their Push hub
    drops it.
  - The Account still answers their calls, and their Principal's `accounts` still names it, so they can subscribe again.
  - Such an Account advertises only the shared types' capabilities (Contacts, Calendars, with `mayCreateAddressBook` and
    `mayCreateCalendar` false), `principals:owner` when it is a Personal Account, and `isReadOnly` false.
- Why: the MUST; the Directory keeps who reaches which Account (`share_edges`), written by the Account's `share edge`
  job, a few seconds after the change.
- Effect on clients: Bulwark 1.17.1 reads only `session.accounts`, so a book unsubscribed from there is gone from it
  until shared again.
- Code: `packages/worker/src/directory/directory-do.ts` (`describeCaller`, `setShareEdge`),
  `packages/worker/src/http/session.ts`, `packages/worker/src/account/sharing.ts` (`shareEdgeJob`).

### SH5. A Grant is a subscription to the Account

- RFC 9670 §1.4, as SH4.
- Cubby: an Account reached by a Grant is always in the Session, whatever the User's `isSubscribed` values there.
- Why: a Grant is Account-level access the Operator manages. A Grant holder who is subscribed to no Mailbox (M8: on
  another User's Personal Account they start so) would otherwise lose the Account. The reading is recorded in ADR 0031.
- Code: `packages/worker/src/directory/directory-do.ts` (`describeCaller`).

### SH6. A sharee sees only what is shared with them

- RFC 9610 §2 and RFC 8621 §9.5: data a user has no right to read is treated as nonexistent; the error for no access
  SHOULD be the one for nonexistence.
- Cubby:
  - A sharee with no Grant gets `notFound` for:
    - every book and card outside the books shared with them,
    - and every Calendar, event and CalendarEventNotification outside the Calendars they may read (one shared for
      free/busy alone included).
  - A query, expanded or not, its total and its changes keep to those. A card's `addressBookIds` lists only them.
  - A photo downloads only from a card they see, and CalendarEvent/parse reads no blob of the Account (all `notFound`:
    nothing they see names one).
  - Mail is M11's.
  - Every method of a type that is not shared with them (Mail, Contacts or Calendars, Submission, Blob, Quota, Sieve,
    VacationResponse, MDN, Share, Import) is `accountNotSupportedByMethod` there.
  - Their Push hub hears only the shared types (Mailbox, Email, Thread, EmailDelivery; AddressBook, ContactCard;
    Calendar, CalendarEvent, CalendarEventNotification), with no delivered Email ids, so no EmailPush.
  - A revocation applies to the next call: the Account reads the shares for each call, with no cache.
  - When a Grant goes and a subscribed share stays, or a Grant joins a share:
    - The Directory has the User's Push hub read their reach again and register the Account anew. So its StateChanges,
      Email ids and EmailPush follow the new reach.
    - A request forwarded with the old reach can restore it for the 60 s an isolate keeps a caller.
  - A write names a book, card, Calendar, event, Email or Mailbox they cannot see exactly as one that does not exist (a
    hidden Mailbox in an Email's `mailboxIds`, M10).
  - An Email they create, by Email/set or IMAP APPEND, is threaded only by the own Message-IDs of the Emails they see
    (ADR 0057 R12):
    - Its own or cited Message-ID joins the Thread of a visible Email carrying it with the same subject, never one cited
      alone or never arrived.
    - Otherwise, by subject and sender too, it gets a new Thread, as matching nothing would.
    - It merges no Threads.
  - A Message-ID they reuse keeps the Thread its `thread_refs` row names. So later mail citing it joins that Thread, as
    it would without their create. Their Email writes the row only where none is.
  - Their creates and destroys move the usage as for bytes only they hold, whatever Email they cannot see holds them
    (M10), but for what follows.
  - Three signals remain.
  - A card's `uid` is unique in the Account (K5), as an event's is with its `recurrenceId` (CAL4), and a Mailbox's name
    among its siblings (M10). So a sharee who creates one, or renames or moves a Mailbox, with the `uid` or name of one
    they cannot see gets `invalidProperties` on `uid` or `name`. They never get `alreadyExists` with its id.
  - They learn that the `uid` or name is taken, and nothing else of it.
  - A name is checked only under a parent they see that gives `mayCreateChild` (ADR 0057 D14).
  - A child they make, or a Mailbox they move, past Mailboxes' nesting depth is refused counting the Mailboxes above its
    parent and below it they cannot see too. A move under a Mailbox below it through one they cannot see is refused as a
    move under itself (ADR 0057 D9). Both are checked only under a parent they see that gives `mayCreateChild`, which is
    `forbidden` first.
  - A Mailbox they destroy with a child they cannot see is `mailboxHasChild`, as with one they see: no answer can be the
    same whether or not the child exists.
  - And usage is shared blob accounting:
    - When the Emails they cannot see that hold a message's bytes change while theirs live, the bytes leave the usage at
      a time that shows it a week later. Those Emails change when one arrives after their create, or one there at the
      create goes before their last Email. A hidden Submission or Sieve script holds the bytes as an Email does.
    - An R2 delete that fails, or a Worker's hold on the object, keeps bytes never stored before in the usage while
      their charge for held bytes leaves on time.
    - Within one run of the blob delete job, their charge for held bytes leaves at its start, bytes never stored before
      on the page that reaches them.
  - A create's time tells nothing more:
    - Their Email/set create and IMAP APPEND put the bytes whatever holds them.
    - Those a root references when the create checks are put to a scratch key deleted once they land, the stored object
      untouched.
    - An APPEND is held to the soft limit as for new bytes.
- Why: the SHOULDs. Two property tests call every method over random shares (with Calendars, expanded queries, synthetic
  ids, CalendarEvent/parse and /copy, and the notifications another sharee's changes make). Then they create one with
  each `uid` and update and destroy every id. They find no other id or count, and every refusal of a hidden id the same
  as of a missing one.
- Code: `packages/store/src/sharing/sharee-views.ts`, `packages/store/src/sharing/calendar-sharing.ts`,
  `packages/store/src/sharing/mailbox-sharing.ts`,
  `packages/worker/src/account/account-do.ts` (`shareeCapabilities`), `packages/worker/src/account/sharing.ts`
  (`changeForHub`), `packages/jmap/test/sharee-leak.test.ts`, `packages/jmap/test/sharee-calendar-leak.test.ts`.

### SH7. A sharee's states are the Account's

- RFC 8620 §5.1: "If the Foo data is unchanged, servers SHOULD return the same state string". RFC 9670 §1.4:
  StateChange events "SHOULD only be sent for data the user has subscribed to".
- Cubby:
  - A sharee's AddressBook, ContactCard, Calendar, CalendarEvent and CalendarEventNotification states, and their Mailbox
    and Email states (M9), are the Account's. They are raised by their own Changes and by the floor a share change sets.
  - Their Thread state is their Email state (M11).
  - A state is `<epoch>.<changeId>`, and the change id is the Account's one counter of Changes of every type, mail
    included.
  - So a change of a card, book, Calendar or event they cannot see moves their state while their /changes from the old
    state lists nothing. Their Push hub gets a StateChange for that type each time. And the gap between two states they
    read counts every Change the Account made in between.
- Why: a state of only what a sharee sees would have to be read from every visible card's last Change on each call.
  No id, count of objects or content leaves (SH6); the timing of the type's changes and the Account's volume of Changes
  do.
- Effect on clients: a sharee's client fetches changes that turn out empty, on a push of the type too.
- Code: `packages/store/src/core/change-tracking.ts` (`OWN_STATE_SQL`), `packages/store/src/sharing/object-share-store.ts` (`shareeChangesSince`), `packages/store/src/sharing/calendar-share-store.ts` (`shareeCalendarChangesSince`),
  `packages/worker/src/account/sharing.ts` (`changeForHub`).

### SH8. Moved in is `updated`; still in another shared book is not `destroyed`

- RFC 8620 §5.2: `created` lists objects created since the state, `destroyed` those destroyed; a client may fetch an
  `updated` id it does not know.
- Cubby, for a sharee:
  - A card that entered a shared book since the state is `updated` (or `created` when it is new). One that left a shared
    book is `destroyed` only when it is now in none, from the books' removal records. One still in another shared book
    is `updated`.
  - An Email that entered a shared Mailbox since the state is `updated` (or `created` when it is new) too. One that left
    every shared Mailbox is `destroyed`, from the Tombstones. One still in another is `updated`.
  - An event, in one Calendar only, is `updated` when it entered a Calendar they read. It is `destroyed` when it left
    one for one they do not read, or went. A secret one is never named (CAL10).
  - A state below the removal records' floor, or before a share change for the sharee that changed what they read, is
    `cannotCalculateChanges`.
- Why: the removal records say which book a card or which Calendar an event left (ADR 0025, ADR 0027), and whether
  the event was secret then.
- Code: `packages/store/src/sharing/sharee-views.ts` (`shareeCardChanges`), `packages/store/src/sharing/calendar-sharing.ts`
  (`shareeEventChanges`).

### SH9. `shareWith` holds Object shares only

- RFC 9670 §4 and RFC 9610 §2: `shareWith` maps the Principals a record is shared with to their rights.
- Cubby:
  - A Grant holder is not in `shareWith`; Grant/get lists Grants (GR1).
  - Everyone who reads the book or Calendar reads its whole `shareWith`, a read-only sharee too: who else it is shared
    with, and with what rights.
  - A share always carries `mayRead` (a book) or `mayReadFreeBusy` (a Calendar, which may be shared for free/busy
    alone). A right given alone brings it, and the stored value is reported in `updated` (RFC 8620 §5.3).
  - A share never gives submission (Mailbox `maySubmit`, M10) or scheduling as the owner (SH14): those stay Grant
    powers.
- Why: ADR 0031; Bulwark's presets always send `mayRead`, or `mayReadFreeBusy`, with the others.
- Code: `packages/store/src/sharing/rights.ts` (`shareLetters`).

### SH10. Sharing limits and the Operator's switch

- RFC 9670 §6 lets a server limit sharing; draft-ietf-jmap-mail-sharing §3 says to limit sharees per record.
- Cubby:
  - A collection has at most 50 sharees and an Account 500 shares (`overQuota`); a User changes at most 100 shares a UTC
    day (`rateLimit`).
  - The server setting `sharing.objects` (`on` by default, or `off`) stops new shares and changes. Off, `mayShare` is
    false and a `shareWith` write is `forbidden`. Shares made stay and work, and the Operator lists and revokes them
    through the admin resource `object-shares`.
- Code: `packages/store/src/sharing/object-shares.ts`, `packages/worker/src/directory/settings-schema.ts`,
  `packages/worker/src/admin/service.ts`.

### SH11. ShareNotifications

- RFC 9670 §5: a ShareNotification records a change of the user's rights on a record of another Account; the server may
  remove old ones.
- Cubby:
  - Each share change of a sharee is one notification in their Personal Account, made by a job a few seconds after the
    change, with no coalescing. Past 500 the oldest go.
  - `oldRights` and `newRights` are the sharee's effective rights, any Grant's included. So a share that changes nothing
    of them makes none (on the default Calendar, with `mayDelete` false, CAL1).
  - Destroying a shared book or Calendar makes one with `newRights` null.
  - A sharee whose User is deleted is told nothing, a notice queued before the delete included, which the audit log
    records as dropped.
  - A Personal Account never used gets none (its object is made only by its owner's first use, ADR 0013). The share
    shows at their first login, and the Directory's audit log records the dropped notice.
  - ShareNotification/query sorts by `created`; /set only destroys.
- Effect on clients: Bulwark 1.17.1 toasts each one on its mount or on a push of the type, then destroys it.
- Code: `packages/store/src/sharing/share-notifications.ts`, `packages/worker/src/account/sharing.ts` (`shareNoticeJob`),
  `packages/jmap/src/principals/share-notification.ts`.

### SH12. A sharee makes no Upload of their own

- RFC 8620 §6.1 and RFC 9404 give each Account its uploads and blobs.
- Cubby:
  - A caller reaching an Account by shares alone cannot upload to it (`/jmap/upload` answers 403), and Blob/* and the
    /copy methods are refused there. So nothing a sharee sends is charged to the owner's Quota as an orphan.
  - An IMAP APPEND through a share with `i` (M10) streams its literal into an Upload of the Account. The Upload is
    recorded only once the APPEND is allowed and ended with its commit or refusal, as for any APPEND
    (docs/imap-conformance.md W4). It is never a blobId the sharee can name.
  - Card photos still work: Bulwark writes them inline as `data:` URIs (K6), and a sharee may name the `k` blobId of a
    card they see.
- Why: a Mailbox share with `mayAddItems` creates Emails by Email/set create and IMAP APPEND (M10, ADR 0057 R11). They
  are built from text and blobs of Emails the sharee sees, so it needs no upload.
- Code: `packages/worker/src/account/account-do.ts` (`shareeCapabilities`), `packages/worker/src/http/jmap.ts`
  (`denial`).

### SH13. The owner's notice of a share

- RFC 9670 §6.2: a stolen credential could share data and keep the access after it is revoked.
- Cubby:
  - Every new share, and every widening of one, puts a short notice Email into the owner's Inbox (a Shared Account's own
    Inbox). It names the book or Calendar, the sharee (display name, Address and Principal id), the rights, the
    credential and the time.
  - A name, display name or credential label shows in quotes, cut to 100 characters, each control character, line or
    paragraph separator and bidi mark as U+FFFD. So none another User chose starts a line or a header of the notice.
  - At most 20 such notices are stored, and copied, in a rolling day.
  - Every change past them goes into one digest notice for that day, protected the same way and replaced in place as it
    grows:
    - It lists the first 10 changes past the cap and the newest 40, and counts those in between, so a flood cannot push
      the first out. The audit log and `recentShares` list them all.
    - It is copied to the External identity at most twice: at its first change, naming it, and whole when its day ends.
  - A notice is stored past delivery, so Sieve and the spam score never see it. Email/set refuses to destroy it or
    change its Mailboxes for 7 days (`forbidden`); its Keywords stay writable.
  - Meanwhile:
    - A Mailbox/set destroy of a Mailbox holding it answers `mailboxHasEmail`, even with `onDestroyRemoveEmails`.
    - An EmailSubmission's `onSuccessDestroyEmail` leaves it in place, listed as `forbidden` in the implicit Email/set's
      `notDestroyed` while the Submission itself is created.
  - An EmailSubmission's `onSuccessUpdateEmail` is taken as Email/set would take it. One naming the notice's Mailboxes
    applies none of its patch, Keywords included, and the implicit Email/set lists the notice in `notUpdated` as
    `forbidden`. One of its Keywords alone applies.
  - A copy goes to the owner's External identity when it is not one of their Addresses, through the Operator's alert
    mail.
  - The Access login (`/auth/login`) returns the share changes of the last 7 days on the User's Accounts as
    `recentShares`, and `doctor` lists them for the Operator.
  - Narrowing or removing a share sends none.
- Code: `packages/worker/src/account/share-alarm.ts` (`shareAlarmJob`, `addToDigest`), `packages/store/src/mail/protection-store.ts`
  (`protectEmail`, `replaceProtectedEmail`), `packages/worker/src/directory/directory-do.ts` (`shareAlarmCopy`,
  `loginExternal`).

### SH14. A sharee sends no scheduling messages

- JMAP Calendars §5.9.2: with `sendSchedulingMessages` true the server sends iTIP for the change, from the organizer or
  the replying participant; RFC 9670 §6 lets the server limit what sharing allows.
- Cubby:
  - Take a User whose rights in the Account come from Calendar shares: a sharee, or a reader who also holds shares.
    Their CalendarEvent/set with `sendSchedulingMessages` true is `forbidden` as a whole, before anything is written.
  - The same change without it is made as their rights allow (CAL1).
  - The owner and a Grant member or admin schedule as before (CAL5).
- Why: a scheduling message leaves From the Account's Identities, which is sending as the owner, a Grant power (S6, ADR
  0031). A REPLY from a sharee's own Identity in another Account is a possible follow-up.
- Effect on clients: Bulwark 1.17.1 sends `sendSchedulingMessages: true` on every RSVP and on changes to events with
  participants. So those of a sharee in a shared Calendar fail with its error toast. The change itself is not made.
- Code: `packages/jmap/src/calendars/calendar-event.ts` (`calendarEventSet`).

## Grants (`urn:cubby:ext:grants`)

`urn:cubby:ext:grants` is in the Session, and an empty account capability on every Account the caller holds a Role
on: their Personal Account, and each Account a Grant reaches. The edge answers Grant/get, /changes and /set from the
Directory, as it answers Principal's; the Account takes no part
([ADR 0069](adr/0069-grants-are-a-jmap-type-of-their-own.md)). No StateChange carries the type.

### GR1. Grant/get lists an Account's Grants to every Grant holder

- Spec: none; a Cubby type.
- Cubby:
  - A Grant has:
    - `id`,
    - `principalId` (the holder's Principal id, their Personal Account id, SH2),
    - `role` (`reader`, `member` or `admin`),
    - and server-set `email` (their Primary Address, lowercased, as `Principal.email`), `name` (their display name, else
      their Primary Address) and `isOwner`.
  - A Personal Account lists its owner's implicit admin Grant first, with the id `owner` and `isOwner` true; the others
    follow in Primary Address order.
  - Every Grant holder on the Account reads the list, a reader too, under any `principals.visibility`: a holder's
    Principal may be one Principal/get does not show them (SH3).
  - A sharee with Object shares alone has no capability there and gets `accountNotSupportedByMethod`; an Account the
    caller does not reach is `accountNotFound`.
  - A restricted app password needs `read`.
- Why: a Shared Account's members are what a client shows for it. `shareWith` is per collection and keeps to Object
  shares (SH9), and a Principal has no member list (ADR 0069).
- Code: `packages/worker/src/http/grants.ts`, `packages/jmap/src/principals/grant.ts`,
  `packages/directory/src/directory.ts` (`grantHolders`).

### GR2. Grant/changes is known only from the current state

- RFC 8620 §5.2: /changes reports what changed since a state, or `cannotCalculateChanges`.
- Cubby: the state is a hash of the Account's Grant list, and no history is kept. From the current state Grant/changes
  answers nothing changed, and from any other `cannotCalculateChanges`, after which a client reads Grant/get again.
- Why: Grants live in the Directory, which keeps no change log of them; the list is short (the Operator's Grant cap,
  200 by default), as for Principals (SH2).
- Code: `packages/jmap/src/principals/principal.ts` (`changes`).

### GR3. Grant/set is an admin's and runs as the admin API's Grant routes

- RFC 8620 §5.3: /set creates, updates and destroys, with a SetError for each object it refuses.
- Cubby:
  - Only an admin of the Account by Role (a Personal Account's owner included), or the Operator with an unrestricted
    credential, changes Grants. Anyone else's create, update and destroy are each `forbidden`.
  - A create takes `principalId` and `role` and nothing else (`invalidProperties`). It names a Principal the caller may
    see (`principals.visibility`, as `shareWith`; otherwise `invalidProperties` on `principalId`). A Principal already
    holding a Grant is `alreadyExists` with its `existingId`.
  - An update changes `role` alone.
  - The owner's implicit Grant is neither updated nor destroyed (`forbidden`).
  - Each change then runs as the caller through the admin API's `POST`, `PATCH` or `DELETE /admin/grants`. It runs with
    their checks (a deleted User or Account is `forbidden`, the Operator's per-Account and per-User Grant caps
    `overQuota`), audit row and pushes.
  - `created` returns `id`, `email`, `name` and `isOwner`.
  - The changes run in order, each on its own: a change whose request got no answer is `serverFail` and the next still
    runs.
  - `ifInState` is checked against GR2's state.
  - A read-only app password is `accountReadOnly`; a restricted one needs `manage` (C7).
- Why: one write path for Grants keeps the admin API's rules, audit and effects (ADR 0069).
- Code: `packages/worker/src/http/grants.ts` (`setGrants`), `packages/worker/src/admin/service.ts` (`createGrant`).

## Free/busy (JMAP Calendars §2.2)

`urn:ietf:params:jmap:principals:availability` is in the Session as an empty object, and on the caller's Personal
Account as `{maxAvailabilityDuration: "P62D"}`. The edge answers Principal/getAvailability there, as it answers
Principal/*. It checks the Principal is visible (SH3, else `notFound`) and that the caller may read its free/busy (FB2),
then asks the Principal's Personal Account for its busy time. A CalDAV free/busy POST to the Outbox asks through the
same gate and caps (`caldav-conformance.md` S7). Code: `packages/worker/src/http/availability.ts`,
`packages/store/src/calendars/availability.ts`.

### FB1. No event details

- JMAP Calendars §2.2: a BusyPeriod's `event` is the event when `showDetails` is true and the caller may read it, else
  null; `accountId` is null when `event` is.
- Cubby: `event` and `accountId` are always null. `showDetails` and `eventProperties` are accepted and ignored.
- Why: the owner's decision of 2026-10-23: no event data leaves the owner's Account through this method, so it never
  needs the private-event and participant filtering of §5.7. Bulwark asks with `showDetails: false`.

### FB2. Who may read whose free/busy

- JMAP Calendars:
  - §2.2: relevant events are in Calendars on which the user has `mayReadFreeBusy`. The method is `forbidden` when "the
    user does not have permission to query this Principal's availability".
  - §2.1: `mayGetAvailability` says so in advance.
- Cubby:
  - A caller reads every Calendar of a Principal's Personal Account when they hold a Grant on it (any Role includes
    `mayReadFreeBusy`) or when the Operator's `availability.default` lets them:
    - `domain` (the default) for the Users whose Primary Address is on a Domain where the caller's Personal Account has
      an Address,
    - `all` for every User they see,
    - `none` for nobody.
  - The Directory decides "the caller's Domains", as it does for `principals.visibility`, so HTTP and WebSocket callers
    read the same.
  - Otherwise they read the Calendars an Object share gives them `mayReadFreeBusy` on.
  - With none of these the call is `forbidden`, and `mayGetAvailability` false; a Principal they cannot see is
    `notFound`.
  - A Grant or the default on an Account with no Calendar to read answers an empty list.
  - The Principal's own Calendars count only where they are subscribed to them and include them in their availability.
- Why: busy blocks reveal little, and without a default Bulwark's attendee picker shows "unknown" for everyone until
  people share. `forbidden` rather than an empty list: Bulwark Lite 1.17.1 shows a failed call as unknown, labelled "Not
  a user on this server". It shows an empty list as "Available", which would be untrue (its `attendee-availability`
  check).

### FB3. How busy periods are made

- JMAP Calendars §2.2:
  - An event's `busyStatus` is `confirmed` when its status is confirmed and the Principal's `participationStatus` is
    accepted, `tentative` when either is tentative, else `unavailable`.
  - In an `attending` Calendar only events the Principal accepted or holds tentatively count.
  - Periods are merged and split, an overlap taking confirmed > unavailable > tentative.
- Cubby: the Principal's participant is the first whose `calendarAddress` is a `mailto:` of one of the Account's
  Identities (as CAL8); an event with none, the usual own event, is `unavailable`. Each occurrence takes its own
  override's status, `freeBusyStatus` and participants. Floating times are read in their Calendar's time zone, else in
  the Account's `timeZone` setting, else as UTC. Periods are cut to the window. A Principal whose Personal Account was never used is answered with an
  empty list, and the call does not make the Account (ADR 0013).
- Why: the draft leaves which participant is the Principal, and periods outside the window, to the server.

### FB4. Free/busy limits

- JMAP Calendars §2.2: relevant events are in every Calendar the Principal is subscribed to; `tooLarge` past
  `maxAvailabilityDuration`, and `rateLimit` when "too many availability requests have been made recently".
- Cubby:
  - Only the Calendars of the Principal's own Personal Account count, not those others share with them.
  - A window is at most 62 days (`P62D`); `utcEnd` before `utcStart` is `invalidArguments`.
  - Each event is expanded within its share of the call, as a query's is (CAL12: 1,000 occurrences an event, 20,000 rule
    candidates of the call's 200,000).
  - An event past its share counts as one busy period, with its own status. It runs from its start to the end of its
    last occurrence (the window's end for a rule without one). The rest of the answer stays exact.
  - Past the call's 200,000 candidates or 10,000 periods the call is `tooLarge`, never a partial list.
  - A User may make 600 calls an hour that pass the visibility and right checks; each isolate counts on its own, so that
    limit is per isolate.
  - Each Principal's Account answers at most 120 calls a minute from all callers together, global by construction, and
    `rateLimit` past it.
- Why:
  - Reading another Account's Calendars would mean a call per Account a request; Bulwark asks for one event's span.
  - One dense event (an hourly series, or one received by iMIP later) must not make a User's availability unreadable.
    Busy over its span errs toward "busy", which is the safe side for scheduling.
  - A global per-User count would need a Durable Object hop on every call. The per-Account limit bounds what other Users
    can make one Account expand, as its prefilter reads every event whose envelope starts before the window's end. So
    its cost grows with the years kept (pinned in perf-budgets).

### FB5. The capability in `using`

- JMAP Calendars §1.5.2: `urn:ietf:params:jmap:principals:availability` "represents support for the
  Principal/getAvailability method"; RFC 8620 §3.6.2 makes a method of a capability missing from `using`
  `unknownMethod`.
- Cubby: the method runs when `using` names `principals` and either `principals:availability` or `calendars`.
- Why: the Fastmail suite's `Principal/getAvailability/basic` names `core`, `principals` and `calendars` only; Bulwark
  names `principals:availability`.

## N. Not implemented

| Feature | Spec | State |
|---|---|---|
| Server alerts | JMAP Calendars §6 | Not fired: no client consumes them ([ADR 0061](adr/0061-caldav-and-carddav-convert-the-stored-json-on-every-read.md), CAL7). |
| Shared Calendars and Address books over CalDAV and CardDAV | RFC 4791, RFC 6352 | Not served. Both protocols serve the Personal Account's own collections ([ADR 0061](adr/0061-caldav-and-carddav-convert-the-stored-json-on-every-read.md); [caldav-conformance.md](caldav-conformance.md) D3, [carddav-conformance.md](carddav-conformance.md) D5); shared ones are reached over JMAP. |
| Roles other than the six, and `all` | RFC 8621 §2 | Not supported (M1, M3). |
| `i;ascii-numeric` and other collations for sorts | RFC 8620 §5.5 | Not supported (Q2). |
| Export type (`urn:cubby:ext`) | none | Not planned. `cubby account export` walks the Account over JMAP and writes mbox or Maildir files locally. |
| `Share/uploadUrl` | none | Exists, but answers `serverUnavailable` unless the Operator enables multipart Share uploads. |

## X. Extensions

| Extension | Where | What it does |
|---|---|---|
| `urn:cubby:ext` capability | Session; account capability `maxSizeAttachmentsPerDraft` (12,212,379, or `maxSizeUpload` if lower) and `maxSizeImport` (26,214,400, or `maxSizeUpload` if lower, E12) | Names Cubby's own types and properties. |
| Share type | `Share/get`, `/set`, `/changes`, `/query` (sort by `createdAt`), `/uploadUrl`; properties `id`, `blobId`, `name`, `type`, `size`, `url`, `expiresAt`, `maxDownloads`, `downloadCount`, `createdAt` | An unauthenticated, expiring download link at `/s/<token>/<name>`, for files too large to send. Needs `member` or `admin`. |
| `urn:cubby:ext:linkLargeAttachments` | EmailSubmission/set create property | When true and the message is over the send limit, attachments become Share links, largest first, and the Sent copy is the rewritten message. Without it, such a send fails `tooLarge`. |
| `urn:cubby:ext:grants` capability and Grant type | Session; empty account capability where the caller holds a Role; `Grant/get`, `/changes`, `/set`; properties `id`, `principalId`, `role`, `email`, `name`, `isOwner` | Who reaches an Account by a Grant, read by every member and changed by an admin (GR1 to GR3). |
| Share and Import push types | StateChange | Pushed only to clients that name them (P2). |
| `POST /jmap/ws-ticket` and `/jmap/ws?ticket=` | HTTP | WebSocket login for browsers (P7). |

Code: `packages/jmap/src/mail/share.ts`, `packages/jmap/src/mail/submission-validate.ts` (`LINK_ATTACHMENTS`), `packages/jmap/src/mail/submission-rewrite.ts`, `packages/worker/src/http/session.ts`.

# Part 2. How conformance runs are judged

## How the suites run

`packages/conformance` runs six suites against `wrangler dev`, each twice: once with HTTP Basic (the User's Address and an app password) and once with Bearer (the app password). Each run:

1. starts from fresh local state behind a throwaway TLS CA,
2. seeds Users through the real admin API,
3. runs the suite,
4. compares every outcome with a checked-in table in `packages/conformance/expected/<suite>.json`.

A run fails on any difference: a new failure, a new pass, a missing entry, or a failure whose failed assertions changed. See [packages/conformance/README.md](../packages/conformance/README.md) for the details.

Each non-pass in a table carries a reason that starts with its class:

- (a) a server bug;
- (b) a feature missing per the spec;
- (c) a suite, client, harness or environment issue;
- (d) a design decision that intentionally differs.

No pinned entry is (a) or (b): there is nothing in the tables that is ours to fix. The Deviation that is ours, M5, is not exercised by any suite.

- Upstream reports to meli are drafted, not yet filed.
- Bulwark reports are filed and fixed in 1.15.0: shared-Account capabilities #1239, null signatures #1240, role `all` in the All mail views #1241, quota bar #1242 (bulwarkmail/webmail).
- The Vacation settings' SieveScript/get for a Shared Account (`shared-with-me` below), #1263, is fixed in 1.16.0.
- Reschedule creating the new Submission before canceling the old one, #1308, is fixed in 1.17.0.
- A calendar that appears after the first load starting unticked, whatever its `isVisible`, is open as #1372 (2026-10-26).
- No report is drafted for jmapio, the Fastmail suite or jmap-client.

## Results (2026-11-30 nightly, staging)

The nightly of 2026-11-30 ran both suites against a test deployment's Worker, each under Basic and Bearer with the same counts, and every outcome matched its pinned table. The tables stay the authority; these counts are that one run's.

| Suite | Pass | Fail | Skip | Notes |
|---|---|---|---|---|
| jmapio at 0f2c117d | 300 of 309 | 3 | 6 | Required 297 pass, 1 fail (`binary/blob-copy-not-found`, C1), 6 skip; recommended 3 pass, 2 fail (E3). The skips are the push callback tests, which need a relay staging cannot reach. |
| Fastmail at b96a3fb1 | 149 of 166 | 17 | 0 | Every failure is a pinned (c) or (d) entry: foreign-account (C1), `subParts` (E8), Thread grouping (Q1), Mailbox/changes (M7), `isSubscribed` (M8), name collation (Q2), position past the end (Q4), `myRights` paths (E6). |

## Notes the tables do not carry

- jmapio is the Tier 3 gate: every `required` test passes under Basic and Bearer except `binary/blob-copy-not-found` (C1), the one reviewed exception. Any other required failure fails the bar.
- The Fastmail suite:
  - Its `Principal/getAvailability/basic` passes in both modes; it names `calendars`, not `principals:availability`, in `using` (FB5).
  - Its Principal/get and foreign-account tests pass.
  - Of its 17 AddressBook and ContactCard tests, 16 pass in both modes.
  - `ContactCard/copy/basic` passes by its own skip path, which finds no `mayWriteAll` right (a Cyrus extension) in the destination, so it does not exercise ContactCard/copy.
  - `ContactCard/foreign-account` fails only where it expects `accountNotFound` for a `fromAccountId` (C1).
  - Before ADR 0011, 16 of the then 29 failures per mode came from the `all` Mailbox.
- jmap-client is the only run that covers RFC 8887 WebSocket. Its helpers list eleven capabilities in every `using`, all advertised; the other checks still trim `using` to the Session's capabilities.
- aerc and meli run on a pseudo-terminal; meli 0.8.13 polls Email/changes every 60 s and never requests `eventSourceUrl` (EventSource is on meli master).
- Bulwark runs as its Lite release in headless Chromium from its own HTTPS origin, so every request is cross-origin. Lite has no Web Push. A one-off check of the full edition's Docker image on 2026-10-15 found Web Push, the push preview, remember-me and settings sync working in both modes, with operator caveats:
  - With "Sender Favicons" on, the webmail host fetches sender domains' favicons from the internet.
  - Remember-me returns the stored app password to page script through `GET /api/auth/session`, so the cookie's HttpOnly flag does not protect it.
  - On every login the full edition POSTs a Stalwart admin probe to `/jmap/`, which Cubby answers 404 (not a 401, so it does not count against the per-IP throttle).

## Re-running and re-pinning

```sh
bun run conformance --suite jmapio        # or fastmail, jmap-client, aerc, meli, bulwark, all
bun run conformance --suite fastmail --mode bearer
bun run conformance --suite fastmail --filter 'Mailbox/**'
```

Exit code:

- 0 means every outcome matches the table,
- 1 a difference or an `UNTRIAGED` entry,
- 2 that the harness or suite could not run.

The Operator must install aerc and meli; Bulwark Lite, playwright-core and Chromium are fetched once with `bun run conformance --fetch-bulwark`.

Re-pinning means changing the table after a reviewed change of behaviour or suite revision. `bun run conformance --suite <name> --update` rewrites the table from a full run:

- Unchanged outcomes keep their reasons.
- A new non-pass, or a failure whose failed assertions changed, is written with the reason `UNTRIAGED: ...`, and the run keeps failing until someone replaces it with a classed reason.

To move to a newer suite or client:

1. Change the table's `commit` (and, for the clients, the installed version or the crate version).
2. Run with `--update`.
3. Triage each difference.

When a fix here flips a test to pass, `--update` records the pass; the diff is reviewed like code.
